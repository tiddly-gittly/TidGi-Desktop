import { parseWikiProviderDefinition, wikiProviderEndpoint } from '@memeloop/tiddlywiki';
import type { WikiModelProvider, WikiModelProviderBindingResult } from '@services/externalAPI/interface';
import type { LocalAuthStore } from '@services/libs/authFileStore';
import { extensionPages } from '@services/wiki/extensionDeclarations';
import type { IWikiService } from '@services/wiki/interface';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import { assertAgentModelConfig, type PortableLlmRequest, type ProviderAccountConfig } from 'memeloop';
import type { IAgentInstanceService } from '../interface';
import { chooseWikiProviderAccount } from './providersConsent';
import { runWorkerCall } from './tools';

const prefix = 'wiki-local-';

export function isWikiModelProviderId(providerId: string): boolean {
  return providerId.startsWith(prefix) && /^[a-f0-9]{64}$/.test(providerId.slice(prefix.length));
}

type Worker = NonNullable<ReturnType<IWikiService['getWorker']>>;
type Pin = NonNullable<Awaited<ReturnType<Worker['wikiProviderPin']>>>;
type Definition = NonNullable<ReturnType<typeof parseWikiProviderDefinition>> & { pin?: Pin };

interface DirectoryOptions {
  localPeerId: () => Promise<string>;
  instances: Pick<IAgentInstanceService, 'getConversationWorkspace' | 'getConversationMeta'>;
  workspaces: Pick<IWorkspaceService, 'get'>;
  wiki: Pick<IWikiService, 'getWorker' | 'wikiOperationInServer'>;
  auth: Pick<LocalAuthStore, 'get' | 'set' | 'delete'>;
  localAccounts: () => readonly ProviderAccountConfig[];
}

const bindingKey = (workspaceId: string, providerId: string) => `wiki-model-binding/${encodeURIComponent(workspaceId)}/${providerId}`;

/** Ephemeral owner-side directory. Re-read the Wiki and local grants for each inference. */
export class WikiModelProviderDirectory {
  constructor(private readonly options: DirectoryOptions) {}

  private async discover(conversationId: string, signal?: AbortSignal) {
    if (typeof conversationId !== 'string' || !conversationId.trim()) return;
    signal?.throwIfAborted();
    const { instances, workspaces, wiki } = this.options;
    const workspaceId = await instances.getConversationWorkspace(conversationId);
    if (!workspaceId) return;
    const workspace = await workspaces.get(workspaceId);
    if (!workspace || workspace.id !== workspaceId || !isWikiWorkspace(workspace) || workspace.isSubWiki || workspace.hibernated || !wiki.getWorker(workspaceId)) return;
    const definitions = new Map<string, Definition>();
    for await (const tiddlers of extensionPages(wiki, workspaceId, 'Provider', { signal })) {
      if (await instances.getConversationWorkspace(conversationId) !== workspaceId || !wiki.getWorker(workspaceId)) return;
      for (const tiddler of tiddlers) {
        if (typeof tiddler.text !== 'string') continue;
        const definition: Definition | undefined = parseWikiProviderDefinition(workspaceId, tiddler.text);
        if (!definition) continue;
        if (Object.hasOwn(tiddler, 'ai-entry')) {
          const worker = wiki.getWorker(workspaceId);
          if (!worker || !tiddler.title) continue;
          const pin = await worker.wikiProviderPin(tiddler.title, tiddler.text);
          signal?.throwIfAborted();
          if (!pin || pin.moduleTitle !== tiddler['ai-entry'] || pin.title !== tiddler.title || !isWikiModelProviderId(pin.providerId)) continue;
          definition.pin = pin;
          definition.account = {
            ...definition.account,
            providerId: pin.providerId,
            catalogProvider: { ...definition.account.catalogProvider!, id: pin.providerId },
          };
        }
        definitions.set(definition.account.providerId, definition);
      }
    }
    if (!definitions.size) return;
    const meta = await instances.getConversationMeta(conversationId, { signal });
    if (meta?.conversationId !== conversationId || (meta.lifecycle?.state ?? 'active') !== 'active') return;
    if (await instances.getConversationWorkspace(conversationId) !== workspaceId) return;
    signal?.throwIfAborted();
    return { workspaceId, workspaceName: workspace.name, definitions, meta };
  }

  private credential(account: ProviderAccountConfig, local: ProviderAccountConfig | undefined) {
    if (!local || isWikiModelProviderId(local.providerId) || local.enabled === false || local.providerType !== 'openai-compatible' || !local.baseUrl) return;
    if (wikiProviderEndpoint(local.baseUrl) !== account.baseUrl || !local.secretRef) return;
    const apiKey = this.options.auth.get(local.secretRef);
    return apiKey?.trim() || undefined;
  }

  private boundCredential(workspaceId: string, account: ProviderAccountConfig) {
    const id = this.options.auth.get(bindingKey(workspaceId, account.providerId));
    return this.credential(account, this.options.localAccounts().find(local => local.providerId === id));
  }

  async list(conversationId: string): Promise<WikiModelProvider[]> {
    const scope = await this.discover(conversationId);
    if (!scope) return [];
    return Array.from(scope.definitions.values(), ({ account, plugin, name }) => ({
      providerId: account.providerId,
      workspaceId: scope.workspaceId,
      plugin,
      name,
      models: account.models,
      authorized: !!this.boundCredential(scope.workspaceId, account),
    }));
  }

  async requestBinding(conversationId: string, providerId: string): Promise<WikiModelProviderBindingResult> {
    const scope = await this.discover(conversationId);
    const definition = scope?.definitions.get(providerId);
    if (!scope || !definition) return 'unavailable';
    const { account, plugin, name } = definition;
    const key = bindingKey(scope.workspaceId, providerId);
    const current = this.options.auth.get(key);
    const accounts = this.options.localAccounts().filter(local => this.credential(account, local)).map(local => local.providerId);
    const choice = await chooseWikiProviderAccount({
      workspaceId: scope.workspaceId,
      workspaceName: scope.workspaceName,
      plugin,
      name,
      module: definition.pin,
      endpoint: account.baseUrl!,
      models: account.models,
      accounts,
      current,
    });
    if (choice === undefined) return accounts.length || current ? 'cancelled' : 'unavailable';
    // Consent is for this workspace and route snapshot, not whichever Wiki is active after the dialog closes.
    if (await this.options.instances.getConversationWorkspace(conversationId) !== scope.workspaceId || this.options.auth.get(key) !== current) {
      return 'unavailable';
    }
    if (choice === null) {
      if (!current) return 'unavailable';
      this.options.auth.delete(key);
      return 'revoked';
    }
    if (!accounts.includes(choice)) return 'unavailable';
    // Re-discover the definition and recheck the account endpoint, status and credential before granting.
    const fresh = await this.discover(conversationId);
    const reviewed = fresh?.definitions.get(providerId);
    if (
      !reviewed || fresh?.workspaceId !== scope.workspaceId || reviewed.pin?.bootId !== definition.pin?.bootId ||
      reviewed.name !== name || this.options.auth.get(key) !== current ||
      !this.credential(reviewed.account, this.options.localAccounts().find(item => item.providerId === choice))
    ) return 'unavailable';
    this.options.auth.set(key, choice);
    return 'authorized';
  }

  async bind(conversationId: string, providerId: string, localProviderId: string | null): Promise<void> {
    if (!isWikiModelProviderId(providerId)) throw new Error('wiki_provider_not_found');
    if (localProviderId === null) {
      // Revocation must also work for a stopped Wiki or a removed/replaced definition.
      const workspaceId = await this.options.instances.getConversationWorkspace(conversationId);
      if (!workspaceId) throw new Error('wiki_provider_not_found');
      this.options.auth.delete(bindingKey(workspaceId, providerId));
      return;
    }
    const scope = await this.discover(conversationId);
    const definition = scope?.definitions.get(providerId);
    if (!scope || !definition) throw new Error('wiki_provider_not_found');
    const local = this.options.localAccounts().find(account => account.providerId === localProviderId);
    if (definition.pin || !this.credential(definition.account, local)) throw new Error('wiki_provider_binding_denied');
    this.options.auth.set(bindingKey(scope.workspaceId, providerId), localProviderId);
  }

  private async lookup(request: PortableLlmRequest, signal: AbortSignal, executorPeerId?: string) {
    signal.throwIfAborted();
    if (!request.conversationId || request.providerOptions !== undefined) return;
    const owner = await this.options.localPeerId();
    const scope = await this.discover(request.conversationId, signal);
    const definition = scope?.definitions.get(request.providerId);
    if (!scope || !definition) return;
    const selection = scope.meta.instanceDelta?.modelConfig;
    if (!selection) return;
    assertAgentModelConfig(selection);
    if (
      selection.providerId !== request.providerId || selection.modelId !== request.logicalModelId ||
      !owner || selection.ownerPeerId !== owner ||
      (executorPeerId === undefined ? scope.meta.executionPeerId !== owner : !executorPeerId || executorPeerId === owner || scope.meta.executionPeerId !== executorPeerId)
    ) return;
    const key = this.boundCredential(scope.workspaceId, definition.account);
    const route = definition.account.models.find(model => model.modelId === request.logicalModelId);
    if (!key || !route || route.wireModelId !== request.wireModelId || route.apiMode !== request.apiMode) return;
    const model = definition.account.catalogProvider?.models.find(item => item.id === route.modelId);
    const effort = request.reasoningEffort ?? route.requestDefaults?.reasoningEffort;
    if (effort !== undefined && (!model?.reasoning || (model.reasoningEfforts && !model.reasoningEfforts.includes(effort)))) return;
    const binding = this.options.auth.get(bindingKey(scope.workspaceId, request.providerId));
    return { definition, binding, key, owner, workspaceId: scope.workspaceId };
  }

  /** Keep the credential in the owner process. Only messages or a text delta enter the worker. */
  async resolve(request: PortableLlmRequest, signal: AbortSignal, executorPeerId?: string, verifyPeer?: (signal: AbortSignal) => Promise<void>) {
    if (executorPeerId !== undefined && !verifyPeer) return;
    const lookup = async () => {
      signal.throwIfAborted();
      await verifyPeer?.(signal);
      const current = await this.lookup(request, signal, executorPeerId);
      signal.throwIfAborted();
      return current;
    };
    const grant = await lookup();
    if (!grant) return;
    const { definition: { account, pin }, workspaceId } = grant;
    const worker = pin && this.options.wiki.getWorker(workspaceId);
    if (pin && !worker) return;
    const verify = async () => {
      const current = await lookup();
      if (
        !current || current.owner !== grant.owner || current.workspaceId !== workspaceId ||
        current.binding !== grant.binding || current.key !== grant.key || current.definition.pin?.bootId !== pin?.bootId ||
        (worker && worker !== this.options.wiki.getWorker(workspaceId))
      ) throw new Error('wiki_provider_changed');
    };
    const transform = pin && worker
      ? async (input: unknown) => {
        signal.throwIfAborted();
        const result = await runWorkerCall(worker, signal, id => worker.transformWikiProvider(id, pin, input));
        await verify();
        return result;
      }
      : undefined;
    return { account, apiKey: grant.key, transform, verify };
  }
}
