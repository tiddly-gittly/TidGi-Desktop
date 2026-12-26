import type { AgentLoopGenerator, AgentLoopRuntime } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import { MemeLoopDesktopRuntime } from '../runtime';

type ChildRuntime = {
  runChildAgent(input: Parameters<AgentLoopRuntime['runChildAgent']>[0]): AgentLoopGenerator;
};

function setup(existing?: { id: string; agentDefId: string }) {
  const child = { id: 'child', agentDefId: 'profile' };
  const createAgent = vi.fn().mockResolvedValue(child);
  const getAgentMetadata = vi.fn().mockResolvedValue(existing);
  const updateAgent = vi.fn();
  const executeLocalAgentMessage = vi.fn().mockResolvedValue({ state: 'completed', turnId: 'child-run:child:turn' });
  const getAgentStorageFullContentMessagePage = vi.fn().mockResolvedValue({
    items: [
      { role: 'assistant', turnId: 'child-run:child:turn', content: 'working', toolCalls: [{}] },
      { role: 'assistant', turnId: 'child-run:child:turn', content: 'child answer' },
      { role: 'assistant', turnId: 'later', content: 'another answer' },
    ],
  });
  const runtime = Object.create(MemeLoopDesktopRuntime.prototype) as ChildRuntime;
  Object.assign(runtime, {
    options: { agentInstanceService: { createAgent, getAgentMetadata, updateAgent, executeLocalAgentMessage, getAgentStorageFullContentMessagePage } },
  });
  return { runtime, createAgent, updateAgent, executeLocalAgentMessage };
}

async function run(runtime: ChildRuntime, signal?: AbortSignal) {
  const events = [];
  const input = { conversationId: 'child', profileId: 'profile', prompt: 'child task\nFurther instructions', runId: 'child-run', signal };
  for await (const event of runtime.runChildAgent(input)) events.push(event);
  return events;
}

describe('Desktop persistent child conversations', () => {
  it('creates a persistent child without overwriting its initial automatic title', async () => {
    const { runtime, createAgent, updateAgent, executeLocalAgentMessage } = setup();
    const signal = new AbortController().signal;
    expect(await run(runtime, signal)).toEqual([{ type: 'message', data: 'child answer' }]);
    expect(createAgent).toHaveBeenCalledWith('profile', { id: 'child', isUserInitiated: false, initialTitle: 'child task' });
    expect(updateAgent).not.toHaveBeenCalled();
    expect(executeLocalAgentMessage).toHaveBeenCalledWith({
      target: { kind: 'local' },
      provenance: { conversationId: 'child', definitionId: 'profile', requestId: 'child-run:child:request', turnId: 'child-run:child:turn' },
      message: 'child task\nFurther instructions',
    }, { signal });
  });

  it('reuses the same persistent child on subsequent calls', async () => {
    const { runtime, createAgent } = setup({ id: 'child', agentDefId: 'profile' });
    await run(runtime);
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('rejects attempts to reuse a child belonging to another profile', async () => {
    const { runtime, createAgent, executeLocalAgentMessage } = setup({ id: 'child', agentDefId: 'other' });
    await expect(run(runtime)).rejects.toThrow('bound to another profile');
    expect(createAgent).not.toHaveBeenCalled();
    expect(executeLocalAgentMessage).not.toHaveBeenCalled();
  });
});
