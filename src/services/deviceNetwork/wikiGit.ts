import type { WikiGitAccess, WikiGitHost } from '@memeloop/libp2p';
import type { IWikiService } from '@services/wiki/interface';
import type { IWorkspace, IWorkspaceService } from '@services/workspaces/interface';
import { isFolderWikiWorkspace } from '@services/workspaces/workspacePaths';
import { setupEnvironment } from 'dugite';
import type { TrustedDeviceRecord } from 'memeloop';
import { execFile, spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { WikiGitCandidate } from './interface';

export const wikiGitWorkspaceId = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}$/u;

interface Grant {
  peerId: string;
  workspaceId: string;
  pairedAt: number;
  publicKey: string;
  repository?: string;
  checking?: AbortController;
}

// Keep Dugite's packaged Git and exec path, but never inherit the invoking
// process's repository selectors, global Git configuration or credentials.
function gitEnvironment() {
  const { SystemRoot, TEMP, TMP, TMPDIR, LOCAL_GIT_DIRECTORY } = process.env;
  return setupEnvironment({
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
  }, { SystemRoot, TEMP, TMP, TMPDIR, LOCAL_GIT_DIRECTORY });
}

async function repositoryDirectory(workspace: IWorkspace | undefined, workspaceId: string) {
  if (
    !workspace || workspace.id !== workspaceId || !isFolderWikiWorkspace(workspace) || workspace.isSubWiki || workspace.hibernated ||
    (workspace.gitRepoPath && workspace.gitRepoPath !== '.') || workspace.gitManagedRelativePath || !isAbsolute(workspace.wikiFolderLocation)
  ) throw new Error('wiki_git_independent_repository_required');

  const root = await realpath(workspace.wikiFolderLocation);
  const git = join(root, '.git');
  const directory = await lstat(git, { bigint: true });
  if (root === dirname(root) || !directory.isDirectory() || directory.isSymbolicLink()) throw new Error('wiki_git_independent_repository_required');
  // No linked worktrees, borrowed object stores or redirected Git metadata.
  for (const name of ['objects', 'refs', 'config', 'HEAD']) {
    const path = join(git, name);
    if (relative(path, await realpath(path))) throw new Error('wiki_git_independent_repository_required');
  }
  for (const name of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates']) {
    const entry = await lstat(join(git, name)).catch((error: unknown) => {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (entry) throw new Error('wiki_git_independent_repository_required');
  }
  return { root, git, identity: `${root}:${directory.dev}:${directory.ino}` };
}

/** Check the live worker without waking a stopped Wiki or calling its HTTP API. */
export function wikiGitWorkspaceSource(workspaces: Pick<IWorkspaceService, 'get' | 'getWorkspacesAsList'>, wiki: Pick<IWikiService, 'getWorker'>) {
  return {
    async getWikiGitWorkspace(id: string) {
      const workspace = await workspaces.get(id);
      return wiki.getWorker(id) ? workspace : undefined;
    },
    async listWikiGitCandidates(): Promise<WikiGitCandidate[]> {
      const running = (await workspaces.getWorkspacesAsList()).filter(({ id }) => wikiGitWorkspaceId.test(id) && wiki.getWorker(id));
      // Only probe local metadata here. Spawn Git for the selected repository on grant and read.
      const candidates = await Promise.all(running.map(async workspace => {
        const { id, name } = workspace;
        try {
          await repositoryDirectory(workspace, id);
          if (wiki.getWorker(id)) return { id, name };
        } catch {
          // One inaccessible or unsupported repository must not hide other workspaces.
        }
      }));
      return candidates.filter(candidate => candidate !== undefined);
    },
  };
}

async function repository(getWorkspace: IWorkspaceService['get'], workspaceId: string, signal?: AbortSignal) {
  const workspace = await getWorkspace(workspaceId);
  signal?.throwIfAborted();
  const { root, git, identity } = await repositoryDirectory(workspace, workspaceId);
  signal?.throwIfAborted();
  const { gitLocation, env } = gitEnvironment();
  const { stdout } = await promisify(execFile)(gitLocation, [
    'rev-parse',
    '--path-format=absolute',
    '--show-toplevel',
    '--git-dir',
    '--git-common-dir',
    '--is-bare-repository',
  ], { cwd: root, env, signal, timeout: 5000, maxBuffer: 32 * 1024, windowsHide: true });
  const [top, actual, common, bare] = stdout.trimEnd().split(/\r?\n/u);
  if (bare !== 'false' || relative(root, resolve(top)) || relative(git, resolve(actual)) || relative(git, resolve(common))) {
    throw new Error('wiki_git_independent_repository_required');
  }
  return { root, identity };
}

// Git resolves the named ref when the lazy stream starts, after the ancestor
// check. Verify the v2 header's advertised tip before releasing any PACK bytes.
async function* checkedBundle(source: AsyncIterable<Buffer>, expectedReference: string, stillCurrent: () => Promise<boolean>) {
  let header: Buffer | undefined = Buffer.alloc(0);
  for await (const chunk of source) {
    if (!header) {
      yield chunk;
      continue;
    }
    header = header.length ? Buffer.concat([header, chunk]) : chunk;
    const end = header.indexOf('\n\n');
    if ((end < 0 ? header.length : end) > 64 * 1024) throw new Error('wiki_git_bundle_header_too_large');
    if (end < 0) continue;
    if (!header.toString('utf8', 0, end).endsWith(`\n${expectedReference}`)) throw new Error('wiki_git_target_changed');
    yield header;
    header = undefined;
  }
  // Never signal successful EOF if the checked-out branch changed mid-stream.
  if (header || !await stillCurrent()) throw new Error('wiki_git_target_changed');
}

/** Session-only grants. A device pairing or Wiki HTTP credential is never a Git grant. */
export class DesktopWikiGitHost implements WikiGitHost {
  private readonly grants = new Set<Grant>();

  constructor(
    private readonly getWorkspace: IWorkspaceService['get'],
    private readonly pairing: (peerId: string) => TrustedDeviceRecord | undefined,
  ) {}

  private current(grant: Grant): boolean {
    const record = this.pairing(grant.peerId);
    return record?.peerId === grant.peerId && record.trustMode === 'local-pairing' && record.revokedAt === undefined && !record.locallyUnpaired &&
      record.createdAt === grant.pairedAt && record.publicKeyMultibase === grant.publicKey;
  }

  public revoke(peerId?: string, workspaceId?: string): void {
    for (const grant of this.grants) {
      if ((peerId === undefined || peerId === grant.peerId) && (workspaceId === undefined || workspaceId === grant.workspaceId)) {
        this.grants.delete(grant);
        grant.checking?.abort(new Error('wiki_git_grant_cancelled'));
      }
    }
  }

  public async share(peerId: string, workspaceId: string): Promise<void> {
    const record = this.pairing(peerId);
    if (!record) throw new Error('wiki_git_local_pairing_required');
    const grant: Grant = { peerId, workspaceId, pairedAt: record.createdAt, publicKey: record.publicKeyMultibase };
    if (!this.current(grant)) throw new Error('wiki_git_local_pairing_required');
    this.revoke(peerId, workspaceId);
    const checking = new AbortController();
    grant.checking = checking;
    this.grants.add(grant);
    try {
      const repo = await repository(this.getWorkspace, workspaceId, checking.signal);
      if (!this.grants.has(grant) || !this.current(grant)) throw new Error('wiki_git_grant_cancelled');
      grant.repository = repo.identity;
    } catch (error) {
      this.grants.delete(grant);
      checking.signal.throwIfAborted();
      throw error;
    } finally {
      delete grant.checking;
    }
  }

  public list(peerId: string): string[] {
    return [...this.grants].filter(grant => grant.peerId === peerId && grant.repository && this.current(grant)).map(grant => grant.workspaceId);
  }

  private lookup({ remotePeerId, workspaceId, operation, signal }: WikiGitAccess) {
    if (signal.aborted || !['advertise-upload-pack', 'upload-pack', 'fetch-bundle'].includes(operation)) return undefined;
    return [...this.grants].find(grant => grant.peerId === remotePeerId && grant.workspaceId === workspaceId && grant.repository && this.current(grant));
  }

  public authorize(access: WikiGitAccess): boolean {
    return this.lookup(access) !== undefined;
  }

  private async authorizedRoot(request: WikiGitAccess) {
    const grant = this.lookup(request);
    if (!grant) throw new Error('wiki_git_denied');
    const repo = await repository(this.getWorkspace, request.workspaceId, request.signal);
    if (this.lookup(request) !== grant || grant.repository !== repo.identity) throw new Error('wiki_git_denied');
    return repo.root;
  }

  public async bundle(request: WikiGitAccess & { have: string }) {
    const root = await this.authorizedRoot(request);
    const { have, signal } = request;
    const { gitLocation, env } = gitEnvironment();
    const run = async (...gitArguments: string[]) => {
      const result = await promisify(execFile)(gitLocation, gitArguments, { cwd: root, env, signal, windowsHide: true, maxBuffer: 32 * 1024 });
      return result.stdout.trimEnd();
    };
    const readTarget = () => run('rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD');
    const target = await readTarget();
    const [head, branch] = target.split(/\r?\n/u);
    if (!branch?.startsWith('refs/heads/')) throw new Error('wiki_git_branch_required');
    if (have === head) return 'unchanged' as const;
    // A phone's HEAD is a boundary, never a request for an arbitrary object.
    try {
      await run('merge-base', '--is-ancestor', have, head);
    } catch (error) {
      if (error instanceof Error && 'code' in error && (error.code === 1 || error.code === 128)) return 'diverged' as const;
      throw error;
    }
    // JGit fetches the actual refs/heads/... name, not a HEAD-only bundle.
    const source = this.streamGit(root, ['bundle', 'create', '--version=2', '-', branch, `^${have}`], signal);
    return checkedBundle(source, `${head} ${branch}`, async () => await readTarget() === target);
  }

  public async *read(request: WikiGitAccess & { body: Uint8Array }): AsyncGenerator<Uint8Array> {
    const root = await this.authorizedRoot(request);
    const { signal, body, operation } = request;
    const advertise = operation === 'advertise-upload-pack';
    if (advertise) yield Buffer.from('001e# service=git-upload-pack\n0000');
    yield* this.streamGit(
      root,
      [
        '-c',
        'uploadpack.allowAnySHA1InWant=false',
        '-c',
        'uploadpack.allowTipSHA1InWant=false',
        '-c',
        'uploadpack.allowReachableSHA1InWant=false',
        'upload-pack',
        '--strict',
        '--stateless-rpc',
        ...(advertise ? ['--advertise-refs'] : []),
        '.git',
      ],
      signal,
      advertise ? undefined : body,
    );
  }

  private async *streamGit(root: string, gitArguments: string[], signal: AbortSignal, body?: Uint8Array) {
    signal.throwIfAborted();
    const { gitLocation, env } = gitEnvironment();
    const child = spawn(gitLocation, gitArguments, { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise<boolean>(finish => {
      child.once('error', () => {
        finish(false);
      });
      child.once('close', code => {
        finish(code === 0);
      });
    });
    const cancel = () => {
      child.stdout.destroy();
      child.kill();
    };
    child.stdin.on('error', cancel);
    signal.addEventListener('abort', cancel, { once: true });
    try {
      child.stdin.end(body);
      for await (const chunk of child.stdout) {
        signal.throwIfAborted();
        yield chunk as Buffer;
      }
      if (!await closed) throw new Error('wiki_git_upload_failed');
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', cancel);
      if (child.exitCode === null) cancel();
      await closed;
    }
  }
}
