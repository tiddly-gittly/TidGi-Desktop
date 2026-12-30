// @vitest-environment node
import 'reflect-metadata';
import type { WikiDirectorySnapshot } from '@memeloop/tiddlywiki';
import { AgentRunStateEntity } from '@services/database/schema/conversationEvent';
import { WikiToolReceiptEntity } from '@services/database/schema/wikiToolReceipt';
import { createConversationToolsRpcClient } from 'memeloop/device-network';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WikiToolAccess } from './consent';
import { createWikiToolRuntime } from './runtime';
import type { WikiToolDescriptor } from './tools';

const tool: WikiToolDescriptor = {
  title: 'Set status',
  name: 'setStatus',
  description: 'Update the board',
  location: 'wiki',
  revision: 'version-one',
  parameters: { type: 'object' },
};
const scope = { conversationId: 'board', runId: 'turn' };
const call = { ...scope, name: tool.name, expectedRevision: tool.revision, callId: 'one', args: { status: 'done' } };
let database: DataSource;
beforeEach(async () => {
  database = await new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [WikiToolReceiptEntity, AgentRunStateEntity],
    synchronize: true,
  }).initialize();
});
afterEach(async () => {
  await database.destroy();
});

function owner() {
  const state = { peer: 'executor', binding: 'executor' as string | undefined, trusted: true, wiki: 'notes', revision: tool.revision, stopped: false };
  const execute = vi.fn(async () => ({ status: 'done' }));
  const worker = {
    listWikiGuides: async (): Promise<WikiDirectorySnapshot> => ({
      summary: '',
      revision: 'empty',
      contexts: { byTitle: new Map(), catalog: '' },
      operations: [],
      promptTools: [],
    }),
    runWikiGuide: vi.fn(async () => ({ invoked: true })),
  };
  const confirm = vi.fn(async (_access: WikiToolAccess, _signal: AbortSignal) => true);
  const host = {
    database,
    confirm,
    execute,
    getToolPolicy: vi.fn(async (): Promise<import('memeloop').ToolPolicy> => ({})),
    instances: {
      getAgentMetadata: async () => ({ executionPeerId: state.binding }),
      getConversationWorkspace: async () => state.wiki,
    },
    workspaces: { get: async () => ({ name: 'Notes', id: state.wiki, wikiFolderLocation: 'notes' }) },
    wiki: { getWorker: () => worker },
    discover: vi.fn(async () => [{ ...tool, revision: state.revision }]),
    discoverHooks: vi.fn(async () => [{ title: 'Review', point: 'agent.beforeTurnEnd@1', revision: state.revision }]),
    executeHook: vi.fn(async (): Promise<unknown> => false),
    network: {
      authorizeAgentRpc: async () => state.trusted,
      getLocalIdentity: async () => ({ peerId: 'owner' }),
      sendRpc: async () => ({
        status: {
          ...scope,
          turnId: 'user',
          requestId: 'request',
          requestPeerId: 'owner',
          definitionId: 'assistant',
          payloadDigest: 'example',
          state: 'running',
          acceptedAt: 0,
          updatedAt: 1,
          ...(state.stopped && { cancelRequestedAt: 1 }),
        },
      }),
    },
  };
  const connect = () => {
    const runtime = createWikiToolRuntime(host as unknown as Parameters<typeof createWikiToolRuntime>[0]);
    return createConversationToolsRpcClient({
      peerId: 'owner',
      sendRpc: async (_peer, method, parameters, options) => runtime.rpc({ remotePeerId: state.peer, method, parameters, signal: options?.signal }),
    });
  };
  return { connect, execute, confirm, state, host };
}

describe('paired Wiki tool calls', () => {
  it('preserves exact Wiki titles and provenance through RPC and checks both exclusions before receipt replay', async () => {
    const { connect, host } = owner();
    const pluginTitle = '$:/plugins/linonetwo/tw-calendar';
    const title = `${pluginTitle}/agent/Actions`;
    const name = `wiki:action:${title}`;
    const source = { type: 'Actions', origin: 'shadow', pluginTitle, tiddlerTitle: title } as const;
    const worker = host.wiki.getWorker();
    worker.listWikiGuides = async () => ({
      summary: '',
      revision: 'calendar',
      contexts: { byTitle: new Map(), catalog: '' },
      operations: ['wiki-run-action'],
      promptTools: [{
        name,
        description: 'Save event',
        operation: 'wiki-run-action',
        source,
        declared: false,
        parameters: { type: 'object' },
      }],
    });
    host.getToolPolicy.mockResolvedValue({ allowedTools: ['wiki-run-action'] });
    const client = connect();
    const [legacy, direct] = await client.list(scope);
    expect(direct).toMatchObject({ name, source });
    const request = { ...scope, name, expectedRevision: direct.revision, callId: 'save', args: {} };
    const compatibility = { ...scope, name: legacy.name, expectedRevision: legacy.revision, callId: 'legacy', args: { title } };
    await expect(client.execute(request)).resolves.toEqual({ invoked: true });
    expect(worker.runWikiGuide).toHaveBeenCalledWith(expect.objectContaining({ promptName: name }), 'wiki-run-action', {}, 'calendar');
    await expect(client.execute(compatibility)).resolves.toEqual({ invoked: true });
    for (const disabled of [name, 'wiki-run-action']) {
      host.getToolPolicy.mockResolvedValue({ disabledTools: [disabled] });
      await expect(client.execute(request)).rejects.toThrow('rpc_permission_denied');
      await expect(client.execute(compatibility)).rejects.toThrow('rpc_permission_denied');
      expect((await client.list(scope)).some(row => row.name === name)).toBe(false);
    }
    expect(worker.runWikiGuide).toHaveBeenCalledTimes(2);
  });

  it('refreshes an explicitly relisted catalog and rejects a superseded revision before consent', async () => {
    const { connect, state, host, confirm, execute } = owner();
    const client = connect();
    host.getToolPolicy.mockResolvedValue({ allowedTools: [] });
    expect(await client.list(scope)).toEqual([]);
    host.getToolPolicy.mockResolvedValue({ allowedTools: [tool.name] });
    expect(await client.list(scope)).toMatchObject([{ revision: tool.revision }]);
    state.revision = 'updated';
    expect(await client.list(scope)).toMatchObject([{ revision: state.revision }]);
    await expect(client.execute(call)).rejects.toThrow('rpc_resource_not_found');
    expect(confirm).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    await expect(client.execute({ ...call, expectedRevision: state.revision, callId: 'updated' })).resolves.toEqual({ status: 'done' });
  });

  it('does not carry an in-flight approval across replacement of the workspace worker', async () => {
    const { connect, host, confirm, execute } = owner();
    const client = connect();
    await client.list(scope);
    confirm.mockImplementationOnce(async () => {
      const replacement = { ...host.wiki.getWorker() };
      host.wiki.getWorker = () => replacement;
      return true;
    });
    await expect(client.execute(call)).rejects.toThrow('rpc_permission_denied');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rechecks a cached catalog and receipt against the current allowlist and exclusions', async () => {
    const { connect, host, confirm, execute } = owner();
    const client = connect();
    expect(await client.list(scope)).toHaveLength(1);
    await client.execute(call);
    for (const policy of [{ allowedTools: [] }, { allowedTools: [tool.name], disabledTools: [tool.name] }]) {
      host.getToolPolicy.mockResolvedValue(policy);
      expect(await client.list(scope)).toEqual([]);
      await expect(client.execute(call)).rejects.toThrow('rpc_permission_denied');
      await expect(client.execute({ ...call, callId: 'new' })).rejects.toThrow('rpc_permission_denied');
    }
    expect(execute).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('keeps hooks private to the workflow and replays a value or pass through the existing receipt store', async () => {
    const { connect, host, state } = owner();
    const client = connect();
    const [hook] = await client.listHooks(scope);
    const request = { ...scope, name: hook.title, expectedRevision: hook.revision, callId: 'review', args: { point: hook.point, input: { tools: [] } } };
    expect((await client.list(scope)).map(item => item.name)).toEqual(['setStatus']);
    expect(await client.invokeHook(request)).toBe(false);
    expect(await connect().invokeHook(request)).toBe(false);
    expect(host.executeHook).toHaveBeenCalledOnce();
    host.executeHook.mockResolvedValueOnce(undefined);
    expect(await client.invokeHook({ ...request, callId: 'pass' })).toBeUndefined();
    state.revision = 'changed';
    await expect(client.invokeHook({ ...request, callId: 'stale' })).rejects.toThrow('rpc_resource_not_found');
    state.trusted = false;
    await expect(client.invokeHook(request)).rejects.toThrow('rpc_permission_denied');
    expect(host.executeHook).toHaveBeenCalledTimes(2);
  });

  it('replays a completed receipt after reconnect, with matching arguments and current authority', async () => {
    const { connect, state, execute, confirm, host } = owner();
    const client = connect();
    expect(await client.list(scope)).toEqual([expect.objectContaining({ name: tool.name, revision: tool.revision })]);
    expect(await client.execute(call)).toEqual({ status: 'done' });
    state.revision = 'updated';
    expect(await connect().execute(call)).toEqual({ status: 'done' });
    await expect(client.execute({ ...call, args: { status: 'todo' } })).rejects.toThrow();
    state.trusted = false;
    await expect(client.execute(call)).rejects.toThrow('rpc_permission_denied');
    state.trusted = true;
    state.stopped = true;
    await expect(client.list(scope)).rejects.toThrow('rpc_permission_denied');
    state.stopped = false;
    state.peer = 'other';
    await expect(client.list(scope)).rejects.toThrow('rpc_permission_denied');
    expect(execute).toHaveBeenCalledOnce();
    expect(confirm).toHaveBeenCalledOnce();
    expect(host.discover).toHaveBeenCalledOnce();
  });

  it('uses the local directory for preview while keeping expired and invalid runs out of that directory', async () => {
    const { state, host } = owner();
    state.binding = 'owner';
    const runtime = createWikiToolRuntime(host as unknown as Parameters<typeof createWikiToolRuntime>[0]);
    expect(await runtime.resolve('board', 'expired')).toEqual([]);
    expect(await runtime.resolve('board', '')).toEqual([]);
    expect(host.discover).not.toHaveBeenCalled();
    expect(await runtime.resolve('board')).toHaveLength(1);
  });

  it('prevents a pending write from running twice and checks changes made while approving', async () => {
    const { connect, state, execute, confirm } = owner();
    const client = connect();
    const started = Promise.withResolvers<boolean>();
    const approved = Promise.withResolvers<boolean>();
    confirm.mockImplementationOnce(() => {
      started.resolve(true);
      return approved.promise;
    });
    const pending = client.execute(call);
    await started.promise;
    await expect(connect().execute(call)).rejects.toThrow();
    state.wiki = 'other';
    approved.resolve(true);
    await expect(pending).rejects.toThrow();
    state.revision = 'updated';
    await expect(client.execute({ ...call, callId: 'two' })).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledOnce();
  });

  it('rechecks a cleared execution peer after approval before dispatching to the Wiki', async () => {
    const { connect, state, confirm, execute } = owner();
    confirm.mockImplementationOnce(async () => {
      state.binding = undefined;
      return true;
    });
    await expect(connect().execute(call)).rejects.toThrow('rpc_permission_denied');
    expect(execute).not.toHaveBeenCalled();
  });

  it('closes the pending consent dialog on Stop and asks again for a new call', async () => {
    const { connect, confirm, execute } = owner();
    const client = connect();
    const opened = Promise.withResolvers<AbortSignal>();
    confirm.mockImplementationOnce(async (_, signal) => {
      opened.resolve(signal);
      return new Promise<boolean>(resolve => {
        signal.addEventListener('abort', () => {
          resolve(false);
        }, { once: true });
      });
    });
    const stop = new AbortController();
    const pending = client.execute(call, stop.signal);
    const review = await opened.promise;
    stop.abort();
    await expect(pending).rejects.toThrow();
    expect(review.aborted).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    await client.execute({ ...call, callId: 'next' });
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledOnce();
  });
});
