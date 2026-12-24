/** @vitest-environment node */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { wakeViaSsh } from '../sshPairing';
import { SshWake } from '../sshWake';

vi.mock('../sshPairing', () => ({ wakeViaSsh: vi.fn() }));

describe('SSH-assisted device recovery', () => {
  const wake = vi.mocked(wakeViaSsh);
  beforeEach(() => {
    wake.mockReset().mockResolvedValue(['new']);
  });

  it('prefers an online connection, then stored libp2p routes', async () => {
    const dial = vi.fn().mockResolvedValue(undefined);
    const service = new SshWake(id => id === 'online', dial);
    await service.ensure('online', 'host', ['cached']);
    await service.ensure('offline', 'host', ['cached']);
    expect(dial).toHaveBeenCalledExactlyOnceWith('offline', ['cached'], expect.any(AbortSignal));
    expect(wake).not.toHaveBeenCalled();
  });

  it('coalesces RPC and sync after a stale route and lets a caller stop waiting', async () => {
    const dial = vi.fn<(peer: string, addresses: string[], signal: AbortSignal) => Promise<void>>().mockRejectedValueOnce(new Error('old route')).mockResolvedValue(undefined);
    const service = new SshWake(() => false, dial);
    const abort = new AbortController();
    const rpc = service.ensure('peer', 'user@host', ['old'], abort.signal);
    const sync = service.ensure('peer', 'user@host', ['old']);
    abort.abort();
    await expect(rpc).rejects.toMatchObject({ name: 'AbortError' });
    await sync;
    expect(wake).toHaveBeenCalledExactlyOnceWith('user@host', 'peer', expect.any(AbortSignal));
    expect(dial.mock.calls.map(call => call[1])).toEqual([['old'], ['new']]);
  });

  it('accepts an authenticated incoming connection while SSH is starting', async () => {
    let online = false;
    wake.mockImplementationOnce(async () => {
      online = true;
      return ['new'];
    });
    const dial = vi.fn();
    await new SshWake(() => online, dial).ensure('peer', 'host', []);
    expect(dial).not.toHaveBeenCalled();
  });

  it.each(['stop', 'unpair'])('drops late results on %s', async action => {
    const dial = vi.fn();
    const service = new SshWake(() => false, dial);
    const work = service.ensure('peer', 'host', []);
    if (action === 'stop') service.stop();
    else service.cancel('peer');
    await expect(work).rejects.toMatchObject({ name: 'AbortError' });
    expect(dial).not.toHaveBeenCalled();
  });

  it('forgets a failed attempt and allows a new attempt with a different alias', async () => {
    const dial = vi.fn();
    const service = new SshWake(() => false, dial);
    wake.mockRejectedValueOnce(new Error('identity mismatch'));
    await expect(service.ensure('peer', 'wrong', [])).rejects.toThrow('identity mismatch');
    expect(dial).not.toHaveBeenCalled();
    await service.ensure('peer', 'right', []);
    expect(dial).toHaveBeenCalledTimes(1);
  });
});
