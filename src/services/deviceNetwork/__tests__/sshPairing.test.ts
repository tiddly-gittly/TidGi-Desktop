/** @vitest-environment node */
import { describe, expect, it, vi } from 'vitest';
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
  it('installs exactly memeloop-cli 0.6.2 only when missing and passes the invitation over stdin', async () => {
    const ssh = mockSsh('{"peerId":"peer1"}\n123456\n');
    await expect(pairViaSsh('alice@build', 'test-invite')).resolves.toEqual({ peerId: 'peer1', code: '123456' });
    expect(ssh.command()).toContain([
      'if ! command -v memeloop >/dev/null; then',
      '  PUPPETEER_SKIP_DOWNLOAD=1 npm install -g --prefix "$HOME/.local" --omit=dev --no-audit --no-fund memeloop-cli@0.6.2 </dev/null >&2',
      'fi',
      'memeloop remote ensure </dev/null',
      'exec memeloop device pair -',
    ].join('\n'));
    expect(ssh.command()).not.toContain('test-invite');
    expect(ssh.end).toHaveBeenCalledExactlyOnceWith('test-invite');
  });

  it('reuses the installed CLI during background recovery without installing or pairing', async () => {
    const ssh = mockSsh('{"peerId":"peer1","multiaddrs":[]}');
    await wakeViaSsh('alice@build', 'peer1', new AbortController().signal);
    expect(ssh.command()).toContain('exec memeloop remote ensure --peer peer1');
    expect(ssh.command()).not.toMatch(/npm install|device pair/);
    expect(ssh.end).toHaveBeenCalledExactlyOnceWith('');
  });
});
