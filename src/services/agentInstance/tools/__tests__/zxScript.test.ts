import { mergeDesktopAgentToolsIntoFrameworkConfig } from '@services/agentDefinition/frameworkConfig';
import { container } from '@services/container';
import { NativeService } from '@services/native';
import type { INativeService } from '@services/native/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import { type IZxWorkerMessage, ZxWorkerControlActions } from '@services/wiki/interface';
import { executeScriptInTWContext, executeScriptInZxScriptContext } from '@services/wiki/plugin/zxPlugin';
import type { WikiWorker } from '@services/wiki/wikiWorker';
import { createHooksWithPlugins, defineTool, type PromptConcatTool } from 'memeloop';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NEVER, type Observable, of } from 'rxjs';
import type { ITiddlyWiki } from 'tiddlywiki';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { zxScriptDefinition } from '../zxScript';

const native = container.get<INativeService>(serviceIdentifier.NativeService);
const originalExecute = native.executeZxScript$;
afterEach(() => {
  native.executeZxScript$ = originalExecute;
});

async function run(options: {
  enabled?: boolean;
  absent?: boolean;
  decision?: 'allow' | 'deny';
  approval?: { mode: 'auto' | 'confirm'; denyPatterns?: string[] };
  output?: Observable<IZxWorkerMessage>;
  fileName?: string;
  workspaceName?: string;
  timeoutMs?: number;
} = {}) {
  const pluginRegistry = new Map<string, PromptConcatTool>();
  defineTool(zxScriptDefinition, { pluginRegistry });
  const plugin = {
    id: 'desktop-zx',
    toolId: 'zxScript',
    enabled: options.enabled ?? true,
    ...(options.approval && { approval: options.approval }),
    ...(options.timeoutMs && { zxScriptParam: { defaultTimeoutMs: options.timeoutMs } }),
  };
  const config = mergeDesktopAgentToolsIntoFrameworkConfig({ prompts: [], plugins: options.absent ? [] : [plugin] }, undefined);
  const { hooks } = await createHooksWithPlugins(config, { pluginRegistry });
  const registerModelTool = vi.fn();
  const requestApproval = vi.fn().mockResolvedValue(options.decision ?? 'allow');
  const executeZxScript = vi.fn<WikiWorker['executeZxScript']>(() => options.output ?? of<IZxWorkerMessage[]>({ type: 'stdout', message: 'ok' }));
  const cancelZxScript = vi.fn().mockResolvedValue(undefined);
  const service = Object.assign(Object.create(NativeService.prototype) as NativeService, {
    wikiService: { getWorker: () => ({ executeZxScript, cancelZxScript }) },
  });
  native.executeZxScript$ = NativeService.prototype.executeZxScript$.bind(service);
  const messages: unknown[] = [{ role: 'assistant', turnId: 'turn-1' }];
  const agentFrameworkContext = {
    runtimeId: 'runtime-1',
    localNodeId: 'node-1',
    agent: { id: 'agent-1', messages },
    toolApprovals: { requestApproval },
    storage: { appendLocalEvent: (event: object) => ({ ...event, originSequence: 1, lamportClock: 1 }) },
  };
  await hooks.processPrompts.promise({ toolConfig: config.plugins[0], prompts: [], messages, agentFrameworkContext, registerModelTool });
  const parameters = { workspaceName: options.workspaceName ?? 'Test Wiki 1', script: 'console.log("ok")', ...(options.fileName && { fileName: options.fileName }) };
  await hooks.responseComplete.promise({
    agentFrameworkContext,
    agentFrameworkConfig: config,
    response: { status: 'done', content: '' },
    toolCalls: [{ found: true, toolCallId: 'call-1', toolId: 'zx-script', parameters, originalText: '' }],
    isParallel: false,
    requestId: 'request-1',
  });
  return { registerModelTool, requestApproval, executeZxScript, cancelZxScript, result: messages[1] };
}

describe('zx-script native tool', () => {
  it.each([{ enabled: false }, { absent: true }])('never offers or executes an unselected plugin: %o', async options => {
    const { registerModelTool, requestApproval, executeZxScript } = await run(options);
    expect(registerModelTool).not.toHaveBeenCalled();
    expect(requestApproval).not.toHaveBeenCalled();
    expect(executeZxScript).not.toHaveBeenCalled();
  });

  it('registers a metadata-only plugin, confirms by default and returns every block to the matching call', async () => {
    const startedAt = Date.now();
    const { registerModelTool, requestApproval, executeZxScript, result } = await run({
      output: of<IZxWorkerMessage[]>({ type: 'execution', message: 'source' }, { type: 'stdout', message: 'one' }, { type: 'control', actions: ZxWorkerControlActions.ended }, {
        type: 'stdout',
        message: 'two',
      }),
    });
    expect(registerModelTool).toHaveBeenCalledWith(expect.objectContaining({ name: 'zx-script', inputSchema: expect.any(Object) }));
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(executeZxScript).toHaveBeenCalledWith({ fileContent: 'console.log("ok")', fileName: 'agent-script.mjs' }, expect.any(String), expect.any(String), expect.any(Number));
    const deadlineAt = executeZxScript.mock.calls[0][3];
    expect(deadlineAt).toBeGreaterThanOrEqual(startedAt + 30_000);
    expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 30_000);
    expect(result).toMatchObject({ role: 'tool', parts: [{ toolCallId: 'call-1', result: 'one\ntwo', isError: false }] });
  });

  it.each([{ decision: 'deny' as const }, { approval: { mode: 'confirm' as const, denyPatterns: ['console'] } }, { fileName: '../outside.mjs' }, { workspaceName: 'missing' }])(
    'returns a failure without executing: %o',
    async options => {
      const { executeZxScript, result } = await run(options);
      expect(executeZxScript).not.toHaveBeenCalled();
      expect(result).toMatchObject({ role: 'tool', parts: [{ toolCallId: 'call-1', isError: true }] });
    },
  );

  it('honors explicit auto mode and returns stderr with the exit failure', async () => {
    const { requestApproval, result } = await run({
      approval: { mode: 'auto' },
      output: of<IZxWorkerMessage[]>({ type: 'stderr', message: 'bad input' }, { type: 'control', actions: ZxWorkerControlActions.error, message: 'exit 1' }),
    });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(result).toMatchObject({ parts: [{ isError: true, result: expect.stringContaining('bad input\nexit 1') }] });
  });

  it('does not wait forever for a stalled worker', async () => {
    const { result, cancelZxScript, executeZxScript } = await run({ timeoutMs: 10, output: NEVER });
    expect(cancelZxScript).toHaveBeenCalledWith(expect.any(String));
    expect(executeZxScript).toHaveBeenCalledWith(expect.any(Object), expect.any(String), cancelZxScript.mock.calls[0][0], expect.any(Number));
    expect(result).toMatchObject({ parts: [{ isError: true, result: expect.stringMatching(/timeout/i) }] });
  });

  it('interrupts synchronous wiki code and refuses to start another block after the deadline', () => {
    const observer = { next: vi.fn(), error: vi.fn(), complete: vi.fn() };
    const wiki = {} as ITiddlyWiki;
    const deadlineAt = Date.now() + 100;
    // Keep the loop finite even if the VM timeout regresses.
    const script = 'const end = Date.now() + 500; while (Date.now() < end) {} console.log("too late");';
    expect(() => {
      executeScriptInTWContext(script, observer, wiki, [], 0, deadlineAt);
    }).toThrow(/Script execution timed out after/u);
    expect(() => {
      executeScriptInTWContext('console.log("next")', observer, wiki, [], 1, Date.now() - 1);
    }).toThrow(/Script execution timed out/u);
    expect(observer.next).not.toHaveBeenCalled();
  });

  it('runs real MJS through the bundled zx CLI and rejects non-zero exit codes', async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'tidgi-zx-test-'));
    const paths = { filePathToExecute: path.join(directory, 'agent-script.mjs'), zxPath: path.resolve('node_modules/zx/build/cli.js') };
    const output: IZxWorkerMessage[] = [];
    const observer = { next: (message: IZxWorkerMessage) => output.push(message), error: vi.fn(), complete: vi.fn() };
    try {
      await executeScriptInZxScriptContext(paths, observer, 'const answer = await Promise.resolve(42); console.log(answer);', [], 0);
      expect(output.filter(message => message.type === 'stdout').map(message => message.message).join('').trim()).toBe('42');
      await expect(executeScriptInZxScriptContext(paths, observer, 'throw new Error("demo failure")', [], 0)).rejects.toThrow(/exited with code/);
      expect(output.some(message => message.type === 'stderr' && message.message.includes('demo failure'))).toBe(true);
      const controller = new AbortController();
      const abortObserver = {
        ...observer,
        next: (message: IZxWorkerMessage) => {
          if (message.type === 'stdout' && message.message.includes('ready')) controller.abort();
        },
      };
      const running = executeScriptInZxScriptContext(
        { ...paths, signal: controller.signal },
        abortObserver,
        'console.log("ready"); await new Promise(r => setTimeout(r, 5000));',
        [],
        0,
      );
      await expect(running).rejects.toThrow(/abort/i);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
