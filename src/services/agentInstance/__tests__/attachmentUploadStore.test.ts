import { DESKTOP_ATTACHMENT_UPLOAD_LIMITS } from '@/constants/agentAttachments';
// @vitest-environment node
import { createHash, randomUUID } from 'node:crypto';
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { attachmentFileSnapshot, openAttachmentFile } from '../attachmentFile';
import { DesktopAttachmentUploadStore } from '../attachmentUploadStore';
import { saveArtifactToDisk } from '../saveArtifactToDisk';

const bytes = (...values: number[]) => Uint8Array.from(values);
const digest = (data: Uint8Array): string => `sha256:${createHash('sha256').update(data).digest('hex')}`;

describe('DesktopAttachmentUploadStore', () => {
  let directory: string;
  let store: DesktopAttachmentUploadStore;

  beforeEach(async () => {
    directory = await mkdtemp(path.join(tmpdir(), 'tidgi-attachment-'));
    store = new DesktopAttachmentUploadStore(directory);
    await store.initialize();
  });

  afterEach(async () => {
    await store.dispose();
    await rm(directory, { recursive: true, force: true });
  });

  it('publishes a workspace report in chunks and verifies it before replacing a saved file', async () => {
    const data = Buffer.alloc(DESKTOP_ATTACHMENT_UPLOAD_LIMITS.chunkBytes + 123, 97);
    await writeFile(path.join(directory, 'report.html'), data);
    const ref = await store.importArtifact(directory, 'report.html');
    expect(ref).toEqual({ filename: 'report.html', mimeType: 'text/html', contentHash: digest(data), size: data.length });
    const source = (await store.getLocalPath(ref.contentHash))!;
    const target = path.join(directory, 'download.html');
    const { signal } = new AbortController();
    await writeFile(target, 'prior report');
    await expect(saveArtifactToDisk(source, target, { ...ref, contentHash: digest(bytes(1)) }, signal)).rejects.toThrow('hash_mismatch');
    expect(await readFile(target, 'utf8')).toBe('prior report');
    await saveArtifactToDisk(source, target, ref, signal);
    expect(digest(await readFile(target))).toBe(ref.contentHash);
    expect(await readdir(path.join(directory, 'staging'))).toEqual([]);
  });

  it.each(['read', 'touch'] as const)('rejects a same-size replacement of an open attachment during %s', async access => {
    const filename = path.join(directory, 'report.txt');
    await writeFile(filename, 'original');
    const handle = (await openAttachmentFile(filename, access))!;
    try {
      const initial = await attachmentFileSnapshot(handle, filename);
      expect(initial).toBeDefined();
      await rename(filename, path.join(directory, 'previous.txt'));
      await writeFile(filename, 'modified');
      expect(await attachmentFileSnapshot(handle, filename)).toBeUndefined();
      expect(await attachmentFileSnapshot(handle, filename, initial)).toBeUndefined();
    } finally {
      await handle.close();
    }
  });

  it('rejects out-of-workspace paths, redirected directories, hard links and cancellation without publishing', async () => {
    const root = path.join(directory, 'workspace');
    await mkdir(root);
    const outside = path.join(directory, 'outside.txt');
    await writeFile(outside, 'outside');
    await link(outside, path.join(root, 'link'));
    await symlink(directory, path.join(root, 'redirected'), 'junction');
    await expect(store.importArtifact(root, 'redirected/outside.txt')).rejects.toThrow('artifact_symlink_forbidden');
    await expect(store.importArtifact(root, '../outside.txt')).rejects.toThrow('outside_workspace');
    await expect(store.importArtifact(root, 'link')).rejects.toThrow('invalid_artifact_file');
    await expect(store.importArtifact(root, 'link', AbortSignal.abort())).rejects.toThrow();
    expect(await readdir(path.join(directory, 'blobs'))).toEqual([]);
  });

  it('commits contiguous chunks and exposes only bounded ranges', async () => {
    const data = bytes(1, 2, 3, 4, 5);
    const scope = {
      ...(await store.begin({
        conversationId: 'conversation-1',
        filename: 'test.bin',
        mimeType: 'application/octet-stream',
        totalBytes: data.byteLength,
        sha256: digest(data),
      })),
      conversationId: 'conversation-1',
    };
    await expect(store.write({ ...scope, offset: 0, data: data.slice(0, 2) })).resolves.toEqual({ nextOffset: 2 });
    await expect(store.write({ ...scope, offset: 2, data: data.slice(2) })).resolves.toEqual({ nextOffset: 5 });
    const reference = await store.commit(scope);

    expect(reference).toEqual({
      contentHash: digest(data),
      filename: 'test.bin',
      mimeType: 'application/octet-stream',
      size: 5,
    });
    await expect(store.getReference(reference.contentHash)).resolves.toEqual(reference);
    await expect(store.readRange(reference.contentHash, 1, 3)).resolves.toEqual(bytes(2, 3, 4));
    await expect(store.readRange(reference.contentHash, 5, 3)).resolves.toBeNull();
    expect(store.hasCommittedScope('conversation-1', reference)).toBe(true);
    expect(store.hasCommittedScope('conversation-2', reference)).toBe(false);
    expect(store.hasCommittedScope('conversation-1', reference)).toBe(true);
    expect(store.consumeCommittedScope('conversation-1', reference)).toBe(true);
    expect(store.hasCommittedScope('conversation-1', reference)).toBe(false);
    expect(store.consumeCommittedScope('conversation-1', reference)).toBe(false);
  });

  it('serializes concurrent chunks so every accepted offset is hashed and persisted in order', async () => {
    const data = bytes(1, 2);
    const scope = {
      ...(await store.begin({
        conversationId: 'conversation-1',
        filename: 'concurrent.bin',
        mimeType: 'application/octet-stream',
        totalBytes: data.byteLength,
      })),
      conversationId: 'conversation-1',
    };

    const first = store.write({ ...scope, offset: 0, data: data.slice(0, 1) });
    const second = store.write({ ...scope, offset: 1, data: data.slice(1) });

    await expect(Promise.all([first, second])).resolves.toEqual([{ nextOffset: 1 }, { nextOffset: 2 }]);
    const reference = await store.commit(scope);
    expect(reference.contentHash).toBe(digest(data));
    await expect(store.readRange(reference.contentHash, 0, data.byteLength)).resolves.toEqual(data);
  });

  it('waits for a queued final chunk before committing', async () => {
    const data = bytes(4);
    const scope = {
      ...(await store.begin({
        conversationId: 'conversation-1',
        filename: 'queued-commit.bin',
        mimeType: 'application/octet-stream',
        totalBytes: data.byteLength,
      })),
      conversationId: 'conversation-1',
    };

    const write = store.write({ ...scope, offset: 0, data });
    const commit = store.commit(scope);

    await expect(write).resolves.toEqual({ nextOffset: data.byteLength });
    await expect(commit).resolves.toMatchObject({ contentHash: digest(data), size: data.byteLength });
  });

  it('rejects oversized chunks, total sizes and non-contiguous offsets', async () => {
    const maximum = await store.begin({
      conversationId: 'conversation-1',
      filename: 'maximum.bin',
      mimeType: 'application/octet-stream',
      totalBytes: DESKTOP_ATTACHMENT_UPLOAD_LIMITS.totalBytes,
    });
    await store.abort({ ...maximum, conversationId: 'conversation-1' });
    await expect(store.begin({
      conversationId: 'conversation-1',
      filename: 'large.bin',
      mimeType: 'application/octet-stream',
      totalBytes: DESKTOP_ATTACHMENT_UPLOAD_LIMITS.totalBytes + 1,
    })).rejects.toThrow('total size');

    const scope = {
      ...(await store.begin({
        conversationId: 'conversation-1',
        filename: 'chunk.bin',
        mimeType: 'application/octet-stream',
        totalBytes: DESKTOP_ATTACHMENT_UPLOAD_LIMITS.chunkBytes + 1,
      })),
      conversationId: 'conversation-1',
    };
    await expect(store.write({
      ...scope,
      offset: 0,
      data: new Uint8Array(DESKTOP_ATTACHMENT_UPLOAD_LIMITS.chunkBytes + 1),
    })).rejects.toThrow('chunk size');
    await expect(store.write({ ...scope, offset: 1, data: bytes(1) })).rejects.toThrow('offset');
  });

  it('cleans up a hash mismatch without granting a scope', async () => {
    const data = bytes(1, 2, 3);
    const scope = {
      ...(await store.begin({
        conversationId: 'conversation-1',
        filename: 'bad.bin',
        mimeType: 'application/octet-stream',
        totalBytes: data.byteLength,
        sha256: '0'.repeat(64),
      })),
      conversationId: 'conversation-1',
    };
    await store.write({ ...scope, offset: 0, data });
    await expect(store.commit(scope)).rejects.toThrow('sha256 mismatch');
    await expect(store.getReference(digest(data))).resolves.toBeNull();
    expect(store.consumeCommittedScope('conversation-1', {
      contentHash: digest(data),
      filename: 'bad.bin',
      mimeType: 'application/octet-stream',
      size: data.byteLength,
    })).toBe(false);
  });

  it('never permits another conversation to mutate or consume an upload', async () => {
    const scope = {
      ...(await store.begin({
        conversationId: 'conversation-1',
        filename: 'scoped.bin',
        mimeType: 'application/octet-stream',
        totalBytes: 1,
      })),
      conversationId: 'conversation-1',
    };
    await expect(store.write({ ...scope, conversationId: 'conversation-2', offset: 0, data: bytes(1) })).rejects.toThrow('scope mismatch');
    await expect(store.abort({ ...scope, conversationId: 'conversation-2' })).rejects.toThrow('scope mismatch');
    await store.write({ ...scope, offset: 0, data: bytes(1) });
    const reference = await store.commit(scope);
    expect(store.consumeCommittedScope('conversation-2', reference)).toBe(false);
    expect(store.consumeCommittedScope('conversation-1', reference)).toBe(true);
  });

  it('revokes a late committed scope when abort follows commit', async () => {
    const scope = {
      ...(await store.begin({
        conversationId: 'conversation-1',
        filename: 'late.bin',
        mimeType: 'application/octet-stream',
        totalBytes: 1,
      })),
      conversationId: 'conversation-1',
    };
    await store.write({ ...scope, offset: 0, data: bytes(9) });
    const reference = await store.commit(scope);
    await store.abort(scope);
    expect(store.consumeCommittedScope('conversation-1', reference)).toBe(false);
  });

  it('releases only one conversation upload scope without deleting shared blobs', async () => {
    const activeScope = {
      ...(await store.begin({
        conversationId: 'conversation-1',
        filename: 'active.bin',
        mimeType: 'application/octet-stream',
        totalBytes: 2,
      })),
      conversationId: 'conversation-1',
    };
    await store.write({ ...activeScope, offset: 0, data: bytes(1) });

    const commitFor = async (conversationId: string, value: number) => {
      const scope = {
        ...(await store.begin({
          conversationId,
          filename: `${conversationId}.bin`,
          mimeType: 'application/octet-stream',
          totalBytes: 1,
        })),
        conversationId,
      };
      await store.write({ ...scope, offset: 0, data: bytes(value) });
      return { scope, reference: await store.commit(scope) };
    };
    const discarded = await commitFor('conversation-1', 2);
    const retained = await commitFor('conversation-2', 3);

    await store.releaseConversationScope('conversation-1');

    await expect(store.write({ ...activeScope, offset: 1, data: bytes(4) })).rejects.toThrow('unavailable');
    expect(store.consumeCommittedScope('conversation-1', discarded.reference)).toBe(false);
    expect(store.consumeCommittedScope('conversation-2', retained.reference)).toBe(true);
    await expect(store.getReference(discarded.reference.contentHash)).resolves.toEqual(discarded.reference);
  });

  it('does not consume a grant when the renderer tampers with reference metadata', async () => {
    const scope = {
      ...(await store.begin({
        conversationId: 'conversation-1',
        filename: 'trusted.bin',
        mimeType: 'application/octet-stream',
        totalBytes: 1,
      })),
      conversationId: 'conversation-1',
    };
    await store.write({ ...scope, offset: 0, data: bytes(3) });
    const reference = await store.commit(scope);
    expect(store.consumeCommittedScope('conversation-1', { ...reference, filename: 'forged.bin' })).toBe(false);
    expect(store.consumeCommittedScope('conversation-1', { ...reference, mimeType: 'text/plain' })).toBe(false);
    expect(store.consumeCommittedScope('conversation-1', { ...reference, size: 2 })).toBe(false);
    expect(store.consumeCommittedScope('conversation-1', reference)).toBe(true);
  });

  it('deduplicates identical content without replacing event-scoped metadata', async () => {
    const data = bytes(7, 8);
    const upload = async (filename: string) => {
      const scope = {
        ...(await store.begin({
          conversationId: 'conversation-1',
          filename,
          mimeType: 'application/octet-stream',
          totalBytes: data.byteLength,
        })),
        conversationId: 'conversation-1',
      };
      await store.write({ ...scope, offset: 0, data });
      return store.commit(scope);
    };
    const first = await upload('first.bin');
    const second = await upload('second.bin');
    expect(second).toEqual({ ...first, filename: 'second.bin' });
    await expect(store.getReference(first.contentHash)).resolves.toEqual(first);
  });

  it('removes only bounded, stale, regular staging artifacts at startup', async () => {
    const cleanupRoot = await mkdtemp(path.join(tmpdir(), 'tidgi-attachment-cleanup-'));
    const staging = path.join(cleanupRoot, 'staging');
    await mkdir(staging, { recursive: true });
    const stale = `${randomUUID()}.part`;
    const recent = `${randomUUID()}.json`;
    const unrelated = 'keep.txt';
    await Promise.all([
      writeFile(path.join(staging, stale), 'stale'),
      writeFile(path.join(staging, recent), 'recent'),
      writeFile(path.join(staging, unrelated), 'unrelated'),
    ]);
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(path.join(staging, stale), old, old);
    const cleanupStore = new DesktopAttachmentUploadStore(cleanupRoot);
    try {
      await cleanupStore.initialize();
      expect((await readdir(staging)).sort()).toEqual([recent, unrelated].sort());
    } finally {
      await cleanupStore.dispose();
      await rm(cleanupRoot, { recursive: true, force: true });
    }
  });
});
