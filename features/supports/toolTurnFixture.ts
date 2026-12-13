import type { ChatMessage, ConversationEvent } from 'memeloop';

/** Durable tools, not DOM mocks: exercise host projection, paging and lazy details. */
export function createToolTurnEvents(conversationId: string, toolCount: number, conclusion: boolean, layout: 'batch' | 'sequential' = 'batch'): ConversationEvent[] {
  const events: ConversationEvent[] = [];
  const turnId = 'e2e-tool-turn:' + conversationId;
  const append = (role: ChatMessage['role'], content: string, parts: ChatMessage['parts']) => {
    const sequence = events.length + 1;
    const messageId = role === 'user' ? turnId : turnId + ':' + String(sequence);
    events.push({
      kind: 'message',
      eventId: messageId,
      conversationId,
      originNodeId: 'e2e-tool-turn',
      originSequence: sequence,
      lamportClock: sequence,
      timestamp: 1700000000000 + sequence,
      message: { messageId, turnId, role, content, parts },
    });
  };
  append('user', 'E2E_TOOL_TURN_QUESTION', [{ type: 'text', text: 'E2E_TOOL_TURN_QUESTION' }]);
  if (conclusion) append('assistant', 'E2E_PRE_TOOL_PLAN', [{ type: 'text', text: 'E2E_PRE_TOOL_PLAN' }]);
  const calls = Array.from({ length: toolCount }, (_, index) => ({
    type: 'tool-call' as const,
    toolCallId: 'e2e-inspect-' + String(index),
    toolName: 'inspect',
    arguments: { index },
  }));
  const result = (index: number) => {
    const text = 'E2E_TOOL_RESULT_' + String(index).padStart(3, '0');
    append('tool', text, [{ type: 'tool-result', toolCallId: calls[index].toolCallId, toolName: 'inspect', result: text }]);
  };
  if (layout === 'batch') {
    append('assistant', '', calls);
    for (let index = 0; index < toolCount; index++) result(index);
  } else {
    // Match clipping sessions: 33 results from 32 successive assistant tool
    // messages, including one two-call message, rather than one huge batch.
    for (let index = 0; index < toolCount;) {
      const count = index === toolCount - 2 ? 2 : 1;
      append('assistant', '', calls.slice(index, index + count));
      for (let offset = 0; offset < count; offset++) result(index + offset);
      index += count;
    }
  }
  if (conclusion) append('assistant', 'E2E_POST_TOOL_CONCLUSION', [{ type: 'text', text: 'E2E_POST_TOOL_CONCLUSION' }]);
  const identityPatch = { title: '剪藏工具长轮次验收会话', shortName: '验收' };
  events.push({
    kind: 'metadataPatch',
    eventId: turnId + ':identity',
    conversationId,
    originNodeId: 'e2e-tool-turn',
    originSequence: events.length + 1,
    lamportClock: 1000,
    timestamp: 1700000001000,
    patch: identityPatch,
  });
  return events;
}
