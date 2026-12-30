// @vitest-environment node
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateReleaseChecksums, type ReleasePlatform } from '../releaseChecksums';
import { updateDraft } from '../releaseDraft';

const tag = 'v1.2.3';
const repo = { owner: 'example', repo: 'desktop' };
type Client = Parameters<typeof updateDraft>[0];
type Release = Awaited<ReturnType<Client['paginate']>>[number];

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'tidgi-draft-'));
  for (const arch of ['x64', 'arm64']) {
    const packages: Record<ReleasePlatform, string[]> = {
      linux: [`tidgi_1.2.3_${arch === 'x64' ? 'amd64' : arch}.deb`, `tidgi-1.2.3-1.${arch === 'x64' ? 'x86_64' : arch}.rpm`],
      mac: [`TidGi-darwin-${arch}-1.2.3.zip`],
      win: [`Install-TidGi-Windows-${arch}.exe`, `TidGi-win32-${arch}-1.2.3.msix`],
    };
    for (const platform of Object.keys(packages) as ReleasePlatform[]) {
      const target = `${platform}-${arch}`;
      const directory = path.join(root, `release-${target}`);
      await mkdir(path.join(directory, 'nested'), { recursive: true });
      for (const name of packages[platform]) await writeFile(path.join(directory, 'nested', name), name);
      await generateReleaseChecksums(directory, platform, arch, path.join(directory, `SHA256SUMS-${target}.txt`));
    }
  }
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function mockGitHub() {
  const draft: Release = { id: 42, tag_name: tag, name: tag, draft: true, assets: [], html_url: 'https://example.org/draft' };
  const releases: Release[] = [];
  const repos = {
    listReleases: vi.fn(),
    createRelease: vi.fn(() => {
      releases.push(draft);
      return Promise.resolve({ data: draft });
    }),
    getRelease: vi.fn(() => Promise.resolve({ data: draft })),
    deleteReleaseAsset: vi.fn(({ asset_id }: { asset_id: number }) => {
      draft.assets = draft.assets.filter(asset => asset.id !== asset_id);
      return Promise.resolve();
    }),
    uploadReleaseAsset: vi.fn(({ name, data }: { name: string; data: Buffer }) => {
      const digest = `sha256:${createHash('sha256').update(data).digest('hex')}`;
      draft.assets.push({ id: draft.assets.length + 1, name, digest, size: data.length, state: 'uploaded' });
      return Promise.resolve();
    }),
  };
  const github = { rest: { repos }, paginate: vi.fn(() => Promise.resolve(releases)) };
  return { draft, releases, repos, github, run: () => updateDraft(github, repo, tag, root) };
}

describe('release draft', () => {
  it('creates one verified draft, skips identical uploads and repairs only stale or missing assets by ID', async () => {
    const { run, repos, draft } = mockGitHub();
    await run();
    expect(repos.createRelease).toHaveBeenCalledWith({ ...repo, tag_name: tag, name: tag, draft: true, generate_release_notes: true });
    expect(draft.assets).toHaveLength(16);
    expect(draft.assets.filter(asset => asset.name.startsWith('SHA256SUMS-'))).toHaveLength(6);
    await run();
    expect(repos.uploadReleaseAsset).toHaveBeenCalledTimes(16);
    draft.assets[0].digest = 'sha256:stale';
    draft.assets.pop();
    await run();
    expect(repos.createRelease).toHaveBeenCalledTimes(1);
    expect(repos.deleteReleaseAsset).toHaveBeenCalledExactlyOnceWith({ ...repo, asset_id: 1 });
    expect(repos.uploadReleaseAsset).toHaveBeenCalledTimes(18);
    expect(repos.uploadReleaseAsset).toHaveBeenLastCalledWith(expect.objectContaining({ ...repo, release_id: 42 }));
  });

  it.each([
    ['missing target', 'release-win-arm64', undefined],
    ['missing manifest', 'release-linux-x64/SHA256SUMS-linux-x64.txt', undefined],
    ['extra file', 'release-win-x64/debug.nupkg', 'extra'],
    ['corrupt bytes', 'release-mac-arm64/nested/TidGi-darwin-arm64-1.2.3.zip', 'corrupt'],
    ['unsafe manifest', 'release-win-x64/SHA256SUMS-win-x64.txt', `${'a'.repeat(64)}  ../hidden.exe\n`],
  ])('rejects %s before accessing GitHub', async (_, file, contents) => {
    const { github, run } = mockGitHub();
    if (contents === undefined) await rm(path.join(root, file), { recursive: true });
    else await writeFile(path.join(root, file), contents);
    await expect(run()).rejects.toThrow();
    expect(github.paginate).not.toHaveBeenCalled();
  });

  it('rejects a correctly checksummed package for the wrong architecture', async () => {
    const { github, run } = mockGitHub();
    const directory = path.join(root, 'release-mac-arm64');
    await rename(path.join(directory, 'nested/TidGi-darwin-arm64-1.2.3.zip'), path.join(directory, 'TidGi-darwin-x64-1.2.4.zip'));
    await generateReleaseChecksums(directory, 'mac', 'arm64', path.join(directory, 'SHA256SUMS-mac-arm64.txt'));
    await expect(run()).rejects.toThrow('Missing mac-arm64 package');
    expect(github.paginate).not.toHaveBeenCalled();
  });

  it.each(['published', 'duplicate', 'same name with another tag', 'published during upload'])('fails closed: %s', async (scenario) => {
    const { draft, releases, repos, run } = mockGitHub();
    releases.push(draft);
    if (scenario === 'published') draft.draft = false;
    if (scenario === 'duplicate') releases.push({ ...draft, id: 43 });
    if (scenario === 'same name with another tag') draft.tag_name = 'v1.2.4';
    if (scenario === 'published during upload') repos.getRelease.mockResolvedValueOnce({ data: { ...draft, draft: false } });
    await expect(run()).rejects.toThrow(/Multiple releases|Refusing/);
    expect(repos.createRelease).not.toHaveBeenCalled();
    expect(repos.uploadReleaseAsset).not.toHaveBeenCalled();
    expect(repos.deleteReleaseAsset).not.toHaveBeenCalled();
  });

  it('fails if GitHub did not persist all 16 uploads', async () => {
    const { run, repos } = mockGitHub();
    repos.uploadReleaseAsset.mockResolvedValueOnce(undefined);
    await expect(run()).rejects.toThrow('Incomplete draft');
  });

  it('rejects a mismatched remote digest even if the byte count is correct', async () => {
    const { run, draft, repos } = mockGitHub();
    repos.uploadReleaseAsset.mockImplementationOnce(({ name, data }) => {
      draft.assets.push({ id: 1, name, digest: 'sha256:wrong', size: data.length, state: 'uploaded' });
      return Promise.resolve();
    });
    await expect(run()).rejects.toThrow('Invalid uploaded asset');
  });
});
