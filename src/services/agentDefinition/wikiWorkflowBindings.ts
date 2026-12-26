import { requireIdleChat } from '@services/agentBrowser/requireIdleChat';
import { inlineWorkflowModulePrefix, wikiWorkflowModulePrefix } from '@services/agentInstance/workflowSettings';
import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentDefinitionEntity, AgentInstanceEntity } from '@services/database/schema/agent';
import { AgentRunStateEntity } from '@services/database/schema/conversationEvent';
import { WikiWorkflowBindingEntity as Binding } from '@services/database/schema/wikiWorkflowBinding';
import type { IWikiService } from '@services/wiki/interface';
import type { IWorkspaceService } from '@services/workspaces/interface';
import { type AgentDefinition, assertWorkflowReference } from 'memeloop';
import { randomUUID } from 'node:crypto';
import type { DataSource, EntityManager } from 'typeorm';
import type { WikiWorkflowSelection, WorkflowChoice, WorkflowScope } from './interface';
import { wikiWorkflowProtocol } from './wikiWorkflowProtocol';
import { localExecution, matchesBindingScope, wikiBindingScope } from './wikiWorkflowScope';
import { readWikiOfferings, scanWikiOfferings, wikiDigest, type WikiScriptOffering } from './wikiWorkflowSource';
import { readWorkflowScope, workflowChoice } from './workflowChoices';

interface Host {
  wiki: Pick<IWikiService, 'wikiOperationInServer'>;
  workspaces: Pick<IWorkspaceService, 'get'>;
  localPeerId(): Promise<string>;
  confirm(offer: WikiScriptOffering): Promise<boolean>;
}

function bindingModuleName({ info }: WikiScriptOffering) {
  const hash = wikiDigest(JSON.stringify([info.workspaceId, info.plugin ?? null, info.title]));
  return `${wikiWorkflowModulePrefix}${hash}-${randomUUID()}.mjs`;
}

/** Core clones profiles before loading. Keep its opaque binding names out of persisted profiles. */
export function assertProfileReference(reference: AgentDefinition['workflow']) {
  if (reference !== undefined) assertWorkflowReference(reference);
  if (reference?.kind === 'source' && reference.name?.startsWith(wikiWorkflowModulePrefix)) throw new Error('Reserved Wiki workflow reference');
  if (reference?.kind === 'source' && reference.name?.startsWith(inlineWorkflowModulePrefix)) throw new Error('Reserved inline workflow reference');
}

const stale = () => new Error('The Wiki workflow has changed; refresh the selector');
type DirectoryEntry = Pick<WikiScriptOffering, 'key' | 'identity' | 'label' | 'info'>;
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
    const bound = await this.binding(manager, conversationId, definitionId);
    return !!bound && !('profileId' in bound.snapshot) &&
      await manager.existsBy(AgentInstanceEntity, { id: conversationId, agentDefId: definitionId, closed: false });
  }

  private async local(manager: EntityManager, conversationId: string) {
    return localExecution(manager, conversationId, await this.host.localPeerId());
  }

  public async choices(conversationId: string, profile: AgentDefinitionEntity, scope: WorkflowScope, ordinary: WorkflowChoice[]) {
    const manager = this.database.manager;
    const bound = await this.binding(manager, conversationId, profile.id);
    if (!await this.local(manager, conversationId)) return [];
    if (!bound && !scope.workspaceId) return ordinary;
    const base = await workflowChoice(profile, scope);
    if (!base) return ordinary;
    // Keep the picker metadata, not every plugin's potentially large source.
    const offers = await Array.fromAsync(scanWikiOfferings(this.host.wiki, scope), ({ key, identity, label, info }) => ({ key, identity, label, info }))
      .catch(() => []);
    if (!offers.length && !bound) return ordinary;
    const snapshot = bound?.snapshot;
    const selected = snapshot && !('profileId' in snapshot) && snapshot.protocol === wikiWorkflowProtocol
      ? offers.find(offer => offer.key === snapshot.key)
      : undefined;
    const choices: WorkflowChoice[] = [];
    if (snapshot) {
      if ('profileId' in snapshot) {
        const source = await manager.findOneBy(AgentDefinitionEntity, { id: snapshot.profileId });
        const live = source && await workflowChoice(source, scope);
        const active = live?.key === snapshot.key
          ? live
          : { key: snapshot.key, assistant: snapshot.label, unavailable: true };
        choices.push({ ...active, definitionId: profile.id, current: true });
      } else {
        choices.push(selected ? asChoice(selected, profile.id, true) : { ...asChoice(snapshot, profile.id), current: true, unavailable: true });
      }
      choices.push({ ...base, restoreBase: true });
    } else {
      choices.push({ ...base, current: true });
    }
    const offered = new Set(offers.map(offer => offer.identity));
    choices.push(...ordinary.filter(choice => choice.key !== base.key && choice.key !== snapshot?.key && !offered.has(choice.key)));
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
    const base = await workflowChoice(profile, scope);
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
    let snapshot: WikiScriptOffering | undefined;
    if (!restore) {
      const seen = new Set([initial.base.key]);
      let offer: WikiScriptOffering | undefined;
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
      if (current && !('profileId' in current) && current.identity === offer.identity) {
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

  private async verifiedSnapshot(bound: Binding, forPreferences = false): Promise<WikiScriptOffering | undefined> {
    const manager = this.database.manager;
    const { conversationId, definitionId, snapshot, moduleName } = bound;
    if ('profileId' in snapshot) return;
    if (bound.peerId !== await this.host.localPeerId()) return;
    if (snapshot.protocol !== wikiWorkflowProtocol || wikiDigest(snapshot.source) !== snapshot.info.digest) throw stale();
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
    if ('profileId' in bound.snapshot) {
      const manager = this.database.manager;
      if (bound.peerId !== await this.host.localPeerId() || !await this.applicable(manager, bound)) return base;
      const scope = await readWorkflowScope(manager, conversationId, this.host.workspaces);
      const source = await manager.findOneBy(AgentDefinitionEntity, { id: bound.snapshot.profileId });
      if (!source || (await workflowChoice(source, scope))?.key !== bound.snapshot.key) {
        throw new Error('The workflow has changed; select it again');
      }
      assertProfileReference(source.workflow);
      const workflow = source.workflow?.kind === 'source'
        ? { ...source.workflow, name: `${inlineWorkflowModulePrefix}${source.id}` }
        : source.workflow;
      return { ...base, workflow };
    }
    const snapshot = await this.verifiedSnapshot(bound);
    if (!snapshot) return base;
    return this.overlay(base, bound.moduleName, snapshot);
  }

  private overlay(base: AgentDefinition, moduleName: string, snapshot: WikiScriptOffering): AgentDefinition {
    return {
      ...base,
      workflow: { kind: 'source', name: moduleName, source: snapshot.source },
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
        if (!live || !await workflowChoice(profile, live.info)) continue;
        const { workspaceName, plugin, title } = live.info;
        const wikiName = [...new Set([live.label, workspaceName, plugin ?? title])].join(' · ');
        result.push({ definition: this.overlay(project(profile), moduleName, live), wikiName });
      } catch {
        // A removed, changed or offline Wiki must not prevent configuring other workflows.
      }
    }
    return result;
  }

  /** Wiki consent is never a global digest approval for an unrelated imported definition. */
  public async admit(reference: AgentDefinition['workflow'], forPreferences = false): Promise<boolean | undefined> {
    if (reference?.kind !== 'source' || !reference.name?.startsWith(wikiWorkflowModulePrefix)) return;
    const manager = this.database.manager;
    const row = await manager.findOneBy(Binding, { moduleName: reference.name });
    if (!row) return false;
    return (await this.verifiedSnapshot(row, forPreferences))?.source === reference.source;
  }
}
