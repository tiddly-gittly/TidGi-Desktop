import type { ConversationMessageEvent } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import { AttachmentPrefetch } from '../attachmentPrefetch';

function message(index: number, size = 1): ConversationMessageEvent {
  const attachment = { contentHash: `sha256:${index.toString(16).padStart(64, '0')}`, size, filename: 'file.txt', mimeType: 'text/plain' };
  return {
    kind: 'message',
    eventId: `e${index}`,
    conversationId: 'chat',
    timestamp: index,
    lamportClock: index,
    originNodeId: 'peer',
    originSequence: index,
    message: { messageId: `m${index}`, turnId: 'turn', content: '', role: 'assistant', parts: [{ type: 'attachment', attachment }] },
  };
}

describe('attachment prefetch', () => {
  it('keeps sync non-blocking, skips large files, deduplicates and cancels pending work', async () => {
    let limit = 0;
    const run = vi.fn(async (_input, signal: AbortSignal) =>
      new Promise<void>(resolve => {
        signal.addEventListener('abort', () => {
          resolve();
        }, { once: true });
      })
    );
    const queue = new AttachmentPrefetch(() => limit, run, vi.fn());
    queue.receive([message(1)]);
    expect(run).not.toHaveBeenCalled();
    limit = 10;
    queue.receive([message(2, 11), message(3), message(4)]);
    queue.receive([message(3)]);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'm3' }), expect.any(AbortSignal));
    await queue.stop();
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.calls[0][1].aborted).toBe(true);

    // Clearing the cache can resume later. Shutdown must ignore even a late sync callback.
    queue.receive([message(5)]);
    const closing = queue.dispose();
    queue.receive([message(6)]);
    await closing;
    queue.receive([message(7)]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][1].aborted).toBe(true);
  });
});
