import type { BigIntStats } from 'node:fs';
import { lstat, mkdir, opendir, realpath, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { attachmentFileSnapshot, openAttachmentFile } from './attachmentFile';

export interface AttachmentCacheCleanupResult {
  removedCount: number;
  removedBytes: number;
}

interface CacheEntry {
  size: number;
  lastUsed: number;
}

const markerName = /^([0-9a-f]{64})\.cache$/u;

function fileId(info: BigIntStats): string {
  return `${info.dev}:${info.ino}:${info.birthtimeNs}:${info.mtimeNs}:${info.size}`;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * Only the host can create a receipt, after publishing a new, verified download.
 * No deletion path is taken from receipt contents, attachment names or IPC.
 */
export class AttachmentDownloadCache {
  private readonly directory: string;
  private readonly entries = new Map<string, CacheEntry>();
  private rootPath = '';
  private clock = 0;

  public constructor(private readonly root: string) {
    this.directory = path.join(root, 'download-cache');
  }

  public async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    this.rootPath = await realpath(this.root);
    await this.checkDirectories();
    for await (const item of await opendir(this.directory)) {
      const digest = item.isFile() && markerName.exec(item.name)?.[1];
      if (!digest) continue;
      const entry = await this.inspect(digest);
      if (entry) {
        this.entries.set(digest, entry);
        this.clock = Math.max(this.clock, entry.lastUsed);
      }
    }
  }

  private async checkDirectories(): Promise<void> {
    for (const name of ['', 'download-cache', 'blobs', 'metadata']) {
      const directory = path.join(this.root, name);
      if (!(await lstat(directory)).isDirectory() || path.relative(path.join(this.rootPath, name), await realpath(directory))) {
        throw new Error('unsafe_attachment_cache_directory');
      }
    }
  }

  private paths(digest: string) {
    if (!/^[0-9a-f]{64}$/u.test(digest)) throw new TypeError('invalid attachment cache digest');
    return {
      marker: path.join(this.directory, `${digest}.cache`),
      blob: path.join(this.root, 'blobs', `${digest}.blob`),
      metadata: path.join(this.root, 'metadata', `${digest}.json`),
    };
  }

  private async identity(digest: string) {
    const { blob, metadata } = this.paths(digest);
    const [data, info] = await Promise.all([lstat(blob, { bigint: true }), lstat(metadata, { bigint: true })]);
    if (!data.isFile() || !info.isFile() || data.nlink !== 1n || info.nlink !== 1n) return;
    return { receipt: `device-download-v1:${digest}:${fileId(data)}:${fileId(info)}`, size: Number(data.size) };
  }

  private async inspect(digest: string, usedAt?: Date): Promise<CacheEntry | undefined> {
    const { marker } = this.paths(digest);
    try {
      const handle = await openAttachmentFile(marker, usedAt ? 'touch' : 'read');
      if (!handle) return;
      try {
        const file = await attachmentFileSnapshot(handle, marker);
        if (!file || file.size > 512n) return;
        const identity = await this.identity(digest);
        if (!identity || file.size !== BigInt(identity.receipt.length)) return;
        const buffer = Buffer.alloc(identity.receipt.length);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        if (bytesRead !== buffer.length || buffer.toString() !== identity.receipt || !await attachmentFileSnapshot(handle, marker, file)) return;
        if (usedAt) await handle.utimes(usedAt, usedAt);
        return { size: identity.size, lastUsed: Number(file.mtimeMs) };
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }

  public async record(digest: string): Promise<void> {
    await this.checkDirectories();
    const identity = await this.identity(digest);
    if (!identity) return;
    await writeFile(this.paths(digest).marker, identity.receipt, { flag: 'wx', mode: 0o600 });
    this.entries.set(digest, { size: identity.size, lastUsed: 0 });
    await this.touch(digest);
  }

  /** A local upload/import with the same digest permanently supersedes a receipt. */
  public async forget(digest: string): Promise<void> {
    await this.checkDirectories();
    const { marker } = this.paths(digest);
    try {
      const file = await lstat(marker);
      if (!file.isFile() || file.nlink !== 1) throw new Error('unsafe_attachment_cache_receipt');
      await unlink(marker);
    } catch (error) {
      if (!missing(error)) throw error;
    }
    this.entries.delete(digest);
  }

  public async touch(digest: string): Promise<void> {
    const entry = this.entries.get(digest);
    if (!entry || (entry.lastUsed === this.clock && entry.lastUsed > 0)) return;
    await this.checkDirectories();
    this.clock = Math.max(Date.now(), this.clock + 1);
    entry.lastUsed = this.clock;
    if (!await this.inspect(digest, new Date(entry.lastUsed))) this.entries.delete(digest);
  }

  public async prune(
    limitBytes: number | undefined,
    avatarDigests: ReadonlySet<string>,
    withLock: (digest: string, operation: () => Promise<void>) => Promise<void>,
  ): Promise<AttachmentCacheCleanupResult> {
    await this.checkDirectories();
    const candidates = [...this.entries]
      .filter(([digest]) => !avatarDigests.has(digest))
      .map(([digest, entry]) => ({ digest, ...entry }));
    let total = candidates.reduce((sum, entry) => sum + entry.size, 0);
    const result = { removedBytes: 0, removedCount: 0 };
    const invalid = new Set<string>();
    if (limitBytes !== undefined) {
      if (total <= limitBytes) return result;
      // A missing or replaced recent file must not force an older valid one out.
      // Only pay for disk revalidation when the in-memory estimate is over budget.
      for (const candidate of candidates) {
        const entry = await this.inspect(candidate.digest);
        if (!entry || entry.size !== candidate.size) {
          invalid.add(candidate.digest);
          total -= candidate.size;
          if (total <= limitBytes) return result;
        }
      }
    }
    candidates.sort((a, b) => a.lastUsed - b.lastUsed || a.digest.localeCompare(b.digest));
    for (const { digest, lastUsed, size } of candidates) {
      if (limitBytes !== undefined && total <= limitBytes) break;
      if (invalid.has(digest)) continue;
      await withLock(digest, async () => {
        const current = this.entries.get(digest);
        if (!current) {
          total -= size;
          return;
        }
        if (current.lastUsed !== lastUsed) return;
        await this.checkDirectories();
        const entry = await this.inspect(digest);
        if (!entry || entry.size !== size) {
          total -= size;
          return;
        }
        const { blob, metadata, marker } = this.paths(digest);
        await unlink(blob);
        this.entries.delete(digest);
        await unlink(metadata);
        await unlink(marker);
        total -= size;
        result.removedBytes += size;
        result.removedCount += 1;
      });
    }
    return result;
  }
}
