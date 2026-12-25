// @vitest-environment node
import { createHash } from 'node:crypto';
import { link, mkdtemp, readdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { DesktopAttachmentUploadStore } from '../attachmentUploadStore';

function attachment(text: string) {
  const data = Buffer.from(text);
  const digest = createHash('sha256').update(data).digest('hex');
  const reference = { filename: 'file.txt', contentHash: `sha256:${digest}`, size: data.length, mimeType: 'text/plain' };
  return { data, digest, reference };
}

const download = { deviceDownload: true };

describe('Desktop attachment download cache', () => {
  let root: string;
  let store: DesktopAttachmentUploadStore;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'tidgi-download-cache-'));
    store = new DesktopAttachmentUploadStore(root);
    await store.initialize();
  });

  afterEach(async () => {
    await store.dispose();
    await rm(root, { recursive: true, force: true });
  });

  async function reopen() {
    await store.dispose();
    store = new DesktopAttachmentUploadStore(root);
    await store.initialize();
  }

  async function cache(text: string) {
    const file = attachment(text);
    await store.save(file.reference, file.data, download);
    return file;
  }

  it('only clears verified device downloads, excluding avatars and unmarked syncs even after restart', async () => {
    const avatar = await cache('avatar');
    const secondAvatar = await cache('avatar2');
    const local = attachment('local');
    await store.save(local.reference, local.data);
    await store.save(local.reference, local.data, download);
    const ordinary = attachment('sync');
    const unknown = attachment('unknown');
    const empty = attachment('');
    for (const { reference, data } of [ordinary, unknown, empty]) {
      await store.stageSyncChunk(reference, 0, data);
      await store.commitSyncAttachment(reference.contentHash, reference === unknown.reference ? undefined : download);
    }
    await reopen();
    const avatars = new Set([avatar.reference.contentHash, secondAvatar.digest]);
    await expect(store.clearDownloadedCache(avatars)).resolves.toEqual({ removedCount: 2, removedBytes: 4 });
    await expect(store.clearDownloadedCache(avatars)).resolves.toEqual({ removedCount: 0, removedBytes: 0 });
    for (const { reference } of [avatar, secondAvatar, local, unknown]) {
      expect(await store.verifyAttachment(reference.contentHash)).toBe(true);
    }
    expect(await store.getReference(ordinary.reference.contentHash)).toBeNull();
    expect(await readdir(path.join(root, 'metadata'))).not.toContain(`${empty.digest}.json`);
    await store.stageSyncChunk(ordinary.reference, 0, ordinary.data);
    await store.commitSyncAttachment(ordinary.reference.contentHash, download);
    expect(await store.verifyAttachment(ordinary.reference.contentHash)).toBe(true);
  });

  it('keeps shared content when a download becomes a local creation, upload or saved thumbnail', async () => {
    const artifact = await cache('report');
    await writeFile(path.join(root, 'report.txt'), artifact.data);
    await store.importArtifact(root, 'report.txt');
    const upload = await cache('upload');
    const conversationId = 'conversation';
    const scope = {
      conversationId,
      ...await store.begin({ conversationId, filename: 'new.txt', mimeType: 'text/plain', totalBytes: upload.data.length }),
    };
    await store.write({ ...scope, offset: 0, data: upload.data });
    await store.commit(scope);
    const thumbnail = await cache('png');
    await store.save({ ...thumbnail.reference, filename: 'avatar.png', mimeType: 'image/png' }, thumbnail.data);
    await reopen();
    expect(await store.clearDownloadedCache(new Set())).toEqual({ removedCount: 0, removedBytes: 0 });
    for (const file of [artifact, upload, thumbnail]) expect(await store.verifyAttachment(file.reference.contentHash)).toBe(true);
  });

  it.each(['readRange', 'readSyncRange', 'getLocalPath'] as const)('persists LRU order after %s, ignoring metadata probes and avatar bytes', async method => {
    const used = await cache('123');
    const idle = await cache('45');
    const avatar = await cache('avatar');
    if (method === 'getLocalPath') await store.getLocalPath(used.reference.contentHash);
    else await store[method](used.reference.contentHash, 0, 1);
    await reopen();
    await store.getReference(idle.reference.contentHash);
    const avatars = new Set([avatar.reference.contentHash]);
    expect(await store.trimDownloadedCache(5, avatars)).toEqual({ removedCount: 0, removedBytes: 0 });
    expect(await store.trimDownloadedCache(3, avatars)).toEqual({ removedCount: 1, removedBytes: 2 });
    expect(await store.getReference(idle.reference.contentHash)).toBeNull();
    expect(await store.verifyAttachment(used.reference.contentHash)).toBe(true);
    expect(await store.verifyAttachment(avatar.reference.contentHash)).toBe(true);
  });

  it('skips hard links, substituted files, damaged receipts and unrelated files', async () => {
    const shared = await cache('shared');
    const replaced = await cache('replaced');
    const damaged = await cache('damaged');
    const other = await cache('other');
    const blobs = path.join(root, 'blobs');
    const markers = path.join(root, 'download-cache');
    await link(path.join(blobs, `${shared.digest}.blob`), path.join(root, 'outside'));
    const replacedPath = path.join(blobs, `${replaced.digest}.blob`);
    await rename(replacedPath, path.join(root, 'original'));
    await writeFile(replacedPath, 'new data');
    await writeFile(path.join(markers, `${damaged.digest}.cache`), '../outside');
    await writeFile(path.join(markers, 'keep.cache'), 'unrelated');
    await writeFile(path.join(root, 'sync-staging', `${other.digest}.part`), 'pending');
    expect(await store.clearDownloadedCache(new Set())).toEqual({ removedCount: 1, removedBytes: other.data.length });
    expect(await readFile(replacedPath, 'utf8')).toBe('new data');
    expect(await readFile(path.join(root, 'outside'), 'utf8')).toBe('shared');
    expect(await readFile(path.join(markers, 'keep.cache'), 'utf8')).toBe('unrelated');
    expect(await readFile(path.join(root, 'sync-staging', `${other.digest}.part`), 'utf8')).toBe('pending');
    expect(await store.getReference(shared.reference.contentHash)).toEqual(shared.reference);
    expect(await store.getReference(damaged.reference.contentHash)).toEqual(damaged.reference);
  });

  it.each(['blobs', 'metadata', 'download-cache'])('rejects a redirected %s directory', async name => {
    await cache('safe');
    const directory = path.join(root, name);
    const target = path.join(root, 'redirected');
    await rename(directory, target);
    await symlink(target, directory, 'junction');
    try {
      await expect(store.clearDownloadedCache(new Set())).rejects.toThrow('unsafe_attachment_cache_directory');
      expect(await readdir(target)).toHaveLength(1);
    } finally {
      await unlink(directory);
      await rename(target, directory);
    }
  });

  it('rejects invalid budgets and malformed exclusion lists before removing anything', async () => {
    const file = await cache('safe');
    for (const invalid of [NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(store.trimDownloadedCache(invalid, new Set())).rejects.toThrow('invalid attachment cache limit');
    }
    await expect(store.clearDownloadedCache(new Set(['../outside']))).rejects.toThrow('invalid attachment sha256');
    expect(await store.verifyAttachment(file.reference.contentHash)).toBe(true);
  });

  it('does not charge a stale receipt against the budget or fail reads when it goes missing', async () => {
    const older = await cache('old');
    const recent = await cache('recent');
    await unlink(path.join(root, 'download-cache', `${recent.digest}.cache`));
    expect((await store.trimDownloadedCache(older.data.byteLength, new Set())).removedCount).toBe(0);
    expect(await store.verifyAttachment(older.reference.contentHash)).toBe(true);
    await store.getLocalPath(older.reference.contentHash);
    expect(await store.getLocalPath(recent.reference.contentHash)).not.toBeNull();
  });

  it('serializes concurrent clears and publication of the same bytes by the user', async () => {
    const file = await cache('now local');
    const other = await cache('download');
    const [first, second] = await Promise.all([
      store.clearDownloadedCache(new Set()),
      store.clearDownloadedCache(new Set()),
      store.save(file.reference, file.data),
    ]);
    expect(first.removedCount + second.removedCount).toBeLessThanOrEqual(2);
    expect(await store.getReference(other.reference.contentHash)).toBeNull();
    expect(await store.verifyAttachment(file.reference.contentHash)).toBe(true);
    expect((await store.clearDownloadedCache(new Set())).removedCount).toBe(0);
  });
});
