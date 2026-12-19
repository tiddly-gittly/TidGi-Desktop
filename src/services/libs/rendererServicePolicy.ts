import { AuthenticationChannel, DatabaseChannel, DeviceNetworkChannel, ExternalAPIChannel, LogViewerChannel, NativeChannel, PreferenceChannel } from '@/constants/channels';
import { WindowNames } from '@services/windows/WindowProperties';
import type { ProxyDescriptor } from 'electron-ipc-cat/common';

/** Only an app-owned document in one of these windows can be a trusted renderer. */
export const appWindows = [
  WindowNames.preferences,
  WindowNames.main,
  WindowNames.tidgiMiniWindow,
  WindowNames.addWorkspace,
  WindowNames.editWorkspace,
  WindowNames.logViewer,
  WindowNames.promptPreview,
  WindowNames.gitHistory,
  WindowNames.notifications,
  WindowNames.about,
  WindowNames.spellcheck,
];

// New provider management methods must be explicitly classified before exposing them to plugins.
const selectorAndInference = new Set([
  'getAIConfig',
  'defaultConfig$',
  'getProviderAccounts',
  'getProviderCatalog',
  'providerAccounts$',
  'isAIAvailable',
  'listWikiModelProviders',
  'requestWikiModelProviderBinding',
  'generateEmbeddings',
  'generateSpeech',
  'generateTranscription',
  'generateImage',
  'cancelAIRequest',
]);
const deviceExecution = new Set([
  'getLocalIdentity',
  'getLocalDevice',
  'listDevices',
  'devices$',
  'listSharedModelAccounts',
  'sendRpc',
  'syncWithDevice',
  'abortOperation',
  'finishOperation',
]);

type ProtectedChannel = AuthenticationChannel | DatabaseChannel | DeviceNetworkChannel | ExternalAPIChannel | LogViewerChannel | NativeChannel | PreferenceChannel;
export type ProtectedDescriptor = ProxyDescriptor & { channel: ProtectedChannel };

export function mayExposeServiceMember(channel: ProtectedChannel, key: string, name: WindowNames): boolean {
  const trusted = appWindows.includes(name);
  switch (channel) {
    case ExternalAPIChannel.name:
      if (selectorAndInference.has(key)) return true;
      if (key === 'getAPILogs') return trusted;
      return name === WindowNames.preferences && key !== 'initialize';
    case AuthenticationChannel.name:
      return trusted || key === 'getUserName' || key === 'get';
    case DeviceNetworkChannel.name:
      return deviceExecution.has(key) || name === WindowNames.preferences;
    case NativeChannel.name:
      if (key === 'generateMcpToken') return name === WindowNames.preferences;
      return key !== 'executeZxScript$' || trusted;
    case PreferenceChannel.name:
      return trusted || ['get', 'set', 'getPreferences', 'preference$'].includes(key);
    case DatabaseChannel.name:
    case LogViewerChannel.name:
      return trusted;
    default:
      return false;
  }
}

export function rendererDescriptor(descriptor: ProtectedDescriptor, name: WindowNames): ProxyDescriptor {
  const { channel, properties } = descriptor;
  return { channel, properties: Object.fromEntries(Object.entries(properties).filter(([key]) => mayExposeServiceMember(channel, key, name))) };
}
