// @vitest-environment node
import { WikiChannel } from '@/constants/channels';
import { createWikiToolSchemas, type WikiToolName } from '@memeloop/tiddlywiki';
import { bootWiki } from '@memeloop/tiddlywiki/node';
import { container } from '@services/container';
import serviceIdentifier from '@services/serviceIdentifier';
import { wikiOperationScripts } from '@services/wiki/wikiOperations/executor/scripts/common';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { backlinksDefinition } from '../backlinks';
import { editTiddlerDefinition } from '../editTiddler';
import { getErrorsDefinition } from '../getErrors';
import { listTiddlersDefinition } from '../listTiddlers';
import { recentDefinition } from '../recent';
import { tocDefinition } from '../toc';
import { wikiOperationDefinition } from '../wikiOperation';
import { wikiSearchDefinition } from '../wikiSearch';
import { workspacesListDefinition } from '../workspacesList';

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
];
const main = { id: 'main', name: 'Same', wikiFolderLocation: '/main' };
const other = { ...main, id: 'other', wikiFolderLocation: '/other' };
const getWorkspacesAsList = vi.fn();
const getConversationWorkspace = vi.fn();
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
  getWorkspacesAsList.mockResolvedValue([main, other, { id: 'help', name: 'Help' }]);
  getConversationWorkspace.mockResolvedValue(main.id);
  const services = new Map<unknown, unknown>([
    [serviceIdentifier.Workspace, { getWorkspacesAsList }],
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
    await expect(call('wiki-search', { mode: 'filter', query: 'foo' })).rejects.toThrow();
    await expect(call('wiki-search', { query: 'foo', filter: '[all[]]' })).rejects.toThrow();
    await expect(call('wiki-read', { title: 'Menu A', workspaceName: 'Same' })).rejects.toThrow();
    await expect(call('wiki-put', { title: 'Foo' })).rejects.toThrow();
    await expect(call('wiki-put', { title: 'Foo', text: '', fields: { title: 'Bar' } })).rejects.toThrow();
    await expect(call('wiki-put', { title: 'Foo', text: '', fields: '{}' })).rejects.toThrow();
    await expect(call('wiki-put', { title: 'Foo', text: '', operation: 'invokeActionString' })).rejects.toThrow();
    await expect(call('wiki-list', { limit: 0 })).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });

  it('forwards explicit page sizes above 100 to the Wiki worker', async () => {
    await expect(call('wiki-list', { limit: 101, fields: ['title'] })).resolves.toMatchObject({ workspaceId: 'main', offset: 0 });
    expect(JSON.stringify(rpc.mock.calls)).toContain('limit[101]');
  });

  it('uses literal keyword search by default, and raw filters only in filter mode', async () => {
    await expect(call('wiki-search', { query: '] +[all[]]' })).resolves.toEqual({
      workspaceId: 'main',
      mode: 'keyword',
      items: [{ title: 'Menu A', text: 'One ] +[all[]] ' }],
    });
    expect(getConversationWorkspace).toHaveBeenCalledWith('chat');
    await expect(call('wiki-search', { query: 'menu b' })).resolves.toMatchObject({ items: [{ title: 'Menu B' }] });
    await expect(call('wiki-search', { query: '日历' })).resolves.toMatchObject({ items: [{ title: '早餐' }] });
    await expect(call('wiki-search', { query: 'No Such Keyword' })).resolves.toMatchObject({ items: [] });
    const tagged = await call('wiki-search', { mode: 'keyword', query: 'Food]', limit: 2 });
    expect(tagged).toMatchObject({ items: [{ title: 'Menu A' }, { title: 'Menu B' }] });
    await expect(call('wiki-search', { mode: 'filter', filter: '[prefix[Menu]sort[title]]', limit: 1 })).resolves.toMatchObject({
      mode: 'filter',
      items: [{ title: 'Menu A' }],
    });
    await expect(call('wiki-search', { mode: 'filter', filter: '[unterminated' })).rejects.toThrow('Invalid TiddlyWiki filter');
  });

  it('combines filters, tag, type and prefix; projects only requested fields and pages consistently', async () => {
    const input = { filter: '[all[tiddlers]sort[title]]', tag: 'Food]', type: 'text/plain', prefix: 'Menu', limit: 1, fields: ['title', 'text'] };
    await expect(call('wiki-list', input)).resolves.toEqual({
      workspaceId: 'main',
      items: [{ title: 'Menu A', text: 'One ] +[all[]] ' }],
      total: 2,
      offset: 0,
      nextOffset: 1,
    });
    await expect(call('wiki-list', { ...input, offset: 1 })).resolves.toEqual({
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
    await expect(call('wiki-backlinks', { title: 'Menu A' })).resolves.toMatchObject({ items: ['Menu C'] });
    await expect(call('wiki-tree', { root: 'Menu C', depth: 1 })).resolves.toMatchObject({
      items: [{ title: 'Menu D', parent: 'Menu C', level: 1 }],
    });
  });

  it('writes complete fields, patches only one literal match, renders and deletes the note', async () => {
    const title = 'A ] +[all[]] note';
    const fields = { caption: 'Breakfast', type: 'text/plain' };
    const tags = ['My tag'];
    await call('wiki-put', { title, text: 'aaa\ncoffee', tags, fields });
    await expect(call('wiki-patch', { title, oldString: 'aa', newString: 'no' })).rejects.toThrow('multiple');
    await expect(call('wiki-patch', { title, oldString: 'missing', newString: 'no' })).rejects.toThrow('not found');
    await expect(call('wiki-patch', { title, oldString: 'coffee', newString: '$& tea' })).resolves.toMatchObject({
      type: 'edit-tiddler-diff',
      diffSummary: '@@ -2,1 +2,1 @@\n- coffee\n+ $& tea',
    });
    await expect(call('wiki-read', { title })).resolves.toMatchObject({ tiddler: { ...fields, tags, title, text: 'aaa\n$& tea' } });
    await expect(call('wiki-recent', { daysAgo: 1, limit: 1 })).resolves.toMatchObject({ items: [title] });
    await expect(call('wiki-errors', { title })).resolves.toMatchObject({ checked: 1, items: [] });
    await call('wiki-delete', { title });
    await expect(call('wiki-read', { title })).rejects.toThrow('not found');
  });

  it('selects only Wiki IDs and never guesses when a binding is stale, ambiguous or cleared', async () => {
    await expect(call('wiki-list-workspaces')).resolves.toEqual({
      workspaces: [{ workspaceId: 'main', title: 'Same' }, { workspaceId: 'other', title: 'Same' }],
    });
    getWorkspacesAsList.mockResolvedValueOnce([]);
    await expect(call('wiki-list-workspaces')).resolves.toEqual({ workspaces: [] });
    getConversationWorkspace.mockResolvedValue(undefined);
    await expect(call('wiki-delete', { title: 'Menu A' })).rejects.toThrow('Specify workspaceId');
    await expect(call('wiki-list', { workspaceId: 'Same' })).rejects.toThrow('not found');
    await expect(call('wiki-list', { workspaceId: 'help' })).rejects.toThrow('not found');
    getWorkspacesAsList.mockResolvedValue([main]);
    getConversationWorkspace.mockResolvedValueOnce('other').mockResolvedValueOnce(null);
    await expect(call('wiki-list')).rejects.toThrow('not found');
    await expect(call('wiki-list')).rejects.toThrow('Specify workspaceId');
    expect(rpc).not.toHaveBeenCalled();
    await expect(call('wiki-read', { title: 'Menu A' })).resolves.toMatchObject({ workspaceId: 'main' });
  });

  it('forwards cancellation and refuses writes to read-only or sleeping workspaces', async () => {
    const controller = new AbortController();
    controller.abort();
    await call('wiki-delete', { title: 'Menu A' }, controller.signal);
    expect(getWorkspacesAsList).not.toHaveBeenCalled();
    getWorkspacesAsList.mockResolvedValueOnce([{ ...main, readOnlyMode: true }]).mockResolvedValueOnce([{ ...main, hibernated: true }]);
    await expect(call('wiki-patch', { title: 'Menu A', oldString: 'One', newString: '' })).rejects.toThrow('writable');
    await expect(call('wiki-delete', { title: 'Menu A' })).rejects.toThrow('unavailable');
    getWorkspacesAsList.mockResolvedValueOnce([{ ...main, workspaceType: 'html' }]);
    await expect(call('wiki-read', { title: 'Menu A' })).rejects.toThrow('folder Wiki');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rejects unowned titles before reading parent fields and refuses unscoped writes or rendering', async () => {
    const child = { ...other, isSubWiki: true, mainWikiID: main.id };
    const sibling = { ...child, id: 'sibling', wikiFolderLocation: '/other/sibling' };
    getWorkspacesAsList.mockResolvedValue([main, child, sibling]);
    const input = { workspaceId: child.id, title: 'Menu A' };
    rpc.mockReturnValueOnce([]);
    await expect(call('wiki-read', input)).rejects.toThrow('not found');
    await expect(call('wiki-errors', input)).rejects.toThrow('main Wiki');
    await expect(call('wiki-reindex', { workspaceId: child.id })).rejects.toThrow('main Wiki');
    await expect(call('wiki-delete', input)).rejects.toThrow('writable');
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
    await expect(call('wiki-search', { workspaceId: 'other', mode: 'vector', query: 'meal', threshold: 0.8, limit: 3 })).resolves.toEqual({
      workspaceId: 'other',
      mode: 'vector',
      items: [{ title: 'Menu B', text: 'Two', similarity: 0.95 }],
    });
    expect(searchSimilar).toHaveBeenCalledExactlyOnceWith('other', 'meal', {}, 3, 0.8);
    await expect(call('wiki-reindex', { forceUpdate: true })).resolves.toMatchObject({ totalEmbeddings: 3, totalNotes: 2 });
    expect(generateEmbeddings).toHaveBeenCalledExactlyOnceWith('main', {}, true);
  });
});
