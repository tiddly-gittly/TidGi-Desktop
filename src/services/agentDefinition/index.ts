/**
 * Desktop AgentDefinition service implementation: DB-backed definition persistence.
 * memeloop core manages the model, Desktop provides the storage layer.
 */
import { inject, injectable } from 'inversify';
import { isEqual, pick } from 'lodash';
import type { AgentDefinition, AgentDefinitionToolConfig, AgentLoopScriptPolicy } from 'memeloop';
import { digestNormalizedScript, normalizeScript, type TiddlerFieldsForAgent, tiddlerToAgentDefinition, toStoredPersona } from 'memeloop';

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
import { builtinPersonaDefinitions, builtinPromptConfig } from './builtinPersonas';
import { workflowHost } from './defaults';
import { desktopToolDefaults } from './desktopToolDefaults';
import type { AgentLoopScriptInput, AgentTemplateSource, DefinitionWorkflowSelection, IAgentDefinitionService, WikiWorkflowSelection } from './interface';
import { selectDefinitionWorkflow } from './selectWorkflow';
import { assertProfileReference, WikiWorkflowBindings } from './wikiWorkflowBindings';
import { confirmWikiWorkflow } from './wikiWorkflowConsent';
import { readWorkflowScope, workflowChoice, workflowChoices } from './workflowChoices';
import { isScopedWorkflow, matchesWorkflowScope } from './workflowScope';

export function mergeDesktopPersonaTools(
  tools: readonly AgentDefinitionToolConfig[] | undefined,
  desktopTools: readonly AgentDefinitionToolConfig[],
): AgentDefinitionToolConfig[] {
  const merged: AgentDefinitionToolConfig[] = [];
  const toolIndex = new Map<string, number>();
  for (const tool of [...desktopTools, ...(tools ?? [])]) {
    const configuredIndex = toolIndex.get(tool.toolId);
    if (configuredIndex === undefined) {
      toolIndex.set(tool.toolId, merged.length);
      merged.push(tool);
    } else {
      // A host/user configured declaration wins without changing the stable
      // Desktop overlay order used by the prompt editor.
      merged[configuredIndex] = tool;
    }
  }
  return merged;
}

function withDesktopTools(definition: AgentDefinition): AgentDefinition {
  return defaultAgentsList.some(builtin => builtin.id === definition.id)
    ? { ...definition, agentTools: mergeDesktopPersonaTools(definition.agentTools, desktopToolDefaults()) }
    : definition;
}

const defaultAgentsList = builtinPersonaDefinitions();

function projectAgentDefinition(entity: AgentDefinitionEntity): AgentDefinition {
  assertProfileReference(entity.scriptReference ?? undefined);
  return withDesktopTools({
    id: entity.id,
    name: entity.name,
    description: entity.description,
    systemPrompt: entity.systemPrompt,
    tools: [...entity.tools],
    version: entity.version,
    ...(entity.loopId == null && !entity.scriptReference ? {} : { loopId: workflowHost(entity) }),
    ...(entity.scriptReference == null ? {} : { scriptReference: entity.scriptReference }),
    ...(entity.metadata == null ? {} : { metadata: entity.metadata }),
    ...(entity.avatarUrl == null ? {} : { avatarUrl: entity.avatarUrl }),
    ...(entity.agentFrameworkConfig == null ? {} : { agentFrameworkConfig: entity.agentFrameworkConfig }),
    ...(entity.modelConfig == null ? {} : { modelConfig: entity.modelConfig }),
    ...(entity.agentTools == null ? {} : { agentTools: entity.agentTools }),
    ...(entity.heartbeat == null ? {} : { heartbeat: entity.heartbeat }),
  });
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

      for (const definition of defaultAgentsList) {
        const existing = existingById.get(definition.id);
        const agentFrameworkConfig = builtinPromptConfig(definition, existing);
        if (existing && !shouldRefreshBuiltinDefinition(existing)) {
          let changed = false;
          if (!isEqual(existing.agentFrameworkConfig, agentFrameworkConfig)) {
            existing.agentFrameworkConfig = agentFrameworkConfig;
            changed = true;
          }
          if (
            definition.scriptReference &&
            existing.scriptReference == null &&
            workflowHost(existing) === workflowHost(definition)
          ) {
            existing.scriptReference = definition.scriptReference;
            changed = true;
          }
          if (changed) entitiesToSave.push(existing);
          continue;
        }

        const entity = existing ?? this.agentDefRepository.create({ id: definition.id });
        Object.assign(entity, {
          id: definition.id,
          name: definition.name,
          description: definition.description,
          systemPrompt: existing?.systemPrompt?.trim() ? existing.systemPrompt : definition.systemPrompt,
          tools: definition.tools,
          version: definition.version,
          loopId: definition.loopId,
          scriptReference: definition.scriptReference,
          metadata: definition.metadata,
          avatarUrl: definition.avatarUrl,
          agentFrameworkConfig,
          modelConfig: definition.modelConfig,
          // TypeORM skips undefined on update. Clear the retired bundled catalog
          // explicitly without touching user-customized rows above.
          agentTools: existing?.agentTools?.filter(tool => tool.enabled === false) ?? definition.agentTools ?? null,
          heartbeat: definition.heartbeat,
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
    assertProfileReference(agent.scriptReference);
    if (!agent.id) agent.id = nanoid();
    const entity = await this.agentDefRepository!.save(this.agentDefRepository!.create({
      ...toStoredPersona(agent),
      isCustomized: true,
      approvedScriptDigest: null,
    }));
    if (entity.scriptReference) this.workflowChanged$.next(entity.id);
    return projectAgentDefinition(entity);
  }

  public async updateAgentDef(agent: Partial<AgentDefinition> & { id: string }): Promise<AgentDefinition> {
    this.ensureRepositories();
    assertProfileReference(agent.scriptReference);
    const existing = await this.agentDefRepository!.findOne({ where: { id: agent.id } });
    if (!existing) throw new Error(`Agent definition not found: ${agent.id}`);
    const saved = existing.agentFrameworkConfig;
    if (agent.contributions !== undefined) {
      const normalized = toStoredPersona(agent);
      agent = {
        ...normalized,
        agentFrameworkConfig: {
          ...saved,
          ...normalized.agentFrameworkConfig,
          prompts: agent.contributions.prompts ?? saved?.prompts ?? [],
          plugins: saved?.plugins ?? [],
        },
      };
    } else if (agent.agentFrameworkConfig && agent.agentFrameworkConfig.disabledTools === undefined && saved?.disabledTools !== undefined) {
      // Older prompt-only clients omit tool exclusions. Only an explicit list
      // (including []) changes that independent selection.
      agent = { ...agent, agentFrameworkConfig: { ...agent.agentFrameworkConfig, disabledTools: saved.disabledTools } };
    }
    const workflowChanged = (agent.loopId !== undefined && agent.loopId !== existing.loopId) ||
      (agent.scriptReference !== undefined && !isEqual(agent.scriptReference, existing.scriptReference)) ||
      (agent.metadata !== undefined && !isEqual(agent.metadata, existing.metadata)) ||
      (agent.name !== undefined && agent.name !== existing.name);
    if (agent.scriptReference !== undefined && existing.approvedScriptDigest) {
      const digest = agent.scriptReference.kind === 'source'
        ? await digestNormalizedScript(normalizeScript(agent.scriptReference.source))
        : null;
      if (digest !== existing.approvedScriptDigest) existing.approvedScriptDigest = null;
    }
    Object.assign(
      existing,
      Object.fromEntries(
        Object.entries(
          pick(agent, [
            'name',
            'description',
            'avatarUrl',
            'loopId',
            'scriptReference',
            'metadata',
            'agentFrameworkConfig',
            'modelConfig',
            'agentTools',
            'heartbeat',
          ]),
        )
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
    const entity = await this.agentDefRepository!.findOneByOrFail({ id: input.id });
    const loopId = input.loopId ?? workflowHost(entity);
    if (loopId !== 'agent-tool-loop' && loopId !== 'agent-agent-loop') {
      throw new Error(`Unknown agent loop: ${loopId}`);
    }
    entity.loopId = loopId;
    entity.scriptReference = { kind: 'source', source: input.source, name: `${input.id}.mjs` };
    assertProfileReference(entity.scriptReference);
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
      if (profile.scriptReference?.kind === 'source' && !await workflowChoice(profile, {})) continue;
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
      select: { id: true, name: true, loopId: true, scriptReference: true, approvedScriptDigest: true, metadata: true },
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
      if (entity.scriptReference && !await workflowChoice(entity, scope)) throw new Error('Workflow not approved for this conversation');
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
    const templates: AgentDefinition[] = defaultAgentsList.map(withDesktopTools);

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
