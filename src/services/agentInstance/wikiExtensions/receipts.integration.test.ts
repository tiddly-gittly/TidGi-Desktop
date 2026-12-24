// @vitest-environment node
import 'reflect-metadata';
import { WikiToolReceiptEntity } from '@services/database/schema/wikiToolReceipt';
import { type ConversationToolRpcCall, createConversationToolsRpcClient, createConversationToolsRpcHandler } from 'memeloop/device-network';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { executeOnce } from './receipts';

const workspace = 'demo-wiki';
const remotePeerId = 'paired-executor';
const call: ConversationToolRpcCall = {
  conversationId: 'chat',
  runId: 'run',
  callId: 'write-1',
  parentCallId: 'script-1',
  name: 'setStatus',
  expectedRevision: 'version-one',
  args: { status: 'done', page: { title: 'Example', index: 1 } },
};
const delivery = { ...call, remotePeerId };
let directory: string;
let database: DataSource;

async function open(file = 'receipts.sqlite', synchronize = true) {
  return new DataSource({
    type: 'better-sqlite3',
    database: join(directory, file),
    entities: [WikiToolReceiptEntity],
    synchronize,
  }).initialize();
}

async function reopen() {
  if (database.isInitialized) await database.destroy();
  database = await open();
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'wiki-receipts-'));
  database = await open();
});

afterEach(async () => {
  if (database?.isInitialized) await database.destroy();
  rmSync(directory, { recursive: true, force: true });
});

function client(perform: () => Promise<unknown>, authorized = true, workspaceId = workspace) {
  const handler = createConversationToolsRpcHandler({
    authorize: context => authorized && context.remotePeerId === remotePeerId,
    list: async () => [],
    execute: request => executeOnce(database, request, workspaceId, perform),
  });
  return createConversationToolsRpcClient({
    peerId: 'owner',
    sendRpc: (_peer, method, parameters, options) => handler({ method, parameters, remotePeerId, signal: options?.signal }),
  });
}

describe('device-local Wiki tool receipts on disk', () => {
  it('authorizes before replay and recovers an acknowledged write without rediscovering a removed tool', async () => {
    const write = vi.fn(async () => ({ saved: true }));
    const removed = vi.fn(async () => {
      throw new Error('rpc_resource_not_found');
    });
    await expect(client(write).execute(call)).resolves.toEqual({ saved: true });
    await reopen();
    await expect(client(removed, false).execute(call)).rejects.toThrow('rpc_permission_denied');
    await expect(client(removed, true, 'another-wiki').execute(call)).rejects.toThrow('rpc_permission_denied');
    const conflicts = [
      { name: 'other' },
      { expectedRevision: 'version-two' },
      { parentCallId: 'script-2' },
      { args: { ...call.args, status: 'todo' } },
    ];
    for (const change of conflicts) {
      await expect(client(removed).execute({ ...call, ...change })).rejects.toThrow('rpc_permission_denied');
    }
    const noParent = { ...call };
    delete noParent.parentCallId;
    await expect(client(removed).execute(noParent)).rejects.toThrow('rpc_permission_denied');
    const reordered = { page: { index: 1, title: 'Example' }, status: 'done' };
    await expect(client(removed).execute({ ...call, args: reordered })).resolves.toEqual({ saved: true });
    expect(write).toHaveBeenCalledOnce();
    expect(removed).not.toHaveBeenCalled();
    expect(await database.getRepository(WikiToolReceiptEntity).count()).toBe(1);
  });

  it('keeps the authenticated peer, conversation, run and call as independent identity dimensions', async () => {
    const write = vi.fn(async () => null);
    for (const change of [{}, { remotePeerId: 'second' }, { conversationId: 'second' }, { runId: 'second' }, { callId: 'second' }]) {
      await executeOnce(database, { ...delivery, ...change }, workspace, write);
    }
    await reopen();
    await expect(executeOnce(database, delivery, workspace, write)).resolves.toBeNull();
    expect(write).toHaveBeenCalledTimes(5);
  });

  it.each(['rpc_permission_denied', 'rpc_resource_not_found'])('persists a definite rejection (%s) across restarts', async code => {
    const reject = vi.fn(async () => {
      throw new Error(code);
    });
    const write = vi.fn(async () => 'unexpected');
    await expect(client(reject).execute(call)).rejects.toThrow(code);
    await reopen();
    expect(await database.getRepository(WikiToolReceiptEntity).findOneByOrFail({ callId: call.callId })).toMatchObject({
      status: 'rejected',
      rejectionCode: code,
      result: null,
    });
    await expect(client(write).execute(call)).rejects.toThrow(code);
    expect(reject).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
  });

  it('does not persist error text or mistake an ambiguous tool failure for a rejection', async () => {
    const write = vi.fn(async () => {
      throw new Error('rpc_permission_denied:synthetic detail after a write');
    });
    await expect(client(write).execute(call)).rejects.toThrow('conversation_tool_outcome_unknown:write-1');
    await reopen();
    const receipt = await database.getRepository(WikiToolReceiptEntity).findOneByOrFail({ callId: call.callId });
    expect(receipt).toMatchObject({ status: 'unknown', rejectionCode: null, result: null });
    expect(JSON.stringify(receipt)).not.toContain('synthetic detail');
    await expect(client(write).execute(call)).rejects.toThrow('conversation_tool_outcome_unknown:write-1');
    expect(write).toHaveBeenCalledOnce();
  });

  it('does not serve or overwrite legacy results without a verified workspace binding', async () => {
    await database.destroy();
    database = await open('legacy.sqlite', false);
    await database.query(`CREATE TABLE wiki_tool_receipts (
      conversationId varchar NOT NULL, peerId varchar NOT NULL, runId varchar NOT NULL, callId varchar NOT NULL,
      inputDigest varchar NOT NULL, result text, PRIMARY KEY (conversationId, peerId, runId, callId)
    )`);
    await database.query('INSERT INTO wiki_tool_receipts VALUES (?, ?, ?, ?, ?, ?)', [
      call.conversationId,
      remotePeerId,
      call.runId,
      call.callId,
      'old-digest',
      '"old-result"',
    ]);
    await database.destroy();
    database = await open('legacy.sqlite');
    const write = vi.fn(async () => 'unexpected');
    await expect(client(write).execute(call)).rejects.toThrow('rpc_permission_denied');
    expect(write).not.toHaveBeenCalled();
    expect(await database.getRepository(WikiToolReceiptEntity).findOneByOrFail({ callId: call.callId })).toMatchObject({
      status: 'unknown',
      result: '"old-result"',
    });
  });

  it('keeps an unencodable result ambiguous across restarts', async () => {
    const write = vi.fn(async () => ({ invalid: BigInt(1) }));
    await expect(client(write).execute(call)).rejects.toThrow('conversation_tool_outcome_unknown:write-1');
    await reopen();
    await expect(client(write).execute(call)).rejects.toThrow('conversation_tool_outcome_unknown:write-1');
    expect(write).toHaveBeenCalledOnce();
  });

  it('persists a completed write even if its caller disconnected before the ACK', async () => {
    const controller = new AbortController();
    const write = vi.fn(async () => {
      controller.abort(new Error('stream closed'));
      return 'saved';
    });
    await expect(client(write).execute(call, controller.signal)).rejects.toThrow('stream closed');
    await reopen();
    await expect(client(write).execute(call)).resolves.toBe('saved');
    expect(write).toHaveBeenCalledOnce();
  });

  it('does not recover a crashed pending claim by running the write again', async () => {
    const write = vi.fn(async () => {
      // Simulate a shutdown after the side effect but before the completion transaction.
      await database.destroy();
      return 'saved';
    });
    await expect(client(write).execute(call)).rejects.toThrow('conversation_tool_outcome_unknown:write-1');
    await reopen();
    expect((await database.getRepository(WikiToolReceiptEntity).findOneByOrFail({ callId: call.callId })).status).toBe('pending');
    await expect(client(write).execute(call)).rejects.toThrow('conversation_tool_outcome_unknown:write-1');
    expect(write).toHaveBeenCalledOnce();
  });

  it('allows exactly one first claim when all deliveries arrive together', async () => {
    const write = vi.fn(async () => 'saved');
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => client(write).execute(call)));
    expect(write).toHaveBeenCalledOnce();
    expect(results).toContainEqual({ status: 'fulfilled', value: 'saved' });
    for (const result of results) {
      if (result.status === 'fulfilled') expect(result.value).toBe('saved');
      else expect(result.reason).toMatchObject({ message: expect.stringContaining('conversation_tool_outcome_unknown:write-1') });
    }
    await expect(client(write).execute(call)).resolves.toBe('saved');
    expect(write).toHaveBeenCalledOnce();
  });

  it('fences concurrent duplicates on both connections without blocking unrelated calls during approval', async () => {
    const second = await open();
    const started = Promise.withResolvers<boolean>();
    const finish = Promise.withResolvers<string>();
    const write = vi.fn(async () => {
      started.resolve(true);
      return finish.promise;
    });
    const pending = client(write).execute(call);
    try {
      await started.promise;
      await Promise.all([
        ...Array.from({ length: 5 }, async () => {
          await expect(client(write).execute(call)).rejects.toThrow('conversation_tool_outcome_unknown:write-1');
        }),
        expect(executeOnce(second, delivery, workspace, write)).rejects.toThrow('rpc_handler_failed'),
        expect(client(async () => 'other').execute({ ...call, callId: 'other' })).resolves.toBe('other'),
      ]);
      expect(write).toHaveBeenCalledOnce();
      finish.resolve('saved');
      await expect(pending).resolves.toBe('saved');
      await expect(executeOnce(second, delivery, workspace, write)).resolves.toBe('saved');
      expect(write).toHaveBeenCalledOnce();
    } finally {
      finish.resolve('saved');
      await second.destroy();
    }
  });
});
