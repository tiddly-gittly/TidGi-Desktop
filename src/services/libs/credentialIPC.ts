import { AuthenticationChannel, ExternalAPIChannel, PreferenceChannel } from '@/constants/channels';
import type { IExternalAPIService } from '@services/externalAPI/interface';
import type { IPreferences, IPreferenceService } from '@services/preferences/interface';
import type { IWindowService } from '@services/windows/interface';
import { getMainWindowEntry } from '@services/windows/viteEntry';
import { WindowNames } from '@services/windows/WindowProperties';
import { type IpcMain, ipcMain, type IpcMainEvent } from 'electron';
import { ProxyPropertyType, type Request, RequestType, ResponseType } from 'electron-ipc-cat/common';
import { registerProxy } from 'electron-ipc-cat/server';
import type { ProviderAccountConfig } from 'memeloop';
import { EventEmitter } from 'node:events';
import { map, Observable } from 'rxjs';
import { appWindows, mayExposeServiceMember, type ProtectedDescriptor } from './rendererServicePolicy';

type WindowRegistry = Pick<IWindowService, 'get'>;

// ipc-cat ties subscriptions to sender destruction. A reload can reuse both
// WebContents and its main frame, so give each document its own sender lifetime.
const documents = new WeakMap<IpcMainEvent['sender'], EventEmitter>();
function currentDocument(sender: IpcMainEvent['sender']) {
  const existing = documents.get(sender);
  if (existing) return existing;
  const lifetime = new EventEmitter();
  const dispose = () => {
    sender.removeListener('did-navigate', dispose);
    sender.removeListener('destroyed', dispose);
    documents.delete(sender);
    lifetime.emit('destroyed');
    lifetime.removeAllListeners();
  };
  documents.set(sender, lifetime);
  sender.once('did-navigate', dispose);
  sender.once('destroyed', dispose);
  return lifetime;
}

function rendererName(event: IpcMainEvent, windows: WindowRegistry, entry: string): WindowNames {
  const { sender, senderFrame } = event;
  if (!senderFrame || sender.isDestroyed() || senderFrame !== sender.mainFrame || senderFrame.detached) return WindowNames.view;
  const name = appWindows.find(candidate => windows.get(candidate)?.webContents === sender);
  if (!name) return WindowNames.view;
  try {
    const url = new URL(senderFrame.url);
    url.hash = '';
    return url.href === entry ? name : WindowNames.view;
  } catch {
    return WindowNames.view;
  }
}

function selectorAccounts(accounts: ProviderAccountConfig[]): ProviderAccountConfig[] {
  return accounts.map(({ providerId, providerType, enabled, models, catalogProvider }) => ({
    providerId,
    providerType,
    enabled,
    models: models.map(({ modelId, wireModelId, apiMode, limit }) => ({ modelId, wireModelId, apiMode, limit })),
    catalogProvider: catalogProvider && {
      id: catalogProvider.id,
      name: catalogProvider.name,
      models: catalogProvider.models,
      parameterDefaults: catalogProvider.parameterDefaults,
      env: [],
    },
  }));
}

function publicPreferences(preferences: IPreferences | undefined) {
  if (!preferences) return;
  const { mcpServerToken: _private, networkProxies: _proxies, ...rest } = preferences;
  return rest;
}

/** Public method overrides also apply to Wiki utility-process callers, which have no Electron sender. */
function publicMembers(channel: ProtectedDescriptor['channel'], service: object): Record<string, unknown> {
  switch (channel) {
    case ExternalAPIChannel.name: {
      const api = service as IExternalAPIService;
      return {
        getProviderAccounts: async () => selectorAccounts(await api.getProviderAccounts()),
        getProviderCatalog: () => api.getProviderCatalog(false),
        providerAccounts$: new Observable(observer => api.providerAccounts$.pipe(map(selectorAccounts)).subscribe(observer)),
      };
    }
    case AuthenticationChannel.name:
      return {
        get: (key: unknown) => {
          if (key !== 'userName') throw new Error('ipc_access_denied');
          return (service as { get(key: 'userName'): Promise<string> }).get(key);
        },
      };
    case PreferenceChannel.name: {
      const preferences = service as IPreferenceService;
      return {
        get: (key: keyof IPreferences) => {
          if (typeof key !== 'string' || key === 'mcpServerToken' || key === 'networkProxies') throw new Error('ipc_access_denied');
          return preferences.get(key);
        },
        set: (key: unknown, value: unknown) => {
          if (key !== 'mainAgentConversationId' || typeof value !== 'string') throw new Error('ipc_access_denied');
          return preferences.set(key, value);
        },
        getPreferences: () => publicPreferences(preferences.getPreferences()),
        preference$: new Observable(observer => preferences.preference$.pipe(map(publicPreferences)).subscribe(observer)),
      };
    }
    default:
      return {};
  }
}

const requestKinds = {
  [ProxyPropertyType.Function]: RequestType.Apply,
  [ProxyPropertyType.Function$]: RequestType.ApplySubscribe,
  [ProxyPropertyType.Value]: RequestType.Get,
  [ProxyPropertyType.Value$]: RequestType.Subscribe,
};

/**
 * ipc-cat dispatches by property, not by descriptor, and shares its target with worker peers.
 * Only publish safe members by name. A privileged key is local to this transport and cannot
 * be supplied by structured clone. Never register a service instance (including private helpers).
 */
export function createCredentialIPC(service: object, descriptor: ProtectedDescriptor, windows: WindowRegistry, entry: string) {
  const { channel, properties } = descriptor;
  const target = Object.create(null) as Record<PropertyKey, unknown>;
  const overrides = publicMembers(channel, service);
  const privileged = new Map<string, symbol>();
  for (const key of Object.keys(properties)) {
    const member: unknown = Reflect.get(service, key);
    const bound: unknown = typeof member === 'function' ? member.bind(service) : member;
    if (mayExposeServiceMember(channel, key, WindowNames.view)) {
      target[key] = Object.hasOwn(overrides, key) ? overrides[key] : bound;
    }
    if (target[key] !== bound) {
      const privateKey = Symbol(key);
      privileged.set(key, privateKey);
      target[privateKey] = bound;
    }
  }
  function dispatch(event: IpcMainEvent, request: Request, correlationId: string, forward: (event: unknown, request: unknown, id: string) => void) {
    const name = rendererName(event, windows, entry);
    const frame = event.senderFrame;
    if (!frame || typeof correlationId !== 'string') return;
    const deny = () => {
      event.reply(correlationId, { type: ResponseType.Error, error: JSON.stringify({ name: 'Error', message: 'ipc_access_denied' }) });
    };
    if (!request || typeof request !== 'object') {
      deny();
      return;
    }
    let routed: unknown = request;
    if (request.type !== RequestType.Unsubscribe) {
      if (!('propKey' in request) || typeof request.propKey !== 'string') {
        deny();
        return;
      }
      const key = request.propKey;
      if (!Object.hasOwn(properties, key) || requestKinds[properties[key]] !== request.type || !mayExposeServiceMember(channel, key, name)) {
        deny();
        return;
      }
      const privateKey = privileged.get(key);
      // The desktop chat selector needs the canonical catalog and opaque credential reference
      // to determine availability. Only preferences passed the policy for actual key reads/writes.
      if (privateKey && appWindows.includes(name)) {
        routed = { ...request, propKey: privateKey };
      }
    }
    // ipc-cat normally replies to WebContents, which may have navigated by the time a read resolves.
    const lifetime = currentDocument(event.sender);
    const sender = {
      once: lifetime.once.bind(lifetime),
      removeListener: lifetime.removeListener.bind(lifetime),
      send: (id: string, result: unknown) => {
        if (documents.get(event.sender) !== lifetime || event.sender.isDestroyed() || frame.isDestroyed()) return;
        if (rendererName(event, windows, entry) === name && event.sender.mainFrame === frame) {
          event.reply(id, result);
        }
      },
    };
    forward({ sender }, routed, correlationId);
  }
  return { target, dispatch };
}

export function registerCredentialProxy(service: object, descriptor: ProtectedDescriptor, windows: WindowRegistry): void {
  const { target, dispatch } = createCredentialIPC(service, descriptor, windows, new URL(getMainWindowEntry()).href);
  // registerProxy uses only these two IpcMain methods.
  const transport = {
    on: (channel: string, listener: (event: unknown, request: unknown, id: string) => void) =>
      ipcMain.on(channel, (event, request: Request, id: string) => {
        dispatch(event, request, id, listener);
      }),
    removeAllListeners: (channel: string) => ipcMain.removeAllListeners(channel),
  };
  registerProxy(target, descriptor, transport as IpcMain);
}
