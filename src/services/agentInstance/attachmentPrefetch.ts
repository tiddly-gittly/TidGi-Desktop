import type { ConversationEvent } from 'memeloop';
import type { SaveDesktopAgentAttachmentInput } from './attachmentUploadProtocol';

type Download = Omit<SaveDesktopAgentAttachmentInput, 'requestId'>;

/** Only references from newly received messages enter this optional, bounded queue.
 * Foreground reads and Save As remain independent of the background setting. */
export class AttachmentPrefetch {
  private readonly pending = new Map<string, Download>();
  private current?: { hash: string; controller: AbortController };
  private draining?: Promise<void>;
  private disposed = false;

  public constructor(
    private readonly limit: () => number,
    private readonly download: (input: Download, signal: AbortSignal) => Promise<void>,
    private readonly reportFailure: (error: unknown) => void,
  ) {}

  public receive(events: readonly ConversationEvent[]): void {
    if (this.disposed) return;
    const limit = this.limit();
    if (!limit) return;
    for (const event of events) {
      if (event.kind !== 'message' || event.message.hidden || !['user', 'assistant'].includes(event.message.role)) continue;
      for (const part of event.message.parts) {
        if (part.type !== 'attachment' || part.attachment.size > limit || this.current?.hash === part.attachment.contentHash) continue;
        this.pending.set(part.attachment.contentHash, { conversationId: event.conversationId, messageId: event.message.messageId, reference: part.attachment });
        // Under heavy replay prefer recent messages. Other attachments remain available on demand.
        if (this.pending.size > 128) this.pending.delete(this.pending.keys().next().value!);
      }
    }
    if (!this.draining && this.pending.size) this.start();
  }

  private start(): void {
    this.draining = this.drain().finally(() => {
      this.draining = undefined;
      if (this.pending.size) this.start();
    });
  }

  private async drain(): Promise<void> {
    for (const [hash, input] of this.pending) {
      this.pending.delete(hash);
      const limit = this.limit();
      if (!limit || input.reference.size > limit) continue;
      const controller = new AbortController();
      this.current = { hash, controller };
      try {
        await this.download(input, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) this.reportFailure(error);
      } finally {
        this.current = undefined;
      }
    }
  }

  public async stop(): Promise<void> {
    this.pending.clear();
    this.current?.controller.abort();
    await this.draining;
  }

  public dispose(): Promise<void> {
    this.disposed = true;
    return this.stop();
  }
}
