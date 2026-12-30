import { WikiChannel } from '@/constants/channels';
import { container } from '@services/container';
import { ExternalAPIService } from '@services/externalAPI';
import { ExternalAPIServiceIPCDescriptor } from '@services/externalAPI/interface';
import { desktopLlmProviderFactoryPort } from '@services/externalAPI/providerFactory';
import * as auth from '@services/libs/authFileStore';
import serviceIdentifier from '@services/serviceIdentifier';
import { type PortableLlmRequest, type PortableLlmStreamPart, prepareModelRequest, type ProviderAccountConfig, ProviderRegistry, resolveExecutionModelRoute } from 'memeloop';
import { createDeviceModelStreamHandler, type MemeLoopDuplexStream, resolvePeerModelRoute } from 'memeloop/device-network';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemeLoopDesktopRuntime } from '../runtime/runtime';
import { registerWikiModelProviders } from './providers';
import { wikiProviderDialog } from './providersConsent';
import { createWikiConversationModelHost } from './providersHost';

const route = { modelId: 'fast', wireModelId: 'vendor/fast', apiMode: 'chat-completions' as const };
const declaration = { plugin: '$:/plugins/demo/models', id: 'chat', name: 'Demo', baseUrl: 'https://example.test/v1', models: [route] };
const tagged = (body: unknown) => ({ tags: ['$:/tags/AI/Provider'], text: JSON.stringify(body) });

function setup() {
  const secrets = new Map([['ai-provider/local', 'owner-token']]);
  vi.spyOn(auth, 'getLocalAuthStore').mockReturnValue(secrets as unknown as auth.LocalAuthStore);
  const state = {
    workspaceId: 'wiki-a' as string | null | undefined,
    executionPeerId: 'owner',
    online: true,
    tiddlers: [tagged(declaration)],
    selection: { providerId: '', modelId: 'fast', ownerPeerId: 'owner' },
  };
  const instances = {
    getConversationWorkspace: vi.fn(() => Promise.resolve(state.workspaceId)),
    getConversationMeta: vi.fn(() =>
      Promise.resolve({
        conversationId: 'chat',
        originNodeId: 'different-creator',
        executionPeerId: state.executionPeerId,
        definitionId: 'assistant',
        instanceDelta: { modelConfig: state.selection },
      })
    ),
  };
  const worker = {
    wikiProviderPin: vi.fn(),
    transformWikiProvider: vi.fn(),
    cancelWikiTool: vi.fn(async () => {}),
  };
  const wikiOperationInServer = vi.fn(() => Promise.resolve(state.tiddlers.map((item, index) => ({ title: `provider-${index}`, ...item }))));
  vi.spyOn(container, 'get').mockImplementation(id => {
    if (id === serviceIdentifier.AgentInstance) return instances;
    if (id === serviceIdentifier.DeviceNetwork) return { getLocalIdentity: () => Promise.resolve({ peerId: 'owner' }) };
    if (id === serviceIdentifier.Wiki) return { getWorker: () => state.online ? worker : undefined, wikiOperationInServer };
    if (id === serviceIdentifier.Workspace) return { get: (workspaceId: string) => Promise.resolve({ id: workspaceId, wikiFolderLocation: 'wiki' }) };
    throw new Error('Unexpected dependency');
  });
  const local: ProviderAccountConfig = {
    providerId: 'local',
    baseUrl: `${declaration.baseUrl}/`,
    providerType: 'openai-compatible',
    secretRef: 'ai-provider/local',
    models: [],
  };
  const service = new ExternalAPIService();
  const accounts = [local];
  Object.assign(service, { databaseService: { getSetting: () => ({ accounts, modelAssignments: {} }) } });
  const factory = vi.spyOn(desktopLlmProviderFactoryPort, 'createFromAccountRoute').mockResolvedValue({
    name: 'test',
    chat: async function*() {
      yield { type: 'finish', finishReason: 'stop' };
    },
  });
  const authorize = async (review = false) => {
    const [provider] = await service.listWikiModelProviders('chat');
    state.selection.providerId = provider.providerId;
    if (review) await expect(service.requestWikiModelProviderBinding('chat', provider.providerId)).resolves.toBe('authorized');
    else await service.setWikiModelProviderBinding('chat', provider.providerId, 'local');
    const registry = new ProviderRegistry();
    await registerWikiModelProviders(registry, service, 'chat');
    const request: PortableLlmRequest = {
      providerId: provider.providerId,
      conversationId: 'chat',
      logicalModelId: route.modelId,
      wireModelId: route.wireModelId,
      apiMode: route.apiMode,
      messages: [{ role: 'user', content: 'hello' }],
    };
    const adapter = registry.resolve(provider.providerId, route.modelId).provider;
    const chat = async (override: Partial<PortableLlmRequest> = {}) => {
      const parts: PortableLlmStreamPart[] = [];
      const stream = await adapter.chat({ ...request, ...override });
      if (typeof stream !== 'object' || !(Symbol.asyncIterator in stream)) throw new Error('Expected a portable stream');
      for await (const part of stream) parts.push(part);
      return parts;
    };
    return { chat, request, registry };
  };
  return { worker, state, instances, wikiOperationInServer, service, secrets, factory, authorize, accounts };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Wiki-local model providers', () => {
  it('preserves context and applies only supported reasoning defaults at the owner', async () => {
    const { state, authorize, factory } = setup();
    const model = { ...route, limit: { context: 32768 }, reasoning: true, reasoningEfforts: ['high'], requestDefaults: { reasoningEffort: 'high' } };
    state.tiddlers = [tagged({ ...declaration, models: [model] })];
    const transport = vi.fn(async function*(_request: PortableLlmRequest) {
      yield { type: 'finish' as const, finishReason: 'stop' as const };
    });
    factory.mockResolvedValue({ name: 'test', chat: transport });
    const { registry, request, chat } = await authorize();
    expect(registry.resolve(request.providerId, 'fast')).toMatchObject({ limit: model.limit, requestDefaults: model.requestDefaults });
    await chat();
    expect(transport).toHaveBeenCalledWith(expect.objectContaining({ reasoningEffort: 'high' }));
    await expect(chat({ reasoningEffort: 'low' })).rejects.toThrow();
    await expect(chat({ providerOptions: { openai: { reasoningEffort: 'low' } } })).rejects.toThrow();
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it('requires a separate native grant for a pinned module and stops if its revision changes during a transform', async () => {
    const { state, authorize, factory, worker, service } = setup();
    await authorize();
    const pin = { title: 'provider-0', moduleTitle: declaration.plugin + '/transform', revision: 'v1', bootId: 'boot', providerId: 'wiki-local-' + '1'.repeat(64) };
    Object.assign(state.tiddlers[0], { 'ai-entry': pin.moduleTitle });
    expect(await service.listWikiModelProviders('chat')).toEqual([]);
    worker.wikiProviderPin.mockResolvedValue(pin);
    expect(await service.listWikiModelProviders('chat')).toMatchObject([{ authorized: false }]);
    await expect(service.setWikiModelProviderBinding('chat', pin.providerId, 'local')).rejects.toThrow();
    const show = vi.spyOn(wikiProviderDialog, 'show').mockResolvedValue({ response: 1, checkboxChecked: false });
    const { chat } = await authorize(true);
    expect(JSON.stringify(show.mock.calls)).toContain(pin.moduleTitle);
    const transport = vi.fn(async function*(_request: PortableLlmRequest) {
      yield { type: 'text-delta' as const, id: '1', text: 'before' };
    });
    factory.mockResolvedValue({ name: 'test', chat: transport });
    const messages = [{ role: 'user', content: 'changed' }];
    worker.transformWikiProvider.mockResolvedValueOnce(messages).mockResolvedValueOnce('after');
    expect(await chat()).toEqual([{ type: 'text-delta', id: '1', text: 'after' }]);
    expect(transport).toHaveBeenCalledWith(expect.objectContaining({ messages }));
    expect(worker.transformWikiProvider.mock.calls.map((args): unknown => args[2])).toEqual([
      { phase: 'request', modelId: 'fast', messages: [{ role: 'user', content: 'hello' }] },
      { phase: 'response', modelId: 'fast', text: 'before' },
    ]);
    expect(JSON.stringify(worker.transformWikiProvider.mock.calls)).not.toMatch(/owner-token|ai-provider|secretRef|apiKey/);
    worker.transformWikiProvider.mockImplementationOnce(async () => {
      worker.wikiProviderPin.mockResolvedValue({ ...pin, revision: 'v2', providerId: 'wiki-local-' + '2'.repeat(64) });
      return messages;
    });
    await expect(chat()).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await service.listWikiModelProviders('chat')).toMatchObject([{ authorized: false }]);
  });

  it('reads every sorted page including a late provider and stops on a workspace change', async () => {
    const { service, wikiOperationInServer, state } = setup();
    const records = Array.from({ length: 129 }, (_, index) => ({
      title: `provider-${index}`,
      ...tagged({ ...declaration, id: `provider-${index}`, name: `Provider ${index}` }),
    }));
    const pages = () =>
      wikiOperationInServer.mockResolvedValueOnce(records.slice(0, 64))
        .mockResolvedValueOnce(records.slice(64, 128)).mockResolvedValueOnce(records.slice(128));
    pages();
    const result = await service.listWikiModelProviders('chat');
    expect(result).toHaveLength(129);
    expect(result.at(-1)?.name).toBe('Provider 128');
    for (const [index, suffix] of ['sort[title]limit[64]', 'rest[64]limit[64]', 'rest[128]limit[64]'].entries()) {
      expect(wikiOperationInServer).toHaveBeenNthCalledWith(index + 1, WikiChannel.getTiddlersAsJson, 'wiki-a', [expect.stringContaining(suffix)], undefined);
    }
    pages();
    await service.setWikiModelProviderBinding('chat', result[128].providerId, 'local');
    pages();
    expect((await service.listWikiModelProviders('chat'))[128].authorized).toBe(true);
    wikiOperationInServer.mockImplementationOnce(() => {
      state.workspaceId = 'wiki-b';
      return Promise.resolve(records.slice(0, 64));
    });
    expect(await service.listWikiModelProviders('chat')).toEqual([]);
    expect(wikiOperationInServer).toHaveBeenCalledTimes(10);
  });

  it('reviews all wire routes before allowing an account, with back, cancel and immediate revoke', async () => {
    const { service, state, secrets } = setup();
    const models = Array.from({ length: 11 }, (_, index) => ({ ...route, modelId: `model-${index}`, wireModelId: `wire-${index}` }));
    state.tiddlers = [tagged({ ...declaration, models })];
    const [{ providerId }] = await service.listWikiModelProviders('chat');
    const review = () => service.requestWikiModelProviderBinding('chat', providerId);
    const show = vi.spyOn(wikiProviderDialog, 'show');
    const click = (...responses: number[]) => {
      for (const response of responses) show.mockResolvedValueOnce({ response, checkboxChecked: false });
    };
    click(1, 0);
    expect(await review()).toBe('cancelled');
    expect(secrets.size).toBe(1);
    click(1, 1, 1, 2, 2);
    expect(await review()).toBe('authorized');
    const dialogs = show.mock.calls.map(([options]) => options);
    expect(dialogs.slice(0, -1).every(dialog => dialog.buttons?.every(button => !button.includes('local')))).toBe(true);
    const reviewed = dialogs.slice(4).map(dialog => dialog.detail).join('\n');
    for (const model of models) expect(reviewed).toContain(`${model.modelId} → ${model.wireModelId} (${model.apiMode})`);
    expect(dialogs[6].buttons?.at(-1)).toContain('local');
    click(1);
    expect(await review()).toBe('revoked');
    expect(show).toHaveBeenCalledTimes(8);
  });

  it('serves only the paired executor of a live owner-requested run, regardless of conversation creator', async () => {
    const { service, instances, state, authorize, factory } = setup();
    const { request } = await authorize();
    state.executionPeerId = 'executor';
    const agent = { id: 'chat', closed: false, agentDefId: 'assistant' };
    const run = {
      runId: 'run',
      requestId: 'request',
      turnId: 'turn',
      conversationId: 'chat',
      definitionId: 'assistant',
      requestPeerId: 'owner',
      payloadDigest: 'digest',
      state: 'running',
      acceptedAt: 1,
      updatedAt: 2,
    };
    const sendRpc = vi.fn(() => Promise.resolve({ status: run }));
    const peer = { peerId: 'executor', trusted: true, trustMode: 'local-pairing' };
    const device = { peerId: 'owner' };
    const host = createWikiConversationModelHost(
      { ...instances, getAgentMetadata: () => Promise.resolve(agent) } as unknown as Parameters<typeof createWikiConversationModelHost>[0],
      {
        getLocalIdentity: () => Promise.resolve({ peerId: 'owner' }),
        getLocalDevice: () => Promise.resolve(device),
        listDevices: () => Promise.resolve([peer]),
        authorizeAgentRpc: () => Promise.resolve(true),
        sendRpc,
      } as unknown as Parameters<typeof createWikiConversationModelHost>[1],
      service,
    );
    const input = {
      conversationId: 'chat',
      remotePeerId: 'executor',
      providerId: request.providerId,
      modelId: route.modelId,
      signal: new AbortController().signal,
    };
    await expect(host.resolve(input)).resolves.toMatchObject(route);
    expect(sendRpc).not.toHaveBeenCalled();
    const resolve = () => host.resolve({ ...input, runId: 'run' });
    const handler = createDeviceModelStreamHandler({ conversation: host, isSharedWith: () => false, listAccounts: vi.fn(), resolveLocal: vi.fn() });
    const frames: string[] = [];
    const openStream = async (): Promise<MemeLoopDuplexStream> => {
      const replies: Uint8Array[] = [];
      const close = async () => {};
      const abort = vi.fn();
      return {
        close,
        abort,
        source: (async function*() {
          yield* replies;
        })(),
        async sink(source) {
          const incoming = async function*() {
            for await (const chunk of source) {
              frames.push(new TextDecoder().decode(chunk));
              yield chunk;
            }
          };
          await handler({
            remotePeerId: 'executor',
            stream: {
              close,
              abort,
              source: incoming(),
              async sink(response) {
                for await (const chunk of response) {
                  frames.push(new TextDecoder().decode(chunk));
                  replies.push(chunk);
                }
              },
            },
          });
        },
      };
    };
    const executor = { openStream, getLocalDevice: async () => peer } as unknown as Parameters<typeof resolvePeerModelRoute>[0];
    const selected = await resolvePeerModelRoute(executor, state.selection, 'chat');
    if (!selected?.bindRun) throw new Error('Expected a scoped route');
    const scope = { runId: 'run', requestPeerId: 'owner', conversationId: 'chat' };
    expect(() => selected.bindRun?.({ ...scope, requestPeerId: 'other' })).toThrow();
    expect(() => selected.bindRun?.({ ...scope, conversationId: 'other' })).toThrow();
    const transport = selected.bindRun(scope);
    expect(sendRpc).not.toHaveBeenCalled();
    const selectedLocal = await resolve();
    expect(sendRpc).toHaveBeenCalledWith('executor', 'memeloop.agent.getRunStatus', { runId: 'run' }, { signal: input.signal });
    const infer = async (provider = selectedLocal.provider) => {
      const stream = await provider.chat(request);
      if (typeof stream !== 'object' || !(Symbol.asyncIterator in stream)) throw new Error('Expected a portable stream');
      for await (const part of stream) expect(part.type).toBe('finish');
    };
    await infer(transport);
    expect(sendRpc.mock.calls.length).toBeGreaterThan(2);
    expect(frames.join('')).toContain('chat-conversation');
    expect(frames.join('')).not.toMatch(/owner-token|ai-provider\/local|example\.test|secretRef|baseUrl|apiKey/);
    expect(factory).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'owner-token' }));
    for (
      const changed of [
        { requestPeerId: 'different-creator' },
        { conversationId: 'other' },
        { definitionId: 'other' },
        { runId: 'other' },
        { state: 'queued' },
        { state: 'completed' },
        { cancelRequestedAt: 2 },
      ]
    ) {
      sendRpc.mockResolvedValueOnce({ status: { ...run, ...changed } });
      await expect(resolve()).rejects.toThrow();
    }
    peer.trusted = false;
    await expect(resolve()).rejects.toThrow('wiki_provider_peer_denied');
    peer.trusted = true;
    device.peerId = 'different-creator';
    await expect(resolve()).rejects.toThrow('wiki_provider_peer_denied');
    device.peerId = 'owner';
    agent.closed = true;
    await expect(resolve()).rejects.toThrow('wiki_provider_conversation_denied');
    agent.closed = false;
    state.executionPeerId = 'other';
    await expect(resolve()).rejects.toThrow('wiki_provider_conversation_denied');
    await expect(infer()).rejects.toThrow();
    state.executionPeerId = 'executor';
    state.selection.ownerPeerId = 'different-creator';
    await expect(resolve()).rejects.toThrow('wiki_provider_selection_changed');
    state.selection.ownerPeerId = 'owner';
    state.selection.modelId = 'other';
    await expect(resolve()).rejects.toThrow('wiki_provider_selection_changed');
    state.selection.modelId = 'fast';
    await service.setWikiModelProviderBinding('chat', request.providerId, null);
    await expect(resolve()).rejects.toThrow();
    await expect(infer()).rejects.toThrow();
    expect(factory).toHaveBeenCalledOnce();
  });

  it('reads only the bound Wiki including shadows and strips all private data from the scoped listing', async () => {
    const { service, state, wikiOperationInServer } = setup();
    for (const missing of [null, undefined]) {
      state.workspaceId = missing;
      expect(await service.listWikiModelProviders('chat')).toEqual([]);
    }
    state.workspaceId = 'wiki-a';
    state.online = false;
    expect(await service.listWikiModelProviders('chat')).toEqual([]);
    expect(wikiOperationInServer).not.toHaveBeenCalled();
    state.online = true;
    state.tiddlers.push(
      { tags: [], text: JSON.stringify({ ...declaration, id: 'untagged' }) },
      tagged({ ...declaration, id: 'unsafe', apiKey: 'unsafe' }),
      tagged({ ...declaration, id: 'headers', models: [{ ...route, requestDefaults: { providerOptions: {} } }] }),
      tagged({ ...declaration, id: 'token', baseUrl: 'https://example.test/v1?token=unsafe' }),
      tagged({ ...declaration, id: 'broken', models: [route, route] }),
    );
    const providers = await service.listWikiModelProviders('chat');
    expect(wikiOperationInServer).toHaveBeenCalledWith(
      WikiChannel.getTiddlersAsJson,
      'wiki-a',
      [expect.stringContaining('all[tiddlers+shadows]tag[$:/tags/AI/Provider]!is[draft]')],
      undefined,
    );
    expect(providers).toEqual([{
      providerId: expect.any(String),
      workspaceId: 'wiki-a',
      plugin: declaration.plugin,
      name: 'Demo',
      models: [route],
      authorized: false,
    }]);
    expect(ExternalAPIServiceIPCDescriptor.properties).toHaveProperty('listWikiModelProviders');
    expect(ExternalAPIServiceIPCDescriptor.properties).toHaveProperty('requestWikiModelProviderBinding');
    expect(ExternalAPIServiceIPCDescriptor.properties).not.toHaveProperty('setWikiModelProviderBinding');
    const registry = new ProviderRegistry();
    await registerWikiModelProviders(registry, service, 'chat');
    expect(registry.list()).toEqual([]);
  });

  it('reviews matching accounts in the native dialog and requests the explicit route through the local runtime', async () => {
    const { service, state, accounts, secrets, factory } = setup();
    accounts.push(
      { ...accounts[0], providerId: 'wrong', baseUrl: 'https://different.test/v1' },
      { ...accounts[0], providerId: 'disabled', enabled: false },
      { ...accounts[0], providerId: 'second', secretRef: 'ai-provider/second' },
    );
    secrets.set('ai-provider/second', 'second-token');
    const show = vi.spyOn(wikiProviderDialog, 'show').mockResolvedValueOnce({ response: 2, checkboxChecked: false });
    const [{ providerId }] = await service.listWikiModelProviders('chat');
    const review = () => service.requestWikiModelProviderBinding('chat', providerId);
    expect(await Promise.all([review(), review()])).toEqual(['authorized', 'authorized']);
    expect(show).toHaveBeenCalledTimes(1);
    const [dialog] = show.mock.calls[0];
    expect(dialog).toMatchObject({ cancelId: 0, defaultId: 0, detail: expect.stringContaining(declaration.baseUrl) });
    expect(dialog.buttons).toEqual([expect.any(String), expect.stringContaining('local'), expect.stringContaining('second')]);
    expect(JSON.stringify(dialog)).not.toMatch(/owner-token|second-token|ai-provider\//);
    expect(await service.listWikiModelProviders('chat')).toMatchObject([{ authorized: true }]);

    state.selection.providerId = providerId;
    const runtime = new MemeLoopDesktopRuntime(
      {
        externalAPIService: service,
        deviceNetworkService: {
          getLocalIdentity: () => Promise.resolve({ peerId: 'owner' }),
          getLocalDevice: () => Promise.resolve({ peerId: 'owner' }),
        },
      } as unknown as ConstructorParameters<typeof MemeLoopDesktopRuntime>[0],
    );
    try {
      const context = await runtime['createContext']('chat');
      const resolve = () => resolveExecutionModelRoute(context, { modelConfig: state.selection }, 'chat');
      const selected = await resolve();
      const { request } = prepareModelRequest({ route: selected, conversationId: 'chat', messages: [{ role: 'user', content: 'hello' }] });
      const stream = await selected.provider.chat(request);
      if (typeof stream !== 'object' || !(Symbol.asyncIterator in stream)) throw new Error('Expected a portable stream');
      const parts = [];
      for await (const part of stream) parts.push(part);
      expect(parts).toEqual([{ type: 'finish', finishReason: 'stop' }]);
      expect(factory).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'second-token', route }));

      show.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
      expect(await review()).toBe('revoked');
      expect(await service.listWikiModelProviders('chat')).toMatchObject([{ authorized: false }]);
      await expect(resolve()).rejects.toThrow();
      expect(factory).toHaveBeenCalledTimes(1);
    } finally {
      await runtime.dispose();
    }
  });

  it('does not authorize on cancel, stale workspace, unavailable credential or mismatched endpoint', async () => {
    const { service, state, secrets } = setup();
    const [{ providerId }] = await service.listWikiModelProviders('chat');
    const review = () => service.requestWikiModelProviderBinding('chat', providerId);
    const show = vi.spyOn(wikiProviderDialog, 'show').mockResolvedValue({ response: 0, checkboxChecked: false });
    expect(await review()).toBe('cancelled');
    show.mockImplementationOnce(() => {
      state.workspaceId = 'wiki-b';
      return Promise.resolve({ response: 1, checkboxChecked: false });
    });
    expect(await review()).toBe('unavailable');
    state.workspaceId = 'wiki-a';
    show.mockImplementationOnce(() => {
      secrets.delete('ai-provider/local');
      return Promise.resolve({ response: 1, checkboxChecked: false });
    });
    expect(await review()).toBe('unavailable');
    expect(await review()).toBe('unavailable');
    expect(show.mock.calls.at(-1)?.[0].buttons).toHaveLength(1);
    expect(secrets.size).toBe(0);
  });

  it('uses the approved endpoint and owner token only in the native provider factory', async () => {
    const { service, authorize, factory, state } = setup();
    const { chat, request } = await authorize();
    expect(await chat()).toEqual([{ type: 'finish', finishReason: 'stop' }]);
    expect(factory).toHaveBeenCalledWith({
      account: {
        providerId: request.providerId,
        providerType: 'openai-compatible',
        baseUrl: declaration.baseUrl,
        models: [route],
        catalogProvider: expect.objectContaining({ id: request.providerId }),
      },
      route,
      apiKey: 'owner-token',
    });
    expect((await service.getProviderAccounts()).map(account => account.providerId)).toEqual(['local']);
    expect(await service.getProviderApiKey(request.providerId)).toBe('');
    expect(JSON.stringify(await service.listWikiModelProviders('chat'))).not.toContain('owner-token');
    await expect(service.generatePortableLlm(request, { omitLogs: true }).next()).rejects.toThrow('wiki_provider_conversation_required');
    state.tiddlers = [];
    await service.setWikiModelProviderBinding('chat', request.providerId, null);
    state.tiddlers = [tagged(declaration)];
    await expect(chat()).rejects.toThrow();
    expect(factory).toHaveBeenCalledTimes(1);
  });

  it.each(['https://other.test/v1', 'https://example.test/another', 'https://example.test:8080/v1'])('rejects an endpoint mismatch: %s', async baseUrl => {
    const { service, state } = setup();
    state.tiddlers = [tagged({ ...declaration, baseUrl })];
    const [provider] = await service.listWikiModelProviders('chat');
    await expect(service.setWikiModelProviderBinding('chat', provider.providerId, 'local')).rejects.toThrow('wiki_provider_binding_denied');
  });

  it('isolates identical provider IDs across plugins and rejects generic account registration', async () => {
    const { service, authorize, state } = setup();
    const { request } = await authorize();
    state.tiddlers.push(tagged({ ...declaration, plugin: '$:/plugins/other/models' }));
    const providers = await service.listWikiModelProviders('chat');
    expect(providers.map(provider => provider.authorized)).toEqual([true, false]);
    expect(providers[1].providerId).not.toBe(request.providerId);
    await expect(service.setProviderAccount({
      providerId: request.providerId,
      providerType: 'openai-compatible',
      baseUrl: declaration.baseUrl,
      models: [route],
    })).rejects.toThrow('wiki_provider_reserved_id');
  });

  it('stops before transport on cancellation or an unavailable Wiki', async () => {
    const { authorize, factory, service, wikiOperationInServer } = setup();
    const { chat } = await authorize();
    const controller = new AbortController();
    controller.abort(new Error('stopped'));
    await expect(chat({ signal: controller.signal })).rejects.toThrow('stopped');
    wikiOperationInServer.mockRejectedValue(new Error('wiki_offline'));
    expect(await service.listWikiModelProviders('chat')).toEqual([]);
    await expect(chat()).rejects.toThrow();
    expect(factory).not.toHaveBeenCalled();
  });

  it('revalidates the conversation, selected route, workspace, owner and credential for each request', async () => {
    const { authorize, state, factory, service, secrets, instances } = setup();
    const { chat, request } = await authorize();
    await expect(chat({ conversationId: 'other' })).rejects.toThrow();
    await expect(chat({ wireModelId: 'altered' })).rejects.toThrow();
    await expect(chat({ apiMode: 'responses' })).rejects.toThrow();
    state.selection.ownerPeerId = 'other';
    await expect(chat()).rejects.toThrow();
    state.selection.ownerPeerId = 'owner';
    state.selection.modelId = 'different';
    await expect(chat()).rejects.toThrow();
    state.selection.modelId = 'fast';
    instances.getConversationWorkspace.mockResolvedValueOnce('wiki-a').mockResolvedValueOnce('wiki-b');
    await expect(chat()).rejects.toThrow();
    state.workspaceId = 'wiki-b';
    const [other] = await service.listWikiModelProviders('chat');
    expect(other.providerId).not.toBe(request.providerId);
    expect(other.authorized).toBe(false);
    await expect(chat()).rejects.toThrow();
    state.workspaceId = 'wiki-a';
    state.tiddlers = [tagged({ ...declaration, models: [{ ...route, wireModelId: 'changed' }] })];
    await expect(chat()).rejects.toThrow();
    state.tiddlers = [tagged(declaration)];
    secrets.delete('ai-provider/local');
    await expect(chat()).rejects.toThrow();
    expect(factory).not.toHaveBeenCalled();
  });
});
