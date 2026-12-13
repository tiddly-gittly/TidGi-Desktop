import type { AgentLoopGenerator, AgentLoopRuntime } from 'memeloop';
import { describe, expect, it, vi } from 'vitest';
import { MemeLoopDesktopRuntime } from '../runtime';

type ChildRuntime = {
  runChildAgent(parent: string, input: Parameters<AgentLoopRuntime['runChildAgent']>[0]): AgentLoopGenerator;
};

function setup(existing?: { id: string; agentDefId: string }) {
  const child = { id: 'child', agentDefId: 'profile' };
  const createAgent = vi.fn().mockResolvedValue(child);
  const getAgentMetadata = vi.fn().mockResolvedValue(existing);
  const updateAgent = vi.fn();
  const runner = vi.fn(async function*() {
    yield { type: 'message' as const, data: 'child answer' };
  });
  const runtime = Object.create(MemeLoopDesktopRuntime.prototype) as ChildRuntime;
  Object.assign(runtime, {
    options: { agentInstanceService: { createAgent, getAgentMetadata, updateAgent } },
    createContext: vi.fn().mockResolvedValue({}),
    createProfileRunner: vi.fn().mockResolvedValue(runner),
  });
  return { runtime, createAgent, updateAgent, runner };
}

async function run(runtime: ChildRuntime) {
  const events = [];
  for await (const event of runtime.runChildAgent('parent', { conversationId: 'child', profileId: 'profile', prompt: 'child task\nFurther instructions' })) events.push(event);
  return events;
}

describe('Desktop persistent child conversations', () => {
  it('creates a persistent child without overwriting its initial automatic title', async () => {
    const { runtime, createAgent, updateAgent, runner } = setup();
    expect(await run(runtime)).toEqual([{ type: 'message', data: 'child answer' }]);
    expect(createAgent).toHaveBeenCalledWith('profile', { id: 'child', isUserInitiated: false, initialTitle: 'child task' });
    expect(updateAgent).not.toHaveBeenCalled();
    expect(runner).toHaveBeenCalledWith({ conversationId: 'child', message: 'child task\nFurther instructions' });
  });

  it('reuses the same persistent child on subsequent calls', async () => {
    const { runtime, createAgent } = setup({ id: 'child', agentDefId: 'profile' });
    await run(runtime);
    expect(createAgent).not.toHaveBeenCalled();
  });

  it('rejects attempts to reuse a child belonging to another profile', async () => {
    const { runtime, createAgent, runner } = setup({ id: 'child', agentDefId: 'other' });
    await expect(run(runtime)).rejects.toThrow('bound to another profile');
    expect(createAgent).not.toHaveBeenCalled();
    expect(runner).not.toHaveBeenCalled();
  });
});
