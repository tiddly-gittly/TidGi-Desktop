import type { WikiModelProvider, WikiModelProviderBindingResult } from '@services/externalAPI/interface';
import type { LocalAuthStore } from '@services/libs/authFileStore';
import { extensionPages } from '@services/wiki/extensionDeclarations';
import type { IWikiService } from '@services/wiki/interface';
import { isWikiWorkspace, type IWorkspaceService } from '@services/workspaces/interface';
import { assertAgentModelConfig, normalizeProviderAccountConfig, type PortableLlmRequest, type ProviderAccountConfig } from 'memeloop';
import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import type { IAgentInstanceService } from '../interface';
import { chooseWikiProviderAccount } from './providersConsent';

const prefix = 'wiki-local-';
const text = z.string().trim().min(1).max(256);
// No arbitrary headers, credentials, provider options or executable code from the Wiki.
const declaration = z.strictObject({
  plugin: text,
  id: text,
  name: text,
  baseUrl: z.string().max(2048),
  models: z.array(z.strictObject({
    modelId: text,
    wireModelId: text,
    apiMode: z.enum(['chat-completions', 'responses']),
  })).min(1).max(128),
});

export function isWikiModelProviderId(providerId: string): boolean {
  return providerId.startsWith(prefix) && /^[a-f0-9]{64}$/.test(providerId.slice(prefix.length));
}

function endpoint(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash) return;
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) return;
    return url.href.replace(/\/+$/, '');
  } catch {
    return;
  }
}

interface Definition {
  plugin: string;
  name: string;
  account: ProviderAccountConfig;
}

function parseDefinition(workspaceId: string, source: string): Definition | undefined {
  if (source.length > 65_536) return;
  try {
    const { plugin, id, name, baseUrl, models } = declaration.parse(JSON.parse(source));
    const url = endpoint(baseUrl);
    if (!url) return;
    // Bind approval to the exact routes and endpoint, but not to a translated display name.
    const digest = createHash('sha256').update(JSON.stringify([workspaceId, plugin, id, url, models])).digest('hex');
    const account = normalizeProviderAccountConfig({ providerId: prefix + digest, providerType: 'openai-compatible', baseUrl: url, models });
    return { plugin, name, account };
  } catch {
    // A malformed or secret-bearing declaration must not leak through error logs or break other providers.
    return;
  }
}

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
        const definition = parseDefinition(workspaceId, tiddler.text);
        if (definition) definitions.set(definition.account.providerId, definition);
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
    if (endpoint(local.baseUrl) !== account.baseUrl || !local.secretRef) return;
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
    await this.bind(conversationId, providerId, choice);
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
    if (!this.credential(definition.account, local)) throw new Error('wiki_provider_binding_denied');
    this.options.auth.set(bindingKey(scope.workspaceId, providerId), localProviderId);
  }

  async resolve(request: PortableLlmRequest, signal: AbortSignal, executorPeerId?: string): Promise<[ProviderAccountConfig, string] | undefined> {
    if (!request.conversationId) return;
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
      (executorPeerId !== undefined && (executorPeerId === owner || scope.meta.executionPeerId !== executorPeerId))
    ) return;
    const key = this.boundCredential(scope.workspaceId, definition.account);
    if (key) return [definition.account, key];
  }
}
