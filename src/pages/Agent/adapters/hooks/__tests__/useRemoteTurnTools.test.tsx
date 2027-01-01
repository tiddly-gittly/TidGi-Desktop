import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ConversationMessageListProjection as Message } from 'memeloop';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useRemoteTurnTools } from '../useRemoteTurnTools';

const { page, remote } = vi.hoisted(() => ({ page: vi.fn(), remote: vi.fn() }));
vi.mock('../../DesktopMessageContent', () => ({ remoteMessageClient: remote, loadDesktopMessageDetail: vi.fn() }));
afterEach(cleanup);
const answer: Message = {
  conversationId: 'c',
  turnId: 'turn',
  messageId: 'answer',
  role: 'assistant',
  content: 'reply',
  timestamp: 20,
  originNodeId: 'server',
  originSequence: 20,
  lamportClock: 20,
};
const tool: Message = { ...answer, messageId: 'result', role: 'tool', content: 'tool result' };

function History({ messages }: { messages: Message[] }) {
  const tools = useRemoteTurnTools(messages, 'desktop', vi.fn());
  return <>{tools.messages.map(row => <div key={row.messageId}>{tools.disclosure(row)}{row.content}</div>)}</>;
}

it('reads only on demand from the original node, pages without duplicating the final reply, then collapses', async () => {
  remote.mockReturnValue({ getTurnDetail: page });
  page.mockResolvedValueOnce({ items: [tool], hasMoreAfter: true, nextCursor: 'remote' })
    .mockResolvedValueOnce({ items: [{ ...tool, messageId: 'other', turnId: 'different' }, answer], hasMoreAfter: false });
  render(<History messages={[answer]} />);
  expect(remote).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(/RemoteTools.Show/));
  await screen.findByText('tool result');
  expect(remote).toHaveBeenCalledWith('server');
  fireEvent.click(screen.getByText(/RemoteTools.More/));
  await screen.findByText(/RemoteTools.Hide/);
  expect(page.mock.calls[1][0]).toMatchObject({ conversationId: 'c', turnId: 'turn', cursor: 'remote' });
  expect(screen.getAllByText('reply')).toHaveLength(1);
  expect(screen.getAllByText('tool result')).toHaveLength(1);
  fireEvent.click(screen.getByText(/RemoteTools.Hide/));
  expect(screen.queryByText('tool result')).toBeNull();
});

it('ignores an obsolete reply after changing turns and never offers a second disclosure for resident tools', async () => {
  const late = Promise.withResolvers<unknown>();
  remote.mockReturnValue({ getTurnDetail: page });
  page.mockReturnValueOnce(late.promise);
  const view = render(<History messages={[answer]} />);
  fireEvent.click(screen.getByText(/RemoteTools.Show/));
  view.rerender(<History messages={[{ ...answer, originNodeId: 'desktop' }]} />);
  await act(async () => {
    late.resolve({ items: [tool] });
  });
  expect(screen.queryByText('tool result')).toBeNull();
  view.rerender(<History messages={[tool, answer]} />);
  expect(screen.queryByText(/RemoteTools.Show/)).toBeNull();
});
