import { requireIdleChat } from '@services/agentBrowser/switchChatAssistant';
import { wikiWorkflowModulePrefix } from '@services/agentInstance/workflowSettings';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentDefinitionEntity, AgentInstanceEntity } from '@services/database/schema/agent';
import { AgentRunStateEntity, ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import { WikiWorkflowBindingEntity as Binding } from '@services/database/schema/wikiWorkflowBinding';
import type { IWikiService } from '@services/wiki/interface';
import type { IWorkspaceService } from '@services/workspaces/interface';
import type { AgentDefinition } from 'memeloop';
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import type { WikiWorkflowSelection, WorkflowChoice, WorkflowScope } from './interface';
import { matchesBindingScope, wikiBindingScope } from './wikiWorkflowScope';
import { readWikiOfferings, scanWikiOfferings, wikiDigest, type WikiOffering } from './wikiWorkflowSource';
import { readWorkflowScope, workflowChoice } from './workflowChoices';
import { matchesWorkflowScope } from './workflowScope';

interface Host {
  wiki: Pick<IWikiService, 'wikiOperationInServer'>;
  workspaces: Pick<IWorkspaceService, 'get'>;
  localPeerId(): Promise<string>;
  confirm(offer: WikiOffering): Promise<boolean>;
}

function bindingModuleName({ info }: WikiOffering) {
  const hash = wikiDigest(JSON.stringify([info.workspaceId, info.plugin ?? null, info.title]));
  return `${wikiWorkflowModulePrefix}${hash}-${randomUUID()}.mjs`;
}

/** Core clones profiles before loading. Keep its opaque binding names out of persisted profiles. */
export function assertProfileReference(reference: AgentDefinition['scriptReference']) {
  if (reference?.kind === 'source' && reference.name?.startsWith(wikiWorkflowModulePrefix)) throw new Error('Reserved Wiki workflow reference');
}

const stale = () => new Error('The Wiki workflow has changed; refresh the selector');
type DirectoryEntry = Pick<WikiOffering, 'key' | 'identity' | 'label' | 'info'>;
const asChoice = (offer: DirectoryEntry, definitionId: string, current = false): WorkflowChoice => ({
  key: offer.key,
  definitionId,
  assistant: '',
  scriptName: offer.label,
  wiki: { ...offer.info, approved: current },
  current,
});

/** Local executable state is deliberately not part of replicated conversation metadata or assistant defaults. */
export class WikiWorkflowBindings {
  constructor(private readonly database: DataSource, private readonly host: Host) {}

  private async binding(manager: EntityManager, conversationId: string, definitionId: string) {
    const bound = await manager.findOneBy(Binding, { conversationId, definitionId });
    if (!bound || !matchesBindingScope(bound, await wikiBindingScope(manager, conversationId))) return;
    return bound.peerId === await this.host.localPeerId() ? bound : undefined;
  }

  public async hasLocalBinding(conversationId: string, definitionId: string) {
    const manager = this.database.manager;
    return !!await this.binding(manager, conversationId, definitionId) &&
      await manager.existsBy(AgentInstanceEntity, { id: conversationId, agentDefId: definitionId, closed: false });
  }

  private async local(manager: EntityManager, conversationId: string) {
    const peer = await manager.findOneBy(ConversationMetadataFieldEntity, { conversationId, field: 'executionPeerId' });
    return !peer || JSON.parse(peer.valueJson) === await this.host.localPeerId();
  }

  private async base(profile: AgentDefinitionEntity, scope: WorkflowScope) {
    if (!matchesWorkflowScope(profile, scope)) return;
    if (profile.scriptReference) return workflowChoice(profile, scope);
    return { definitionId: profile.id, key: `legacy:${profile.loopId ?? profile.agentFrameworkID ?? 'agent-tool-loop'}`, assistant: profile.name };
  }

  public async choices(conversationId: string, profile: AgentDefinitionEntity, scope: WorkflowScope, ordinary: WorkflowChoice[]) {
    const manager = this.database.manager;
    const bound = await this.binding(manager, conversationId, profile.id);
    if (!bound && !scope.workspaceId) return ordinary;
    if (!await this.local(manager, conversationId)) return [];
    const base = await this.base(profile, scope);
    if (!base) return ordinary;
    // Keep the picker metadata, not every plugin's potentially large source.
    const offers = await Array.fromAsync(scanWikiOfferings(this.host.wiki, scope), ({ key, identity, label, info }) => ({ key, identity, label, info }))
      .catch(() => []);
    if (!offers.length && !bound) return ordinary;
    const selected = offers.find(offer => offer.key === bound?.snapshot.key);
    const choices: WorkflowChoice[] = [];
    if (bound) {
      choices.push(selected ? asChoice(selected, profile.id, true) : { ...asChoice(bound.snapshot, profile.id, true), unavailable: true });
      choices.push({ ...base, restoreBase: true });
    } else {
      // When another profile contains the same script, prefer the Wiki offering:
      // selecting it should not replace the current prompt or tools.
      const offered = new Set(offers.map(offer => offer.identity));
      choices.push({ ...base, current: true }, ...ordinary.filter(choice => choice.definitionId !== profile.id && !offered.has(choice.key)));
    }
    const seen = new Set(choices.map(choice => choice.key));
    if (selected) seen.add(selected.identity);
    for (const offer of offers) {
      if (seen.has(offer.identity)) continue;
      seen.add(offer.identity);
      choices.push(asChoice(offer, profile.id));
    }
    return choices.length > 1 ? choices : [];
  }

  private async check(manager: EntityManager, request: WikiWorkflowSelection) {
    const { conversationId, expectedDefinitionId, tabId, workspaceId, currentKey, targetKey } = request;
    const chat = await requireIdleChat(manager, tabId, conversationId, expectedDefinitionId);
    if (chat.closed || chat.preview || chat.volatile || !await this.local(manager, conversationId)) throw stale();
    const scope = await readWorkflowScope(manager, conversationId, this.host.workspaces);
    if ((scope.workspaceId ?? '') !== workspaceId) throw stale();
    const profile = await manager.findOneByOrFail(AgentDefinitionEntity, { id: expectedDefinitionId });
    const base = await this.base(profile, scope);
    const bound = await this.binding(manager, conversationId, expectedDefinitionId);
    if (!base || currentKey === targetKey || (bound?.snapshot.key ?? base.key) !== currentKey) throw stale();
    const saved = await wikiBindingScope(manager, conversationId);
    return { scope, base, bound, saved, peerId: await this.host.localPeerId() };
  }

  public async select(request: WikiWorkflowSelection) {
    const { conversationId, expectedDefinitionId, workspaceId, targetKey } = request;
    if (
      ![conversationId, expectedDefinitionId, workspaceId, request.currentKey, targetKey].every(value => typeof value === 'string') ||
      (request.tabId !== null && typeof request.tabId !== 'string')
    ) throw stale();
    const initial = await this.check(this.database.manager, request);
    const restore = !!initial.bound && targetKey === initial.base.key;
    let snapshot: WikiOffering | undefined;
    if (!restore) {
      const seen = new Set([initial.base.key]);
      let offer: WikiOffering | undefined;
      for await (const item of scanWikiOfferings(this.host.wiki, initial.scope)) {
        if (item.key === targetKey) {
          if (seen.has(item.identity)) throw stale();
          offer = item;
          break;
        }
        seen.add(item.identity);
      }
      if (!offer) throw stale();
      // A still-current binding wins over a duplicate, even if it sorts after the target.
      const current = initial.bound?.snapshot;
      if (current?.identity === offer.identity) {
        const live = await readWikiOfferings(this.host.wiki, initial.scope, current.info.title);
        if (live.some(item => item.key === current.key)) throw stale();
      }
      if (!await this.host.confirm(offer)) return false;
      // Never hold SQLite's write lock while waiting for either the user or a Wiki worker.
      snapshot = (await readWikiOfferings(this.host.wiki, initial.scope, offer.info.title)).find(item => item.key === targetKey);
      if (!snapshot) throw stale();
    }
    await withAgentTransaction(this.database, async manager => {
      const fresh = await this.check(manager, request);
      if (
        fresh.scope.workspaceName !== initial.scope.workspaceName || fresh.base.key !== initial.base.key ||
        fresh.bound?.moduleName !== initial.bound?.moduleName || fresh.peerId !== initial.peerId ||
        fresh.saved.workspaceRevision !== initial.saved.workspaceRevision || fresh.saved.definitionEventId !== initial.saved.definitionEventId
      ) throw stale();
      if (snapshot) {
        if (fresh.saved.workspaceId !== workspaceId || !fresh.saved.workspaceRevision) throw stale();
        await manager.save(Binding, {
          conversationId,
          definitionId: expectedDefinitionId,
          definitionEventId: fresh.saved.definitionEventId,
          workspaceId,
          workspaceRevision: fresh.saved.workspaceRevision,
          peerId: fresh.peerId,
          moduleName: bindingModuleName(snapshot),
          snapshot,
          pinnedRun: null,
        });
      } else {
        await manager.delete(Binding, { conversationId });
      }
    });
    return true;
  }

  private async applicable(manager: EntityManager, bound: Binding) {
    const { conversationId, definitionId } = bound;
    return matchesBindingScope(bound, await wikiBindingScope(manager, conversationId)) &&
      await this.local(manager, conversationId) &&
      await manager.existsBy(AgentInstanceEntity, { id: conversationId, agentDefId: definitionId, closed: false });
  }

  private async verifiedSnapshot(bound: Binding, forPreferences = false): Promise<WikiOffering | undefined> {
    const manager = this.database.manager;
    const { conversationId, definitionId, snapshot, moduleName } = bound;
    if (bound.peerId !== await this.host.localPeerId()) return;
    if (wikiDigest(snapshot.source) !== snapshot.info.digest) throw stale();
    const running = forPreferences ? null : await manager.findOneBy(AgentRunStateEntity, { conversationId, state: 'running', definitionId });
    // Synced peer/definition changes and Wiki edits may land while a turn is in flight.
    // They must neither abort those writes nor replace the already admitted turn's source.
    if (running && running.runId === bound.pinnedRun) return snapshot;
    if (!await this.applicable(manager, bound)) return;
    const scope = await readWorkflowScope(manager, conversationId, this.host.workspaces);
    if (bound.workspaceId !== scope.workspaceId) throw stale();
    const offers = await readWikiOfferings(this.host.wiki, scope, snapshot.info.title);
    if (!offers.some(offer => offer.key === snapshot.key)) throw stale();
    const verify = async (transaction: EntityManager) => {
      if (!await this.applicable(transaction, bound) || !await transaction.existsBy(Binding, { conversationId, moduleName })) throw stale();
      if (running) {
        if (!await transaction.existsBy(AgentRunStateEntity, { conversationId, runId: running.runId, state: 'running' })) throw stale();
        await transaction.update(Binding, { conversationId, moduleName }, { pinnedRun: running.runId });
      }
    };
    if (running) await withAgentTransaction(this.database, verify);
    else await verify(manager);
    return snapshot;
  }

  /** Called by Core's existing resolver for admission, capability inspection and each turn. */
  public async resolve(base: AgentDefinition, conversationId: string): Promise<AgentDefinition> {
    const bound = await this.database.manager.findOneBy(Binding, { conversationId, definitionId: base.id });
    if (!bound) return base;
    const snapshot = await this.verifiedSnapshot(bound);
    if (!snapshot) return base;
    return this.overlay(base, bound);
  }

  private overlay(base: AgentDefinition, { moduleName, snapshot }: Binding): AgentDefinition {
    return {
      ...base,
      loopId: snapshot.info.loopId,
      agentFrameworkID: snapshot.info.loopId,
      scriptReference: { kind: 'source', name: moduleName, source: snapshot.source },
    };
  }

  /** Start from local approvals, never from a catalog of untrusted Wiki declarations. */
  public async preferenceProfiles(profiles: Map<string, AgentDefinitionEntity>, project: (profile: AgentDefinitionEntity) => AgentDefinition) {
    const manager = this.database.manager;
    const rows = await manager.find(Binding, { select: { moduleName: true, definitionId: true }, order: { conversationId: 'ASC' } });
    const result: Array<{ definition: AgentDefinition; wikiName: string }> = [];
    for (const { definitionId, moduleName } of rows) {
      const profile = profiles.get(definitionId);
      if (!profile) continue;
      try {
        const bound = await manager.findOneBy(Binding, { moduleName });
        if (!bound) continue;
        // Preferences cannot borrow an old version pinned to a running turn.
        const live = await this.verifiedSnapshot(bound, true);
        if (!live || !await this.base(profile, live.info)) continue;
        const { workspaceName, plugin, title } = live.info;
        const wikiName = [...new Set([live.label, workspaceName, plugin ?? title])].join(' · ');
        result.push({ definition: this.overlay(project(profile), bound), wikiName });
      } catch {
        // A removed, changed or offline Wiki must not prevent configuring other workflows.
      }
    }
    return result;
  }

  /** Wiki consent is never a global digest approval for an unrelated imported definition. */
  public async admit(reference: AgentDefinition['scriptReference'], forPreferences = false): Promise<boolean | undefined> {
    if (reference?.kind !== 'source' || !reference.name?.startsWith(wikiWorkflowModulePrefix)) return;
    const manager = this.database.manager;
    const row = await manager.findOneBy(Binding, { moduleName: reference.name });
    if (!row) return false;
    return (await this.verifiedSnapshot(row, forPreferences))?.source === reference.source;
  }
}
