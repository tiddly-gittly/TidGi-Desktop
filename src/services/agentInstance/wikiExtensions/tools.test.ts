// @vitest-environment node
import { WikiChannel } from '@/constants/channels';
import { wikiPromptTags } from '@memeloop/tiddlywiki';
import { container } from '@services/container';
import { wikiOperationScripts } from '@services/wiki/wikiOperations/executor/scripts/web';
import { WikiOperationsInWikiWorker } from '@services/wiki/wikiOperations/executor/wikiOperationInServer';
import { takeWikiToolAction } from '@services/wiki/wikiOperations/sender/wikiToolAction';
import { watchComposerSources } from '@services/wiki/wikiWorker/watchComposerSources';
import { mkdtemp, rmdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import type { ITiddlyWiki } from 'tiddlywiki';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { executeWikiHook, executeWikiTool, listWikiHooks, listWikiTools } from './tools';

const { TiddlyWiki } = createRequire(import.meta.url)('tiddlywiki') as { TiddlyWiki: () => ITiddlyWiki };
const declaration = {
  tags: ['$:/tags/AI/Tool'],
  description: 'Test command',
  parameters: JSON.stringify({ type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false }),
};
const moduleTitle = '$:/plugins/test/tools/registered.js';
const providerTitle = '$:/plugins/test/tools/Provider';
const providerModule = '$:/plugins/test/tools/provider.js';
const providerSource = JSON.stringify({
  plugin: '$:/plugins/test/tools',
  id: 'demo',
  name: 'Demo',
  baseUrl: 'https://example.test/v1',
  models: [{ modelId: 'fast', wireModelId: 'vendor/fast', apiMode: 'chat-completions' }],
});
const hookTitle = '$:/plugins/test/tools/Review';
const hookModule = '$:/plugins/test/tools/review.js';
const hookDeclaration = { title: hookTitle, tags: ['$:/tags/AI/Hook'], 'ai-hook': 'agent.beforeTurnEnd@1', 'ai-entry': hookModule };
const hookCode = `exports.execute = async (input, { $tw, workspaceId, signal }) => {
  if (input === 'wait') {
    $tw.wiki.addTiddler({ title: 'Hook running', text: workspaceId });
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    $tw.wiki.addTiddler({ title: 'Hook stopped', text: workspaceId });
    return 'too late';
  }
  if (input === 'pass') return;
  return input === 'context' ? [workspaceId, $tw.wiki.getTiddlerText('Hook state')] : input;
};`;
const workspaceState = new Map<string, { hibernated?: boolean; readOnlyMode?: boolean }>();
const actionTitle = 'Action "]] value';
const workers = new Map<string, WikiOperationsInWikiWorker>();
const waitForPendingSaves = vi.fn(async (_id: string) => {});
let directory: string;
let tw: ITiddlyWiki;
let other: ITiddlyWiki;
let view: ITiddlyWiki;

// Only the Electron transport is simulated. Run the actual preload script against
// an independent TW boot, including the main-process permit and IPC clone boundary.
const dispatch = vi.fn((channel: WikiChannel.executeWikiToolAction, workspaceId: string, [permit]: [object]) => {
  const payload = structuredClone(takeWikiToolAction(workspaceId, permit));
  const script = wikiOperationScripts[channel](payload, Date.now() + 10_000);
  return runInNewContext(script, { $tw: view, window: { meta: () => ({ workspace: { id: 'one' } }) } }) as unknown;
});

async function boot(workspaceId: string, hookSource = hookCode) {
  const instance = TiddlyWiki();
  instance.boot.argv = [directory, '--version'];
  const server = {
    ...declaration,
    title: moduleTitle,
    name: 'server',
    language: 'zh-Hans',
    type: 'application/javascript',
    'module-type': 'ai-tool',
    text: `exports.execute = async ({message}, {$tw, workspaceId, signal}) => {
      if (message !== 'wait') return [workspaceId, message, $tw.wiki.getTiddlerText('Output')];
      $tw.wiki.addTiddler({title: 'Running', text: 'yes'});
      await new Promise(resolve => signal.addEventListener('abort', resolve));
      $tw.wiki.addTiddler({title: 'Stopped', text: 'yes'});
    };`,
  };
  instance.preloadTiddler({
    title: '$:/plugins/test/tools',
    type: 'application/json',
    'plugin-type': 'plugin',
    text: JSON.stringify({
      tiddlers: {
        [moduleTitle]: server,
        [providerTitle]: { title: providerTitle, tags: ['$:/tags/AI/Provider'], 'ai-entry': providerModule, text: providerSource },
        [providerModule]: {
          title: providerModule,
          type: 'application/javascript',
          'module-type': 'ai-provider',
          text: "exports.execute = input => input.phase === 'request' ? input.messages : input.text.toUpperCase();",
        },
        [hookTitle]: hookDeclaration,
        [hookModule]: { title: hookModule, type: 'application/javascript', 'module-type': 'ai-hook', text: hookSource },
        ViewAction: { title: 'ViewAction', text: '<$action-setfield $tiddler="$:/temp/mark" text=<<arg-message>>/>' },
      },
    }),
  });
  await new Promise<void>(resolve => {
    instance.boot.boot(resolve);
  });
  instance.wiki.addTiddlers([
    { ...declaration, title: 'Action', name: 'store', kind: 'action', action: actionTitle, result: 'Template' },
    { title: actionTitle, text: '<$action-setfield $tiddler="Output" text=<<arg-message>>/>' },
    { title: 'Template', text: '<<workspaceId>>: <$text text={{Output}}/>' },
    { ...declaration, title: 'Script', name: 'chain', kind: 'mjs', text: 'export default ({ input, tools }) => tools.call("store", input)' },
    { ...declaration, title: 'Obsolete pointer', name: 'old', kind: 'module', module: moduleTitle },
    { ...declaration, title: 'Invalid', name: 'invalid', kind: 'mjs', parameters: '{', text: 'not a module' },
    { ...declaration, title: 'InvalidSchema', name: 'invalidSchema', kind: 'action', action: actionTitle, parameters: '{"type":"object","required":42}' },
    { ...server, title: 'Added after boot', name: 'late' },
    { ...declaration, title: 'WrongScript', name: 'wrongScript', kind: 'mjs', text: 'export default () => 1', location: 'wiki' },
    { ...declaration, title: 'WrongAction', name: 'wrongAction', kind: 'action', action: actionTitle, location: 'browser' },
  ]);
  const worker = new WikiOperationsInWikiWorker();
  worker.setWikiInstance(instance, workspaceId);
  workers.set(workspaceId, worker);
  return instance;
}

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), 'tidgi-tools-'));
  tw = await boot('one');
  other = await boot('two');
  view = await boot('view');
  vi.spyOn(container, 'get').mockReturnValue({
    getWorker: (id: string) => workers.get(id),
    get: async (id: string) => ({ id, wikiFolderLocation: directory, ...workspaceState.get(id) }),
    waitForPendingSaves,
    wikiOperationInBrowser: dispatch,
  });
});

afterAll(async () => {
  vi.restoreAllMocks();
  if (directory) await rmdir(directory);
});

async function tool(name: string) {
  const descriptor = (await listWikiTools('one')).find(entry => entry.name === name);
  if (!descriptor) throw new Error(`Missing ${name}`);
  return descriptor;
}

it('pins only registered provider shadows and rejects overrides and stale worker calls', async () => {
  const instance = await boot('provider');
  const worker = workers.get('provider')!;
  const pin = await worker.wikiProviderPin(providerTitle, providerSource);
  if (!pin) throw new Error('Expected a registered plugin provider');
  expect(instance.modules.titles[providerModule].exports).toBeFalsy();
  expect(await worker.wikiProviderPin(providerTitle, providerSource + ' ')).toBeUndefined();
  const input = { phase: 'response', modelId: 'fast', text: 'hello' };
  await expect(worker.transformWikiProvider('first', pin, input)).resolves.toBe('HELLO');
  await expect(worker.transformWikiProvider('forged', { ...pin, moduleTitle: hookModule }, input)).rejects.toThrow();
  instance.wiki.addTiddler(instance.wiki.getTiddler(providerModule)!);
  expect(await worker.wikiProviderPin(providerTitle, providerSource)).toBeUndefined();
  await expect(worker.transformWikiProvider('stale', pin, input)).rejects.toThrow();
});

describe('running Wiki hook modules', () => {
  it('discovers booted plugin shadows in TW order without executing JS or exposing a renderer operation', async () => {
    const first = { ...hookDeclaration, title: 'First', 'list-before': hookTitle };
    tw.wiki.addTiddlers([
      first,
      { ...hookDeclaration, title: 'Draft', 'draft.of': hookTitle, 'draft.title': hookTitle },
      { ...hookDeclaration, title: 'No version', 'ai-hook': 'agent.beforeTurnEnd' },
      { ...hookDeclaration, title: 'Tool module', 'ai-entry': moduleTitle },
      { ...hookDeclaration, title: 'Package', 'ai-entry': 'node:fs' },
      { ...hookDeclaration, title: 'Relative', 'ai-entry': './review.js' },
      { ...hookDeclaration, title: 'Suffix', 'ai-entry': hookModule.slice(0, -3) },
      { ...hookDeclaration, title: 'New', 'ai-entry': 'new.js' },
      { title: 'new.js', type: 'application/javascript', 'module-type': 'ai-hook', text: hookCode },
    ]);
    const hooks = await listWikiHooks('one');
    expect(hooks.map(item => item.title)).toEqual(['First', hookTitle]);
    expect(hooks[1]).toEqual({ title: hookTitle, point: 'agent.beforeTurnEnd@1', revision: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(tw.modules.titles[hookModule].exports).toBeFalsy();
    const worker = workers.get('one')!;
    for (const method of ['listWikiHooks', 'runWikiHook', 'executeWikiHook']) {
      expect(() => {
        Reflect.apply(worker.wikiOperation, worker, [method, 'call', hooks[1], {}]);
      }).toThrow('no useful handler');
    }
    tw.wiki.deleteTiddler(first.title);
  });

  it('discovers custom versioned names and pins the exact point when a declaration changes', async () => {
    const id = 'custom-hooks';
    const { wiki } = await boot(id);
    const points = ['research.beforePublish@1', 'research.beforePublish@12', 'agent.beforeTurnEnd@2', 'my-plugin.发布_前@3'];
    const invalid = ['', '@1', 'review', 'review@', 'review@0', 'review@01', 'review@-1', 'review@1.2', 'review@1@2', 'two words@1', ' review@1'];
    wiki.addTiddlers([...points, ...invalid].map((point, index) => ({ ...hookDeclaration, title: `Hook ${index}`, 'ai-hook': point })));
    const hooks = await listWikiHooks(id);
    expect(hooks.map(hook => hook.point).sort()).toEqual([...points, hookDeclaration['ai-hook']].sort());
    const original = hooks.find(hook => hook.point === points[0])!;
    await expect(executeWikiHook(id, original, { count: 2 })).resolves.toEqual({ count: 2 });
    wiki.setText(original.title, 'ai-hook', undefined, 'research.beforePublish@2');
    await expect(executeWikiHook(id, original, {})).rejects.toThrow(/changed/);
    const updated = (await listWikiHooks(id)).find(hook => hook.title === original.title)!;
    expect(updated.point).toBe('research.beforePublish@2');
    expect(updated.revision).not.toBe(original.revision);
    await expect(executeWikiHook(id, updated, false)).resolves.toBe(false);
  });

  it('binds the live Wiki and rejects forged descriptors, other workspaces and same-text shadow overrides', async () => {
    const [hook] = await listWikiHooks('two');
    other.wiki.addTiddler({ title: 'Hook state', text: 'local' });
    await expect(executeWikiHook('two', structuredClone(hook), 'context')).resolves.toEqual(['two', 'local']);
    for (const value of [false, null, 0, '']) await expect(executeWikiHook('two', hook, value)).resolves.toBe(value);
    await expect(executeWikiHook('two', hook, 'pass')).resolves.toBeUndefined();
    await expect(executeWikiHook('one', hook, {})).rejects.toThrow(/changed/);
    await expect(executeWikiHook('two', { ...hook, point: 'other@1' }, {})).rejects.toThrow(/changed/);
    for (const title of [hookTitle, hookModule]) {
      other.wiki.addTiddler(other.wiki.getTiddler(title)!);
      await expect(executeWikiHook('two', hook, {})).rejects.toThrow(/changed/);
      other.wiki.deleteTiddler(title);
    }
    expect(await listWikiHooks('two')).toEqual([hook]);
  });

  it('requires a fresh TW boot for edited JS and rejects the previous revision after refresh', async () => {
    const id = 'refresh';
    const instance = await boot(id);
    const [before] = await listWikiHooks(id);
    const code = 'exports.execute = () => "updated";';
    instance.wiki.setText(hookModule, 'text', undefined, code);
    expect(await listWikiHooks(id)).toEqual([]);
    await expect(executeWikiHook(id, before, {})).rejects.toThrow(/changed/);
    expect(instance.modules.titles[hookModule].exports).toBeFalsy();
    await boot(id, code);
    const [after] = await listWikiHooks(id);
    expect(after.revision).not.toBe(before.revision);
    await expect(executeWikiHook(id, before, {})).rejects.toThrow(/changed/);
    await expect(executeWikiHook(id, after, {})).resolves.toBe('updated');
  });

  it('refuses cached hooks at a read-only worker and never wakes a missing or hibernated Wiki', async () => {
    const [hook] = await listWikiHooks('two');
    const worker = new WikiOperationsInWikiWorker();
    worker.setWikiInstance(other, 'two', 'readonly');
    expect(await worker.listWikiHooks()).toEqual([]);
    await expect(worker.runWikiHook('call', hook, null)).rejects.toThrow('rpc_permission_denied');
    expect(await listWikiHooks('missing')).toEqual([]);
    await expect(executeWikiHook('missing', hook, null)).rejects.toThrow('rpc_resource_not_found');
    try {
      workspaceState.set('two', { hibernated: true });
      expect(await listWikiHooks('two')).toEqual([]);
      await expect(executeWikiHook('two', hook, null)).rejects.toThrow('rpc_resource_not_found');
      workspaceState.set('two', { readOnlyMode: true });
      expect(await listWikiHooks('two')).toEqual([]);
      await expect(executeWikiHook('two', hook, null)).rejects.toThrow('rpc_permission_denied');
    } finally {
      workspaceState.delete('two');
    }
  });

  it('propagates cancellation to the exact module invocation and discards its late return', async () => {
    const [hook] = await listWikiHooks('one');
    const controller = new AbortController();
    const pending = executeWikiHook('one', hook, 'wait', controller.signal);
    await vi.waitFor(() => {
      expect(tw.wiki.getTiddlerText('Hook running')).toBe('one');
    });
    await expect(executeWikiHook('one', hook, false)).resolves.toBe(false);
    const reason = new Error('Turn stopped');
    controller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    await vi.waitFor(() => {
      expect(tw.wiki.getTiddlerText('Hook stopped')).toBe('one');
    });
    tw.wiki.deleteTiddler('Hook running');
    await expect(executeWikiHook('one', hook, 'wait', controller.signal)).rejects.toBe(reason);
    expect(tw.wiki.getTiddler('Hook running')).toBeUndefined();
  });
});

describe('workspace Wiki tools with real TW and MemeLoop script workers', () => {
  it('lists unowned guides as local and requires a fresh revision after a metadata edit', async () => {
    const guide = workers.get('one')!;
    const scope = { readOnly: false, modules: [] };
    const first = '$:/plugins/first/board';
    const second = '$:/plugins/second/board';
    for (const plugin of [first, second]) {
      tw.wiki.addTiddlers([
        { title: `${plugin}/Describe`, text: 'Task board', tags: [wikiPromptTags.Describe] },
        { title: `${plugin}/Actions`, text: `Update ${plugin}`, tags: [wikiPromptTags.Actions] },
      ]);
    }
    const directory = (await guide.listWikiGuides(scope))!;
    expect(directory.summary).toContain(`Wiki plugins (und):\n- ${first}/Describe: Task board`);
    expect(directory.summary).not.toContain('Update');
    const read = (revision: string) => guide.runWikiGuide(scope, 'wiki-catalog', { operation: 'read', root: 'local', title: `${first}/Actions` }, revision);
    await expect(read(directory.revision)).resolves.toMatchObject({ root: 'local', text: `Update ${first}` });
    tw.wiki.setText(`${first}/Actions`, 'description', undefined, 'Revised');
    await expect(read(directory.revision)).rejects.toThrow('changed');
    await expect(read((await guide.listWikiGuides(scope))!.revision)).resolves.toMatchObject({ description: 'Revised' });
  });

  it('tracks a tagged workflow, its referenced metadata and entry, including removal and replacement', () => {
    const { wiki } = tw;
    const changed = watchComposerSources(wiki);
    expect(changed('Other note')).toBe(false);
    wiki.addTiddler({
      title: 'Workflow',
      type: 'application/json',
      tags: ['$:/tags/AI/Workflow'],
      'ai-workflow': 'mjs@1',
      text: '{"metadata":"Options"}',
    });
    expect(changed('Workflow')).toBe(true);
    wiki.addTiddler({ title: 'Options', type: 'application/json', text: '{"entry":"Program"}' });
    expect(changed('Options')).toBe(true);
    expect(changed('Program')).toBe(true);
    wiki.setText('Options', 'text', undefined, '{"entry":"New program"}');
    expect(changed('Options')).toBe(true);
    expect(changed('Program')).toBe(false);
    expect(changed('New program')).toBe(true);
    wiki.deleteTiddler('Workflow');
    expect(changed('Workflow')).toBe(true);
    expect(changed('Options')).toBe(false);
    wiki.addTiddler({ title: 'Provider', tags: ['$:/tags/AI/Provider'] });
    expect(changed('Provider')).toBe(true);
    wiki.deleteTiddler('Provider');
    expect(changed('Provider')).toBe(true);
  });

  it('discovers shadows without loading modules, filters invalid declarations and binds revisions to the workspace', async () => {
    const list = await listWikiTools('one');
    expect(list.map(entry => entry.name).sort()).toEqual(['chain', 'server', 'store']);
    expect(tw.modules.titles[moduleTitle].exports).toBeFalsy();
    expect(await listWikiTools('one')).toEqual(list);
    const descriptor = await tool('server');
    expect(descriptor).toMatchObject({ title: moduleTitle, location: 'wiki', language: 'zh-Hans' });
    expect(JSON.stringify(descriptor)).not.toContain('exports.execute');
    await expect(executeWikiTool('two', descriptor, { message: 'no' })).rejects.toThrow(/changed/);
    await expect(executeWikiTool('one', { ...descriptor, name: 'other' }, { message: 'no' })).rejects.toThrow(/changed/);
    await expect(executeWikiTool('one', { ...descriptor, location: 'client' }, { message: 'no' })).rejects.toThrow(/changed/);
    await expect(executeWikiTool('one', descriptor, { message: 42 })).rejects.toThrow(/arguments/);
    expect(tw.modules.titles[moduleTitle].exports).toBeFalsy();
  });

  it('rejects cached descriptors at a read-only worker and fails closed without a production syncer', async () => {
    const worker = new WikiOperationsInWikiWorker();
    const descriptors = await listWikiTools('two');
    worker.setWikiInstance(other, 'two', 'readonly');
    expect(await worker.listWikiTools()).toEqual([]);
    for (const descriptor of descriptors) {
      await expect(worker.runWikiTool('call', descriptor, { message: 'blocked' })).rejects.toThrow('rpc_permission_denied');
    }
    worker.setWikiInstance(other, 'two', 'persistent');
    const store = descriptors.find(entry => entry.name === 'store')!;
    await expect(worker.runWikiTool('call', store, { message: 'blocked' })).rejects.toThrow('syncer is unavailable');
    expect(other.wiki.getTiddler('Output')).toBeUndefined();
  });

  it('does not acknowledge excluded notes or a newer revision as the action result', async () => {
    const worker = new WikiOperationsInWikiWorker();
    const syncer = { getSyncedTiddlers: vi.fn(() => ['Output']), tiddlerInfo: {} };
    worker.setWikiInstance({ ...other, syncer } as unknown as ITiddlyWiki, 'two', 'persistent');
    const store = (await listWikiTools('two')).find(entry => entry.name === 'store')!;
    other.wiki.addTiddler({ title: 'Unrelated', text: 'pending' });
    other.wiki.addTiddler({ title: 'Output', text: 'before' });
    const pending = worker.runWikiTool('call', store, { message: 'action' });
    other.wiki.setText('Output', 'text', undefined, 'another edit');
    await expect(pending).rejects.toThrow('changed while saving');
    expect(syncer.getSyncedTiddlers).toHaveBeenCalledOnce();
    syncer.getSyncedTiddlers.mockReturnValue([]);
    await expect(worker.runWikiTool('next', store, { message: 'excluded' })).rejects.toThrow('note_excluded_from_sync');
  });

  it('validates before side effects and renders only the fixed template with literal variable values', async () => {
    const descriptor = await tool('store');
    await expect(executeWikiTool('one', descriptor, { message: 3 })).rejects.toThrow(/arguments/);
    await expect(executeWikiTool('one', descriptor, { message: 'x', action: 'Bad' })).rejects.toThrow(/arguments/);
    expect(tw.wiki.getTiddler('Output')).toBeUndefined();
    const message = '"]] <$action-setfield $tiddler="Injected" text="bad"/> <<workspaceId>>';
    expect(await executeWikiTool('one', descriptor, { message })).toBe(`one: ${message}`);
    expect(tw.wiki.getTiddler('Injected')).toBeUndefined();
    expect(await executeWikiTool('one', await tool('server'), { message: 'hello' })).toEqual(['one', 'hello', message]);
  });

  it('cancels an in-flight MJS child call through the supplied ScriptTools signal', async () => {
    const script = await tool('chain');
    const controller = new AbortController();
    const started = Promise.withResolvers<AbortSignal>();
    const pending = executeWikiTool('one', script, { message: 'wait' }, controller.signal, {
      list: () => [{ name: 'store' }],
      call: async (_name, _input, signal) => {
        started.resolve(signal);
        await new Promise<void>(resolve => {
          signal.addEventListener('abort', () => {
            resolve();
          }, { once: true });
        });
      },
    });
    const child = await started.promise;
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/i);
    expect(child.aborted).toBe(true);
  });

  it('routes only validated client actions to the bound view, with literal arguments and a single-use permit', async () => {
    dispatch.mockClear();
    const title = 'View tool';
    const entry = { ...declaration, title, name: 'highlight', kind: 'action', action: actionTitle, result: 'Template' };
    tw.wiki.addTiddler(entry);
    const server = await tool('highlight');
    for (const instance of [tw, view]) instance.wiki.addTiddler({ ...entry, location: 'client' });
    const client = await tool('highlight');
    expect(client.location).toBe('client');
    expect(client.revision).not.toBe(server.revision);
    await expect(executeWikiTool('one', server, { message: 'no' })).rejects.toThrow(/changed/);
    await expect(executeWikiTool('one', client, { message: 2 })).rejects.toThrow(/arguments/);
    await expect(executeWikiTool('one', client, { message: 'no', result: 'Other' })).rejects.toThrow(/arguments/);
    expect(dispatch).not.toHaveBeenCalled();
    const message = '"); throw Error("oops"); // ` ${x} <$action-setfield $tiddler="Injected" text="bad"/> <<workspaceId>>';
    const before = tw.wiki.getTiddlerText('Output');
    expect(await executeWikiTool('one', client, { message })).toBe(`one: ${message}`);
    expect(tw.wiki.getTiddlerText('Output')).toBe(before);
    expect(view.wiki.getTiddlerText('Output')).toBe(message);
    expect(waitForPendingSaves).toHaveBeenCalledWith('one');
    expect(view.wiki.getTiddler('Injected')).toBeUndefined();
    const [channel, workspaceId, [permit]] = dispatch.mock.calls[0];
    expect([channel, workspaceId]).toEqual([WikiChannel.executeWikiToolAction, 'one']);
    expect(() => takeWikiToolAction('one', permit)).toThrow(/authorized/);
    expect(() => takeWikiToolAction('one', { action: 'arbitrary' })).toThrow(/authorized/);
    for (const instance of [tw, view]) instance.wiki.addTiddler({ ...entry, location: 'client', result: '' });
    expect(await executeWikiTool('one', await tool('highlight'), { message: 'silent' })).toBeNull();
    expect(view.wiki.getTiddlerText('Output')).toBe('silent');
    waitForPendingSaves.mockRejectedValueOnce(new Error('unsaved changes'));
    await expect(executeWikiTool('one', await tool('highlight'), { message: 'pending' })).rejects.toThrow('unsaved changes');
  });

  it('rejects same-text shadow overrides and cancellation while preparing the bound view', async () => {
    const entry = { ...declaration, title: 'Mark', name: 'mark', kind: 'action', location: 'client', action: 'ViewAction' };
    for (const instance of [tw, view]) instance.wiki.addTiddler(entry);
    const client = await tool('mark');
    const input = { message: 'no' };
    view.wiki.addTiddler({ title: 'ViewAction', text: view.wiki.getTiddlerText('ViewAction') });
    await expect(executeWikiTool('one', client, input)).rejects.toThrow(/changed in browser/);
    view.wiki.deleteTiddler('ViewAction');
    const controller = new AbortController();
    dispatch.mockImplementationOnce((_channel, workspaceId, [permit]) => {
      controller.abort();
      return takeWikiToolAction(workspaceId, permit);
    });
    await expect(executeWikiTool('one', client, input, controller.signal)).rejects.toThrow(/abort/i);
    expect(view.wiki.getTiddler('$:/temp/mark')).toBeUndefined();
    expect(await executeWikiTool('one', client, { message: 'yes' })).toBeNull();
    expect(view.wiki.getTiddlerText('$:/temp/mark')).toBe('yes');
  });

  it('rejects stale worker or view sources, wrong views and expired requests before any UI write', async () => {
    const entry = { ...declaration, title: 'View only', name: 'show', kind: 'action', location: 'client', action: actionTitle, result: 'Template' };
    for (const instance of [tw, view]) instance.wiki.addTiddler(entry);
    view.wiki.deleteTiddler('Output');
    const client = await tool('show');
    const input = { message: 'no' };
    for (const [title, field] of [['Template', 'text'], [actionTitle, 'text'], [entry.title, 'action']]) {
      const original = view.wiki.getTiddler(title)!;
      view.wiki.setText(title, field, undefined, 'changed');
      await expect(executeWikiTool('one', client, input)).rejects.toThrow(/changed in browser/);
      view.wiki.addTiddler(original);
    }
    for (const [id, deadline] of [['two', Date.now() + 10_000], ['one', 0]] as const) {
      dispatch.mockImplementationOnce((channel, workspaceId, [permit]) => {
        expect(() => takeWikiToolAction(workspaceId, structuredClone(permit))).toThrow(/authorized/);
        const script = wikiOperationScripts[channel](takeWikiToolAction(workspaceId, permit), deadline);
        return runInNewContext(script, { $tw: view, window: { meta: () => ({ workspace: { id } }) } }) as unknown;
      });
      await expect(executeWikiTool('one', client, input)).rejects.toThrow(/view unavailable/);
    }
    dispatch.mockClear();
    tw.wiki.setText(entry.title, 'result', undefined, '');
    await expect(executeWikiTool('one', client, input)).rejects.toThrow(/changed/);
    expect(dispatch).not.toHaveBeenCalled();
    expect(view.wiki.getTiddler('Output')).toBeUndefined();
  });

  it('composes only the supplied tools via runScript and rejects stale code and templates', async () => {
    const script = await tool('chain');
    expect(script.location).toBe('client');
    await expect(executeWikiTool('one', script, { message: 'no' })).rejects.toThrow(/Unknown script tool/);
    const action = await tool('store');
    expect(
      await executeWikiTool('one', script, { message: 'composed' }, undefined, {
        list: () => [action],
        call: async (name, input, signal) => {
          expect(name).toBe('store');
          return await executeWikiTool('one', action, input, signal);
        },
      }),
    ).toBe('one: composed');
    tw.wiki.setText('Template', 'text', undefined, 'changed');
    await expect(executeWikiTool('one', action, { message: 'stale' })).rejects.toThrow(/changed/);
    expect(tw.wiki.getTiddlerText('Output')).toBe('composed');
    tw.wiki.setText('Script', 'text', undefined, 'export default () => 42');
    await expect(executeWikiTool('one', script, { message: 'stale' })).rejects.toThrow(/changed/);
    expect(await executeWikiTool('one', await tool('chain'), { message: 'ok' })).toBe(42);
  });

  it('pins the fixed action, returns null without a template and drops missing actions', async () => {
    const title = 'Optional result';
    const action = 'Action without result';
    tw.wiki.addTiddlers([
      { ...declaration, title, name: 'silent', kind: 'action', action },
      { title: action, text: '<$action-setfield $tiddler="Silent" text=<<args>>/>' },
    ]);
    const descriptor = await tool('silent');
    const input = { message: 'hello' };
    expect(await executeWikiTool('one', descriptor, input)).toBeNull();
    expect(tw.wiki.getTiddlerText('Silent')).toBe(JSON.stringify(input));
    tw.wiki.setText(action, 'text', undefined, '<$action-deletetiddler $tiddler="Silent"/>');
    await expect(executeWikiTool('one', descriptor, input)).rejects.toThrow(/changed/);
    expect(tw.wiki.getTiddlerText('Silent')).toBe(JSON.stringify(input));
    tw.wiki.deleteTiddler(action);
    expect((await listWikiTools('one')).some(entry => entry.name === 'silent')).toBe(false);
  });

  it('forwards cancellation to the registered module and never executes edited JS before reload', async () => {
    const descriptor = await tool('server');
    const controller = new AbortController();
    const pending = executeWikiTool('one', descriptor, { message: 'wait' }, controller.signal);
    await vi.waitFor(() => {
      expect(tw.wiki.getTiddlerText('Running')).toBe('yes');
    });
    controller.abort();
    await expect(pending).rejects.toThrow(/abort/i);
    await vi.waitFor(() => {
      expect(tw.wiki.getTiddlerText('Stopped')).toBe('yes');
    });
    tw.wiki.setText(moduleTitle, 'text', undefined, 'exports.execute = () => 123');
    await expect(executeWikiTool('one', descriptor, { message: 'no' })).rejects.toThrow(/changed/);
    expect((await listWikiTools('one')).some(entry => entry.name === 'server')).toBe(false);
  });
});
