/** @vitest-environment jsdom */
import 'reflect-metadata';
import { createDesktopMessageDetailLoader } from '@/pages/Agent/adapters/DesktopMessageDetailLoader';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@/services/database/schema/agent';
import * as eventEntities from '@/services/database/schema/conversationEvent';
import { AgentChatView } from '@memeloop/react-ui/agent';
import { cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { type ChatMessage, type ConversationEvent, conversationEventToMessage } from 'memeloop';
import { MESSAGE_DETAIL_PAGE_MAX_BYTES, type MessageDetailPageRequest } from 'memeloop/conversation';
import React from 'react';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { appendLocalConversationEvent, insertConversationEventsIfAbsent } from '../conversationEventStore';
import { getMessagePage } from '../conversationMessageQueries';
import { readMessageDetailPage } from '../messageDetailQueries';

let database: DataSource;
const service = window.service as unknown as Record<string, unknown>;
const originalService = service.agentInstance;
beforeEach(async () => {
  database = new DataSource({
    type: 'better-sqlite3',
    database: ':memory:',
    entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ...Object.values(eventEntities)],
    synchronize: true,
  });
  await database.initialize();
  await database.getRepository(AgentDefinitionEntity).save({ id: 'definition', name: 'Test', description: '', systemPrompt: '', tools: [], version: '1' });
  await appendLocalConversationEvent(database, {
    kind: 'metadataPatch',
    eventId: 'meta',
    conversationId: 'conversation',
    originNodeId: 'node',
    timestamp: 1,
    patch: { definitionId: 'definition', title: 'Test', isUserInitiated: true },
  });
  service.agentInstance = { readAgentMessageDetailPage: (request: MessageDetailPageRequest) => readMessageDetailPage(database, request) };
});
afterEach(async () => {
  cleanup();
  service.agentInstance = originalService;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (database?.isInitialized) await database.destroy();
});

function identity(message: ChatMessage) {
  const { conversationId, messageId, turnId, originNodeId, originSequence, timestamp, lamportClock } = message;
  return { conversationId, messageId, turnId, originNodeId, originSequence, timestamp, lamportClock };
}
function detailRequest(message: ChatMessage, extra: Partial<MessageDetailPageRequest> = {}): MessageDetailPageRequest {
  return { identity: identity(message), maxBytes: 256 * 1024, ...extra };
}
async function toolMessage(content: string, parameters: unknown = { query: '漢字🙂' }): Promise<ChatMessage> {
  const event = await appendLocalConversationEvent(database, {
    kind: 'message',
    eventId: 'tool',
    conversationId: 'conversation',
    originNodeId: 'node',
    timestamp: 2,
    message: { messageId: 'tool', turnId: 'turn', role: 'tool', content, parts: [{ type: 'tool-result', toolName: 'inspect', toolCallId: 'child', parameters, result: content }] },
  });
  if (event.kind !== 'message') throw new Error('missing tool event');
  return conversationEventToMessage(event);
}
function bytesOf(value: unknown): number {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return value.byteLength;
  if (typeof value === 'string') return Buffer.byteLength(value);
  if (Array.isArray(value)) return value.reduce<number>((sum, item: unknown) => sum + bytesOf(item), 0);
  if (value && typeof value === 'object') return Object.values(value).reduce<number>((sum, item) => sum + bytesOf(item), 0);
  return typeof value === 'number' ? 8 : 0;
}

it('reads persisted argument/result spans, binds cursors and identities, and keeps Unicode intact', async () => {
  const content = ('🙂漢字\n"\\').repeat(12000);
  const message = await toolMessage(content, { command: 'echo 漢字🙂'.repeat(15000), nested: { flag: true } });
  const [stored] = await database.query<Array<{ available: number }>>(
    'SELECT displayDetailIndex IS NOT NULL AND displayDetailText IS NOT NULL AS available FROM conversation_message_details WHERE messageId = ?',
    [message.messageId],
  );
  expect(stored.available).toBe(1); // produced by the real canonical event write path
  const read = database.query.bind(database);
  let returned = 0;
  const sql: string[] = [];
  vi.spyOn(database, 'query').mockImplementation(async (...arguments_) => {
    const result: unknown = await read(...arguments_);
    returned += bytesOf(result);
    sql.push(arguments_[0]);
    return result;
  });
  const input = await readMessageDetailPage(database, detailRequest(message, { toolInput: { name: 'inspect', callId: 'child', index: 0 } }));
  expect(input?.text.startsWith('command: echo 漢字🙂')).toBe(true);
  expect(input?.truncated).toBe(true);
  expect(returned).toBeLessThan(MESSAGE_DETAIL_PAGE_MAX_BYTES + 1024);
  expect(sql.join('\n')).not.toContain('canonicalJson');
  expect(sql.join('\n')).toContain('substr(detail.displayDetailText');
  await expect(readMessageDetailPage(database, detailRequest(message, { toolResult: true, cursor: input!.nextCursor }))).rejects.toThrow('cursor does not match');
  await expect(readMessageDetailPage(database, { ...detailRequest(message), identity: { ...identity(message), originSequence: 999 } })).rejects.toThrow('identity');
  const chunks: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await readMessageDetailPage(database, detailRequest(message, { toolResult: true, cursor }));
    expect(page).not.toBeNull();
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(MESSAGE_DETAIL_PAGE_MAX_BYTES);
    expect(page!.text).not.toContain('�');
    chunks.push(page!.text);
    cursor = page!.nextCursor;
  } while (cursor);
  expect(chunks.join('')).toBe(message.content);
  await database.query(
    'INSERT INTO conversation_turn_tombstones (conversationId, turnId, eventId, originNodeId, originSequence, lamportClock, timestamp) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ['conversation', 'turn', 'deleted', 'node', 9, 9, 9],
  );
  expect(await readMessageDetailPage(database, detailRequest(message, { toolResult: true }))).toBeNull();
});

it('serves old rows and legacy toolCalls without returning a whole message', async () => {
  const message = await toolMessage('🙂'.repeat(40000), { query: 'legacy漢字🙂'.repeat(5000) });
  await database.query('UPDATE conversation_message_details SET displayDetailText = NULL, displayDetailIndex = NULL WHERE messageId = ?', [message.messageId]);
  const read = database.query.bind(database);
  let bytes = 0;
  vi.spyOn(database, 'query').mockImplementation(async (...arguments_) => {
    const result: unknown = await read(...arguments_);
    bytes += bytesOf(result);
    return result;
  });
  const page = await readMessageDetailPage(database, detailRequest(message, { toolInput: { name: 'inspect', callId: 'child', index: 0 } }));
  expect(page?.text).toContain('legacy漢字🙂');
  expect(page?.truncated).toBe(true);
  expect(bytes).toBeLessThan(MESSAGE_DETAIL_PAGE_MAX_BYTES + 1024);
  await database.query('UPDATE agent_instance_messages SET parts = NULL, toolCalls = ? WHERE messageId = ?', [
    JSON.stringify([{ id: 'old-call', toolName: 'old-tool', arguments: { command: 'echo 🙂' } }]),
    message.messageId,
  ]);
  const old = await readMessageDetailPage(database, detailRequest(message, { toolInput: { name: 'old-tool', callId: 'old-call', index: 0 } }));
  expect(old?.text).toBe('command: echo 🙂');
  const result = await readMessageDetailPage(database, detailRequest(message, { toolResult: true }));
  expect(result?.text).toContain('🙂');
  expect(result?.text).not.toContain('�');
});

it('measures real SQLite, first-screen mounts and one Desktop child expansion for 1,571,840 o200k_base result tokens', async () => {
  const events: ConversationEvent[] = [];
  const make = (messageId: string, role: ChatMessage['role'], content: string, parts: ChatMessage['parts']): ConversationEvent => {
    const sequence = events.length + 1;
    return {
      kind: 'message',
      eventId: messageId,
      conversationId: 'conversation',
      originNodeId: 'fixture',
      originSequence: sequence,
      lamportClock: sequence + 1,
      timestamp: sequence + 1,
      message: { messageId, turnId: 'user', role, content, parts },
    };
  };
  events.push(make('user', 'user', 'Inspect the source', [{ type: 'text', text: 'Inspect the source' }]));
  events.push(make('script-call', 'assistant', '', [{ type: 'tool-call', toolName: 'runToolScript', toolCallId: 'script', arguments: { source: 'bounded work' } }]));
  let logicalTextBytes = 0;
  let resultTokens = 0;
  for (let index = 0; index < 1024; index += 1) {
    // Each " row" encodes as [5225] in o200k_base, also when repeated.
    const tokens = index === 0 ? 524288 : 1024;
    const content = ' row'.repeat(tokens);
    resultTokens += tokens;
    logicalTextBytes += Buffer.byteLength(content);
    events.push(make(`child-${index}`, 'tool', content, [{ type: 'tool-result', toolName: 'inspect', toolCallId: `child-${index}`, parentCallId: 'script', result: content }]));
  }
  events.push(make('script-result', 'tool', '1024 inspected', [{ type: 'tool-result', toolName: 'runToolScript', toolCallId: 'script', result: '1024 inspected' }]));
  events.push(make('final', 'assistant', 'Complete', [{ type: 'text', text: 'Complete' }]));
  await insertConversationEventsIfAbsent(database, events);
  const resident = await getMessagePage(database.getRepository(AgentInstanceMessageEntity), 'conversation', { direction: 'forward', limit: 50, maxBytes: 256 * 1024 });
  if (resident.reset) throw new Error('unexpected reset');
  expect(resident.items.length).toBeLessThanOrEqual(50);
  expect(logicalTextBytes / 4).toBeGreaterThan(1_000_000);
  let sqlReturnedBytes = 0;
  let sqlReads = 0;
  const query = database.query.bind(database);
  vi.spyOn(database, 'query').mockImplementation(async (...arguments_) => {
    const result: unknown = await query(...arguments_);
    sqlReturnedBytes += bytesOf(result);
    sqlReads += 1;
    return result;
  });
  let ipcBytes = 0;
  const hostPage = vi.fn(async (request: MessageDetailPageRequest) => {
    const page = await readMessageDetailPage(database, request);
    ipcBytes += Buffer.byteLength(JSON.stringify(page));
    return page;
  });
  const canonicalRead = vi.fn();
  service.agentInstance = { readAgentMessageDetailPage: hostPage, readAgentMessageDetailRange: canonicalRead };
  const loader = createDesktopMessageDetailLoader();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
  const view = render(
    <AgentChatView
      adapter={{
        conversationId: 'conversation',
        messages: resident.items,
        isRunning: false,
        isLoading: false,
        error: null,
        sendMessage: vi.fn(async () => {}),
        cancel: vi.fn(async () => {}),
        deleteTurn: vi.fn(async () => {}),
        retryTurn: vi.fn(async () => {}),
        loadMessageDetail: loader,
      }}
    />,
  );
  const mountedInitially = view.container.querySelectorAll('[data-memeloop-message-id]').length;
  expect(mountedInitially).toBeLessThanOrEqual(50);
  expect(hostPage).not.toHaveBeenCalled();
  expect(sqlReads).toBe(0);
  const work = view.container.querySelector('[data-testid="work-disclosure"]');
  if (work) fireEvent.click(work.querySelector('summary')!);
  const root = view.container.querySelector('[data-tool-call-id="script"]') as HTMLDetailsElement;
  expect(root).not.toBeNull();
  root.open = true;
  fireEvent(root, new Event('toggle'));
  await waitFor(() => {
    expect(hostPage).toHaveBeenCalledTimes(1);
  });
  expect(hostPage.mock.calls[0][0]).toMatchObject({ toolInput: { name: 'runToolScript', callId: 'script', index: 0 } });
  await hostPage.mock.results[0].value;
  // Expanding the parent now hydrates its arguments automatically. Measure the
  // selected child separately so its one-page bound cannot hide sibling reads.
  const parentDetailCalls = hostPage.mock.calls.length;
  hostPage.mockClear();
  sqlReturnedBytes = 0;
  sqlReads = 0;
  ipcBytes = 0;
  const child = await waitFor(() => {
    const value = view.container.querySelector('[data-memeloop-message-id="child-0"]') as HTMLDetailsElement;
    expect(value).not.toBeNull();
    return value;
  });
  child.open = true;
  fireEvent(child, new Event('toggle'));
  expect(within(child).queryByRole('button', { name: 'Show details' })).toBeNull();
  await within(child).findByRole('button', { name: 'Load more details' });
  expect(hostPage).toHaveBeenCalledTimes(1);
  expect(hostPage.mock.calls[0][0].toolResult).toBe(true);
  expect(canonicalRead).not.toHaveBeenCalled();
  expect(ipcBytes).toBeLessThanOrEqual(MESSAGE_DETAIL_PAGE_MAX_BYTES);
  expect(sqlReturnedBytes).toBeLessThan(MESSAGE_DETAIL_PAGE_MAX_BYTES + 1024);
  expect(sqlReads).toBe(2);
  console.info('sqlite desktop detail residency', {
    canonicalRecords: events.length,
    logicalResultUtf8Bytes: logicalTextBytes,
    resultTokensO200kBase: resultTokens,
    residentRecords: resident.items.length,
    firstScreenMountedRecords: mountedInitially,
    listPageWireBytes: Buffer.byteLength(JSON.stringify(resident)),
    selectedResultUtf8Bytes: 2 * 1024 * 1024,
    parentDetailCalls,
    detailHostCalls: hostPage.mock.calls.length,
    sqliteStatements: sqlReads,
    sqliteReturnedBytes: sqlReturnedBytes,
    detailIpcJsonBytes: ipcBytes,
  });
}, 60000);

it('skips display copies for small messages and hidden receipts while preserving argument labels', async () => {
  const small = await toolMessage('ok', { command: 'echo 🙂', nested: { enabled: true } });
  const [stored] = await database.query<Array<{ displayDetailIndex: string | null }>>('SELECT displayDetailIndex FROM conversation_message_details WHERE messageId = ?', [
    small.messageId,
  ]);
  expect(stored.displayDetailIndex).toBeNull();
  const page = await readMessageDetailPage(database, detailRequest(small, { toolInput: { name: 'inspect', callId: 'child', index: 0 } }));
  expect(page?.text).toBe('command: echo 🙂\nnested:\n  enabled: true');
  await appendLocalConversationEvent(database, {
    kind: 'message',
    eventId: 'hidden',
    conversationId: 'conversation',
    originNodeId: 'node',
    timestamp: 3,
    message: { messageId: 'hidden', turnId: 'turn', role: 'assistant', hidden: true, content: 'x'.repeat(50000), parts: [{ type: 'text', text: 'x'.repeat(50000) }] },
  });
  const [hidden] = await database.query<Array<{ displayDetailIndex: string | null }>>('SELECT displayDetailIndex FROM conversation_message_details WHERE messageId = ?', [
    'hidden',
  ]);
  expect(hidden.displayDetailIndex).toBeNull();
});
