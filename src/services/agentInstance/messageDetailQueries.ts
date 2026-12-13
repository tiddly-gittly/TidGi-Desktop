/** Indexed, host-bounded detail pages. Full canonical exports use their separate byte-range API. */
import {
  formatToolArguments,
  MESSAGE_DETAIL_FIELDS,
  type MessageDetailByteSpan,
  type MessageDetailField,
  type MessageDetailIdentity,
  type MessageDetailPageRequest,
  type MessageDetailTextPage,
  type MessageDetailTextSource,
  readMessageDetailTextPage,
} from 'memeloop/conversation';
import { createHash } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { visibleMessagePredicate } from './conversationStorageUtilities';

interface DetailRow extends MessageDetailIdentity {
  indexed: number;
  selectedSpan: string | null;
  fields: string | null;
}
const identityFields = ['conversationId', 'messageId', 'turnId', 'originNodeId', 'originSequence', 'timestamp', 'lamportClock'] as const;

export async function readMessageDetailPage(database: DataSource, request: MessageDetailPageRequest): Promise<MessageDetailTextPage | null> {
  validateRequest(request);
  const input = request.toolInput;
  const [row] = await database.query<DetailRow[]>(
    `SELECT message.conversationId, message.messageId, message.turnId, message.originNodeId,
       message.originSequence, message.timestamp, message.lamportClock,
       CASE WHEN detail.displayDetailIndex IS NOT NULL THEN 1 ELSE 0 END AS indexed,
       ${
      input
        ? `(SELECT part.value FROM json_each(detail.displayDetailIndex, '$.tools') AS part
         WHERE json_extract(part.value, '$.name') = ?
           AND ${input.callId === undefined ? 'CAST(part.key AS INTEGER) = ?' : "json_extract(part.value, '$.callId') = ?"}
         LIMIT 1)`
        : "json_extract(detail.displayDetailIndex, '$.content')"
    } AS selectedSpan,
       ${input || request.toolResult ? 'NULL' : "json_extract(detail.displayDetailIndex, '$.fields')"} AS fields
     FROM agent_instance_messages AS message
     LEFT JOIN conversation_message_details AS detail
       ON detail.conversationId = message.conversationId AND detail.messageId = message.messageId
     WHERE message.conversationId = ? AND message.messageId = ? AND ${visibleMessagePredicate('message')}
     LIMIT 1`,
    [...(input ? [input.name, input.callId ?? input.index] : []), request.identity.conversationId, request.identity.messageId],
  );
  if (!row) return null;
  if (identityFields.some(field => row[field] !== request.identity[field])) throw new Error('message detail hydration identity does not match its projection');
  const sources: MessageDetailTextSource[] = [];
  const scope = createHash('sha256').update(JSON.stringify([
    identityFields.map(field => row[field]),
    row.indexed,
    input ?? null,
    request.toolResult === true,
    request.omittedFields ?? [],
  ])).digest('hex');
  const literal = (text: string): MessageDetailTextSource => {
    const bytes = Buffer.from(text, 'utf8');
    return { length: bytes.byteLength, read: async (offset, maxBytes) => bytes.subarray(offset, offset + maxBytes) };
  };
  const indexedSource = (value: unknown): MessageDetailTextSource => {
    const span = assertSpan(value);
    return {
      length: span.length,
      read: async (offset, maxBytes) => {
        const [slice] = await database.query<Array<{ bytes: Buffer }>>(
          `SELECT substr(detail.displayDetailText, ? + 1, ?) AS bytes
           FROM conversation_message_details AS detail
           WHERE detail.conversationId = ? AND detail.messageId = ?
             AND NOT EXISTS (SELECT 1 FROM conversation_turn_tombstones AS tombstone
               WHERE tombstone.conversationId = detail.conversationId AND tombstone.turnId = detail.turnId)
           LIMIT 1`,
          [span.offset + offset, maxBytes, row.conversationId, row.messageId],
        );
        if (!slice?.bytes) throw new Error('message detail changed while loading');
        return slice.bytes;
      },
    };
  };
  if (row.indexed) {
    if (row.selectedSpan) sources.push(indexedSource(JSON.parse(row.selectedSpan)));
    if (!input && !request.toolResult) {
      const fields = row.fields === null ? {} : JSON.parse(row.fields) as Partial<Record<MessageDetailField, MessageDetailByteSpan>>;
      const selected = (request.omittedFields ?? []).filter(field => fields[field] !== undefined);
      if (selected.length) {
        sources.push(literal('\n\n{\n'));
        for (const [index, field] of selected.entries()) {
          if (index > 0) sources.push(literal(',\n'));
          sources.push(indexedSource(fields[field]));
        }
        sources.push(literal('\n}'));
      }
    }
  } else {
    // Older rows have no display index. SQLite extracts only the selected field;
    // both the driver and IPC still receive bounded slices, never canonical JSON.
    const legacySource = async (expression: string, parameters: unknown[] = []): Promise<MessageDetailTextSource | null> => {
      const from = `FROM agent_instance_messages AS message WHERE message.conversationId = ? AND message.messageId = ? AND ${visibleMessagePredicate('message')} LIMIT 1`;
      const identity = [row.conversationId, row.messageId];
      const [size] = await database.query<Array<{ length: number | null }>>(`SELECT length(CAST((${expression}) AS BLOB)) AS length ${from}`, [...parameters, ...identity]);
      if (!size || size.length === null) return null;
      return {
        length: size.length,
        read: async (offset, maxBytes) => {
          const [slice] = await database.query<Array<{ bytes: Buffer }>>(`SELECT substr(CAST((${expression}) AS BLOB), ? + 1, ?) AS bytes ${from}`, [
            ...parameters,
            offset,
            maxBytes,
            ...identity,
          ]);
          if (!slice?.bytes) throw new Error('message detail changed while loading');
          return slice.bytes;
        },
      };
    };
    const content = input
      ? await legacySource(
        `SELECT json_quote(COALESCE(json_extract(part.value, '$.arguments'), json_extract(part.value, '$.parameters'), ''))
          FROM (SELECT value, row_number() OVER (ORDER BY CAST(key AS INTEGER)) - 1 AS callIndex
            FROM json_each(CASE WHEN message.parts IS NOT NULL AND json_array_length(message.parts) > 0 THEN message.parts ELSE COALESCE(message.toolCalls, '[]') END)
            WHERE json_extract(value, '$.type') IN ('tool-call', 'tool-result') OR json_extract(value, '$.type') IS NULL) AS part
          WHERE json_extract(part.value, '$.toolName') = ?
            AND ${input.callId === undefined ? 'part.callIndex = ?' : "COALESCE(json_extract(part.value, '$.toolCallId'), json_extract(part.value, '$.id')) = ?"}
          LIMIT 1`,
        [input.name, input.callId ?? input.index],
      )
      : await legacySource('message.content');
    if (content && input && content.length <= Math.min(request.maxBytes, 32 * 1024)) {
      const bytes = await content.read(0, content.length);
      sources.push(literal(formatToolArguments(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))));
    } else if (content) sources.push(content);
    if (!input && !request.toolResult) {
      const fields: MessageDetailTextSource[] = [];
      for (const field of request.omittedFields ?? []) {
        const value = field === 'reasoning_content' ? 'json_quote(message.reasoning_content)' : `message.${field}`;
        const source = await legacySource(`CASE WHEN message.${field} IS NULL THEN NULL ELSE '  "${field}": ' || ${value} END`);
        if (source) {
          if (fields.length) fields.push(literal(',\n'));
          fields.push(source);
        }
      }
      if (fields.length) sources.push(literal('\n\n{\n'), ...fields, literal('\n}'));
    }
  }
  return readMessageDetailTextPage(sources, scope, request);
}

function assertSpan(value: unknown): MessageDetailByteSpan {
  if (value === null || typeof value !== 'object') throw new Error('invalid message detail index');
  const span = value as MessageDetailByteSpan;
  if (!Number.isSafeInteger(span.offset) || !Number.isSafeInteger(span.length) || span.offset < 0 || span.length < 0) throw new Error('invalid message detail index');
  return span;
}
function validateRequest(request: MessageDetailPageRequest): void {
  if (!Number.isSafeInteger(request.maxBytes) || request.maxBytes < 256 || request.maxBytes > 256 * 1024) throw new RangeError('invalid message detail byte budget');
  if (!request.identity || identityFields.some(field => request.identity[field] === undefined)) throw new Error('message detail identity is required');
  if (request.cursor !== undefined && (typeof request.cursor !== 'string' || request.cursor.length > 512)) throw new Error('invalid message detail cursor');
  if (request.toolInput) {
    const { name, callId, index } = request.toolInput;
    if (
      typeof name !== 'string' || name.length > 256 || (callId !== undefined && (typeof callId !== 'string' || callId.length > 512)) || !Number.isSafeInteger(index) || index < 0 ||
      request.toolResult
    ) throw new Error('invalid message detail tool selector');
  }
  if (
    request.omittedFields !== undefined &&
    (!Array.isArray(request.omittedFields) || request.omittedFields.length > MESSAGE_DETAIL_FIELDS.length ||
      request.omittedFields.some((field: unknown) => !MESSAGE_DETAIL_FIELDS.some(allowed => allowed === field)) ||
      new Set(request.omittedFields).size !== request.omittedFields.length)
  ) throw new Error('invalid message detail field selector');
}
