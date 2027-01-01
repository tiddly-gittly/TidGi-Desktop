/** Scoped conversation directory queries and revision-bound cursors. */
import { logger } from '@services/libs/log';
import type { ConversationListPage, ConversationListProjectionCursor } from 'memeloop';
import type { ConversationMeta } from 'memeloop';
import { decodeConversationProjectionCursor, encodeConversationProjectionCursor } from 'memeloop';
import { createHash } from 'node:crypto';
import { DataSource } from 'typeorm';
import { canonicalJson, eventStoreError } from './conversationStorageUtilities';
import type { DesktopConversationListOptions } from './interface';

interface ConversationListRow {
  conversationId: string | null;
  title: string | null;
  avatarJson: string | null;
  shortNameJson: string | null;
  executionPeerIdJson: string | null;
  folderJson: string | null;
  wikiJson: string | null;
  resourcesJson: string | null;
  disabledToolsJson: string | null;
  lifecycleJson: string | null;
  lastMessagePreview: string | null;
  lastMessageTimestamp: number | null;
  messageCount: number | null;
  originClock: number | null;
  definitionId: string | null;
  instanceDeltaJson: string | null;
  modelConfigJson: string | null;
  isUserInitiated: number;
  sourceChannelJson: string | null;
  total: number;
}

type ConversationListConcreteRow = ConversationListRow & {
  conversationId: string;
  title: string;
  lastMessagePreview: string;
  lastMessageTimestamp: number;
  messageCount: number;
  originClock: number;
  definitionId: string;
};

/** Local overrides are read from the instance, never from a peer's metadata. */
export function syncedInstanceDelta(delta: Record<string, unknown>): Record<string, unknown> {
  const { contributions: _contributions, toolPolicy: _toolPolicy, workflowInputs: _workflowInputs, ...portable } = delta;
  return portable;
}

function conversationMetaFromRow(row: ConversationListConcreteRow, localNodeId: string): ConversationMeta {
  const instanceDelta = {
    ...(row.instanceDeltaJson ? syncedInstanceDelta(JSON.parse(row.instanceDeltaJson) as Record<string, unknown>) : {}),
    ...(row.modelConfigJson && { modelConfig: JSON.parse(row.modelConfigJson) as unknown }),
  };
  return {
    conversationId: row.conversationId,
    title: row.title,
    ...(row.lifecycleJson && { lifecycle: JSON.parse(row.lifecycleJson) as ConversationMeta['lifecycle'] }),
    ...(row.shortNameJson ? { shortName: JSON.parse(row.shortNameJson) as string } : {}),
    ...(row.executionPeerIdJson ? { executionPeerId: JSON.parse(row.executionPeerIdJson) as string } : {}),
    ...(row.folderJson ? { folder: JSON.parse(row.folderJson) as ConversationMeta['folder'] } : {}),
    ...(row.wikiJson ? { wiki: JSON.parse(row.wikiJson) as ConversationMeta['wiki'] } : {}),
    ...(row.resourcesJson ? { resources: JSON.parse(row.resourcesJson) as ConversationMeta['resources'] } : {}),
    ...(row.disabledToolsJson ? { disabledTools: JSON.parse(row.disabledToolsJson) as string[] } : {}),
    ...(row.avatarJson ? { avatar: JSON.parse(row.avatarJson) as ConversationMeta['avatar'] } : {}),
    lastMessagePreview: row.lastMessagePreview,
    lastMessageTimestamp: row.lastMessageTimestamp,
    messageCount: row.messageCount,
    originNodeId: localNodeId,
    originClock: row.originClock,
    definitionId: row.definitionId,
    ...(Object.keys(instanceDelta).length > 0 && { instanceDelta }),
    isUserInitiated: Boolean(row.isUserInitiated),
    ...(row.sourceChannelJson
      ? { sourceChannel: JSON.parse(row.sourceChannelJson) as ConversationMeta['sourceChannel'] }
      : {}),
  };
}

/** Exact canonical metadata point read; runtime hosts consume no local DTO. */
export async function getConversationMeta(
  dataSource: DataSource,
  localNodeId: string,
  conversationId: string,
): Promise<ConversationMeta | null> {
  if (
    !localNodeId || Buffer.byteLength(localNodeId, 'utf8') > 512 ||
    !conversationId || Buffer.byteLength(conversationId, 'utf8') > 512
  ) {
    throw eventStoreError('VALIDATION_ERROR', 'invalid conversation metadata identity');
  }
  const rows = await dataSource.query<ConversationListConcreteRow[]>(
    `SELECT instance.id AS conversationId,
       (SELECT valueJson FROM conversation_metadata_fields WHERE conversationId = instance.id AND field = 'lifecycle') AS lifecycleJson,
       COALESCE(instance.name, instance.agentDefId) AS title,
       COALESCE(timeline.lastMessagePreview, '') AS lastMessagePreview,
       COALESCE(timeline.lastMessageTimestamp, 0) AS lastMessageTimestamp,
       COALESCE(timeline.totalMessages, 0) AS messageCount,
       COALESCE((
         SELECT MAX(event.lamportClock) FROM conversation_events AS event
         WHERE event.conversationId = instance.id AND event.originNodeId = ?
       ), 1) AS originClock,
       (SELECT avatar.valueJson FROM conversation_metadata_fields AS avatar
         WHERE avatar.conversationId = instance.id AND avatar.field = 'avatar') AS avatarJson,
       (SELECT identity.valueJson FROM conversation_metadata_fields AS identity
         WHERE identity.conversationId = instance.id AND identity.field = 'shortName') AS shortNameJson,
       (SELECT host.valueJson FROM conversation_metadata_fields AS host
         WHERE host.conversationId = instance.id AND host.field = 'executionPeerId') AS executionPeerIdJson,
       (SELECT valueJson FROM conversation_metadata_fields WHERE conversationId = instance.id AND field = 'folder') AS folderJson,
       (SELECT valueJson FROM conversation_metadata_fields WHERE conversationId = instance.id AND field = 'wiki') AS wikiJson,
       (SELECT valueJson FROM conversation_metadata_fields WHERE conversationId = instance.id AND field = 'resources') AS resourcesJson,
       (SELECT tools.valueJson FROM conversation_metadata_fields AS tools
         WHERE tools.conversationId = instance.id AND tools.field = 'disabledTools') AS disabledToolsJson,
       instance.agentDefId AS definitionId,
       (SELECT delta.valueJson FROM conversation_metadata_fields AS delta
         WHERE delta.conversationId = instance.id AND delta.field = 'instanceDelta') AS instanceDeltaJson,
       instance.modelConfig AS modelConfigJson,
       COALESCE((
         SELECT CAST(json_extract(initiated.valueJson, '$') AS INTEGER)
         FROM conversation_metadata_fields AS initiated
         WHERE initiated.conversationId = instance.id AND initiated.field = 'isUserInitiated'
       ), 1) AS isUserInitiated,
       (
         SELECT source.valueJson FROM conversation_metadata_fields AS source
         WHERE source.conversationId = instance.id AND source.field = 'sourceChannel'
       ) AS sourceChannelJson,
       1 AS total
     FROM agent_instances AS instance
     LEFT JOIN conversation_timeline_states AS timeline
       ON timeline.conversationId = instance.id
     WHERE instance.id = ?
     LIMIT 1`,
    [localNodeId, conversationId],
  );
  return rows[0] ? conversationMetaFromRow(rows[0], localNodeId) : null;
}

/** Constant-query-count, revisioned conversation directory page. */
export async function getConversationListPage(
  dataSource: DataSource,
  localNodeId: string,
  options: DesktopConversationListOptions,
): Promise<ConversationListPage> {
  if (
    !Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100 ||
    !Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1 || options.maxBytes > 1024 * 1024
  ) throw eventStoreError('VALIDATION_ERROR', 'invalid conversation list page bounds');
  if (!localNodeId || Buffer.byteLength(localNodeId, 'utf8') > 512) {
    throw eventStoreError('VALIDATION_ERROR', 'invalid local node identity');
  }
  const selectors = [options.beforeCursor, options.afterCursor].filter(value => value !== undefined);
  if (selectors.length > 1) throw eventStoreError('VALIDATION_ERROR', 'conversation list cursor conflict');
  if (selectors.length === 1 && options.expectedRevision === undefined) {
    throw eventStoreError('VALIDATION_ERROR', 'conversation list cursor requires revision');
  }
  const query = options.query ?? {};
  if (
    query.definitionId !== undefined && (query.definitionId.length === 0 || Buffer.byteLength(query.definitionId, 'utf8') > 512) ||
    query.sourceChannelId !== undefined && (query.sourceChannelId.length === 0 || Buffer.byteLength(query.sourceChannelId, 'utf8') > 512) ||
    query.isUserInitiated !== undefined && typeof query.isUserInitiated !== 'boolean'
  ) throw eventStoreError('VALIDATION_ERROR', 'invalid conversation list query');
  const [revisionRow] = await dataSource.query<Array<{ revision: number }>>(
    'SELECT revision FROM conversation_list_state WHERE id = 1',
  );
  const revision = String(revisionRow?.revision ?? 0);
  const reset = (): ConversationListPage => {
    const page = { reset: true as const, revision };
    if (Buffer.byteLength(canonicalJson(page), 'utf8') > options.maxBytes) {
      throw new Error('conversation_list_page_exceeds_byte_budget');
    }
    return page;
  };
  if (options.expectedRevision !== undefined && options.expectedRevision !== revision) return reset();
  const digestInput = query.createdOnOtherDevice ? { query, localNodeId } : query;
  const queryDigest = createHash('sha256').update(canonicalJson(digestInput), 'utf8').digest('base64url');
  const encodedCursor = options.beforeCursor ?? options.afterCursor;
  let cursor: ConversationListProjectionCursor | undefined;
  if (encodedCursor !== undefined) {
    try {
      const decoded = decodeConversationProjectionCursor(encodedCursor, {
        kind: 'conversation-list',
        revision,
        queryDigest,
      });
      cursor = decoded.kind === 'conversation-list' ? decoded : undefined;
    } catch (error: unknown) {
      logger.debug('Resetting conversation list after invalid cursor', { error });
      return reset();
    }
  }

  const filters = ['instance.volatile = 0', 'instance.startupDraft = 0'];
  if (query.scope === 'trash') {
    filters.push(`instance.closed = 1 AND NOT EXISTS (SELECT 1 FROM conversation_metadata_fields AS state
      WHERE state.conversationId = instance.id AND state.field = 'lifecycle' AND json_extract(state.valueJson, '$.state') = 'purged')`);
  } else if (query.scope !== 'sync') filters.push('instance.closed = 0');
  const parameters: Array<string | number> = [];
  if (query.createdOnOtherDevice) {
    // The initial metadata has conversation clock 1 even on older mobile clients
    // with different event IDs. Conflicting roots have no unambiguous creator.
    // CROSS JOIN keeps SQLite on one indexed lookup per origin, not a scan of the chat.
    filters.push(`(
      SELECT CASE WHEN COUNT(*) = 1 THEN MIN(creation.originNodeId) END
      FROM conversation_event_sequences AS origin
      CROSS JOIN conversation_events AS creation ON creation.conversationId = origin.conversationId
        AND creation.originNodeId = origin.originNodeId AND creation.originSequence = 1
      WHERE origin.conversationId = instance.id
        AND creation.lamportClock = 1 AND creation.kind = 'metadataPatch'
    ) <> ?`);
    parameters.push(localNodeId);
  }
  if (query.conversationIds !== undefined) {
    filters.push('instance.id IN (SELECT value FROM json_each(?))');
    parameters.push(JSON.stringify(query.conversationIds));
  }
  if (query.definitionIds !== undefined) {
    filters.push('instance.agentDefId IN (SELECT value FROM json_each(?))');
    parameters.push(JSON.stringify(query.definitionIds));
  }
  if (query.definitionId !== undefined) {
    filters.push('instance.agentDefId = ?');
    parameters.push(query.definitionId);
  }
  if (query.sourceChannelId !== undefined) {
    filters.push(`EXISTS (
      SELECT 1 FROM conversation_metadata_fields AS source
      WHERE source.conversationId = instance.id AND source.field = 'sourceChannel'
        AND json_extract(source.valueJson, '$.channelId') = ?
    )`);
    parameters.push(query.sourceChannelId);
  }
  if (query.isUserInitiated !== undefined) {
    filters.push(`COALESCE((
      SELECT CAST(json_extract(initiated.valueJson, '$') AS INTEGER)
      FROM conversation_metadata_fields AS initiated
      WHERE initiated.conversationId = instance.id AND initiated.field = 'isUserInitiated'
    ), 1) = ?`);
    parameters.push(query.isUserInitiated ? 1 : 0);
  }
  if (cursor) {
    const relation = options.beforeCursor !== undefined ? '<' : '>';
    filters.push(`(COALESCE(timeline.lastMessageTimestamp, 0), instance.id) ${relation} (?, ?)`);
    parameters.push(cursor.timestamp, cursor.conversationId);
  }
  const descending = options.afterCursor === undefined;
  const direction = descending ? 'DESC' : 'ASC';
  const rows = await dataSource.query<ConversationListRow[]>(
    `WITH filtered AS (
       SELECT instance.id, instance.agentDefId, instance.name,
         instance.modelConfig,
         COALESCE(timeline.lastMessagePreview, '') AS lastMessagePreview,
         COALESCE(timeline.lastMessageTimestamp, 0) AS lastMessageTimestamp,
         COALESCE(timeline.totalMessages, 0) AS messageCount
       FROM agent_instances AS instance
       LEFT JOIN conversation_timeline_states AS timeline
         ON timeline.conversationId = instance.id
       WHERE ${filters.join(' AND ')}
       ORDER BY lastMessageTimestamp ${direction}, instance.id ${direction}
       LIMIT ?
     ), total AS (
       SELECT COUNT(*) AS count FROM agent_instances AS instance
       LEFT JOIN conversation_timeline_states AS timeline
         ON timeline.conversationId = instance.id
       WHERE ${filters.slice(0, filters.length - (cursor ? 1 : 0)).join(' AND ')}
     )
     SELECT filtered.id AS conversationId,
       (SELECT valueJson FROM conversation_metadata_fields WHERE conversationId = filtered.id AND field = 'lifecycle') AS lifecycleJson,
       COALESCE(filtered.name, filtered.agentDefId) AS title,
       filtered.lastMessagePreview, filtered.lastMessageTimestamp,
       filtered.messageCount,
       COALESCE((
         SELECT MAX(event.lamportClock) FROM conversation_events AS event
         WHERE event.conversationId = filtered.id AND event.originNodeId = ?
       ), 1) AS originClock,
       (SELECT avatar.valueJson FROM conversation_metadata_fields AS avatar
         WHERE avatar.conversationId = filtered.id AND avatar.field = 'avatar') AS avatarJson,
       (SELECT identity.valueJson FROM conversation_metadata_fields AS identity
         WHERE identity.conversationId = filtered.id AND identity.field = 'shortName') AS shortNameJson,
       (SELECT host.valueJson FROM conversation_metadata_fields AS host
         WHERE host.conversationId = filtered.id AND host.field = 'executionPeerId') AS executionPeerIdJson,
       (SELECT valueJson FROM conversation_metadata_fields WHERE conversationId = filtered.id AND field = 'folder') AS folderJson,
       (SELECT valueJson FROM conversation_metadata_fields WHERE conversationId = filtered.id AND field = 'wiki') AS wikiJson,
       (SELECT valueJson FROM conversation_metadata_fields WHERE conversationId = filtered.id AND field = 'resources') AS resourcesJson,
       (SELECT tools.valueJson FROM conversation_metadata_fields AS tools
         WHERE tools.conversationId = filtered.id AND tools.field = 'disabledTools') AS disabledToolsJson,
       filtered.agentDefId AS definitionId,
       (SELECT delta.valueJson FROM conversation_metadata_fields AS delta
         WHERE delta.conversationId = filtered.id AND delta.field = 'instanceDelta') AS instanceDeltaJson,
       filtered.modelConfig AS modelConfigJson,
       COALESCE((
         SELECT CAST(json_extract(initiated.valueJson, '$') AS INTEGER)
         FROM conversation_metadata_fields AS initiated
         WHERE initiated.conversationId = filtered.id AND initiated.field = 'isUserInitiated'
       ), 1) AS isUserInitiated,
       (
         SELECT source.valueJson FROM conversation_metadata_fields AS source
         WHERE source.conversationId = filtered.id AND source.field = 'sourceChannel'
       ) AS sourceChannelJson,
       total.count AS total
     FROM total LEFT JOIN filtered ON 1 = 1
     ORDER BY filtered.lastMessageTimestamp ${direction}, filtered.id ${direction}`,
    [
      ...parameters,
      options.limit + 1,
      ...parameters.slice(0, parameters.length - (cursor ? 2 : 0)),
      localNodeId,
    ],
  );
  const total = rows[0]?.total ?? 0;
  const availableRows = rows.filter((row): row is ConversationListConcreteRow => row.conversationId !== null);
  const hasExtra = availableRows.length > options.limit;
  let ordered = descending ? availableRows.slice(0, options.limit) : availableRows.slice(0, options.limit).reverse();
  let items = ordered.map(row => conversationMetaFromRow(row, localNodeId));
  let byteTrimmed = false;
  const cursorFor = (row: ConversationListConcreteRow) =>
    encodeConversationProjectionCursor({
      version: 1,
      kind: 'conversation-list',
      revision,
      queryDigest,
      timestamp: row.lastMessageTimestamp,
      conversationId: row.conversationId,
    });
  const buildPage = (): ConversationListPage => {
    const first = ordered[0];
    const last = ordered.at(-1);
    return {
      reset: false,
      items,
      revision,
      total,
      hasMoreBefore: ordered.length > 0 && (!descending || hasExtra || byteTrimmed),
      hasMoreAfter: ordered.length > 0 && (descending ? options.beforeCursor !== undefined : hasExtra || byteTrimmed),
      ...(first ? { startCursor: cursorFor(first) } : {}),
      ...(last ? { endCursor: cursorFor(last) } : {}),
    };
  };
  for (;;) {
    const page = buildPage();
    if (Buffer.byteLength(canonicalJson(page), 'utf8') <= options.maxBytes) return page;
    if (items.length === 0) throw new Error('conversation_list_page_exceeds_byte_budget');
    if (items.length === 1) throw new Error('conversation_list_item_exceeds_byte_budget');
    byteTrimmed = true;
    if (options.afterCursor !== undefined) {
      items = items.slice(1);
      ordered = ordered.slice(1);
    } else {
      items = items.slice(0, -1);
      ordered = ordered.slice(0, -1);
    }
  }
}
