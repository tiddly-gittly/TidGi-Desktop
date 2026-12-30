import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

interface ILocalAsset {
  filePath: string;
  size: number;
  digest: string;
}

interface IReleaseAsset {
  id: number;
  name: string;
  size: number;
  digest: string | null;
  state: string;
}

interface IRelease {
  id: number;
  name: string | null;
  tag_name: string;
  draft: boolean;
  assets: IReleaseAsset[];
  html_url: string;
}

type Repository = { owner: string; repo: string };
type ReleaseTarget = Repository & { release_id: number };

// actions/github-script supplies Octokit; the draft runner needs no project dependencies.
interface IReleaseClient {
  paginate(method: unknown, options: Repository & { per_page: number }): Promise<IRelease[]>;
  rest: {
    repos: {
      listReleases: unknown;
      createRelease(options: Repository & { tag_name: string; name: string; draft: true; generate_release_notes: true }): Promise<{ data: IRelease }>;
      getRelease(options: ReleaseTarget): Promise<{ data: IRelease }>;
      deleteReleaseAsset(options: Repository & { asset_id: number }): Promise<unknown>;
      uploadReleaseAsset(options: ReleaseTarget & { name: string; headers: Record<string, string | number>; data: Buffer }): Promise<unknown>;
    };
  };
}

// Forge uses different architecture names for Debian and RPM packages.
const targets = {
  'linux-x64': [/^tidgi_[\w.~+-]+_amd64\.deb$/, /^tidgi-[\w.~+-]+\.x86_64\.rpm$/],
  'linux-arm64': [/^tidgi_[\w.~+-]+_arm64\.deb$/, /^tidgi-[\w.~+-]+\.arm64\.rpm$/],
  'mac-x64': [/^TidGi-darwin-x64-[\w.+-]+\.zip$/],
  'mac-arm64': [/^TidGi-darwin-arm64-[\w.+-]+\.zip$/],
  'win-x64': [/^Install-TidGi-Windows-x64\.exe$/, /^TidGi-win32-x64-[\w.+-]+\.msix$/],
  'win-arm64': [/^Install-TidGi-Windows-arm64\.exe$/, /^TidGi-win32-arm64-[\w.+-]+\.msix$/],
};

async function verifyAssets(root: string): Promise<Map<string, ILocalAsset>> {
  const assets = new Map<string, ILocalAsset>();
  assert.deepEqual((await readdir(root)).sort(), Object.keys(targets).map(target => `release-${target}`).sort(), 'Expected all six release artifacts');

  for (const [target, patterns] of Object.entries(targets)) {
    const directory = path.join(root, `release-${target}`);
    const manifest = `SHA256SUMS-${target}.txt`;
    const files = (await readdir(directory, { recursive: true, withFileTypes: true })).filter(entry => !entry.isDirectory());
    assert.equal(files.length, patterns.length + 1, `Unexpected file count for ${target}`);
    const checksums = new Map<string, string>();
    for (const file of files) {
      const { name } = file;
      assert(file.isFile() && !assets.has(name), `Invalid or duplicate asset: ${name}`);
      const filePath = path.join(file.parentPath, name);
      const bytes = await readFile(filePath);
      assert(bytes.length > 0, `Empty asset: ${name}`);
      const hash = createHash('sha256').update(bytes).digest('hex');
      assets.set(name, { filePath, size: bytes.length, digest: `sha256:${hash}` });
      if (name !== manifest) checksums.set(name, hash);
    }
    for (const pattern of patterns) {
      assert(files.some(file => pattern.test(file.name)), `Missing ${target} package matching ${pattern.source}`);
    }
    // Compare the entire canonical manifest, never use its contents as paths.
    const manifestAsset = assets.get(manifest);
    assert(manifestAsset, `Missing ${manifest}`);
    const actual = await readFile(manifestAsset.filePath, 'utf8');
    const lines = [...checksums.keys()].sort().map(name => `${checksums.get(name)}  ${name}`);
    assert.equal(actual, `${lines.join('\n')}\n`, `Invalid ${manifest}`);
  }
  return assets;
}

function matches(asset: IReleaseAsset, expected: ILocalAsset): boolean {
  return asset.state === 'uploaded' && asset.size === expected.size && asset.digest === expected.digest;
}

export async function updateDraft(github: IReleaseClient, repo: Repository, tag: string, root: string): Promise<void> {
  const assets = await verifyAssets(root);
  const { repos } = github.rest;
  // The by-tag endpoint only returns published releases. Drafts must be found by listing.
  const releases = await github.paginate(repos.listReleases, { ...repo, per_page: 100 });
  const candidates = releases.filter(release => release.tag_name === tag || release.name === tag);
  assert(candidates.length <= 1, `Multiple releases match ${tag}; resolve them manually`);
  const draft = candidates[0] ?? (await repos.createRelease({ ...repo, tag_name: tag, name: tag, draft: true, generate_release_notes: true })).data;
  const target = { ...repo, release_id: draft.id };

  function checkDraft(release: IRelease): void {
    assert(release.draft && release.tag_name === tag, `Refusing to change a published or mismatched release for ${tag}`);
    for (const asset of release.assets) {
      assert(assets.has(asset.name), `Unexpected draft asset: ${asset.name}; resolve it manually`);
    }
  }

  checkDraft(draft);
  for (const [name, expected] of assets) {
    const existing = draft.assets.find(asset => asset.name === name);
    if (existing && matches(existing, expected)) continue;
    // A maintainer could publish the draft while a previous large upload is in progress.
    checkDraft((await repos.getRelease(target)).data);
    if (existing) {
      await repos.deleteReleaseAsset({ ...repo, asset_id: existing.id });
      checkDraft((await repos.getRelease(target)).data);
    }
    await repos.uploadReleaseAsset({
      ...target,
      name,
      headers: { 'content-type': 'application/octet-stream', 'content-length': expected.size },
      data: await readFile(expected.filePath),
    });
  }

  const { data: result } = await repos.getRelease(target);
  checkDraft(result);
  assert.equal(result.assets.length, assets.size, 'Incomplete draft');
  for (const [name, expected] of assets) {
    assert(result.assets.some(asset => asset.name === name && matches(asset, expected)), `Invalid uploaded asset: ${name}`);
  }
  console.log(`Verified ${String(assets.size)} assets on ${result.html_url}`);
}
