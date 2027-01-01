import { act, renderHook, waitFor } from '@testing-library/react';
import { Subject } from 'rxjs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useRemoteLocations } from '../useRemoteLocations';

const { service, observables } = window;

function setup() {
  const changes = new Subject<string>();
  const getConversationLocations = vi.fn().mockResolvedValue({});
  const listConversationWikis = vi.fn().mockResolvedValue([{ workspaceId: 'a', title: 'Alpha' }, { workspaceId: 'b', title: 'Beta' }]);
  const setConversationLocation = vi.fn().mockResolvedValue(undefined);
  Object.assign(window, {
    service: { agentInstance: { getConversationLocations, listConversationWikis, setConversationLocation } },
    observables: { agentInstance: { conversationLocationsChanged$: changes } },
  });
  return { getConversationLocations, listConversationWikis, setConversationLocation, changes };
}

describe('remote conversation locations', () => {
  afterEach(() => {
    Object.assign(window, { service, observables });
  });

  it('ignores an old peer’s delayed responses, stays offline without falling back, and reloads on reconnect', async () => {
    const { getConversationLocations, listConversationWikis, changes } = setup();
    const oldCatalog = Promise.withResolvers<unknown>();
    const oldValues = Promise.withResolvers<unknown>();
    listConversationWikis.mockReturnValueOnce(oldCatalog.promise);
    getConversationLocations.mockReturnValueOnce(oldValues.promise);
    const { result, rerender, unmount } = renderHook(({ peer, offline }) => useRemoteLocations('chat', peer, offline), {
      initialProps: { peer: 'one', offline: false },
    });
    rerender({ peer: 'two', offline: true });
    await act(async () => {
      oldCatalog.resolve([{ workspaceId: 'a', title: 'Wrong host' }]);
      oldValues.resolve({ wiki: { nodeId: 'one', workspaceId: 'a' } });
    });
    expect(result.current.picker.unavailable).toBe(true);
    expect(result.current.picker.workspaces).toEqual([]);
    expect(listConversationWikis).toHaveBeenCalledOnce();
    await expect(result.current.picker.select('a')).rejects.toThrow('remote_location_unavailable');
    getConversationLocations.mockResolvedValue({ wiki: { nodeId: 'two', workspaceId: 'b' } });
    rerender({ peer: 'two', offline: false });
    await waitFor(() => {
      expect(result.current.picker.pickerWorkspaceId).toBe('b');
    });
    expect(result.current.picker.workspaces.map(item => item.name)).toEqual(['Alpha', 'Beta']);
    expect(listConversationWikis).toHaveBeenLastCalledWith('chat', 'two');
    unmount();
    expect(changes.observed).toBe(false);
  });

  it('shows a Wiki the agent bound after the last catalog read, only on its own node', async () => {
    const { getConversationLocations, listConversationWikis, changes } = setup();
    const { result } = renderHook(() => useRemoteLocations('chat', 'peer', false));
    await waitFor(() => {
      expect(result.current.picker.loading).toBe(false);
    });
    const workspaceId = '/repo/Project Wiki';
    for (const nodeId of ['peer', 'other']) {
      await act(async () => {
        getConversationLocations.mockResolvedValue({ wiki: { nodeId, workspaceId } });
        changes.next('chat');
      });
      expect(result.current.picker.pickerWorkspaceId).toBe(nodeId === 'peer' ? workspaceId : null);
      expect(result.current.picker.workspaces.some(item => item.id === workspaceId && item.name === 'Project Wiki')).toBe(nodeId === 'peer');
    }
    expect(listConversationWikis).toHaveBeenCalledOnce();
  });

  it('keeps the latest wheel choice visible, waits for its receipt, and refuses to send after a failed write', async () => {
    const { getConversationLocations, setConversationLocation, changes } = setup();
    const first = Promise.withResolvers<undefined>();
    const last = Promise.withResolvers<undefined>();
    setConversationLocation.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise);
    const { result } = renderHook(() => useRemoteLocations('chat', 'peer', false));
    await waitFor(() => {
      expect(result.current.picker.loading).toBe(false);
    });
    await act(async () => {
      void result.current.picker.select('a');
    });
    const send = vi.fn();
    const sending = result.current.waitForSave().then(send);
    await act(async () => {
      void result.current.picker.select('b');
      getConversationLocations.mockResolvedValue({ wiki: { nodeId: 'peer', workspaceId: 'a' } });
      changes.next('chat');
      first.resolve(undefined);
    });
    expect(result.current.picker.pickerWorkspaceId).toBe('b');
    expect(send).not.toHaveBeenCalled();
    await act(async () => {
      getConversationLocations.mockResolvedValue({ wiki: { nodeId: 'peer', workspaceId: 'b' } });
      last.resolve(undefined);
      await sending;
    });
    expect(send).toHaveBeenCalledOnce();
    expect(result.current.picker.pickerWorkspaceId).toBe('b');
    setConversationLocation.mockRejectedValueOnce(new Error('offline'));
    await act(async () => {
      const clearing = result.current.picker.select(null);
      const waiting = result.current.waitForSave().then(send);
      await expect(clearing).rejects.toThrow('offline');
      await expect(waiting).rejects.toThrow('offline');
    });
    expect(send).toHaveBeenCalledOnce();
    expect(result.current.picker.pickerWorkspaceId).toBe('b');
    expect(result.current.failed).toBe(true);
  });
});
