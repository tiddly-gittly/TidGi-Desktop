import { type BigIntStats, constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';

/** Never rely on a pre-open path check. Nonblocking also keeps a FIFO from stalling a worker. */
export async function openAttachmentFile(filename: string, access: 'read' | 'touch'): Promise<FileHandle | undefined> {
  const flags = access === 'touch' ? constants.O_RDWR : constants.O_RDONLY;
  try {
    return await open(filename, flags | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0) | (constants.O_NOCTTY ?? 0));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'ELOOP' && code !== 'EISDIR' && code !== 'ENXIO') throw error;
  }
}

/** Check both sides even on platforms without O_NOFOLLOW, and bind subsequent reads to the initial snapshot. */
export async function attachmentFileSnapshot(handle: FileHandle, filename: string, initial?: BigIntStats): Promise<BigIntStats | undefined> {
  const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(filename, { bigint: true })]);
  const expected = initial ?? opened;
  for (const info of [opened, named]) {
    if (
      !info.isFile() || info.nlink !== 1n || info.dev !== expected.dev || info.ino !== expected.ino ||
      info.size !== expected.size || info.ctimeNs !== expected.ctimeNs || info.mtimeNs !== expected.mtimeNs
    ) return;
  }
  return opened;
}
