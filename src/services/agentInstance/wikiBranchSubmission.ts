import { withAgentTransaction } from '@services/database/agentTransaction';
import { AgentInstanceEntity } from '@services/database/schema/agent';
import { ConversationEditDraftEntity, ConversationForkEntity } from '@services/database/schema/conversationEditing';
import type { AgentDeviceRpcRunTurnRequest, MemeLoopRunHandle, RemoteAgentExecuteRequest } from 'memeloop';
import type { DataSource } from 'typeorm';

export interface WikiBranchSubmission {
  request: AgentDeviceRpcRunTurnRequest;
  /** Null means local. Never route a replay using the current UI selection. */
  peerId: string | null;
  runId?: string;
}

/** Freeze the first prepared payload, including model pin and attachment
 * references. A lost IPC/RPC response must not produce a new payload digest. */
export async function preparePendingWikiBranch(
  database: DataSource,
  id: string,
  origin: string,
  prepare: (input: RemoteAgentExecuteRequest) => Promise<AgentDeviceRpcRunTurnRequest>,
): Promise<WikiBranchSubmission | null> {
  const forks = database.getRepository(ConversationForkEntity);
  const fork = await forks.findOne({
    where: { wikiPendingSource: id },
    select: { requestId: true, targetConversationId: true, replacementMessageId: true, replacementText: true, wikiSubmission: true },
  }) ?? await forks.findOne({
    where: { targetConversationId: id },
    select: { requestId: true, targetConversationId: true, replacementMessageId: true, replacementText: true, wikiSubmission: true },
  });
  const submission = fork?.wikiSubmission;
  if (!fork || !submission || submission.finished) return null;
  if (submission.origin !== origin) throw new Error('wiki_branch_origin_changed');
  const peerId = submission.executionPeerId === origin ? null : submission.executionPeerId;
  const conversationId = fork.targetConversationId;
  const target = await database.getRepository(AgentInstanceEntity).findOneBy({ id: conversationId, closed: false });
  if (!target) return null;
  if (submission.request) return { request: submission.request, peerId, runId: submission.runId };
  const request = await prepare({
    target: peerId ? { kind: 'remote', peerId } : { kind: 'local' },
    provenance: { conversationId, requestId: fork.requestId, turnId: fork.replacementMessageId, definitionId: target.agentDefId },
    message: fork.replacementText,
  });
  if (request.conversationId !== conversationId || request.requestId !== fork.requestId || request.turnId !== fork.replacementMessageId) {
    throw new Error('wiki_branch_request_mismatch');
  }
  // Preparation may call other services. Do not hold a SQLite write lock
  // across it. Concurrent renderers must both use the first committed value.
  return withAgentTransaction(database, async manager => {
    const repository = manager.getRepository(ConversationForkEntity);
    const row = await repository.findOneByOrFail({ requestId: fork.requestId });
    const state = row.wikiSubmission;
    if (!state || state.finished) return null;
    if (!state.request) {
      state.request = request;
      await repository.save(row);
    }
    return { request: state.request, peerId, runId: state.runId };
  });
}

/** Acknowledgment is independent of UI navigation and idempotent even if a
 * second renderer received the same admission reply. Keep the original fork
 * for Core's replacement lookup, but release the frozen payload on completion. */
export async function acknowledgeWikiBranch(database: DataSource, handle: MemeLoopRunHandle, finished: boolean) {
  await withAgentTransaction(database, async manager => {
    const repository = manager.getRepository(ConversationForkEntity);
    const row = await repository.findOneByOrFail({ requestId: handle.requestId });
    const state = row.wikiSubmission;
    if (
      !state || !handle.runId || handle.conversationId !== row.targetConversationId || handle.turnId !== row.replacementMessageId ||
      (state.runId && state.runId !== handle.runId) || (!state.runId && (!state.request || finished))
    ) throw new Error('wiki_branch_run_mismatch');
    if (state.finished || (state.runId && !finished)) return;
    if (!state.runId) {
      state.runId = handle.runId;
      const { conversationId, messageId } = row.source;
      const drafts = manager.getRepository(ConversationEditDraftEntity);
      if (state.draftRevision === 0) {
        await drafts.createQueryBuilder().insert().values({ conversationId, messageId, text: null, revision: 1 }).orIgnore().execute();
      } else {
        await drafts.update({ conversationId, messageId, revision: state.draftRevision }, { text: null, revision: state.draftRevision + 1 });
      }
    }
    if (finished) {
      state.finished = true;
      delete state.request;
    }
    row.wikiPendingSource = null;
    await repository.save(row);
  });
}
