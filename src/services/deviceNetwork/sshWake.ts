import { wakeViaSsh } from './sshPairing';

type Dial = (peerId: string, addresses: string[], signal: AbortSignal) => Promise<void>;

/** A wake is shared by synchronization and RPC. Only the connection is retried,
 * never a message or another side-effecting request. */
export class SshWake {
  private readonly pending = new Map<string, { controller: AbortController; ready: Promise<void> }>();

  constructor(private readonly online: (peerId: string) => boolean, private readonly dial: Dial) {}

  public cancel(peerId: string) {
    this.pending.get(peerId)?.controller.abort();
    this.pending.delete(peerId);
  }

  public stop() {
    for (const peerId of this.pending.keys()) this.cancel(peerId);
  }

  public ensure(peerId: string, target: string, known: string[], signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.online(peerId)) return Promise.resolve();
    let active = this.pending.get(peerId);
    if (!active) {
      const controller = new AbortController();
      const ready = this.connect(peerId, target, known, controller.signal).finally(() => {
        if (this.pending.get(peerId)?.controller === controller) this.pending.delete(peerId);
      });
      active = { controller, ready };
      this.pending.set(peerId, active);
    }
    const { ready } = active;
    if (!signal) return ready;
    return new Promise((resolve, reject) => {
      const abort = () => {
        reject(signal.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
      };
      signal.addEventListener('abort', abort, { once: true });
      void ready.then(resolve, reject).finally(() => {
        signal.removeEventListener('abort', abort);
      });
    });
  }

  private async connect(peerId: string, target: string, known: string[], signal: AbortSignal) {
    if (known.length) {
      try {
        await this.dial(peerId, known, AbortSignal.any([signal, AbortSignal.timeout(5_000)]));
        return;
      } catch {
        signal.throwIfAborted();
        if (this.online(peerId)) return;
      }
    }
    const addresses = await wakeViaSsh(target, peerId, signal);
    signal.throwIfAborted();
    if (!this.online(peerId)) await this.dial(peerId, addresses, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
  }
}
