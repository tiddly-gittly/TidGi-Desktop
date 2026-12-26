// @vitest-environment node
import * as transport from '@memeloop/libp2p';
import type { WikiGitRequest } from '@memeloop/libp2p';
import { Libp2pDeviceNetworkService as BrowserNetwork } from '@memeloop/libp2p/browser';
import type { IAuthenticationService } from '@services/auth/interface';
import type { IDatabaseService } from '@services/database/interface';
import type { IWikiService } from '@services/wiki/interface';
import { type IWikiWorkspace, wikiWorkspaceDefaultValues, WorkspaceType } from '@services/workspaces/interface';
import { setupEnvironment } from 'dugite';
import type { TrustedDeviceRecord } from 'memeloop';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { DeviceNetworkService } from '../index';
import { DesktopWikiGitHost, wikiGitWorkspaceSource } from '../wikiGit';

vi.mock('electron', () => ({ app: { getName: () => 'Isolated Wiki host' } }));
vi.mock('@services/libs/authFileStore', () => ({ getLocalAuthStore: () => new Map() }));
vi.mock('../lanDiscovery', () => ({ publishLanDevice: () => () => {} }));
vi.mock('@memeloop/libp2p', async importOriginal => {
  const library = await importOriginal<typeof transport>();
  return {
    ...library,
    Libp2pDeviceNetworkService: class extends library.Libp2pDeviceNetworkService {
      constructor(options: transport.Libp2pDeviceNetworkServiceOptions) {
        super({ ...options, enableMdns: false, enableCircuitRelay: false, listen: { addresses: ['/ip4/127.0.0.1/tcp/0', '/ip4/127.0.0.1/tcp/0/ws'] } });
      }
    },
  };
});

async function fixture() {
  const parent = resolve(tmpdir());
  const root = await mkdtemp(join(parent, 'tidgi-wiki-git-'));
  const { gitLocation, env } = setupEnvironment({
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  }, { SystemRoot: process.env.SystemRoot, TEMP: root, TMP: root, TMPDIR: root });
  const git = async (...args: string[]) =>
    (await promisify(execFile)(gitLocation, args, {
      cwd: root,
      env,
      timeout: 15_000,
      windowsHide: true,
      encoding: 'buffer',
    })).stdout;
  const workspace: IWikiWorkspace = {
    ...wikiWorkspaceDefaultValues,
    id: 'wiki-1',
    wikiFolderLocation: join(root, 'wiki'),
    enableHTTPAPI: false,
  };
  const commit = async () => {
    const data = randomBytes(280 * 1024);
    await writeFile(join(root, 'wiki', 'test.bin'), data);
    await git('-C', 'wiki', 'add', 'test.bin');
    await git('-C', 'wiki', 'commit', '-m', 'fixture');
    return data;
  };
  const dispose = async () => {
    if (dirname(root) !== parent) throw new Error('invalid_test_directory');
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  };
  return { root, workspace, git, commit, dispose };
}

function pairedDevice(peerId: string): TrustedDeviceRecord {
  return { peerId, publicKeyMultibase: 'key', createdAt: 1, deviceName: 'Phone', platform: 'mobile', trustMode: 'local-pairing' };
}

it('does not inspect a stopped workspace after revocation wins the pending lookup', async () => {
  const host = new DesktopWikiGitHost(async () => undefined, pairedDevice);
  const pending = host.share('phone', 'stopped');
  host.revoke('phone', 'stopped');
  await expect(pending).rejects.toThrow('wiki_git_grant_cancelled');
  expect(host.list('phone')).toEqual([]);
  await expect(host.share('phone', 'stopped')).rejects.toThrow('wiki_git_independent_repository_required');
});

it('offers only running independent Wikis and lets a stopped Wiki be revoked without starting it', async () => {
  const { root, workspace, git, dispose } = await fixture();
  try {
    await git('init', '-b', 'main', 'wiki');
    workspace.name = 'Notes';
    const workspaces = [
      workspace,
      { ...workspace, id: 'stopped' },
      { ...workspace, id: 'sleeping', hibernated: true },
      { ...workspace, id: 'child', isSubWiki: true },
      { ...workspace, id: 'ancestor', gitRepoPath: '..' },
      { ...workspace, id: 'managed', gitManagedRelativePath: 'notes' },
      { ...workspace, id: 'html', workspaceType: WorkspaceType.html },
      { ...workspace, id: 'untracked', wikiFolderLocation: root },
    ];
    let running = true;
    const worker = {} as ReturnType<IWikiService['getWorker']>;
    const source = wikiGitWorkspaceSource({
      getWorkspacesAsList: async () => workspaces,
      get: async id => workspaces.find(entry => entry.id === id),
    }, { getWorker: id => running && id !== 'stopped' ? worker : undefined });
    const session = () => new DesktopWikiGitHost(source.getWikiGitWorkspace, pairedDevice);
    const host = session();
    expect(await source.listWikiGitCandidates()).toEqual([{ id: workspace.id, name: workspace.name }]);
    await expect(host.share('phone', 'stopped')).rejects.toThrow();
    const pending = host.share('phone', workspace.id);
    host.revoke();
    await expect(pending).rejects.toThrow('wiki_git_grant_cancelled');
    expect(host.list('phone')).toEqual([]);
    await host.share('phone', workspace.id);
    expect(session().list('phone')).toEqual([]);
    expect(host.list('other')).toEqual([]);
    running = false;
    expect(await source.listWikiGitCandidates()).toEqual([]);
    expect(await source.getWikiGitWorkspace(workspace.id)).toBeUndefined();
    expect(host.list('phone')).toEqual([workspace.id]);
    host.revoke('phone', workspace.id);
    expect(host.list('phone')).toEqual([]);
    await expect(host.share('phone', workspace.id)).rejects.toThrow();
  } finally {
    await dispose();
  }
});

it('requires an independent repo and binds a grant to its root, peer and pairing lifetime', async () => {
  const { root, workspace, git, commit, dispose } = await fixture();
  const record = pairedDevice('phone');
  const host = new DesktopWikiGitHost(async () => workspace, () => record);
  const access = { remotePeerId: 'phone', workspaceId: workspace.id, operation: 'advertise-upload-pack' as const, signal: new AbortController().signal };
  const share = () => host.share('phone', workspace.id);
  const read = () => buffer(host.read({ ...access, body: new Uint8Array() }));
  try {
    await git('init', '-b', 'main', 'wiki');
    await commit();
    workspace.enableHTTPAPI = true;
    await expect(read()).rejects.toThrow('wiki_git_denied');
    for (const override of [{ isSubWiki: true }, { hibernated: true }, { workspaceType: WorkspaceType.html }, { gitRepoPath: '..' }, { gitManagedRelativePath: 'notes' }]) {
      const saved = { ...workspace };
      Object.assign(workspace, override);
      await expect(share()).rejects.toThrow();
      Object.assign(workspace, saved);
    }
    workspace.wikiFolderLocation = join(root, 'wiki', 'child');
    await mkdir(workspace.wikiFolderLocation);
    await expect(share()).rejects.toThrow();
    await writeFile(join(workspace.wikiFolderLocation, '.git'), 'gitdir: ../.git\n');
    await expect(share()).rejects.toThrow();
    workspace.wikiFolderLocation = join(root, 'wiki');
    await share();
    expect((await read()).toString()).toContain('refs/heads/main');
    expect(host.authorize({ ...access, remotePeerId: 'other' })).toBe(false);
    expect(host.authorize({ ...access, workspaceId: 'other' })).toBe(false);
    await git('init', '-b', 'main', 'other');
    workspace.wikiFolderLocation = join(root, 'other');
    await expect(read()).rejects.toThrow('wiki_git_denied');
    workspace.wikiFolderLocation = join(root, 'wiki');
    record.createdAt++;
    expect(host.authorize(access)).toBe(false);
    record.trustMode = 'cloud-account';
    await expect(share()).rejects.toThrow('wiki_git_local_pairing_required');
  } finally {
    await dispose();
  }
}, 30_000);

it('rejects a moved bundle target before sending bytes and a same-OID branch switch before EOF', async () => {
  const { workspace, git, commit, dispose } = await fixture();
  const host = new DesktopWikiGitHost(async () => workspace, pairedDevice);
  try {
    await git('init', '-b', 'main', 'wiki');
    await commit();
    const have = (await git('-C', 'wiki', 'rev-parse', 'HEAD')).toString().trim();
    await commit();
    await host.share('phone', workspace.id);
    const prepare = async () => {
      const stream = await host.bundle({
        remotePeerId: 'phone',
        workspaceId: workspace.id,
        operation: 'fetch-bundle',
        have,
        signal: new AbortController().signal,
      });
      if (typeof stream === 'string') throw new Error(`unexpected status: ${stream}`);
      return stream;
    };

    // The ancestor check is complete but the lazy Git process has not started yet.
    const moved = await prepare();
    await commit();
    try {
      await expect(moved.next().then(chunk => chunk.done)).rejects.toThrow('wiki_git_target_changed');
    } finally {
      await moved.return(undefined);
    }

    // Pause the consumer after the first chunk. HEAD now names a different
    // branch at the very same commit, which an OID-only recheck would miss.
    const switched = await prepare();
    try {
      expect((await switched.next()).done).toBe(false);
      await git('-C', 'wiki', 'switch', '-c', 'other');
      await expect(buffer(switched)).rejects.toThrow('wiki_git_target_changed');
    } finally {
      await switched.return(undefined);
    }
  } finally {
    await dispose();
  }
}, 30_000);

it('serves only committed bytes over a separately authorized, paired Git stream and cuts access on revocation', async () => {
  const { root, workspace, git, commit, dispose } = await fixture();
  const settings = new Map<string, unknown>();
  const desktop = new DeviceNetworkService({} as IAuthenticationService, {
    getSetting: (key: string) => settings.get(key),
    setSetting: (key: string, value: unknown) => settings.set(key, value),
    immediatelyStoreSettingsToFile: async () => {},
  } as unknown as IDatabaseService);
  desktop.configureRuntime({ getWikiGitWorkspace: async id => id === workspace.id ? workspace : undefined });
  const identity = await transport.createDeviceIdentity('mobile', 'Test phone');
  const phone = new BrowserNetwork({ identity, enableCircuitRelay: false });
  const share = (enabled: boolean) => desktop.setWikiGitSharing(identity.peerId, workspace.id, enabled);
  try {
    await desktop.start();
    await expect(share(true)).rejects.toThrow('wiki_git_local_pairing_required');
    await phone.start();
    const owner = await desktop.getLocalDevice();
    const addresses = owner.multiaddrs!.filter(address => address.includes('/ws/'));
    const session = await phone.requestLocalPairing(owner.peerId, { multiaddrs: addresses });
    await desktop.acceptPairing(session.sessionId);
    await phone.acceptPairing(session.sessionId);
    const request = (body?: Uint8Array) => {
      const input: WikiGitRequest = body
        ? { workspaceId: workspace.id, operation: 'upload-pack', body }
        : { workspaceId: workspace.id, operation: 'advertise-upload-pack' };
      return transport.readWikiGit(phone, owner.peerId, input);
    };
    await git('init', '-b', 'main', 'wiki');
    const first = await commit();
    await writeFile(join(root, 'wiki', 'test.bin'), 'uncommitted');
    await expect(buffer(request())).rejects.toThrow();
    await share(true);
    expect(await desktop.listWikiGitSharing(identity.peerId)).toEqual([workspace.id]);
    const nonce = randomUUID();
    const server = createServer((incoming, outgoing) => {
      const advertise = incoming.method === 'GET' && incoming.url === '/test/info/refs?service=git-upload-pack';
      const upload = incoming.method === 'POST' && incoming.url === '/test/git-upload-pack';
      if ((!advertise && !upload) || incoming.headers['x-test'] !== nonce) {
        outgoing.writeHead(403).end();
        return;
      }
      const run = async () => {
        outgoing.setHeader('Content-Type', `application/x-git-upload-pack-${advertise ? 'advertisement' : 'result'}`);
        await pipeline(request(advertise ? undefined : await buffer(incoming)), outgoing);
      };
      void run().catch(() => {
        outgoing.destroy();
      });
    });
    server.listen(0, '127.0.0.1');
    try {
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('missing_test_listener');
      const flags = ['-c', 'protocol.version=0', '-c', `http.extraHeader=X-Test: ${nonce}`];
      await git(...flags, 'clone', `http://127.0.0.1:${address.port}/test`, 'client');
      expect((await readFile(join(root, 'client', 'test.bin'))).equals(first)).toBe(true);
      expect(await readFile(join(root, 'wiki', 'test.bin'), 'utf8')).toBe('uncommitted');
      const have = (await git('-C', 'client', 'rev-parse', 'HEAD')).toString().trim();
      const chunks: Uint8Array[] = [];
      const pull = (oid: string) =>
        transport.fetchWikiGitBundle(phone, owner.peerId, { workspaceId: workspace.id, have: oid }, async data => {
          chunks.push(data);
        });
      expect(await pull(have)).toBe('unchanged');
      expect(await pull('a'.repeat(40))).toBe('diverged');
      expect(chunks).toHaveLength(0);
      const second = await commit();
      expect(await pull(have)).toBe('downloaded');
      await writeFile(join(root, 'updates.bundle'), Buffer.concat(chunks));
      await git('-C', 'client', 'bundle', 'verify', '../updates.bundle');
      await git('-C', 'client', 'fetch', '../updates.bundle', 'refs/heads/main:refs/remotes/test/main');
      expect((await git('-C', 'client', 'show', 'refs/remotes/test/main:test.bin')).equals(second)).toBe(true);
      await git(...flags, '-C', 'client', 'fetch', 'origin');
      expect((await git('-C', 'client', 'show', 'origin/main:test.bin')).equals(second)).toBe(true);
      await git('-C', 'client', 'fsck', '--strict');

      // Change the checkout after negotiation, leaving the original ref and
      // PACK valid. The real peer must see a reset, not a successful download.
      const prepare = DesktopWikiGitHost.prototype.bundle;
      const hook = vi.spyOn(DesktopWikiGitHost.prototype, 'bundle').mockImplementationOnce(async function(this: DesktopWikiGitHost, request) {
        const stream = await prepare.call(this, request);
        await git('-C', 'wiki', 'switch', '-c', 'same-tip');
        return stream;
      });
      try {
        await expect(pull(have)).rejects.toThrow();
        expect((await git('-C', 'wiki', 'branch', '--show-current')).toString().trim()).toBe('same-tip');
      } finally {
        hook.mockRestore();
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }
    await share(false);
    await expect(buffer(request())).rejects.toThrow();
    await share(true);
    await desktop.removeTrustedDevice(identity.peerId);
    expect(await desktop.listWikiGitSharing(identity.peerId)).toEqual([]);
  } finally {
    await Promise.allSettled([phone.stop(), desktop.stop()]);
    await dispose();
  }
}, 40_000);
