/** @vitest-environment node */
import { describe, expect, it, vi } from 'vitest';
import { devDependencies } from '../../../../package.json';
import { pairViaSsh, wakeViaSsh } from '../sshPairing';

const { execFile } = vi.hoisted(() => ({ execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ execFile }));

function mockSsh(stdout: string) {
  const end = vi.fn();
  let command = '';
  execFile.mockImplementationOnce((_file: string, args: string[], _options: unknown, callback: (error: null, output: string, stderr: string) => void) => {
    command = args.at(-1)!;
    callback(null, stdout, '');
    return { stdin: { on: vi.fn(), end } };
  });
  return { end, command: () => command };
}

describe('SSH CLI bootstrap', () => {
  it('installs the pinned CLI only when missing and passes the invitation over stdin', async () => {
    const version = devDependencies['memeloop-cli'];
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    const ssh = mockSsh('{"peerId":"peer1"}\n123456\n');
    await expect(pairViaSsh('alice@build', 'test-invite')).resolves.toEqual({ peerId: 'peer1', code: '123456' });
    expect(ssh.command()).toContain('if ! command -v memeloop >/dev/null; then');
    expect(ssh.command()).toContain(`npm install -g --prefix "$HOME/.memeloop/cli" --omit=dev --no-audit --no-fund memeloop-cli@${version} </dev/null >&2`);
    expect(ssh.command()).toContain('memeloop remote ensure </dev/null\nexec memeloop device pair -');
    expect(ssh.command()).not.toContain('test-invite');
    expect(ssh.end).toHaveBeenCalledExactlyOnceWith('test-invite');
  });

  it('reuses the installed CLI during background recovery without installing or pairing', async () => {
    const ssh = mockSsh('{"peerId":"peer1","multiaddrs":[]}');
    await wakeViaSsh('alice@build', 'peer1', new AbortController().signal);
    expect(ssh.command()).toContain('exec memeloop remote ensure --peer peer1');
    expect(ssh.command()).toContain('$HOME/.memeloop/cli/bin');
    expect(ssh.command()).not.toMatch(/npm install|device pair/);
    expect(ssh.end).toHaveBeenCalledExactlyOnceWith('');
  });
});
