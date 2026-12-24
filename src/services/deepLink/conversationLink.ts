import { TIDGI_PROTOCOL_SCHEME } from '@/constants/protocol';

export interface ConversationTarget {
  conversationId: string;
  messageId?: string;
}

export function conversationLink(conversationId: string, messageId?: string): string {
  const link = new URL(`${TIDGI_PROTOCOL_SCHEME}://agent`);
  link.searchParams.set('conversationId', conversationId);
  if (messageId !== undefined) link.searchParams.set('messageId', messageId);
  return link.href;
}

export function validateConversationId(id: string): string {
  if (!id || id.trim() !== id || id.length > 512 || /\p{Cc}/u.test(id)) throw new Error('agent_conversation_invalid_id');
  return id;
}

function singleId(ids: string[]): string {
  if (new Set(ids).size > 1) throw new Error('agent_conversation_ambiguous_id');
  return validateConversationId(ids[0]);
}

export function conversationTarget(parameters: URLSearchParams): ConversationTarget {
  const conversationId = singleId([...parameters.getAll('conversationId'), ...parameters.getAll('agentId')]);
  return parameters.has('messageId') ? { conversationId, messageId: singleId(parameters.getAll('messageId')) } : { conversationId };
}

export function resolveConversationLink(value: string): ConversationTarget | undefined {
  if (!/^tidgi(?:-test)?:\/\//iu.test(value)) return undefined;
  const url = new URL(value);
  if (url.host !== 'agent' || url.username || url.password || (url.pathname && url.pathname !== '/')) {
    throw new Error('agent_conversation_invalid_link');
  }
  return conversationTarget(url.searchParams);
}
