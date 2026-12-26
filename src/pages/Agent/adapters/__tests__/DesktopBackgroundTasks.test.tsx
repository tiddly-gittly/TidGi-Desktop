import type { BackgroundTaskViewerProps } from '@memeloop/react-ui/agent';
import { render } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DesktopBackgroundTasks } from '../DesktopBackgroundTasks';
import { openDesktopToolConversation } from '../openToolConversation';

const viewer = vi.hoisted(() => vi.fn((_props: BackgroundTaskViewerProps) => null));
vi.mock('@memeloop/react-ui/agent', () => ({ BackgroundTasks: viewer }));
vi.mock('../openToolConversation', () => ({ openDesktopToolConversation: vi.fn() }));

const services = window.service as unknown as Record<string, unknown>;
const original = services.agentInstance;
afterEach(() => {
  services.agentInstance = original;
});

it('delegates viewing and versioned cancellation to the conversation service without selecting a device', async () => {
  const page = { items: [], nextCursor: 'next' };
  const receipt = { state: 'stopping', revision: 3 };
  const agentInstance = {
    listBackgroundTasks: vi.fn().mockResolvedValue(page),
    cancelBackgroundTask: vi.fn().mockResolvedValue(receipt),
  };
  services.agentInstance = agentInstance;
  render(<DesktopBackgroundTasks conversationId='parent' locale='zh-CN' source='Office' />);
  const [props] = viewer.mock.calls[0];
  expect(props).toMatchObject({ conversationId: 'parent', locale: 'zh-CN', source: 'Office' });
  const { client, conversationId } = props;
  await expect(client.listBackgroundTasks(conversationId, { cursor: 'opaque', limit: 20 })).resolves.toBe(page);
  expect(agentInstance.listBackgroundTasks).toHaveBeenCalledWith('parent', { cursor: 'opaque', limit: 20 });
  await expect(client.cancelBackgroundTask(conversationId, 'task', 2)).resolves.toBe(receipt);
  expect(agentInstance.cancelBackgroundTask).toHaveBeenCalledWith('parent', 'task', 2);
  await props.onOpenChild?.('child', 'Review');
  expect(openDesktopToolConversation).toHaveBeenCalledWith({ conversationId: 'child', title: 'Review' });
});
