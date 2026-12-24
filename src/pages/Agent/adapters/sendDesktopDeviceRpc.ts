import type { AgentDeviceRpcSend } from 'memeloop/device-network';
import { createSecureBrowserUuid } from './createSecureBrowserUuid';

/** Electron IPC carries an operation id instead of a renderer AbortSignal. */
export const sendDesktopDeviceRpc: AgentDeviceRpcSend = async (peerId, method, parameters, options) => {
  const network = window.service.deviceNetwork;
  const signal = options?.signal;
  signal?.throwIfAborted();
  const operationId = createSecureBrowserUuid();
  const abort = () => {
    void network.abortOperation(operationId).catch(() => undefined);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    const value = await network.sendRpc(peerId, method, parameters, { operationId });
    signal?.throwIfAborted();
    return value;
  } finally {
    signal?.removeEventListener('abort', abort);
    await network.finishOperation(operationId).catch(() => undefined);
  }
};
