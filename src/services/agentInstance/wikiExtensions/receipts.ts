import { withAgentTransaction } from '@services/database/agentTransaction';
import { WikiToolReceiptEntity, type WikiToolRejection } from '@services/database/schema/wikiToolReceipt';
import { canonicalJsonBytes, canonicalJsonString } from 'memeloop';
import type { ConversationToolRpcCall, ConversationToolsRpcContext } from 'memeloop/device-network';
import { createHash } from 'node:crypto';
import type { DataSource } from 'typeorm';

type Call = ConversationToolRpcCall & ConversationToolsRpcContext;

// Match the device RPC envelope rather than imposing canonical JSON's smaller default budget.
const maxBytes = 8 * 1024 * 1024;
const limits = { maxBytes, maxStringBytes: maxBytes, maxStringCodeUnits: maxBytes, maxNodes: 200_000 };

function isRejection(code: unknown): code is WikiToolRejection {
  return code === 'rpc_permission_denied' || code === 'rpc_resource_not_found';
}

/** The caller authorizes every delivery. Only a new claim may discover and invoke the live tool. */
export async function executeOnce(database: DataSource, call: Call, workspaceId: string, perform: () => Promise<unknown>): Promise<unknown> {
  const { conversationId, remotePeerId: peerId, runId, callId, name, expectedRevision, parentCallId, args, signal } = call;
  const identity = { conversationId, peerId, runId, callId };
  // TypeORM can omit undefined predicates; never allow a partial identity lookup.
  if (![...Object.values(identity), workspaceId].every(id => typeof id === 'string' && id.trim().length > 0)) throw new Error('rpc_permission_denied');
  signal?.throwIfAborted();
  const inputDigest = createHash('sha256').update(canonicalJsonBytes({
    workspaceId,
    name,
    expectedRevision,
    parentCallId: parentCallId ?? null,
    args,
  }, limits)).digest('hex');
  const previous = await withAgentTransaction(database, async manager => {
    const receipts = manager.getRepository(WikiToolReceiptEntity);
    const existing = await receipts.findOneBy(identity);
    signal?.throwIfAborted();
    if (!existing) await receipts.insert({ ...identity, inputDigest, status: 'pending' });
    return existing;
  });
  if (previous) {
    if (previous.inputDigest !== inputDigest) throw new Error('rpc_permission_denied');
    if (previous.status === 'rejected' && isRejection(previous.rejectionCode)) throw new Error(previous.rejectionCode);
    if (previous.status === 'completed' && previous.result !== null) return JSON.parse(previous.result) as unknown;
    // In flight, interrupted by a crash, or ambiguous. There is no lease expiry for a possible write.
    throw new Error('rpc_handler_failed');
  }

  async function finish(status: 'completed' | 'rejected' | 'unknown', result: string | null, rejectionCode: WikiToolRejection | null) {
    await withAgentTransaction(database, async manager => {
      const updated = await manager.update(WikiToolReceiptEntity, { ...identity, inputDigest, status: 'pending' }, { status, result, rejectionCode });
      if (updated.affected !== 1) throw new Error('rpc_handler_failed');
    });
  }

  // Never hold a SQLite transaction across approval or Wiki execution.
  let value: unknown;
  try {
    signal?.throwIfAborted();
    value = await perform() ?? null;
  } catch (error) {
    if (error instanceof Error && isRejection(error.message)) {
      await finish('rejected', null, error.message);
      throw new Error(error.message);
    }
    await finish('unknown', null, null);
    throw new Error('rpc_handler_failed');
  }
  // An ACK can be lost after the write. Persist a valid result even when the stream has closed.
  let result: string;
  try {
    result = canonicalJsonString(value, limits);
  } catch {
    await finish('unknown', null, null);
    throw new Error('rpc_handler_failed');
  }
  await finish('completed', result, null);
  return JSON.parse(result) as unknown;
}
