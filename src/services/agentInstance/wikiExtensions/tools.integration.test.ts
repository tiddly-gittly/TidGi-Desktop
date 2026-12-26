// @vitest-environment node
import { WikiChannel } from '@/constants/channels';
import { container } from '@services/container';
import type { wikiOperationRpc } from '@services/wiki/wikiOperations/executor/wikiOperationInServer';
import { createWorkerMethodProxy } from 'electron-ipc-cat/host';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { conversationCatalog, conversationHooks, type WikiToolServices } from './catalog';
import { WikiToolConsent } from './consent';

it('requires live authorization and disk acknowledgement across the Wiki worker RPC boundary', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tidgi-tool-worker-'));
  const file = (title: string) => path.join(directory, 'tiddlers', `${title}.tid`);
  await mkdir(path.join(directory, 'tiddlers'));
  await writeFile(path.join(directory, 'tiddlywiki.info'), JSON.stringify({ plugins: ['tiddlywiki/filesystem'] }));
  await writeFile(
    file('Tool'),
    'title: Tool\ntags: $:/tags/AI/Tool\nname: store\ndescription: Store\nparameters: {"type":"object"}\nkind: action\naction: Action\nresult: Result\n\n',
  );
  await writeFile(
    file('Action'),
    `title: Action

<$action-setfield $tiddler="Output" text="intermediate"/>
<$action-setfield $tiddler="Output" text=<<arg-message>>/>
<$action-setfield $tiddler="Second" text="second"/>
<$action-setfield $tiddler="$:/temp/marker" text="volatile"/>
<$action-deletetiddler $tiddler="Old"/>`,
  );
  await writeFile(file('Result'), 'title: Result\n\n<$text text={{Output}}/>');
  await writeFile(file('Old'), 'title: Old\n\noriginal');
  await writeFile(file('Guide'), 'title: Guide\ntags: $:/tags/AI/Prompt/Describe\n\nNotes');
  await writeFile(file('Review'), 'title: Review\ntags: $:/tags/AI/Hook\nai-hook: agent.beforeTurnEnd@1\nai-entry: Review.js\n\n');
  await writeFile(
    file('ReviewModule'),
    `title: Review.js
type: application/javascript
module-type: ai-hook

exports.execute = ({tools}, {$tw}) => tools.some(tool => tool.succeeded)
  ? {action: "continue", prompt: $tw.wiki.getTiddlerText("Guide")}
  : undefined;`,
  );
  const child = fork(new URL('./__fixtures__/toolWorker.ts', import.meta.url), [directory], {
    execArgv: ['--require', createRequire(import.meta.url).resolve('tsx/cjs')],
    env: { ...process.env, TSX_DISABLE_CACHE: '1' },
    serialization: 'advanced',
  });
  try {
    const worker = createWorkerMethodProxy<typeof wikiOperationRpc & { written(): Promise<boolean>; release(): Promise<void> }>({
      postMessage: message => child.send(message as object),
      on: child.on.bind(child),
    });
    const wiki = {
      getWorker: () => worker,
      wikiOperationInServer: (channel: string, _id: string, args: unknown[]): unknown => Reflect.apply(worker.wikiOperation, worker, [channel, ...args]),
    };
    const workspace = { id: 'notes', name: 'Notes', wikiFolderLocation: directory, readOnlyMode: true, hibernated: false };
    vi.spyOn(container, 'get').mockReturnValue({ ...wiki, get: async () => workspace });
    const confirm = vi.fn(async () => true);
    const disabledTools: string[] = [];
    const services = {
      wiki,
      getToolPolicy: async () => ({ disabledTools }),
      instances: { getAgentMetadata: async () => ({ executionPeerId: 'peer' }), getConversationWorkspace: async () => workspace.id },
      workspaces: { get: async () => workspace },
      consent: new WikiToolConsent(confirm),
    } as unknown as WikiToolServices;
    const verify = vi.fn(async () => true);
    const catalog = () => conversationCatalog(services, 'chat', 'peer', verify);
    const invocation = { conversationId: 'chat', runId: 'run', toolCallId: 'call' };
    const readonly = await catalog();
    const hooks = () => conversationHooks(services, 'chat', 'peer', verify);
    expect(await hooks()).toEqual([]);
    expect(readonly.map(tool => tool.name)).toEqual(['wiki_plugin_guide']);
    expect(readonly[0].guide).toBe('Guide: Notes');
    expect(readonly[0].description).not.toContain('Guide: Notes');
    expect(await readonly[0].execute({ pluginTitle: 'Guide' }, invocation)).toMatchObject({ pluginTitle: 'Guide' });
    workspace.readOnlyMode = false;
    const [tool] = await catalog();
    const run = () => tool.execute({ message: 'final' }, invocation);
    disabledTools.push(tool.name, 'wiki_plugin_guide');
    expect(await catalog()).toEqual([]);
    await expect(run()).rejects.toThrow('rpc_permission_denied');
    await expect(readonly[0].execute({ pluginTitle: 'Guide' }, invocation)).rejects.toThrow('rpc_permission_denied');
    expect(confirm).not.toHaveBeenCalled();
    disabledTools.length = 0;
    confirm.mockImplementationOnce(async () => {
      disabledTools.push(tool.name);
      return true;
    });
    await expect(run()).rejects.toThrow('rpc_permission_denied');
    services.consent.close('chat');
    disabledTools.length = 0;
    const [descriptor] = await worker.wikiOperation('listWikiTools');
    for (const method of ['runWikiTool', 'executeWikiTool', 'cancelWikiTool', 'constructor']) {
      await expect(Reflect.apply(worker.wikiOperation, worker, [method, 'call', descriptor, {}])).rejects.toThrow('no useful handler');
    }
    confirm.mockResolvedValueOnce(false);
    await expect(run()).rejects.toThrow('rpc_permission_denied');
    confirm.mockImplementationOnce(async () => {
      workspace.readOnlyMode = true;
      return true;
    });
    await expect(run()).rejects.toThrow('rpc_permission_denied');
    await expect(run()).rejects.toThrow('rpc_permission_denied');
    workspace.readOnlyMode = false;
    verify.mockResolvedValueOnce(false);
    await expect(run()).rejects.toThrow('rpc_permission_denied');
    expect(await worker.wikiOperation(WikiChannel.getTiddlerText, 'Output')).toBeUndefined();
    expect(await worker.wikiOperation(WikiChannel.getTiddlerText, 'Old')).toBe('original');
    const done = vi.fn();
    const result = run().then(value => {
      done();
      return value;
    });
    expect(await Promise.race([worker.written(), result.then(() => false)])).toBe(true);
    expect(await readFile(file('Output'), 'utf8')).toContain('final');
    expect(done).not.toHaveBeenCalled();
    await worker.release();
    expect(await result).toBe('final');
    expect(await readFile(file('Second'), 'utf8')).toContain('second');
    await expect(readFile(file('Old'))).rejects.toMatchObject({ code: 'ENOENT' });
    const [review] = await hooks();
    expect(review.descriptor.point).toBe('agent.beforeTurnEnd@1');
    expect(await review.invoke({ tools: [{ name: 'store', succeeded: 1, failed: 0 }] })).toEqual({ action: 'continue', prompt: 'Notes' });
    workspace.hibernated = true;
    expect(await hooks()).toEqual([]);
    await expect(review.invoke({ tools: [] })).rejects.toThrow('rpc_permission_denied');
  } finally {
    vi.restoreAllMocks();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);
