import { AgentDefinitionService } from '@services/agentDefinition';
import { getDefaultAgentDefinitionId } from '@services/agentDefinition/defaults';
import { resolveDesktopToolPolicy } from '@services/agentDefinition/toolPolicy';
import { container } from '@services/container';
import { NativeService } from '@services/native';
import type { INativeService } from '@services/native/interface';
import serviceIdentifier from '@services/serviceIdentifier';
import { type IWikiService, type IZxWorkerMessage, ZxWorkerControlActions } from '@services/wiki/interface';
import { executeScriptInTWContext, executeScriptInZxScriptContext, type IVariableContextList } from '@services/wiki/plugin/zxPlugin';
import type { WikiWorker } from '@services/wiki/wikiWorker';
import { createHooksWithPlugins, defineTool, type PromptConcatTool, ToolApprovalBroker, type ToolApprovalRequest, type ToolPolicy } from 'memeloop';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NEVER, Observable, of } from 'rxjs';
import type { ITiddlyWiki } from 'tiddlywiki';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { zxScriptDefinition } from '../zxScript';

const native = container.get<INativeService>(serviceIdentifier.NativeService);
const originalExecute = native.executeZxScript$;
const wikiService = container.get<IWikiService>(serviceIdentifier.Wiki);
const originalWorker = wikiService.getWorker;
afterEach(() => {
  native.executeZxScript$ = originalExecute;
  wikiService.getWorker = originalWorker;
});

async function run(options: {
  enabled?: boolean;
  absent?: boolean;
  decision?: 'allow' | 'deny';
  approval?: { mode: 'auto' | 'confirm'; denyPatterns?: string[]; allowPatterns?: string[] };
  output?: Observable<IZxWorkerMessage>;
  fileName?: string;
  target?: { workspaceId?: string; workspaceName?: string };
  timeoutMs?: number;
  noWorker?: boolean;
  executionPeerId?: string;
  requestPeerId?: string;
  missingRun?: boolean;
  moveOnApproval?: boolean;
  restartOnApproval?: boolean;
  cancelOnApproval?: boolean;
  controller?: AbortController;
  repeat?: boolean;
  builtin?: boolean;
} = {}) {
  const pluginRegistry = new Map<string, PromptConcatTool>();
  defineTool(zxScriptDefinition, { pluginRegistry });
  const parametersOverride = {
    ...(options.approval && { approval: options.approval }),
    ...(options.timeoutMs && { defaultTimeoutMs: options.timeoutMs }),
  };
  const builtin = options.builtin
    ? (await new AgentDefinitionService().getAgentTemplates()).find(definition => definition.id === getDefaultAgentDefinitionId())
    : undefined;
  const prompts = structuredClone(builtin?.contributions?.prompts ?? []);
  const resolved = resolveDesktopToolPolicy(builtin?.toolPolicy, {
    ...(options.enabled === false && { disabledTools: ['zxScript'] }),
    ...(!options.absent && { options: { zxScript: parametersOverride } }),
  });
  const toolPolicy: ToolPolicy = {
    disabledTools: resolved.disabledTools,
    options: options.absent && !options.builtin ? {} : { zxScript: resolved.options!.zxScript },
  };
  const { hooks, pluginConfigs } = await createHooksWithPlugins(toolPolicy, { pluginRegistry });
  const registerModelTool = vi.fn();
  let executionPeerId = options.executionPeerId ?? 'node-1';
  const executeZxScript = vi.fn<WikiWorker['executeZxScript']>(() => options.output ?? of<IZxWorkerMessage[]>({ type: 'stdout', message: 'ok' }));
  const cancelZxScript = vi.fn().mockResolvedValue(undefined);
  let worker = { executeZxScript, cancelZxScript } as unknown as WikiWorker;
  wikiService.getWorker = id => !options.noWorker && id === 'test-wiki-1' ? worker : undefined;
  const service = Object.assign(Object.create(NativeService.prototype) as NativeService, { wikiService });
  native.executeZxScript$ = NativeService.prototype.executeZxScript$.bind(service);
  const controller = options.controller ?? new AbortController();
  const toolApprovals = new ToolApprovalBroker({ runtimeId: 'runtime-1' });
  const requestApproval = vi.fn((request: ToolApprovalRequest) => {
    if (options.moveOnApproval) executionPeerId = 'other';
    if (options.restartOnApproval) worker = { ...worker };
    if (options.cancelOnApproval) {
      controller.abort();
      return;
    }
    const decision = options.repeat && executeZxScript.mock.calls.length > 0 ? 'deny' : options.decision ?? 'allow';
    toolApprovals.resolveApproval({ ...request, decision });
  });
  toolApprovals.onApprovalRequest(requestApproval);
  const messages: unknown[] = [{ role: 'assistant', turnId: 'turn-1' }];
  const workflowContext = {
    runtimeId: 'runtime-1',
    localNodeId: 'node-1',
    agent: { id: 'agent-1', messages, toolPolicy },
    operationSignal: controller.signal,
    toolApprovals,
    runStateStore: {
      get: async (runId: string) => options.missingRun ? undefined : { runId, conversationId: 'agent-1', requestPeerId: options.requestPeerId ?? 'node-1', state: 'running' },
    },
    storage: {
      getConversationMeta: async () => ({ conversationId: 'agent-1', executionPeerId }),
      appendLocalEvent: (event: object) => ({ ...event, originSequence: 1, lamportClock: 1 }),
    },
  };
  for (const toolConfig of pluginConfigs) {
    await hooks.processPrompts.promise({ toolConfig, toolPolicy, prompts, messages, workflowContext, registerModelTool });
  }
  const parameters = { ...(options.target ?? { workspaceId: 'test-wiki-1' }), script: 'console.log("ok")', ...(options.fileName && { fileName: options.fileName }) };
  await hooks.responseComplete.promise({
    workflowContext,
    toolPolicy,
    response: { status: 'done', content: '' },
    toolCalls: (options.repeat ? ['call-1', 'call-2'] : ['call-1']).map(toolCallId => ({ found: true, toolCallId, toolId: 'host-run-zx', parameters, originalText: '' })),
    isParallel: false,
    requestId: 'request-1',
  });
  expect(toolApprovals.getPendingApprovals()).toEqual([]);
  toolApprovals.dispose();
  return { registerModelTool, requestApproval, executeZxScript, cancelZxScript, result: messages[1], messages, prompts };
}

describe('host-run-zx native tool', () => {
  it.each([
    {},
    { workspaceName: 'Test Wiki 1' },
    { workspaceName: 'test-wiki-1' },
    { workspaceId: 'test-wiki-1', workspaceName: 'Test Wiki 1' },
    { workspaceId: 'Test Wiki 1' },
    { workspaceId: 'test-wiki-2' },
    { workspaceId: 'missing' },
  ])('rejects anything but an eligible workspaceId before approval: %o', async target => {
    const { requestApproval, executeZxScript, result } = await run({ target });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(executeZxScript).not.toHaveBeenCalled();
    expect(result).toMatchObject({ role: 'tool', parts: [{ toolCallId: 'call-1', isError: true }] });
  });

  it.each([{ executionPeerId: 'other' }, { executionPeerId: '' }, { noWorker: true }])('hides the tool and refuses stale calls without a local worker: %o', async options => {
    const { registerModelTool, requestApproval, executeZxScript, result } = await run(options);
    expect(registerModelTool).not.toHaveBeenCalled();
    expect(requestApproval).not.toHaveBeenCalled();
    expect(executeZxScript).not.toHaveBeenCalled();
    expect(result).toMatchObject({ role: 'tool', parts: [{ toolCallId: 'call-1', isError: true }] });
  });

  it.each([{ requestPeerId: 'remote' }, { missingRun: true }])('rejects an unverified requester on a local executor before approval: %o', async options => {
    const { requestApproval, executeZxScript, result } = await run(options);
    expect(requestApproval).not.toHaveBeenCalled();
    expect(executeZxScript).not.toHaveBeenCalled();
    expect(result).toMatchObject({ parts: [{ isError: true }] });
  });

  it.each([{ moveOnApproval: true }, { restartOnApproval: true }])('rechecks the execution target after approval: %o', async options => {
    const { registerModelTool, requestApproval, executeZxScript, result } = await run(options);
    expect(registerModelTool).toHaveBeenCalledOnce();
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(executeZxScript).not.toHaveBeenCalled();
    expect(result).toMatchObject({ parts: [{ isError: true }] });
  });

  it('requires separate broker decisions for identical calls and records each result', async () => {
    const { requestApproval, executeZxScript, messages } = await run({ builtin: true, repeat: true });
    const requests = requestApproval.mock.calls.map(([request]) => request);
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ runId: 'request-1', conversationId: 'agent-1', toolName: 'host-run-zx' });
    expect(requests[0].parameters).toEqual({ workspaceId: 'test-wiki-1', script: 'console.log("ok")', fileName: 'agent-script.mjs' });
    expect(requests[0].approvalId).not.toEqual(requests[1].approvalId);
    expect(executeZxScript).toHaveBeenCalledOnce();
    expect(messages[1]).toMatchObject({ parts: [{ toolCallId: 'call-1', isError: false }] });
    expect(messages[2]).toMatchObject({ parts: [{ toolCallId: 'call-2', isError: true }] });
  });

  it('cancels a pending approval without starting the worker', async () => {
    const { requestApproval, executeZxScript } = await run({ cancelOnApproval: true });
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(executeZxScript).not.toHaveBeenCalled();
  });

  it('forwards a running operation cancellation to the matching worker execution', async () => {
    const controller = new AbortController();
    const output = new Observable<IZxWorkerMessage>(() => {
      queueMicrotask(() => {
        controller.abort();
      });
    });
    const { executeZxScript, cancelZxScript } = await run({ controller, output });
    expect(executeZxScript).toHaveBeenCalledOnce();
    expect(cancelZxScript).toHaveBeenCalledWith(executeZxScript.mock.calls[0][2]);
  });

  it('offers a script-callable schema without duplicating the prompt only for a running Wiki', async () => {
    const enabled = await run({ builtin: true, absent: true });
    expect(enabled.registerModelTool).toHaveBeenCalledOnce();
    const prompt = enabled.prompts.find(item => item.text?.includes('## host-run-zx'));
    expect(prompt).toBeUndefined();
    expect(enabled.registerModelTool.mock.calls[0][1]).toEqual({ scriptCallable: true });
    const description = enabled.registerModelTool.mock.calls[0][0].inputSchema.description as string;
    expect(description).toContain('node:fs/promises');
    expect(JSON.stringify(enabled.registerModelTool.mock.calls[0][0].inputSchema)).toContain('/** tw */');
    expect(description).toContain('local ssh client');
    expect(description).toContain('configured host alias explicitly specified and authorized by the user');
    expect(description).toContain('one non-interactive SSH command per call for separate approval');
    expect(description).toContain('BatchMode=yes -o StrictHostKeyChecking=yes');
    expect(enabled.requestApproval).toHaveBeenCalledOnce();
    const unavailable = await run({ builtin: true, absent: true, noWorker: true });
    expect(unavailable.registerModelTool).not.toHaveBeenCalled();
    expect(unavailable.prompts.some(item => item.text?.includes('host-run-zx'))).toBe(false);
  });

  it.each([{ mode: 'auto' as const }, { mode: 'confirm' as const, allowPatterns: ['console'] }])('requires builtin confirmation despite %o', async approval => {
    const { requestApproval, executeZxScript, result } = await run({ builtin: true, approval, decision: 'deny' });
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(executeZxScript).not.toHaveBeenCalled();
    expect(result).toMatchObject({ parts: [{ isError: true, result: expect.stringContaining('denied by user') }] });
  });

  it.each([{ enabled: false }, { absent: true }])('never offers or executes an unselected tool: %o', async options => {
    const { registerModelTool, requestApproval, executeZxScript } = await run(options);
    expect(registerModelTool).not.toHaveBeenCalled();
    expect(requestApproval).not.toHaveBeenCalled();
    expect(executeZxScript).not.toHaveBeenCalled();
  });

  it('registers a metadata-only plugin, confirms by default and returns every block to the matching call', async () => {
    const { registerModelTool, requestApproval, executeZxScript, result } = await run({
      output: of<IZxWorkerMessage[]>({ type: 'execution', message: 'source' }, { type: 'stdout', message: 'one' }, { type: 'control', actions: ZxWorkerControlActions.ended }, {
        type: 'stdout',
        message: 'two',
      }),
    });
    expect(registerModelTool.mock.calls[0][0]).toMatchObject({
      name: 'host-run-zx',
      inputSchema: {
        description: expect.stringContaining('commands installed on this computer'),
        properties: { workspaceId: { enum: ['test-wiki-1'] } },
        required: ['workspaceId', 'script'],
        additionalProperties: false,
        examples: [{ workspaceId: 'test-wiki-1' }, { workspaceId: 'test-wiki-1' }],
      },
    });
    expect(JSON.stringify(registerModelTool.mock.calls[0][0].inputSchema)).not.toMatch(/workspaceName|Test Wiki 1/u);
    expect(requestApproval).toHaveBeenCalledOnce();
    expect(requestApproval).toHaveBeenCalledBefore(executeZxScript);
    expect(executeZxScript).toHaveBeenCalledWith({ fileContent: 'console.log("ok")', fileName: 'agent-script.mjs' }, expect.any(String), expect.any(String), undefined);
    expect(result).toMatchObject({ role: 'tool', parts: [{ toolCallId: 'call-1', result: 'one\ntwo', isError: false }] });
  });

  it.each([{ decision: 'deny' as const }, { approval: { mode: 'confirm' as const, denyPatterns: ['console'] } }, { fileName: '../outside.mjs' }])(
    'returns a failure without executing: %o',
    async options => {
      const { executeZxScript, result } = await run(options);
      expect(executeZxScript).not.toHaveBeenCalled();
      expect(result).toMatchObject({ role: 'tool', parts: [{ toolCallId: 'call-1', isError: true }] });
    },
  );

  it('requires review even for a saved auto plugin and returns stderr with the exit failure', async () => {
    const { requestApproval, result } = await run({
      approval: { mode: 'auto' },
      output: of<IZxWorkerMessage[]>({ type: 'stderr', message: 'bad input' }, { type: 'control', actions: ZxWorkerControlActions.error, message: 'exit 1' }),
    });
    expect(requestApproval).toHaveBeenCalledOnce();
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

  async function withZxScript(
    test: (fixture: {
      paths: { filePathToExecute: string; zxPath: string };
      observer: Parameters<typeof executeScriptInZxScriptContext>[1];
      output: IZxWorkerMessage[];
    }) => Promise<void>,
  ) {
    const directory = await mkdtemp(path.join(tmpdir(), 'tidgi-zx-test-'));
    const paths = { filePathToExecute: path.join(directory, 'agent-script.mjs'), zxPath: path.resolve('node_modules/zx/build/cli.js') };
    const output: IZxWorkerMessage[] = [];
    const observer = { next: (message: IZxWorkerMessage) => output.push(message), error: vi.fn(), complete: vi.fn() };
    try {
      await test({ paths, observer, output });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }

  it('passes variables between real zx scripts independently of stdout framing', async () => {
    await withZxScript(async ({ paths, observer, output }) => {
      const contexts: IVariableContextList = [];
      await executeScriptInZxScriptContext(paths, observer, 'const answer = await Promise.resolve(42); process.stdout.write(String(answer));', contexts, 0);
      expect(output.filter(message => message.type === 'stdout').map(message => message.message).join('').trim()).toBe('42');
      expect(contexts).toEqual([{ answer: '42' }]);
      output.length = 0;
      await executeScriptInZxScriptContext(paths, observer, 'process.stdout.write("zx-plugin-variables-map "); console.log(answer + 1);', contexts, 1);
      expect(output.filter(message => message.type === 'stdout').map(message => message.message).join('').trim()).toBe('zx-plugin-variables-map 43');
    });
  });

  it('runs real MJS and local commands through the bundled zx CLI', async () => {
    await withZxScript(async ({ paths, observer, output }) => {
      const localFile = path.join(path.dirname(paths.filePathToExecute), 'command-result.txt');
      const localScript = [
        'import { writeFile, readFile } from "node:fs/promises";',
        `const target = ${JSON.stringify(localFile)};`,
        'await writeFile(target, (await $`echo local-zx-test`).stdout.trim());',
        'console.log(await readFile(target, "utf8"));',
      ].join('\n');
      await executeScriptInZxScriptContext(paths, observer, localScript, [], 0);
      expect(await readFile(localFile, 'utf8')).toBe('local-zx-test');
      expect(output.some(message => message.type === 'stdout' && message.message.includes('local-zx-test'))).toBe(true);
    });
  });

  it('rejects non-zero zx exit codes', async () => {
    await withZxScript(async ({ paths, observer, output }) => {
      await expect(executeScriptInZxScriptContext(paths, observer, 'throw new Error("demo failure")', [], 0)).rejects.toThrow(/exited with code/);
      expect(output.some(message => message.type === 'stderr' && message.message.includes('demo failure'))).toBe(true);
    });
  });

  it('aborts a running zx child process', async () => {
    await withZxScript(async ({ paths, observer }) => {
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
    });
  });
});
