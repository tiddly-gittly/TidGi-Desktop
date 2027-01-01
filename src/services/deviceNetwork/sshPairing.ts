import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { devDependencies } from '../../../package.json';

const sshTarget = /^(?:[\w.-]+@)?[a-zA-Z0-9][\w.-]*$/;

export async function listSshTargets(config = join(homedir(), '.ssh', 'config')): Promise<string[]> {
  const contents = await readFile(config, 'utf8').catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw error;
  });
  const aliases = contents.split(/\r?\n/).flatMap(line => {
    const hosts = /^\s*Host(?:\s*=\s*|\s+)([^#]+)/i.exec(line)?.[1];
    return hosts?.trim().split(/\s+/).filter(host => sshTarget.test(host)) ?? [];
  });
  return [...new Set(aliases)];
}

// Only first-time setup installs software. Background recovery reuses the
// selected CLI, identity and paired device; it never sends a fresh invitation.
const environment = `set -eu
umask 077
export PATH="$HOME/.local/bin:$HOME/.memeloop/cli/bin:$PATH"`;

function connectCommand(): string {
  const version = devDependencies['memeloop-cli'];
  // Never interpolate a dependency range, local path or other shell input.
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('Expected an exact memeloop-cli release version');
  return `${environment}
if ! command -v memeloop >/dev/null; then
  PUPPETEER_SKIP_DOWNLOAD=1 npm install -g --prefix "$HOME/.memeloop/cli" --omit=dev --no-audit --no-fund memeloop-cli@${version} </dev/null >&2
  if mkdir -p "$HOME/.local/bin" 2>/dev/null && [ -w "$HOME/.local/bin" ] && [ ! -e "$HOME/.local/bin/memeloop" ] && [ ! -L "$HOME/.local/bin/memeloop" ]; then
    ln -s "$HOME/.memeloop/cli/bin/memeloop" "$HOME/.local/bin/memeloop"
  fi
fi
memeloop remote ensure </dev/null
exec memeloop device pair -`;
}

async function execute(target: string, command: string, input: string, signal?: AbortSignal): Promise<string> {
  if (!sshTarget.test(target) || target.startsWith('-')) throw new Error('Expected an SSH alias or user@host');
  const sshArguments = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', '--', target, command.replaceAll('\r\n', '\n')];
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', sshArguments, { windowsHide: true, timeout: 240_000, signal }, (error, stdout, stderr) => {
      if (!error) {
        resolve(stdout.trim());
        return;
      }
      if (signal?.aborted) {
        reject(new DOMException('SSH cancelled', 'AbortError'));
        return;
      }
      if (stderr.includes('ssh_device_identity_mismatch')) {
        reject(new Error('ssh_device_identity_mismatch'));
        return;
      }
      if (/unknown command ['"]ensure|memeloop: (?:command )?not found/i.test(stderr)) {
        reject(new Error('SSH: memeloop-cli >= 0.3.18 required'));
        return;
      }
      reject(new Error(error.killed ? 'ssh_timeout' : `ssh_connection_failed: ${error.code}`));
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(input);
  });
}

export async function pairViaSsh(target: string, invite: string) {
  const lines = (await execute(target, connectCommand(), invite)).split(/\r?\n/);
  const code = lines.at(-1)!;
  if (lines.length < 2 || !/^\d{6}$/.test(code)) throw new Error('ssh_pairing_failed');
  const { peerId } = JSON.parse(lines.at(-2)!) as { peerId: string };
  return { code, peerId };
}

export async function wakeViaSsh(target: string, peerId: string, signal: AbortSignal): Promise<string[]> {
  if (!/^[a-zA-Z0-9]+$/.test(peerId)) throw new Error('invalid_peer_id');
  const output = await execute(target, `${environment}\nexec memeloop remote ensure --peer ${peerId}`, '', signal);
  const status = JSON.parse(output) as { peerId: string; multiaddrs: string[] };
  if (status.peerId !== peerId) throw new Error('ssh_device_identity_mismatch');
  return status.multiaddrs.filter(address => !address.startsWith('/ip4/127.') && !address.startsWith('/ip6/::1/'));
}
