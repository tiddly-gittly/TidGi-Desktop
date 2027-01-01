import { SETTINGS_FILE_MODE } from '@/constants/database';
import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, unlink } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export class SettingsWriteQueue {
  private tail: Promise<void> = Promise.resolve();

  public enqueue(write: () => Promise<void>): Promise<void> {
    const queuedWrite = this.tail.catch(() => undefined).then(write);
    this.tail = queuedWrite;
    return queuedWrite;
  }
}

export async function writeSettingsFile(
  filePath: string,
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const serialized = JSON.stringify(value, undefined, 2);
  await mkdir(path.dirname(filePath), { recursive: true });

  const temporaryPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(temporaryPath, 'wx', SETTINGS_FILE_MODE);
    await handle.writeFile(serialized, { encoding: 'utf8' });
    await handle.sync();
    await handle.close();
    handle = undefined;
    // On Windows a shared handle may temporarily prevent replacement. Retry
    // the rename, never truncate the last valid file to work around a lock.
    for (let attempt = 0;; attempt++) {
      try {
        await rename(temporaryPath, filePath);
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (platform !== 'win32' || attempt >= 3 || (code !== 'EBUSY' && code !== 'EACCES' && code !== 'EPERM')) throw error;
        await delay(25 * 2 ** attempt);
      }
    }
  } finally {
    await handle?.close().catch(() => undefined);
    await unlink(temporaryPath).catch(() => undefined);
  }
}
