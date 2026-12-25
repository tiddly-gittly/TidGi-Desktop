import type { AttachmentReference } from 'memeloop';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';

/** The destination comes from the native save dialog, never from the peer. */
export async function saveArtifactToDisk(source: string, destination: string, reference: AttachmentReference, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const temporary = path.join(path.dirname(destination), `.tidgi-${randomUUID()}.part`);
  const output = await open(temporary, 'wx', 0o600);
  try {
    const hash = createHash('sha256');
    let size = 0;
    try {
      for await (const chunk of createReadStream(source, { signal })) {
        if (!Buffer.isBuffer(chunk)) throw new TypeError('artifact_binary_stream_required');
        size += chunk.length;
        if (size > reference.size) throw new Error('artifact_size_mismatch');
        hash.update(chunk);
        await output.writeFile(chunk);
      }
    } finally {
      await output.close();
    }
    if (size !== reference.size || `sha256:${hash.digest('hex')}` !== reference.contentHash) throw new Error('artifact_hash_mismatch');
    signal.throwIfAborted();
    await rename(temporary, destination);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}
