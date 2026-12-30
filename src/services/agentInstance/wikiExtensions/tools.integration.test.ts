// @vitest-environment node
import { WikiChannel } from '@/constants/channels';
import { container } from '@services/container';
import type { wikiOperationRpc } from '@services/wiki/wikiOperations/executor/wikiOperationInServer';
import { createWorkerMethodProxy } from 'electron-ipc-cat/host';
import { runScript } from 'memeloop/scripts';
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
  const rows = Array.from({ length: 32 }, (_, index) => 'Row-' + String(index).padStart(2, '0'));
  await Promise.all(rows.map(title => writeFile(file(title), 'title: ' + title + '\ntags: Event\n\n')));
  await writeFile(
    file('SearchNotes'),
    `title: SearchNotes
tags: $:/tags/AI/Prompt/DataSource
language: zh-Hans
filter: [tag<category>sort[title]]
parameters: {"type":"object","properties":{"category":{"type":"string"}},"required":["category"],"additionalProperties":false}

`,
  );
  await writeFile(
    file('Schedule'),
    `title: Schedule
tags: $:/tags/AI/Prompt/Actions
description: Create a sample using caption
parameters: {"type":"object","properties":{"caption":{"type":"string"}},"required":["caption"],"additionalProperties":false}

<$action-setfield $tiddler="Breakfast" tags="Sample" text=<<caption>>/>`,
  );
  const modulePath = path.join(directory, 'tiddlers', 'Inspect.js');
  await writeFile(modulePath, 'exports.execute = ({title}, {$tw, workspaceId}) => [workspaceId, $tw.wiki.getTiddlerText(title)];');
  await writeFile(
    `${modulePath}.meta`,
    `title: Inspect.js
type: application/javascript
module-type: ai-tool
tags: $:/tags/AI/Tool
name: inspect
description: Inspect a note
language: en
parameters: {"type":"object","properties":{"title":{"type":"string"}},"required":["title"],"additionalProperties":false}
`,
  );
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
    const wiki = { getWorker: () => worker };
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
    expect(readonly.map(tool => tool.name)).toEqual(['wiki-catalog']);
    expect(readonly[0].guide).toBe('Wiki plugins (und):\n- Guide: Notes');
    expect(readonly[0].description).not.toContain('Guide: Notes');
    await expect(readonly[0].execute({}, invocation)).resolves.toMatchObject({
      items: [{ root: 'local', type: 'local', count: 3, next: { operation: 'browse', root: 'local' } }],
    });
    await expect(readonly[0].execute({ root: 'local', limit: 1 }, invocation)).resolves.toMatchObject({ total: 3, nextOffset: 1 });
    expect(await readonly[0].execute({ operation: 'read', root: 'local', title: 'Guide' }, invocation)).toMatchObject({ title: 'Guide', text: 'Notes' });
    workspace.readOnlyMode = false;
    const writable = await catalog();
    const tool = writable.find(item => item.name === 'store')!;
    const inspect = writable.find(item => item.name === 'inspect')!;
    const guide = writable.find(item => item.name === 'wiki-catalog')!;
    const schedule = writable.find(item => item.name === 'wiki-run-action')!;
    const search = writable.find(item => item.name === 'wiki-run-query')!;
    const direct = writable.find(item => item.name === 'wiki:action:Schedule')!;
    expect(direct.source).toEqual({ type: 'Actions', tiddlerTitle: 'Schedule', origin: 'local', language: 'und' });
    expect(inspect.source).toEqual({ type: 'ai-tool', tiddlerTitle: 'Inspect.js', origin: 'local', language: 'en' });
    await expect(direct.execute({ title: 'Other' }, invocation)).rejects.toThrow('Invalid Wiki tool arguments');
    for (const disabled of [direct.name, schedule.name]) {
      disabledTools.push(disabled);
      expect((await catalog()).some(entry => entry.name === direct.name)).toBe(false);
      await expect(direct.execute({ caption: 'blocked' }, invocation)).rejects.toThrow('rpc_permission_denied');
      await expect(schedule.execute({ title: 'Schedule', variables: { caption: 'blocked' } }, invocation)).rejects.toThrow('rpc_permission_denied');
      disabledTools.pop();
    }
    await expect(guide.execute({ operation: 'search' }, invocation)).rejects.toThrow('Invalid wiki-catalog arguments');
    await expect(schedule.execute({ title: 'Schedule', limit: 1 }, invocation)).rejects.toThrow('Invalid wiki-run-action arguments');
    await expect(search.execute({ title: 'SearchNotes', root: 'local' }, invocation)).rejects.toThrow('Invalid wiki-run-query arguments');
    expect(confirm).not.toHaveBeenCalled();
    const readModule = { operation: 'read', root: 'local', title: 'Inspect.js' };
    const other = { ...invocation, conversationId: 'other' };
    await expect(inspect.execute({ title: 'Guide' }, other)).rejects.toThrow('rpc_permission_denied');
    await expect(guide.execute(readModule, other)).rejects.toThrow('rpc_permission_denied');
    await expect(readonly[0].execute(readModule, invocation)).rejects.toThrow('rpc_permission_denied');
    await expect(guide.execute(readModule, invocation)).resolves.toMatchObject({ name: 'inspect', parameters: { required: ['title'] } });
    disabledTools.push(inspect.name);
    await expect(guide.execute(readModule, invocation)).rejects.toThrow('rpc_permission_denied');
    const restricted = await catalog();
    expect(restricted.some(item => item.name === inspect.name)).toBe(false);
    const filtered = restricted.find(item => item.name === guide.name)!;
    expect(filtered.revision).not.toBe(guide.revision);
    await expect(filtered.execute(readModule, invocation)).rejects.toThrow('unavailable');
    await expect(filtered.execute({ operation: 'search', query: 'inspect', fullText: true }, invocation)).resolves.toMatchObject({ total: 0 });
    disabledTools.length = 0;
    const run = () => tool.execute({ message: 'final' }, invocation);
    disabledTools.push(tool.name, inspect.name, 'wiki-catalog', 'wiki-run-query', 'wiki-run-action');
    expect(await catalog()).toEqual([]);
    await expect(inspect.execute({ title: 'Guide' }, invocation)).rejects.toThrow('rpc_permission_denied');
    await expect(run()).rejects.toThrow('rpc_permission_denied');
    await expect(readonly[0].execute({ operation: 'read', title: 'Guide' }, invocation)).rejects.toThrow('rpc_permission_denied');
    expect(confirm).not.toHaveBeenCalled();
    disabledTools.length = 0;
    confirm.mockImplementationOnce(async () => {
      disabledTools.push(tool.name);
      return true;
    });
    await expect(run()).rejects.toThrow('rpc_permission_denied');
    services.consent.close('chat');
    disabledTools.length = 0;
    const [descriptor] = await worker.listWikiTools();
    const privateMethods = [
      'listWikiTools',
      'runWikiTool',
      'executeWikiTool',
      'cancelWikiTool',
      'listWikiGuides',
      'readWikiGuide',
      'runWikiGuide',
      'listWikiHooks',
      'runWikiHook',
      'constructor',
    ];
    for (const method of privateMethods) {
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
    await expect(inspect.execute({ title: 'Output' }, invocation)).resolves.toEqual(['notes', 'final']);
    const action = { title: 'Schedule', variables: { caption: 'Breakfast at eight' } };
    confirm.mockResolvedValueOnce(false);
    await expect(schedule.execute(action, invocation)).rejects.toThrow('rpc_permission_denied');
    await expect(readFile(file('Breakfast'))).rejects.toMatchObject({ code: 'ENOENT' });
    confirm.mockImplementationOnce(async () => {
      action.title = 'Changed during approval';
      action.variables.caption = 'Changed during approval';
      return true;
    });
    await expect(schedule.execute(action, invocation)).resolves.toEqual({ invoked: true, outcome: 'unknown', title: 'Schedule' });
    expect(await readFile(file('Breakfast'), 'utf8')).toContain('Breakfast at eight');
    await expect(search.execute({ title: 'SearchNotes', variables: { category: 'Sample' } }, invocation)).resolves.toEqual({
      items: ['Breakfast'],
      total: 1,
    });
    disabledTools.push('wiki-catalog');
    const published = await catalog();
    const get = (name: string) => published.find(entry => entry.name === name);
    expect(get('wiki-catalog')).toBeUndefined();
    const query = get('wiki:query:SearchNotes')!;
    const page = { category: 'Event', offset: 25, limit: 25 };
    confirm.mockClear();
    await expect(query.execute({ offset: 25 }, invocation)).rejects.toThrow('Invalid Wiki tool arguments');
    await expect(query.execute({ ...page, extra: true }, invocation)).rejects.toThrow('Invalid Wiki tool arguments');
    await expect(query.execute(page, other)).rejects.toThrow('rpc_permission_denied');
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockImplementationOnce(async () => {
      disabledTools.push('wiki-run-query');
      return true;
    });
    await expect(query.execute(page, invocation)).rejects.toThrow('rpc_permission_denied');
    expect(confirm).toHaveBeenCalledOnce();
    disabledTools.pop();
    services.consent.close('chat');
    const resultFromScript = await runScript({
      tools: { list: () => published, get, call: (name, args, signal) => get(name)!.execute(args, { ...invocation, signal }) },
      script: `export default async ({ tools }) => {
        const discovery = await tools.search("Schedule");
        const [hit] = discovery.items;
        const query = (await tools.tree("wiki:local")).find(entry => entry.source.type === "DataSource");
        const action = await tools.call(hit.name, {caption: "Published directly"});
        const first = await tools.call(query.name, {category: "Event"});
        const last = await tools.call(query.name, {category: "Event", offset: first.nextOffset, limit: 25});
        return {hit, query, action, first, last, discovery, js: await tools.describe("inspect")};
      }`,
    });
    expect(resultFromScript).toMatchObject({
      hit: { source: direct.source },
      query: { source: { tiddlerTitle: 'SearchNotes' } },
      js: { source: inspect.source },
      action: { invoked: true, outcome: 'unknown', title: 'Schedule' },
      discovery: { total: 1, missed: published.length - 1, missedByLanguage: { en: 1, 'zh-Hans': 1, und: published.length - 3 } },
      first: { items: rows.slice(0, 25), total: 32, nextOffset: 25 },
      last: { items: rows.slice(25), total: 32 },
    });
    expect(resultFromScript).not.toHaveProperty('last.nextOffset');
    expect(await readFile(file('Breakfast'), 'utf8')).toContain('Published directly');
    workspace.readOnlyMode = true;
    await expect(direct.execute({ caption: 'blocked' }, invocation)).rejects.toThrow('rpc_permission_denied');
    workspace.readOnlyMode = false;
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
