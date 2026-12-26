import { removeConversationTabs } from '@services/agentBrowser/removeConversationTabs';
import { AgentInstanceEntity } from '@services/database/schema/agent';
import { ConversationMetadataFieldEntity } from '@services/database/schema/conversationEvent';
import { type ConversationEvent, type ConversationLifecycle, eraseEventPayloadsSql, lifecycleConversationIds } from 'memeloop';
import type { EntityManager } from 'typeorm';

export async function lifecycleOf(manager: EntityManager, conversationId: string): Promise<ConversationLifecycle | undefined> {
  const row = await manager.findOneBy(ConversationMetadataFieldEntity, { conversationId, field: 'lifecycle' });
  return row ? JSON.parse(row.valueJson) as ConversationLifecycle : undefined;
}

export async function purgedIds(manager: EntityManager, events: readonly { conversationId: string }[]) {
  const ids = [...new Set(events.map(event => event.conversationId))];
  const rows = await manager.query<Array<{ conversationId: string }>>(
    `SELECT conversationId FROM conversation_metadata_fields WHERE conversationId IN (SELECT value FROM json_each(?))
     AND field = 'lifecycle' AND json_extract(valueJson, '$.state') = 'purged'`,
    [JSON.stringify(ids)],
  );
  return new Set(rows.map(row => row.conversationId));
}

/** Keep the sequence frontier and the terminal marker in the same transaction as erasure. */
export async function applyConversationLifecycle(manager: EntityManager, events: readonly ConversationEvent[]): Promise<void> {
  for (const id of lifecycleConversationIds(events)) {
    const lifecycle = await lifecycleOf(manager, id);
    if (!lifecycle || lifecycle.state === 'active') continue;
    await removeConversationTabs(manager, id);
    if (lifecycle.state !== 'purged') continue;
    await manager.query(eraseEventPayloadsSql('turnId'), [id]);
    const inbox = await manager.query<unknown[]>("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memeloop_conversation_inbox'");
    if (inbox.length) {
      await manager.query('DELETE FROM memeloop_conversation_inbox WHERE target_id = ? OR (source_id = ? AND batch_id IS NULL)', [id, id]);
      await manager.query('DELETE FROM memeloop_conversation_inbox_batches WHERE conversation_id = ?', [id]);
    }
    await manager.query('DELETE FROM agent_run_execution_leases WHERE runId IN (SELECT runId FROM agent_run_states WHERE conversationId = ?)', [id]);
    for (
      const table of [
        'conversation_timeline_rank_checkpoints',
        'conversation_timeline_entries',
        'conversation_timeline_states',
        'conversation_turn_tombstones',
        'conversation_message_details',
        'conversation_attachment_references',
        'agent_loop_checkpoints',
        'agent_run_states',
        'agent_goals',
        'agent_instance_messages',
        'conversation_edit_drafts',
        'conversation_workspace_choices',
        'wiki_tool_receipts',
      ]
    ) {
      await manager.query(`DELETE FROM ${table} WHERE conversationId = ?`, [id]);
    }
    await manager.query(`DELETE FROM conversation_metadata_fields WHERE conversationId = ? AND field NOT IN ('lifecycle', 'isUserInitiated')`, [id]);
    await manager.query('DELETE FROM scheduled_tasks WHERE agentInstanceId = ?', [id]);
    await manager.query('DELETE FROM conversation_forks WHERE targetConversationId = ?', [id]);
    await manager.query('DELETE FROM conversation_branches WHERE rootConversationId = ? OR variantConversationId = ?', [id, id]);
    await manager.query(
      `UPDATE agent_instances SET name = NULL, avatarUrl = NULL, modelConfig = NULL,
      contributions = NULL, toolPolicy = NULL, workflowInputs = NULL, status = '{"state":"completed"}', closed = 1 WHERE id = ?`,
      [id],
    );
  }
}

export async function localLifecycle(manager: EntityManager, id: string) {
  const instance = await manager.findOneByOrFail(AgentInstanceEntity, { id, volatile: false });
  const lifecycle = await lifecycleOf(manager, id) ?? (instance.closed ? { state: 'trash' as const, at: (instance.modified ?? instance.created).getTime() } : undefined);
  return { conversationId: id, lifecycle };
}
