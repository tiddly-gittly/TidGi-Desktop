import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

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

// OpenSSH forwards stdin to the remote command. Keep invitation data out of shell syntax and argv.
const connect = `set -eu
umask 077
export PATH="$HOME/.local/bin:$PATH"
state="$HOME/.memeloop"
if [ -e "$state/device-identity.json" ] && [ ! -s "$state/device-identity.json.pair" ]; then
  echo "Start Memeloop CLI 0.3.15 or later with the existing device identity and workspace." >&2
  exit 1
fi
if ! command -v memeloop >/dev/null; then
  PUPPETEER_SKIP_DOWNLOAD=1 npm install -g --prefix "$HOME/.local" --omit=dev --no-audit --no-fund memeloop-cli@0.3.15 </dev/null >&2
fi
if [ ! -e "$state/device-identity.json" ]; then
  mkdir -p "$state/node"
  cd "$state/node"
  if mkdir .starting 2>/dev/null; then
    trap 'rmdir .starting' EXIT
    nohup memeloop start --data-dir "$PWD" </dev/null >>daemon.log 2>&1 &
    pid=$!
  fi
  for i in $(seq 1 60); do
    [ -s "$state/device-identity.json.pair" ] && break
    if [ -n "\${pid:-}" ]; then kill -0 "$pid"; fi
    sleep 1
  done
  if [ -n "\${pid:-}" ]; then rmdir .starting; trap - EXIT; fi
fi
exec memeloop device pair -`;

export async function pairViaSsh(target: string, invite: string): Promise<string> {
  if (!sshTarget.test(target) || target.startsWith('-')) throw new Error('Expected an SSH alias or user@host');
  const sshArguments = ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10', '--', target, connect];
  return new Promise((resolve, reject) => {
    const child = execFile('ssh', sshArguments, { windowsHide: true, timeout: 240_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout.trim());
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(invite);
  });
}
