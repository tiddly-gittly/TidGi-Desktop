import { Like, Repository } from 'typeorm';
import { describe, expect, it, vi } from 'vitest';

import type { IAgentDefinitionService } from '@services/agentDefinition/interface';
import type { AgentInstanceEntity } from '@services/database/schema/agent';
import type { AgentDefinition } from 'memeloop';
import { createAgent, getAgentMetadata, getAgents } from '../agentRepository';

describe('agentRepository.createAgent', () => {
  const mockDefinition: AgentDefinition = {
    id: 'agent-def-1',
    name: 'Test Agent',
    description: '',
    version: '1',
    avatarUrl: 'avatar.png',
    modelConfig: { providerId: 'openai', modelId: 'gpt-5.3-codex' },
    workflow: { kind: 'builtin', id: 'builtin:agent-tool-loop/default' },
    contributions: { prompts: [] },
    toolPolicy: { allowedTools: [], disabledTools: ['git'] },
    workflowInputs: { folder: 'definition' },
  };

  const createMockRepo = () => {
    const createMock = vi.fn((data: unknown) => data as AgentInstanceEntity);
    const saveMock = vi.fn(async (data: unknown) => data as AgentInstanceEntity);
    return {
      repo: {
        create: createMock,
        save: saveMock,
      } as unknown as Repository<AgentInstanceEntity>,
      createMock,
      saveMock,
    };
  };

  const createMockDefinitionService = (): IAgentDefinitionService => ({
    getAgentDef: vi.fn(async () => mockDefinition),
  } as unknown as IAgentDefinitionService);

  it('keeps all three overrides absent instead of pinning or syncing resolved definition defaults', async () => {
    const { repo, createMock } = createMockRepo();
    const created = await createAgent(repo, createMockDefinitionService(), mockDefinition.id);
    for (const field of ['contributions', 'toolPolicy', 'workflowInputs']) {
      expect(createMock.mock.calls[0][0]).not.toHaveProperty(field);
      expect(created).not.toHaveProperty(field);
    }
  });

  it('reports the committed instance even when storage takes longer than five seconds', async () => {
    const { repo, saveMock } = createMockRepo();
    vi.useFakeTimers();
    try {
      saveMock.mockImplementationOnce(async data => {
        await new Promise(resolve => setTimeout(resolve, 12_000));
        return data as AgentInstanceEntity;
      });
      const created = createAgent(repo, createMockDefinitionService(), mockDefinition.id, { id: 'slow-save' });
      const check = expect(created).resolves.toMatchObject({ id: 'slow-save' });
      await vi.advanceTimersByTimeAsync(12_000);
      await check;
      expect(saveMock).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks instance as volatile when options.volatile is true', async () => {
    const { repo, createMock, saveMock } = createMockRepo();
    const definitionService = createMockDefinitionService();

    const created = await createAgent(
      repo,
      definitionService,
      mockDefinition.id,
      { volatile: true },
    );

    expect(created.volatile).toBe(true);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ preview: false }));
    expect(created.modelConfig).toEqual(mockDefinition.modelConfig);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(saveMock).toHaveBeenCalledTimes(1);
  });

  it('marks instance as volatile when options.preview is true', async () => {
    const { repo, createMock, saveMock } = createMockRepo();
    const definitionService = createMockDefinitionService();

    const created = await createAgent(
      repo,
      definitionService,
      mockDefinition.id,
      { preview: true },
    );

    expect(created.volatile).toBe(true);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ preview: true }));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(saveMock).toHaveBeenCalledTimes(1);
  });

  it('does not mark instance as volatile by default', async () => {
    const { repo, createMock, saveMock } = createMockRepo();
    const definitionService = createMockDefinitionService();

    const created = await createAgent(
      repo,
      definitionService,
      mockDefinition.id,
    );

    expect(created.volatile).not.toBe(true);
    expect(createMock).toHaveBeenCalledWith(expect.objectContaining({ preview: false }));
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(saveMock).toHaveBeenCalledTimes(1);
  });

  it('omits a persisted null model config so Core can use the definition or global selection', async () => {
    const entity = {
      id: 'agent-instance-1',
      agentDefId: mockDefinition.id,
      status: { state: 'idle' },
      created: new Date(),
      modelConfig: null,
      closed: false,
      volatile: false,
      preview: false,
    } as unknown as AgentInstanceEntity;
    const repo = {
      findOne: vi.fn(async () => entity),
    } as unknown as Repository<AgentInstanceEntity>;

    const metadata = await getAgentMetadata(repo, entity.id);

    expect(metadata).toBeDefined();
    expect(metadata).not.toHaveProperty('modelConfig');
  });
});

describe('agentRepository title search', () => {
  it('uses a SQL LIKE operator and the first page for readable conversation titles', async () => {
    const findAndCount = vi.fn().mockResolvedValue([[], 0]);
    await getAgents({ findAndCount } as unknown as Repository<AgentInstanceEntity>, 1, 50, { searchName: '项目讨论' });
    expect(findAndCount).toHaveBeenCalledWith(expect.objectContaining({
      where: { volatile: false, name: Like('%项目讨论%') },
      skip: 0,
      take: 50,
    }));
  });
});
