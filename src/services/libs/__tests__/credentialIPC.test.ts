import { AuthenticationServiceIPCDescriptor } from '@services/auth/interface';
import { DeviceNetworkServiceIPCDescriptor } from '@services/deviceNetwork/interface';
import { ExternalAPIServiceIPCDescriptor } from '@services/externalAPI/interface';
import { PreferenceServiceIPCDescriptor } from '@services/preferences/interface';
import { WindowNames } from '@services/windows/WindowProperties';
import type { IpcMain, IpcMainEvent } from 'electron';
import { type Request, RequestType, ResponseType } from 'electron-ipc-cat/common';
import { attachPeer, registerProxy } from 'electron-ipc-cat/server';
import { EventEmitter } from 'node:events';
import { BehaviorSubject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCredentialIPC } from '../credentialIPC';
import { type ProtectedDescriptor, rendererDescriptor } from '../rendererServicePolicy';

const entry = 'file:///app/renderer/index.html';
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0)) dispose();
});

function fixture(descriptor: ProtectedDescriptor = ExternalAPIServiceIPCDescriptor) {
  const accounts = [{
    providerId: 'demo',
    providerType: 'openai-compatible',
    baseUrl: 'https://private.test',
    secretRef: 'private-ref',
    catalogProvider: { id: 'vendor', name: 'Vendor', models: [], api: 'https://private.test', env: ['private-env'], parameterDefaults: { temperature: true } },
    models: [{ modelId: 'fast', wireModelId: 'v1', apiMode: 'responses', requestDefaults: { providerOptions: { vendor: { token: 'private-token' } } } }],
  }];
  const service = {
    getProviderApiKey: vi.fn(async () => 'private-key'),
    setProviderApiKey: vi.fn(async () => undefined),
    getProviderAccount: vi.fn(async () => 'private-key'),
    setWikiModelProviderBinding: vi.fn(),
    getProviderAccounts: vi.fn(async () => accounts),
    getProviderCatalog: vi.fn(async () => ({ catalog: { providers: [] } })),
    generateEmbeddings: vi.fn(async () => ({ embeddings: [[1]] })),
    providerAccounts$: new BehaviorSubject(accounts),
    getAPILogs: vi.fn(async () => ['private-logs']),
    listWikiModelProviders: vi.fn(async () => []),
    requestWikiModelProviderBinding: vi.fn(async () => 'cancelled'),
    get: vi.fn(async (key: string) => key === 'userName' ? 'demo' : 'private-token'),
    set: vi.fn(),
    preference$: new BehaviorSubject({ language: 'en', mcpServerToken: 'private-token' }),
    setModelSharing: vi.fn(),
    listWikiGitCandidates: vi.fn(async () => []),
    listWikiGitSharing: vi.fn(async () => []),
    setWikiGitSharing: vi.fn(async () => undefined),
  };
  const contents = () => Object.assign(new EventEmitter(), { isDestroyed: () => false, mainFrame: { url: entry, detached: false, isDestroyed: () => false } });
  const settings = contents();
  const main = contents();
  const wiki = contents();
  const registry = { get: (name: WindowNames) => ({ webContents: name === WindowNames.preferences ? settings : name === WindowNames.main ? main : undefined }) };
  const { target, dispatch } = createCredentialIPC(service, descriptor, registry as unknown as Parameters<typeof createCredentialIPC>[2], entry);
  const transport = new EventEmitter();
  cleanup.push(registerProxy(target, descriptor, transport as IpcMain));
  function call(sender: typeof wiki, key: string, args: unknown[] = [], frame = sender.mainFrame, type = RequestType.Apply) {
    const reply = vi.fn();
    const event = { sender, senderFrame: frame, reply } as unknown as IpcMainEvent;
    dispatch(event, { type, propKey: key, args, subscriptionId: 'stream' }, 'reply', (...parts) => transport.emit(descriptor.channel, ...parts));
    return reply;
  }
  return { service, target, settings, main, wiki, call, dispatch, transport };
}

describe('credential IPC', () => {
  it('keeps Wiki Git grants and the local repository picker exclusive to the registered Preferences main frame', async () => {
    const descriptor = DeviceNetworkServiceIPCDescriptor;
    const { call, settings, main, wiki, service, target } = fixture(descriptor);
    const args = ['phone', 'wiki-1', true];
    const denied = expect.objectContaining({ type: ResponseType.Error });
    for (const key of ['listWikiGitCandidates', 'listWikiGitSharing', 'setWikiGitSharing'] as const) {
      expect(rendererDescriptor(descriptor, WindowNames.view).properties).not.toHaveProperty(key);
      expect(rendererDescriptor(descriptor, WindowNames.preferences).properties).toHaveProperty(key);
      expect(target[key]).toBeUndefined();
      for (const sender of [wiki, main]) expect(call(sender, key, args)).toHaveBeenCalledWith('reply', denied);
      expect(call(settings, key, args, { ...settings.mainFrame })).toHaveBeenCalledWith('reply', denied);
      settings.mainFrame.url = 'https://wiki.invalid/#preferences';
      expect(call(settings, key, args)).toHaveBeenCalledWith('reply', denied);
      settings.mainFrame.url = `${entry}#preferences`;
      expect(service[key]).not.toHaveBeenCalled();
    }
    const peer = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
    cleanup.push(attachPeer(peer));
    peer.emit('message', { type: 'service-call', service: descriptor.channel, method: 'setWikiGitSharing', id: 'grant', args, requestType: RequestType.Apply });
    await vi.waitFor(() => {
      expect(peer.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id: 'grant', error: expect.anything() }));
    });
    expect(service.setWikiGitSharing).not.toHaveBeenCalled();
    call(settings, 'setWikiGitSharing', args);
    expect(service.setWikiGitSharing).toHaveBeenCalledExactlyOnceWith(...args);
  });

  it('only dispatches settings operations for the registered preferences document and its main frame', async () => {
    const { call, settings, main, wiki, service, target } = fixture();
    const methods = [
      'getProviderApiKey',
      'setProviderApiKey',
      'setProviderAccount',
      'deleteProviderAccount',
      'refreshProviderAccountModels',
      'updateDefaultAIConfig',
      'deleteFieldFromDefaultAIConfig',
    ];
    const visible = rendererDescriptor(ExternalAPIServiceIPCDescriptor, WindowNames.view).properties;
    for (const key of methods) {
      expect(visible).not.toHaveProperty(key);
      expect(target[key]).toBeUndefined();
      for (const sender of [wiki, main]) {
        expect(call(sender, key, ['demo', 'preferences'])).toHaveBeenCalledWith('reply', expect.objectContaining({ type: ResponseType.Error }));
      }
    }
    for (const key of ['getProviderAccount', 'getRuntimeProviderAccount', 'setWikiModelProviderBinding', 'generatePortableLlm', 'constructor']) {
      expect(target[key]).toBeUndefined();
      expect(call(settings, key)).toHaveBeenCalledWith('reply', expect.objectContaining({ type: ResponseType.Error }));
    }
    const read = 'getProviderApiKey';
    call(settings, read, [], { ...settings.mainFrame });
    call(settings, read, [], settings.mainFrame, RequestType.ApplySubscribe);
    settings.mainFrame.url = 'https://untrusted.example/index.html';
    call(settings, read);
    expect(service.getProviderApiKey).not.toHaveBeenCalled();
    settings.mainFrame.url = `${entry}#preferences`;
    const reply = call(settings, read, ['demo']);
    call(settings, 'setProviderApiKey', ['demo', 'new-key']);
    await vi.waitFor(() => {
      expect(reply).toHaveBeenCalledWith('reply', { type: ResponseType.Result, result: 'private-key' });
    });
    expect(service.setProviderApiKey).toHaveBeenCalledExactlyOnceWith('demo', 'new-key');
    const stale = call(settings, read, ['demo']);
    settings.mainFrame.url = 'https://untrusted.example/';
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    expect(stale).not.toHaveBeenCalled();
    settings.mainFrame.url = entry;
    const beforeReload = call(settings, read, ['demo']);
    settings.emit('did-navigate');
    const afterReload = call(settings, read, ['demo']);
    await vi.waitFor(() => {
      expect(afterReload).toHaveBeenCalledOnce();
    });
    expect(beforeReload).not.toHaveBeenCalled();
  });

  it('keeps Wiki binding and inference, and redacts both account snapshots and subscriptions', async () => {
    const { call, settings, main, wiki, service } = fixture();
    const visible = rendererDescriptor(ExternalAPIServiceIPCDescriptor, WindowNames.view).properties;
    for (const key of ['listWikiModelProviders', 'requestWikiModelProviderBinding', 'generateEmbeddings', 'getAIConfig', 'getProviderCatalog']) expect(visible).toHaveProperty(key);
    call(wiki, 'requestWikiModelProviderBinding', ['chat', 'demo']);
    expect(service.requestWikiModelProviderBinding).toHaveBeenCalledWith('chat', 'demo');
    const inference = call(wiki, 'generateEmbeddings', [['hello'], {}]);
    call(wiki, 'getProviderCatalog', [true]);
    expect(service.getProviderCatalog).toHaveBeenCalledExactlyOnceWith(false);
    call(settings, 'getProviderCatalog', [true]);
    expect(service.getProviderCatalog).toHaveBeenLastCalledWith(true);
    expect(call(wiki, 'getAPILogs')).toHaveBeenCalledWith('reply', expect.objectContaining({ type: ResponseType.Error }));
    call(main, 'getAPILogs');
    expect(service.getAPILogs).toHaveBeenCalledOnce();
    const snapshot = call(wiki, 'getProviderAccounts');
    const updates = call(wiki, 'providerAccounts$', [], wiki.mainFrame, RequestType.Subscribe);
    const full = call(settings, 'getProviderAccounts');
    const desktop = call(main, 'getProviderAccounts');
    await vi.waitFor(() => {
      expect(snapshot).toHaveBeenCalled();
      expect(inference).toHaveBeenCalledWith('reply', { type: ResponseType.Result, result: { embeddings: [[1]] } });
    });
    for (const reply of [snapshot, updates]) {
      expect(JSON.stringify(reply.mock.calls)).toContain('fast');
      expect(JSON.stringify(reply.mock.calls)).toContain('temperature');
      expect(JSON.stringify(reply.mock.calls)).not.toMatch(/private|baseUrl|secretRef|providerOptions/);
    }
    expect(JSON.stringify(full.mock.calls)).toContain('private-ref');
    expect(JSON.stringify(desktop.mock.calls)).toContain('private-ref');
    expect(service.providerAccounts$.observed).toBe(true);
    wiki.emit('did-navigate');
    expect(service.providerAccounts$.observed).toBe(false);
    call(wiki, 'providerAccounts$', [], wiki.mainFrame, RequestType.Subscribe);
    expect(service.providerAccounts$.observed).toBe(true);
    wiki.emit('destroyed');
    expect(service.providerAccounts$.observed).toBe(false);
  });

  it('does not give a Wiki utility process the settings route, even for raw service calls', async () => {
    const { service } = fixture();
    const peer = Object.assign(new EventEmitter(), { postMessage: vi.fn() });
    cleanup.push(attachPeer(peer));
    for (const method of ['getProviderApiKey', 'setProviderApiKey', 'getProviderAccounts']) {
      peer.emit('message', {
        type: 'service-call',
        service: ExternalAPIServiceIPCDescriptor.channel,
        method,
        id: method,
        args: ['demo'],
        requestType: RequestType.Apply,
      });
    }
    await vi.waitFor(() => {
      expect(peer.postMessage).toHaveBeenCalledTimes(3);
    });
    for (const id of ['getProviderApiKey', 'setProviderApiKey']) {
      expect(peer.postMessage).toHaveBeenCalledWith(expect.objectContaining({ id, error: expect.anything() }));
    }
    expect(service.getProviderApiKey).not.toHaveBeenCalled();
    expect(service.setProviderApiKey).not.toHaveBeenCalled();
    expect(JSON.stringify(peer.postMessage.mock.calls)).toContain('fast');
    expect(JSON.stringify(peer.postMessage.mock.calls)).not.toMatch(/private|baseUrl|secretRef|providerOptions/);
  });

  it('blocks credential aliases, account sharing changes and secret-bearing settings in Wiki views', async () => {
    const auth = fixture(AuthenticationServiceIPCDescriptor);
    const username = auth.call(auth.wiki, 'get', ['userName']);
    const token = auth.call(auth.wiki, 'get', ['github-token']);
    const preferences = fixture(PreferenceServiceIPCDescriptor);
    const config = preferences.call(preferences.wiki, 'preference$', [], preferences.wiki.mainFrame, RequestType.Subscribe);
    preferences.call(preferences.wiki, 'set', ['mcpServerToken', 'changed']);
    preferences.call(preferences.wiki, 'set', ['networkProxies', {}]);
    preferences.call(preferences.wiki, 'set', ['mainAgentConversationId', 'chat']);
    expect(preferences.service.set).toHaveBeenCalledExactlyOnceWith('mainAgentConversationId', 'chat');
    const devices = fixture(DeviceNetworkServiceIPCDescriptor);
    devices.call(devices.wiki, 'setModelSharing', ['other', true]);
    await vi.waitFor(() => {
      expect(token).toHaveBeenCalledWith('reply', expect.objectContaining({ type: ResponseType.Error }));
    });
    expect(username).toHaveBeenCalledWith('reply', { type: ResponseType.Result, result: 'demo' });
    expect(auth.service.get).toHaveBeenCalledExactlyOnceWith('userName');
    expect(auth.target.userInfo$).toBeUndefined();
    expect(JSON.stringify(config.mock.calls)).not.toContain('private-token');
    expect(devices.service.setModelSharing).not.toHaveBeenCalled();
  });

  it('connects the actual Wiki preload bridge to the main dispatcher without exporting settings APIs', async () => {
    const { service, dispatch, transport, wiki } = fixture();
    const ipcRenderer = Object.assign(new EventEmitter(), {
      send(channel: string, request: Request, id: string) {
        const reply = (key: string, result: unknown) => {
          queueMicrotask(() => ipcRenderer.emit(key, {}, result));
        };
        const event = { sender: wiki, senderFrame: wiki.mainFrame, reply } as unknown as IpcMainEvent;
        dispatch(event, request, id, (...parts) => transport.emit(channel, ...parts));
      },
    });
    const exposeInMainWorld = vi.fn();
    const electron = await import('electron');
    vi.doMock('electron', () => ({ ...electron, ipcRenderer, contextBridge: { exposeInMainWorld } }));
    vi.doMock('@/preload/common/browserViewMetaData', () => ({ windowName: WindowNames.view }));
    vi.stubGlobal('$tw', {});
    const previous = window.service;
    cleanup.push(() => {
      window.service = previous;
      vi.unstubAllGlobals();
      vi.doUnmock('@/preload/common/browserViewMetaData');
      vi.doUnmock('electron');
    });
    await import('@/preload/common/exportServices');
    const bridge = exposeInMainWorld.mock.calls[0][1] as typeof window.service;
    expect(bridge).not.toHaveProperty('logViewer');
    expect(bridge.externalAPI).not.toHaveProperty('getProviderApiKey');
    expect(bridge.externalAPI).not.toHaveProperty('setProviderAccount');
    expect(bridge.auth).not.toHaveProperty('userInfo$');
    expect(bridge.auth).not.toHaveProperty('userInfo$Subscribe');
    expect(bridge.externalAPI).toHaveProperty('providerAccounts$Subscribe');
    expect(bridge.deviceNetwork).not.toHaveProperty('setModelSharing');
    expect(bridge.deviceNetwork).not.toHaveProperty('setWikiGitSharing');
    expect(bridge.deviceNetwork).not.toHaveProperty('listWikiGitSharing');
    expect(bridge.deviceNetwork).not.toHaveProperty('listWikiGitCandidates');
    expect(bridge.deviceNetwork.sendRpc).toBeTypeOf('function');
    await expect(bridge.externalAPI.getProviderCatalog()).resolves.toEqual({ catalog: { providers: [] } });
    expect(service.getProviderCatalog).toHaveBeenCalledExactlyOnceWith(false);
    await expect(bridge.externalAPI.requestWikiModelProviderBinding('chat', 'demo')).resolves.toBe('cancelled');
    const accounts = await bridge.externalAPI.getProviderAccounts();
    expect(accounts[0].models[0].modelId).toBe('fast');
    expect(JSON.stringify(accounts)).not.toContain('private');
  });
});
