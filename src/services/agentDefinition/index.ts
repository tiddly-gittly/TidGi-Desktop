/**
 * Desktop AgentDefinition service implementation: DB-backed definition persistence.
 * memeloop core manages the model, Desktop provides the storage layer.
 */
import { inject, injectable } from 'inversify';
import { isEqual, isPlainObject, pick } from 'lodash';
import type { AgentDefinition, AgentLoopScriptPolicy } from 'memeloop';
import {
  assertAgentModelConfig,
  assertPersonaContributions,
  assertToolPolicy,
  digestNormalizedScript,
  getBuiltinPersonas,
  normalizeScript,
  type TiddlerFieldsForAgent,
  tiddlerToAgentDefinition,
} from 'memeloop';

import { nanoid } from 'nanoid';
import { Subject } from 'rxjs';
import { DataSource, Repository } from 'typeorm';

import { MEME_LOOP_DATABASE_KEY } from '@/constants/database';
import type { IAgentBrowserService } from '@services/agentBrowser/interface';
import type { IDatabaseService } from '@services/database/interface';
import { AgentDefinitionEntity, AgentInstanceEntity, ScheduledTaskEntity } from '@services/database/schema/agent';
import type { IDeviceNetworkService } from '@services/deviceNetwork/interface';
import { logger } from '@services/libs/log';
import serviceIdentifier from '@services/serviceIdentifier';
import type { IWikiService } from '@services/wiki/interface';
import type { IWorkspaceService } from '@services/workspaces/interface';
import type { AgentLoopScriptInput, AgentTemplateSource, DefinitionWorkflowSelection, IAgentDefinitionService, WikiWorkflowSelection } from './interface';
import { selectDefinitionWorkflow } from './selectWorkflow';
import { assertProfileReference, WikiWorkflowBindings } from './wikiWorkflowBindings';
import { confirmWikiWorkflow } from './wikiWorkflowConsent';
import { readWorkflowScope, workflowChoice, workflowChoices } from './workflowChoices';
import { isScopedWorkflow, matchesWorkflowScope } from './workflowScope';

const editableFields = [
  'name',
  'description',
  'version',
  'workflow',
  'contributions',
  'toolPolicy',
  'workflowInputs',
  'metadata',
  'avatarUrl',
  'modelConfig',
  'heartbeat',
] as const satisfies readonly (keyof AgentDefinition)[];

/** Accept only the fields this IPC operation can persist. Approval belongs to the host. */
function assertWriteFields(input: object, fields: readonly string[]) {
  if (!isPlainObject(input)) throw new TypeError('Invalid Persona write');
  for (const key of Object.keys(input)) {
    if (!fields.includes(key)) throw new TypeError(`Unsupported Persona field: ${key}`);
  }
}

function assertNativeInput(input: Partial<AgentDefinition> & { id: string }, operation: 'create' | 'update') {
  assertWriteFields(input, ['id', ...editableFields]);
  if (typeof input.id !== 'string' || (!input.id.trim() && (operation === 'update' || input.id !== ''))) throw new TypeError('Invalid Persona ID');
  if ((operation === 'create' || input.name !== undefined) && (typeof input.name !== 'string' || !input.name.trim())) throw new TypeError('Invalid Persona name');
  if ((operation === 'create' || input.description !== undefined) && typeof input.description !== 'string') throw new TypeError('Invalid Persona description');
  if (input.version !== undefined && (typeof input.version !== 'string' || !input.version.trim())) throw new TypeError('Invalid Persona version');
  if (input.avatarUrl !== undefined && typeof input.avatarUrl !== 'string') throw new TypeError('Invalid Persona avatar');
  if (input.metadata !== undefined && !isPlainObject(input.metadata)) throw new TypeError('Invalid Persona metadata');
  assertProfileReference(input.workflow);
  if (input.contributions !== undefined) assertPersonaContributions(input.contributions);
  if (input.toolPolicy !== undefined) assertToolPolicy(input.toolPolicy);
  if (input.modelConfig !== undefined) assertAgentModelConfig(input.modelConfig);
  if (input.heartbeat !== undefined) {
    assertWriteFields(input.heartbeat, ['enabled', 'intervalSeconds', 'message', 'activeHoursStart', 'activeHoursEnd']);
    const { enabled, intervalSeconds, message, activeHoursStart, activeHoursEnd } = input.heartbeat;
    if (
      typeof enabled !== 'boolean' || !Number.isFinite(intervalSeconds) || typeof message !== 'string' ||
      [activeHoursStart, activeHoursEnd].some(value => value !== undefined && typeof value !== 'string')
    ) throw new TypeError('Invalid Persona heartbeat');
  }
  if (input.workflowInputs !== undefined) {
    const values = input.workflowInputs;
    if (!isPlainObject(values) || Object.values(values).some(value => typeof value !== 'string')) {
      throw new TypeError('Invalid workflow inputs');
    }
  }
}

function projectAgentDefinition(entity: AgentDefinitionEntity): AgentDefinition {
  assertProfileReference(entity.workflow ?? undefined);
  return {
    id: entity.id,
    name: entity.name,
    description: entity.description,
    ...(entity.version == null ? {} : { version: entity.version }),
    ...(entity.workflow == null ? {} : { workflow: entity.workflow }),
    ...(entity.contributions == null ? {} : { contributions: entity.contributions }),
    ...(entity.toolPolicy == null ? {} : { toolPolicy: entity.toolPolicy }),
    ...(entity.workflowInputs == null ? {} : { workflowInputs: entity.workflowInputs }),
    ...(entity.metadata == null ? {} : { metadata: entity.metadata }),
    ...(entity.avatarUrl == null ? {} : { avatarUrl: entity.avatarUrl }),
    ...(entity.modelConfig == null ? {} : { modelConfig: entity.modelConfig }),
    ...(entity.heartbeat == null ? {} : { heartbeat: entity.heartbeat }),
  };
}

export function shouldRefreshBuiltinDefinition(entity: Pick<AgentDefinitionEntity, 'isCustomized'>): boolean {
  return !entity.isCustomized;
}

@injectable()
export class AgentDefinitionService implements IAgentDefinitionService {
  @inject(serviceIdentifier.Database)
  private readonly databaseService!: IDatabaseService;
  @inject(serviceIdentifier.AgentBrowser)
  private readonly agentBrowserService!: IAgentBrowserService;
  @inject(serviceIdentifier.Workspace)
  private readonly workspaceService!: IWorkspaceService;
  @inject(serviceIdentifier.Wiki)
  private readonly wikiService!: IWikiService;
  @inject(serviceIdentifier.DeviceNetwork)
  private readonly deviceNetwork!: IDeviceNetworkService;

  private wikiWorkflows?: WikiWorkflowBindings;
  private templateSource: AgentTemplateSource | undefined;
  public readonly workflowChanged$ = new Subject<string>();

  private dataSource: DataSource | null = null;
  private agentDefRepository: Repository<AgentDefinitionEntity> | null = null;

  public configureTemplateSource(source: AgentTemplateSource): void {
    this.templateSource = source;
  }

  public async initialize(): Promise<void> {
    try {
      await this.databaseService.initializeDatabase(MEME_LOOP_DATABASE_KEY);
      this.dataSource = await this.databaseService.getDatabase(MEME_LOOP_DATABASE_KEY);
      this.agentDefRepository = this.dataSource.getRepository(AgentDefinitionEntity);
      this.wikiWorkflows = new WikiWorkflowBindings(this.dataSource, {
        workspaces: this.workspaceService,
        wiki: this.wikiService,
        localPeerId: async () => (await this.deviceNetwork.getLocalIdentity()).peerId,
        confirm: confirmWikiWorkflow,
      });
      await this.initializeDefaultAgents();
      if (this.agentBrowserService) await this.agentBrowserService.initialize();
    } catch (error) {
      logger.error(`Failed to initialize agent service: ${String(error)}`);
      throw error;
    }
  }

  private async initializeDefaultAgents(): Promise<void> {
    if (!this.agentDefRepository) throw new Error('Agent repositories not initialized');
    try {
      const existingById = new Map(
        (await this.agentDefRepository.find()).map(entity => [entity.id, entity]),
      );
      const entitiesToSave: AgentDefinitionEntity[] = [];

      for (const definition of getBuiltinPersonas()) {
        const existing = existingById.get(definition.id);
        if (existing && !shouldRefreshBuiltinDefinition(existing)) continue;
        const entity = existing ?? this.agentDefRepository.create({ id: definition.id });
        // Refresh only portable fields. Never grant tools or overwrite local host policy.
        Object.assign(entity, {
          ...definition,
          version: definition.version ?? null,
          workflow: definition.workflow ?? null,
          contributions: definition.contributions ?? null,
          approvedScriptDigest: null,
          isCustomized: false,
        });
        entitiesToSave.push(entity);
      }

      if (entitiesToSave.length > 0) {
        await this.agentDefRepository.save(entitiesToSave);
        logger.info('Refreshed bundled agent definitions', {
          definitions: entitiesToSave.map(entity => ({
            id: entity.id,
            version: entity.version,
          })),
        });
      }
    } catch (error) {
      logger.error(`Failed to initialize default agents: ${String(error)}`);
      throw error;
    }
  }

  private ensureRepositories(): void {
    if (!this.agentDefRepository) throw new Error('Agent repositories not initialized');
  }

  public async createAgentDef(agent: AgentDefinition): Promise<AgentDefinition> {
    this.ensureRepositories();
    assertNativeInput(agent, 'create');
    const entity = await this.agentDefRepository!.save(this.agentDefRepository!.create({
      id: agent.id || nanoid(),
      ...pick(agent, editableFields),
      isCustomized: true,
      approvedScriptDigest: null,
    }));
    if (entity.workflow) this.workflowChanged$.next(entity.id);
    return projectAgentDefinition(entity);
  }

  public async updateAgentDef(agent: Partial<AgentDefinition> & { id: string }): Promise<AgentDefinition> {
    this.ensureRepositories();
    assertNativeInput(agent, 'update');
    const existing = await this.agentDefRepository!.findOne({ where: { id: agent.id } });
    if (!existing) throw new Error(`Agent definition not found: ${agent.id}`);
    const workflowChanged = (agent.workflow !== undefined && !isEqual(agent.workflow, existing.workflow)) ||
      (agent.metadata !== undefined && !isEqual(agent.metadata, existing.metadata)) ||
      (agent.name !== undefined && agent.name !== existing.name);
    if (agent.workflow !== undefined && existing.approvedScriptDigest) {
      const digest = agent.workflow?.kind === 'source'
        ? await digestNormalizedScript(normalizeScript(agent.workflow.source))
        : null;
      if (digest !== existing.approvedScriptDigest) existing.approvedScriptDigest = null;
    }
    Object.assign(
      existing,
      Object.fromEntries(
        Object.entries(pick(agent, editableFields))
          .filter(([, v]) => v !== undefined),
      ),
    );
    existing.isCustomized = true;
    await this.agentDefRepository!.save(existing);
    if (workflowChanged) this.workflowChanged$.next(existing.id);
    return projectAgentDefinition(existing);
  }

  /** Explicit local editor action: save executable source and its approval together. */
  public async saveAgentLoopScript(input: AgentLoopScriptInput): Promise<AgentDefinition> {
    this.ensureRepositories();
    assertWriteFields(input, ['id', 'source', 'metadata']);
    if (typeof input.id !== 'string' || !input.id.trim() || (input.metadata !== undefined && !isPlainObject(input.metadata))) {
      throw new TypeError('Invalid workflow script input');
    }
    const workflow = { kind: 'source' as const, source: input.source, name: `${input.id}.mjs` };
    assertProfileReference(workflow);
    const entity = await this.agentDefRepository!.findOneByOrFail({ id: input.id });
    entity.workflow = workflow;
    if (input.metadata !== undefined) entity.metadata = input.metadata;
    entity.approvedScriptDigest = await digestNormalizedScript(normalizeScript(input.source));
    entity.isCustomized = true;
    await this.agentDefRepository!.save(entity);
    this.workflowChanged$.next(entity.id);
    return projectAgentDefinition(entity);
  }

  public getLoopScriptPolicy(purpose: 'runtime' | 'preferences' = 'runtime'): AgentLoopScriptPolicy {
    return {
      allowSource: true,
      allowSpecifier: false,
      scriptLoadGate: {
        admitScriptLoad: async ({ digest, reference }) => {
          this.ensureRepositories();
          const approved = await this.wikiWorkflows?.admit(reference, purpose === 'preferences') ??
            await this.agentDefRepository!.existsBy({ approvedScriptDigest: digest });
          return approved
            ? { allowed: true, trustClass: 'trusted', checkpointAccepted: true }
            : { allowed: false, reason: 'Apply this source in the local agent script editor before running it.' };
        },
      },
    };
  }

  public async getAgentDefs(): Promise<AgentDefinition[]> {
    this.ensureRepositories();
    return (await this.agentDefRepository!.find()).map(projectAgentDefinition);
  }

  public async getWorkflowPreferenceProfiles() {
    this.ensureRepositories();
    const profiles = await this.agentDefRepository!.find();
    const result: Array<{ definition: AgentDefinition; wikiName?: string }> = [];
    for (const profile of profiles) {
      // A global digest match on a different profile is not this profile's approval.
      if (isScopedWorkflow(profile)) continue;
      if (!profile.workflow || !await workflowChoice(profile, {})) continue;
      result.push({ definition: projectAgentDefinition(profile) });
    }
    if (this.wikiWorkflows) {
      const byId = new Map(profiles.map(profile => [profile.id, profile]));
      result.push(...await this.wikiWorkflows.preferenceProfiles(byId, projectAgentDefinition));
    }
    return result;
  }

  public async getWorkflowChoices(conversationId: string, expectedDefinitionId: string) {
    this.ensureRepositories();
    if (typeof conversationId !== 'string' || !conversationId || typeof expectedDefinitionId !== 'string' || !expectedDefinitionId) return [];
    const manager = this.dataSource!.manager;
    if (!await manager.getRepository(AgentInstanceEntity).existsBy({ id: conversationId, agentDefId: expectedDefinitionId })) return [];
    const scope = await readWorkflowScope(manager, conversationId, this.workspaceService);
    const profiles = await this.agentDefRepository!.find({
      select: { id: true, name: true, workflow: true, approvedScriptDigest: true, metadata: true },
      order: { id: 'ASC' },
    });
    const ordinary = await workflowChoices(profiles, expectedDefinitionId, scope);
    const current = profiles.find(profile => profile.id === expectedDefinitionId);
    return current && this.wikiWorkflows ? this.wikiWorkflows.choices(conversationId, current, scope, ordinary) : ordinary;
  }

  public async selectWorkflow(request: DefinitionWorkflowSelection): Promise<void> {
    this.ensureRepositories();
    const { peerId } = await this.deviceNetwork.getLocalIdentity();
    await selectDefinitionWorkflow(this.dataSource!, request, peerId, this.workspaceService);
    this.workflowChanged$.next(request.expectedDefinitionId);
  }

  public async selectWikiWorkflow(request: WikiWorkflowSelection): Promise<boolean> {
    if (!this.wikiWorkflows) throw new Error('Wiki workflow service unavailable');
    const selected = await this.wikiWorkflows.select(request);
    if (selected) this.workflowChanged$.next(request.expectedDefinitionId);
    return selected;
  }

  public async hasLocalWikiWorkflow(conversationId: string, expectedDefinitionId: string): Promise<boolean> {
    if (typeof conversationId !== 'string' || !conversationId || typeof expectedDefinitionId !== 'string' || !expectedDefinitionId) return false;
    return this.wikiWorkflows?.hasLocalBinding(conversationId, expectedDefinitionId) ?? false;
  }

  public async getAgentDef(definitionId?: string, conversationId?: string): Promise<AgentDefinition | undefined> {
    this.ensureRepositories();
    if (!definitionId) {
      if (conversationId !== undefined) throw new Error('Conversation definition unavailable');
      const all = await this.getAgentDefs();
      return all.length > 0 ? all[0] : undefined;
    }
    const entity = await this.agentDefRepository!.findOne({ where: { id: definitionId } });
    if (entity && conversationId !== undefined && isScopedWorkflow(entity)) {
      const scope = await readWorkflowScope(this.dataSource!.manager, conversationId, this.workspaceService);
      // Core falls back to raw storage on a null resolver result. Reject before it can load the module.
      if (!matchesWorkflowScope(entity, scope)) throw new Error('Workflow unavailable in this conversation workspace');
      if (entity.workflow && !await workflowChoice(entity, scope)) throw new Error('Workflow not approved for this conversation');
    }
    if (!entity) return undefined;
    const base = projectAgentDefinition(entity);
    return conversationId && this.wikiWorkflows ? this.wikiWorkflows.resolve(base, conversationId) : base;
  }

  public async deleteAgentDef(id: string): Promise<void> {
    this.ensureRepositories();
    if (!id.startsWith('temp-')) throw new Error(`Refusing to delete non-temporary agent definition: ${id}`);
    await this.dataSource!.transaction(async manager => {
      const instanceCount = await manager.getRepository(AgentInstanceEntity).count({ where: { agentDefId: id } });
      if (instanceCount > 0) {
        throw new Error(`Refusing to delete referenced temporary agent definition: ${id}`);
      }
      await manager.getRepository(ScheduledTaskEntity).delete({ agentDefinitionId: id });
      await manager.getRepository(AgentDefinitionEntity).delete(id);
    });
  }

  public async getAgentTemplates(): Promise<AgentDefinition[]> {
    const templates: AgentDefinition[] = getBuiltinPersonas();

    // Query active wiki workspaces for agent template tiddlers
    try {
      const templateSources = await this.templateSource?.() ?? [];
      for (const { tiddler, workspaceName } of templateSources) {
        const agentDefinition = tiddlerToAgentDefinition(tiddler as TiddlerFieldsForAgent, workspaceName);
        if (agentDefinition) {
          templates.push(agentDefinition);
        }
      }
    } catch (error: unknown) {
      // Template discovery is optional while the workspace service is still
      // booting, but preserve the failure in the main-process log.
      logger.warn('Failed to load agent templates from active workspaces', { error });
    }

    return templates;
  }
}
