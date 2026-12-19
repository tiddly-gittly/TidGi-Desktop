// @vitest-environment node
import { WikiChannel } from '@/constants/channels';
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
import { wikiPromptTags } from './guide';
import { executeWikiTool, listWikiTools } from './tools';

const { TiddlyWiki } = createRequire(import.meta.url)('tiddlywiki') as { TiddlyWiki: () => ITiddlyWiki };
const declaration = {
  tags: ['$:/tags/AI/Tool'],
  description: 'Test command',
  parameters: JSON.stringify({ type: 'object', properties: { message: { type: 'string' } }, required: ['message'], additionalProperties: false }),
};
const moduleTitle = '$:/test/registered.js';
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

async function boot(workspaceId: string) {
  const instance = TiddlyWiki();
  instance.boot.argv = [directory, '--version'];
  instance.preloadTiddler({
    title: moduleTitle,
    type: 'application/javascript',
    'module-type': 'tidgi-ai-tool',
    text: `exports.execute = async ({message}, {$tw, workspaceId, signal}) => {
      if (message !== 'wait') return [workspaceId, message, $tw.wiki.getTiddlerText('Output')];
      $tw.wiki.addTiddler({title: 'Running', text: 'yes'});
      await new Promise(resolve => signal.addEventListener('abort', resolve));
      $tw.wiki.addTiddler({title: 'Stopped', text: 'yes'});
    };`,
  });
  instance.preloadTiddler({
    title: '$:/plugins/test/tools',
    type: 'application/json',
    'plugin-type': 'plugin',
    text: JSON.stringify({
      tiddlers: {
        Shadow: { ...declaration, title: 'Shadow', name: 'server', kind: 'module', module: moduleTitle },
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
    { ...declaration, title: 'Bad', name: 'bad', kind: 'module', module: 'node:fs' },
    { ...declaration, title: 'Invalid', name: 'invalid', kind: 'mjs', parameters: '{', text: 'not a module' },
    { ...declaration, title: 'InvalidSchema', name: 'invalidSchema', kind: 'action', action: actionTitle, parameters: '{"type":"object","required":42}' },
    { ...declaration, title: 'WrongModule', name: 'wrongModule', kind: 'module', module: moduleTitle, location: 'client' },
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
    waitForPendingSaves,
    wikiOperationInBrowser: dispatch,
    async wikiOperationInServer(channel: keyof WikiOperationsInWikiWorker['wikiOperationsInServer'], workspaceId: string, args: unknown[]) {
      const operation = workers.get(workspaceId)!.wikiOperationsInServer[channel];
      const result: unknown = await Reflect.apply(operation, undefined, structuredClone(args));
      return structuredClone(result);
    },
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

describe('workspace Wiki tools with real TW and MemeLoop script workers', () => {
  it('pins the exact guide revision without advertising instructions or merging same-name plugins', async () => {
    const guide = workers.get('one')!.wikiOperationsInServer;
    const first = '$:/plugins/first/board';
    const second = '$:/plugins/second/board';
    for (const plugin of [first, second]) {
      tw.wiki.addTiddlers([
        { title: `${plugin}/Describe`, text: 'Task board', tags: [wikiPromptTags.describeTag] },
        { title: `${plugin}/Actions`, text: `Update ${plugin}`, tags: [wikiPromptTags.actionsTag] },
      ]);
    }
    const directory = await guide.listWikiGuides();
    expect(directory.summary).toContain(`${first}: Task board`);
    expect(directory.summary).not.toContain('Update');
    const result = await guide.readWikiGuide(first, directory.revision);
    expect(result.actions).toEqual([{ title: `${first}/Actions`, text: `Update ${first}` }]);
    await expect(guide.readWikiGuide('board', directory.revision)).rejects.toThrow('rpc_resource_not_found');
    tw.wiki.setText(`${first}/Actions`, 'text', undefined, 'Revised');
    await expect(guide.readWikiGuide(first, directory.revision)).rejects.toThrow('rpc_resource_not_found');
    expect((await guide.readWikiGuide(first)).actions[0].text).toBe('Revised');
  });

  it('tracks a tagged workflow, its referenced metadata and entry, including removal and replacement', () => {
    const { wiki } = tw;
    const changed = watchComposerSources(wiki);
    expect(changed('Other note')).toBe(false);
    wiki.addTiddler({
      title: 'Workflow',
      type: 'application/json',
      tags: ['$:/tags/AI/Workflow'],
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
    expect(descriptor).toMatchObject({ title: 'Shadow', location: 'wiki' });
    await expect(executeWikiTool('two', descriptor, { message: 'no' })).rejects.toThrow(/changed/);
    await expect(executeWikiTool('one', { ...descriptor, name: 'other' }, { message: 'no' })).rejects.toThrow(/changed/);
  });

  it('rejects cached descriptors at a read-only worker and fails closed without a production syncer', async () => {
    const worker = new WikiOperationsInWikiWorker();
    const descriptors = await listWikiTools('two');
    worker.setWikiInstance(other, 'two', 'readonly');
    expect(await worker.wikiOperation('listWikiTools')).toEqual([]);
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
