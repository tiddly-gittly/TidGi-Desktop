// @vitest-environment node
import { WikiChannel } from '@/constants/channels';
import { createWikiToolSchemas, type WikiToolName } from '@memeloop/tiddlywiki';
import { bootWiki } from '@memeloop/tiddlywiki/node';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import { wikiOperationScripts } from '@services/wiki/wikiOperations/executor/scripts/common';
import { resolveRegistryScriptTools, type WorkflowContext } from 'memeloop';
import { readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pairedDesktopTools } from '../../runtime/pairedLocations';
import { MemeLoopDesktopToolRegistry } from '../../runtime/toolRegistry';
import { backlinksDefinition } from '../backlinks';
import { defaultWikiFolder } from '../defaultWiki';
import { editTiddlerDefinition } from '../editTiddler';
import { getErrorsDefinition } from '../getErrors';
import { listTiddlersDefinition } from '../listTiddlers';
import { recentDefinition } from '../recent';
import { tocDefinition } from '../toc';
import { wikiCreateDefinition } from '../wikiCreate';
import { wikiOperationDefinition } from '../wikiOperation';
import { wikiSearchDefinition } from '../wikiSearch';
import { workspacesListDefinition } from '../workspacesList';

const isolatedData = await vi.hoisted(async () => {
  vi.resetModules();
  const { mkdtempDisposable } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  return mkdtempDisposable(join(tmpdir(), 'tidgi-agent-wiki-'));
});
vi.mock('@/constants/appPaths', () => ({ USER_DATA_FOLDER: isolatedData.path }));
afterAll(() => isolatedData.remove());

const groups = [
  wikiSearchDefinition,
  wikiOperationDefinition,
  editTiddlerDefinition,
  listTiddlersDefinition,
  backlinksDefinition,
  recentDefinition,
  tocDefinition,
  getErrorsDefinition,
  workspacesListDefinition,
  wikiCreateDefinition,
];
const main = { id: 'main', name: 'Same', wikiFolderLocation: '/main' };
const other = { ...main, id: 'other', wikiFolderLocation: '/other' };
const getWorkspacesAsList = vi.fn();
const getConversationWorkspace = vi.fn();
const wakeUpWorkspaceView = vi.fn();
const searchSimilar = vi.fn();
const generateEmbeddings = vi.fn();
let instance: Awaited<ReturnType<typeof bootWiki>>;

// Run Desktop's actual worker scripts on a disposable Wiki, with no browser or disk adaptor.
const rpc = vi.fn((channel: keyof typeof wikiOperationScripts, _id: string, args: string[], _signal: AbortSignal): unknown => {
  const script = (wikiOperationScripts[channel] as (...values: string[]) => string)(...args);
  return runInNewContext(`(() => {${script}})()`, { $tw: instance });
});

async function call(name: WikiToolName, parameters: Record<string, unknown> = {}, signal = new AbortController().signal) {
  const group = groups.find(group => group.llmToolSchemas?.[name]);
  const schema = group?.llmToolSchemas?.[name];
  if (!group || !schema) throw new Error(`Not registered: ${name}`);
  let result: unknown;
  await group.onResponseComplete?.({
    toolCall: { found: true, toolId: name, parameters },
    workflowContext: { agent: { id: 'chat' }, operationSignal: signal },
    async executeToolCall(toolName: string, execute: (input: unknown, signal: AbortSignal) => Promise<{ data: string }>) {
      expect(toolName).toBe(name);
      result = JSON.parse((await execute(schema.parse(parameters), signal)).data);
    },
  } as never);
  return result;
}

beforeAll(async () => {
  instance = await bootWiki({
    tiddlers: [
      { title: 'Menu A', tags: ['Food]'], type: 'text/plain', text: 'One ] +[all[]] ' },
      { title: 'Menu B', tags: ['Food]'], type: 'text/plain', text: 'Two' },
      { title: 'Other', tags: ['Food]'], type: 'text/plain' },
      { title: 'Menu C', tags: ['Food]'], text: '[[Menu A]]' },
      { title: 'Menu D', tags: ['Menu C'] },
      { title: '早餐', text: '日历中的早餐' },
      { title: '$:/plugins/decoy', text: 'Not a plugin' },
    ],
  });
  instance.wiki.addTiddler({ title: 'Installed', 'plugin-type': 'plugin', text: 'plugin body' });
});

beforeEach(() => {
  vi.clearAllMocks();
  wakeUpWorkspaceView.mockResolvedValue(undefined);
  getWorkspacesAsList.mockResolvedValue([main, other, { id: 'help', name: 'Help' }]);
  getConversationWorkspace.mockResolvedValue(main.id);
  const services = new Map<unknown, unknown>([
    [serviceIdentifier.Workspace, { getWorkspacesAsList }],
    [serviceIdentifier.WorkspaceView, { wakeUpWorkspaceView }],
    [serviceIdentifier.AgentInstance, { getConversationWorkspace }],
    [serviceIdentifier.Wiki, { wikiOperationInServer: rpc }],
    [serviceIdentifier.ExternalAPI, { getAIConfig: () => ({}) }],
    [serviceIdentifier.WikiEmbedding, { searchSimilar, generateEmbeddings, getEmbeddingStats: () => ({ totalEmbeddings: 3, totalNotes: 2 }) }],
  ]);
  vi.spyOn(container, 'get').mockImplementation(id => services.get(id));
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Desktop shared Wiki protocol', () => {
  it('lets a paired script discover the same tools and read from a sleeping Wiki without a model turn', async () => {
    const registry = new MemeLoopDesktopToolRegistry();
    const signal = new AbortController().signal;
    const context = {
      tools: pairedDesktopTools(registry),
      storage: { getConversationMeta: async () => null },
    } as unknown as WorkflowContext;
    try {
      const tools = await resolveRegistryScriptTools({
        context,
        conversationId: 'chat',
        invocation: { conversationId: 'chat', signal, toolCallId: 'paired' },
        permits: name => registry.canCallFromScript(name),
        check: () => {
          signal.throwIfAborted();
        },
      });
      expect(tools!.list().map(tool => tool.name)).toEqual(expect.arrayContaining([
        'folder-list',
        'wiki-list',
        'wiki-create',
        'tiddler-list',
        'tiddler-read',
        'tiddler-put',
        'conversation-get',
        'conversation-update',
      ]));
      getWorkspacesAsList.mockResolvedValue([{ ...main, hibernated: true }, other]);
      const catalog = await tools!.call('wiki-list', {}, signal);
      expect(catalog).toMatchObject({ workspaces: [{ workspaceId: 'main' }, { workspaceId: 'other' }] });
      expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
      wakeUpWorkspaceView.mockImplementationOnce(async () => {
        getWorkspacesAsList.mockResolvedValue([main, other]);
      });
      const query = { workspaceId: main.id, title: '早餐' };
      const remote = await tools!.call('tiddler-read', query, signal);
      expect(wakeUpWorkspaceView).toHaveBeenCalledExactlyOnceWith(main.id);
      expect(remote).toEqual(await call('tiddler-read', query));
    } finally {
      registry.dispose();
    }
  });

  it('advertises each shared name once, without an arbitrary action or operation dispatcher', async () => {
    const registerModelTool = vi.fn<(tool: { name: string; inputSchema: unknown }) => void>();
    for (const group of groups) await group.onProcessPrompts?.({ registerModelTool } as never);
    const schemas = createWikiToolSchemas({ searchModes: ['keyword', 'filter', 'vector'] });
    expect(registerModelTool.mock.calls.map(([tool]) => tool.name).sort()).toEqual(Object.keys(schemas).sort());
    // Desktop localizes annotations, but every shared validation constraint must remain identical.
    const constraints = (schema: unknown) =>
      JSON.parse(JSON.stringify(schema, (key, value: unknown) => typeof value === 'string' && (key === 'title' || key === 'description') ? undefined : value)) as unknown;
    for (const [tool] of registerModelTool.mock.calls) expect(constraints(tool.inputSchema)).toEqual(constraints(schemas[tool.name as WikiToolName]));
  });

  it('rejects legacy, ambiguous and malformed arguments before any RPC', async () => {
    await expect(call('tiddler-search', { mode: 'filter', query: 'foo' })).rejects.toThrow();
    await expect(call('tiddler-search', { query: 'foo', filter: '[all[]]' })).rejects.toThrow();
    await expect(call('tiddler-read', { title: 'Menu A', workspaceName: 'Same' })).rejects.toThrow();
    await expect(call('tiddler-put', { title: 'Foo' })).rejects.toThrow();
    await expect(call('tiddler-put', { title: 'Foo', text: '', fields: { title: 'Bar' } })).rejects.toThrow();
    await expect(call('tiddler-put', { title: 'Foo', text: '', fields: '{}' })).rejects.toThrow();
    await expect(call('tiddler-put', { title: 'Foo', text: '', operation: 'invokeActionString' })).rejects.toThrow();
    await expect(call('tiddler-list', { limit: 0 })).rejects.toThrow();
    await expect(call('wiki-list', { limit: 1 })).rejects.toThrow();
    await expect(call('wiki-create')).rejects.toThrow();
    await expect(call('wiki-create', { folder: '  ' })).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('forwards explicit page sizes above 100 to the Wiki worker', async () => {
    await expect(call('tiddler-list', { limit: 101, fields: ['title'] })).resolves.toMatchObject({ workspaceId: 'main', offset: 0 });
    expect(JSON.stringify(rpc.mock.calls)).toContain('limit[101]');
  });

  it('uses literal keyword search by default, and raw filters only in filter mode', async () => {
    await expect(call('tiddler-search', { query: '] +[all[]]' })).resolves.toEqual({
      workspaceId: 'main',
      mode: 'keyword',
      tiddlers: [{ title: 'Menu A', text: 'One ] +[all[]] ' }],
    });
    expect(getConversationWorkspace).toHaveBeenCalledWith('chat');
    await expect(call('tiddler-search', { query: 'menu b' })).resolves.toMatchObject({ tiddlers: [{ title: 'Menu B' }] });
    await expect(call('tiddler-search', { query: '日历' })).resolves.toMatchObject({ tiddlers: [{ title: '早餐' }] });
    await expect(call('tiddler-search', { query: 'No Such Keyword' })).resolves.toMatchObject({ tiddlers: [] });
    const tagged = await call('tiddler-search', { mode: 'keyword', query: 'Food]', limit: 2 });
    expect(tagged).toMatchObject({ tiddlers: [{ title: 'Menu A' }, { title: 'Menu B' }] });
    await expect(call('tiddler-search', { mode: 'filter', filter: '[prefix[Menu]sort[title]]', limit: 1 })).resolves.toMatchObject({
      mode: 'filter',
      tiddlers: [{ title: 'Menu A' }],
    });
    await expect(call('tiddler-search', { mode: 'filter', filter: '[unterminated' })).rejects.toThrow('Invalid TiddlyWiki filter');
  });

  it('combines filters, tag, type and prefix; projects only requested fields and pages consistently', async () => {
    const input = { filter: '[all[tiddlers]sort[title]]', tag: 'Food]', type: 'text/plain', prefix: 'Menu', limit: 1, fields: ['title', 'text'] };
    await expect(call('tiddler-list', input)).resolves.toEqual({
      workspaceId: 'main',
      items: [{ title: 'Menu A', text: 'One ] +[all[]] ' }],
      total: 2,
      offset: 0,
      nextOffset: 1,
    });
    await expect(call('tiddler-list', { ...input, offset: 1 })).resolves.toEqual({
      workspaceId: 'main',
      items: [{ title: 'Menu B', text: 'Two' }],
      total: 2,
      offset: 1,
    });
  });

  it('enumerates plugin tiddlers, not a path prefix or their executable contents', async () => {
    const result = await call('wiki-list-plugins');
    expect(result).toMatchObject({ items: expect.arrayContaining(['Installed']) });
    expect(JSON.stringify(result)).not.toMatch(/decoy|plugin body/u);
  });

  it('follows real backlinks and hierarchical tags', async () => {
    await expect(call('tiddler-backlinks', { title: 'Menu A' })).resolves.toMatchObject({ items: ['Menu C'] });
    await expect(call('tiddler-tree', { root: 'Menu C', depth: 1 })).resolves.toMatchObject({
      items: [{ title: 'Menu D', parent: 'Menu C', level: 1 }],
    });
  });

  it('writes complete fields, patches only one literal match, renders and deletes the note', async () => {
    const title = 'A ] +[all[]] note';
    const fields = { caption: 'Breakfast', type: 'text/plain' };
    const tags = ['My tag'];
    await call('tiddler-put', { title, text: 'aaa\ncoffee', tags, fields });
    await expect(call('tiddler-patch', { title, oldString: 'aa', newString: 'no' })).rejects.toThrow('multiple');
    await expect(call('tiddler-patch', { title, oldString: 'missing', newString: 'no' })).rejects.toThrow('not found');
    await expect(call('tiddler-patch', { title, oldString: 'coffee', newString: '$& tea' })).resolves.toMatchObject({
      type: 'edit-tiddler-diff',
      diffSummary: '@@ -2,1 +2,1 @@\n- coffee\n+ $& tea',
    });
    await expect(call('tiddler-read', { title })).resolves.toMatchObject({ tiddler: { ...fields, tags, title, text: 'aaa\n$& tea' } });
    await expect(call('tiddler-recent', { daysAgo: 1, limit: 1 })).resolves.toMatchObject({ items: [title] });
    await expect(call('tiddler-errors', { title })).resolves.toMatchObject({ checked: 1, items: [] });
    await call('tiddler-delete', { title });
    await expect(call('tiddler-read', { title })).rejects.toThrow('not found');
  });

  it('never selects a personal Wiki for missing, stale or cleared bindings, even when there is only one', async () => {
    await expect(call('wiki-list')).resolves.toEqual({
      workspaces: [{ workspaceId: 'main', title: 'Same' }, { workspaceId: 'other', title: 'Same' }],
    });
    getWorkspacesAsList.mockResolvedValueOnce([]);
    await expect(call('wiki-list')).resolves.toEqual({ workspaces: [] });
    getConversationWorkspace.mockResolvedValue(undefined);
    await expect(call('tiddler-delete', { title: 'Menu A' })).resolves.toMatchObject({ workspaceId: 'default', deleted: false });
    await expect(call('tiddler-list', { workspaceId: 'Same' })).rejects.toThrow('not found');
    await expect(call('tiddler-list', { workspaceId: 'help' })).rejects.toThrow('not found');
    getWorkspacesAsList.mockResolvedValue([main]);
    getConversationWorkspace.mockResolvedValueOnce('other').mockResolvedValueOnce(null);
    await expect(call('tiddler-list')).rejects.toThrow('not found');
    await expect(call('tiddler-list')).resolves.toEqual({ workspaceId: 'default', items: [], total: 0, offset: 0 });
    await expect(call('tiddler-read', { title: 'Menu A' })).resolves.toMatchObject({ workspaceId: 'default', found: false });
    await expect(call('tiddler-search', { query: 'Menu' })).resolves.toMatchObject({ workspaceId: 'default', tiddlers: [] });
    await expect(call('tiddler-patch', { title: 'Menu A', oldString: 'One', newString: 'Two' })).rejects.toThrow('not found');
    expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    await expect(call('tiddler-read', { workspaceId: 'main', title: 'Menu A' })).resolves.toMatchObject({ workspaceId: 'main' });
  });

  it('persists a private default on the first concurrent puts without opening a workspace or touching the only personal Wiki', async () => {
    const personal = { ...main, name: 'MemeLoop', hibernated: true };
    expect(defaultWikiFolder).toBe(path.join(isolatedData.path, 'meme-loop-default-wiki'));
    getWorkspacesAsList.mockResolvedValue([personal]);
    getConversationWorkspace.mockResolvedValue(null);
    const choices = await call('wiki-list');
    await call('tiddler-list');
    expect(await readdir(isolatedData.path)).toEqual([]);
    const note = { title: 'Private note', text: 'private body', tags: ['project'] };
    const writes = await Promise.all([call('tiddler-put', note), call('tiddler-put', { title: 'Second', text: 'second' })]);
    expect(writes).toEqual([expect.objectContaining({ workspaceId: 'default', ok: true }), expect.objectContaining({ workspaceId: 'default', ok: true })]);
    getConversationWorkspace.mockResolvedValue(undefined);
    await expect(call('tiddler-read', { title: note.title })).resolves.toMatchObject({ workspaceId: 'default', tiddler: note });
    await expect(call('tiddler-search', { query: 'private' })).resolves.toMatchObject({ tiddlers: [{ title: note.title }] });
    await expect(call('tiddler-list', { tag: 'project', fields: ['title'] })).resolves.toMatchObject({ items: [{ title: note.title }] });
    getConversationWorkspace.mockResolvedValue(main.id);
    await expect(call('tiddler-read', { workspaceId: 'default', title: note.title })).resolves.toMatchObject({ tiddler: note });
    await writeFile(path.join(defaultWikiFolder, 'tiddlywiki.info'), JSON.stringify({ description: 'Updated', plugins: [] }, null, 2));
    await call('tiddler-patch', { workspaceId: 'default', title: note.title, oldString: 'body', newString: 'update' });
    await expect(call('tiddler-delete', { workspaceId: 'default', title: 'Second' })).resolves.toMatchObject({ deleted: true });
    const reopened = await bootWiki({ path: defaultWikiFolder, filesystem: true });
    expect(reopened.wiki.getTiddler(note.title)?.fields).toMatchObject({ ...note, text: 'private update' });
    expect(reopened.wiki.getTiddler('Second')).toBeUndefined();
    await expect(call('wiki-list')).resolves.toEqual(choices);
    expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    getWorkspacesAsList.mockResolvedValue([{ ...personal, wikiFolderLocation: defaultWikiFolder }]);
    await expect(call('tiddler-put', { workspaceId: 'default', ...note })).rejects.toThrow('already registered');
  });

  it('lists sleeping Wikis without waking, then wakes only the explicitly selected worker for a read', async () => {
    const sleeping = [{ ...main, hibernated: true }, { ...other, hibernated: true }];
    getWorkspacesAsList.mockResolvedValueOnce(sleeping).mockResolvedValueOnce(sleeping);
    await expect(call('wiki-list')).resolves.toEqual({
      workspaces: [{ workspaceId: 'main', title: 'Same' }, { workspaceId: 'other', title: 'Same' }],
    });
    expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
    expect(rpc).not.toHaveBeenCalled();
    await expect(call('tiddler-read', { workspaceId: other.id, title: 'Menu A' })).resolves.toMatchObject({ workspaceId: other.id });
    expect(getConversationWorkspace).not.toHaveBeenCalled();
    expect(wakeUpWorkspaceView).toHaveBeenCalledExactlyOnceWith(other.id);
    expect(rpc.mock.calls[0][1]).toBe(other.id);
  });

  it('wakes the bound Wiki before writing and rechecks the binding and permissions', async () => {
    const sleeping = [{ ...other, hibernated: true }];
    getWorkspacesAsList.mockResolvedValueOnce(sleeping);
    getConversationWorkspace.mockResolvedValue(other.id);
    const input = { title: 'Awake', text: 'test' };
    await expect(call('tiddler-put', input)).resolves.toMatchObject({ workspaceId: other.id });
    expect(wakeUpWorkspaceView).toHaveBeenCalledExactlyOnceWith(other.id);
    expect(rpc.mock.calls[0][1]).toBe(other.id);
    rpc.mockClear();
    getWorkspacesAsList.mockResolvedValueOnce(sleeping);
    getConversationWorkspace.mockResolvedValueOnce(other.id).mockResolvedValueOnce(main.id);
    await expect(call('tiddler-put', input)).rejects.toThrow('changed');
    getWorkspacesAsList.mockResolvedValueOnce(sleeping).mockResolvedValueOnce([{ ...other, readOnlyMode: true }]);
    await expect(call('tiddler-put', input)).rejects.toThrow('writable');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('shares a pending wake across parent and child, and keeps sub-Wiki reads scoped', async () => {
    const child = { ...other, isSubWiki: true, mainWikiID: main.id };
    const sleeping = [main, child].map(item => ({ ...item, hibernated: true }));
    getWorkspacesAsList.mockResolvedValueOnce(sleeping).mockResolvedValueOnce(sleeping).mockResolvedValue([main, child]);
    const { promise, resolve } = Promise.withResolvers<undefined>();
    wakeUpWorkspaceView.mockReturnValueOnce(promise);
    const reads = [main, child].map(({ id }) => call('tiddler-list', { workspaceId: id }));
    await vi.waitFor(() => {
      expect(getWorkspacesAsList).toHaveBeenCalledTimes(2);
    });
    expect(rpc).not.toHaveBeenCalled();
    resolve(undefined);
    await Promise.all(reads);
    expect(wakeUpWorkspaceView).toHaveBeenCalledExactlyOnceWith(main.id);
    expect(rpc).toHaveBeenCalledWith(WikiChannel.runFilter, main.id, [
      expect.any(String),
      { wikiFolderLocation: child.wikiFolderLocation, excludedWikiFolderLocations: [] },
    ], expect.any(AbortSignal));
  });

  it('never dispatches after a failed wake, cancellation or folder replacement', async () => {
    const controller = new AbortController();
    const sleeping = [{ ...main, hibernated: true }];
    getWorkspacesAsList.mockResolvedValue(sleeping);
    wakeUpWorkspaceView.mockRejectedValueOnce(new Error('startup failed')).mockImplementationOnce(async () => {
      controller.abort();
    });
    await expect(call('tiddler-list')).rejects.toThrow('startup failed');
    await expect(call('tiddler-list', {}, controller.signal)).rejects.toThrow();
    getWorkspacesAsList.mockResolvedValueOnce(sleeping).mockResolvedValueOnce([{ ...main, wikiFolderLocation: '/changed' }]);
    await expect(call('tiddler-list')).rejects.toThrow('unavailable');
    expect(wakeUpWorkspaceView).toHaveBeenCalledTimes(3);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('forwards cancellation and refuses writes to read-only or still sleeping workspaces', async () => {
    const controller = new AbortController();
    controller.abort();
    await call('tiddler-delete', { title: 'Menu A' }, controller.signal);
    expect(getWorkspacesAsList).not.toHaveBeenCalled();
    getWorkspacesAsList.mockResolvedValueOnce([{ ...main, readOnlyMode: true, hibernated: true }]).mockResolvedValue([{ ...main, hibernated: true }]);
    await expect(call('tiddler-patch', { title: 'Menu A', oldString: 'One', newString: '' })).rejects.toThrow('writable');
    expect(wakeUpWorkspaceView).not.toHaveBeenCalled();
    await expect(call('tiddler-delete', { title: 'Menu A' })).rejects.toThrow('unavailable');
    getWorkspacesAsList.mockResolvedValueOnce([{ ...main, workspaceType: 'html' }]);
    await expect(call('tiddler-read', { title: 'Menu A' })).rejects.toThrow('folder Wiki');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects unowned titles before reading parent fields and refuses unscoped writes or rendering', async () => {
    const child = { ...other, isSubWiki: true, mainWikiID: main.id };
    const sibling = { ...child, id: 'sibling', wikiFolderLocation: '/other/sibling' };
    getWorkspacesAsList.mockResolvedValue([main, child, sibling]);
    const input = { workspaceId: child.id, title: 'Menu A' };
    rpc.mockReturnValueOnce([]);
    await expect(call('tiddler-read', input)).rejects.toThrow('not found');
    await expect(call('tiddler-errors', input)).rejects.toThrow('main Wiki');
    await expect(call('wiki-reindex', { workspaceId: child.id })).rejects.toThrow('main Wiki');
    await expect(call('tiddler-delete', input)).rejects.toThrow('writable');
    expect(rpc).toHaveBeenCalledExactlyOnceWith(
      WikiChannel.runFilter,
      main.id,
      [expect.any(String), { wikiFolderLocation: '/other', excludedWikiFolderLocations: ['/other/sibling'] }],
      expect.any(AbortSignal),
    );
  });

  it('uses only the selected vector index, deduplicates chunks and forwards reindex options', async () => {
    const record = { workspaceId: 'other', tiddlerTitle: 'Menu B' };
    searchSimilar.mockResolvedValue([
      { record: { workspaceId: 'main', tiddlerTitle: 'Menu A' }, similarity: 1 },
      { record, similarity: 0.95 },
      { record, similarity: 0.9 },
    ]);
    await expect(call('tiddler-search', { workspaceId: 'other', mode: 'vector', query: 'meal', threshold: 0.8, limit: 3 })).resolves.toEqual({
      workspaceId: 'other',
      mode: 'vector',
      tiddlers: [{ title: 'Menu B', text: 'Two', similarity: 0.95 }],
    });
    expect(searchSimilar).toHaveBeenCalledExactlyOnceWith('other', 'meal', {}, 3, 0.8);
    await expect(call('wiki-reindex', { forceUpdate: true })).resolves.toMatchObject({ totalEmbeddings: 3, totalNotes: 2 });
    expect(generateEmbeddings).toHaveBeenCalledExactlyOnceWith('main', {}, true);
  });
});
