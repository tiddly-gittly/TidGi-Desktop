/** @vitest-environment node */
import 'reflect-metadata';

import type { AgentDefinition } from 'memeloop';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentInstanceService } from '@services/agentInstance';
import { getAgentMetadata } from '@services/agentInstance/agentRepository';
import { resolveDesktopAgentDefinition } from '@services/agentInstance/runtime/runtime';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '@services/database/schema/agent';
import { getDefaultAgentDefinitionId } from '../defaults';
import { AgentDefinitionService } from '../index';

const optionalFields = ['avatarUrl', 'version', 'workflow', 'contributions', 'toolPolicy', 'workflowInputs', 'heartbeat'] as const;
const baseDefinition: AgentDefinition = {
  id: 'sqlite-definition',
  name: 'SQLite definition',
  description: 'Persistence regression fixture',
};

let directory: string;
let database: DataSource;
let definitions: AgentDefinitionService;

async function openDatabase(): Promise<void> {
  database = new DataSource({
    type: 'better-sqlite3',
    database: path.join(directory, 'definitions.sqlite'),
    entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity],
    synchronize: true,
  });
  await database.initialize();
  definitions = new AgentDefinitionService();
  Object.assign(definitions, { dataSource: database, agentDefRepository: database.getRepository(AgentDefinitionEntity) });
}

async function reopenDatabase(): Promise<void> {
  await database.destroy();
  await openDatabase();
}

function expectOmittedOptionalFields(value: AgentDefinition | undefined, except?: typeof optionalFields[number]): void {
  expect(value).toBeDefined();
  for (const field of optionalFields) {
    if (field !== except) expect(value).not.toHaveProperty(field);
  }
}

async function resolveDefinition(): Promise<AgentDefinition | null> {
  const instances = new AgentInstanceService();
  const repository = database.getRepository(AgentInstanceEntity);
  vi.spyOn(instances, 'getAgentMetadata').mockImplementation(id => getAgentMetadata(repository, id));
  return await resolveDesktopAgentDefinition({
    agentId: 'sqlite-conversation',
    definitionId: baseDefinition.id,
    agentDefinitionService: definitions,
    agentInstanceService: instances,
  });
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'tidgi-agent-definition-'));
  await openDatabase();
});

afterEach(async () => {
  if (database.isInitialized) await database.destroy();
  await rm(directory, { recursive: true, force: true });
});

describe('SQLite nullable AgentDefinition projection', () => {
  it('resolves a chat override after restart without writing host defaults back to SQLite', async () => {
    const definitionId = getDefaultAgentDefinitionId();
    const builtin = (await definitions.getAgentTemplates()).find(item => item.id === definitionId)!;
    await definitions.createAgentDef({
      ...builtin,
      toolPolicy: { disabledTools: ['wikiSearch'] },
      workflowInputs: { shared: 'original', inherited: 'from definition' },
    });
    const overrides = {
      contributions: { prompts: [], settings: { mode: 'chat' } },
      toolPolicy: { disabledTools: ['git'], allowedTools: ['wikiSearch', 'webFetch'] },
      workflowInputs: { shared: 'chat' },
    };
    const agentId = 'existing-conversation';
    await database.getRepository(AgentInstanceEntity).save({
      id: agentId,
      agentDefId: definitionId,
      status: { state: 'idle' },
      ...overrides,
    });
    await reopenDatabase();
    const instances = new AgentInstanceService();
    const repository = database.getRepository(AgentInstanceEntity);
    vi.spyOn(instances, 'getAgentMetadata').mockImplementation(id => getAgentMetadata(repository, id));
    const resolved = await resolveDesktopAgentDefinition({ agentId, definitionId, agentDefinitionService: definitions, agentInstanceService: instances });
    expect(resolved).toMatchObject({
      contributions: overrides.contributions,
      toolPolicy: { disabledTools: ['wikiSearch', 'git', 'git-run'], allowedTools: ['webFetch'], options: { webFetch: {} } },
      workflowInputs: { shared: 'chat', inherited: 'from definition' },
    });
    expect(resolved?.toolPolicy?.options).not.toHaveProperty('zxScript');
    expect(resolved?.toolPolicy?.options).not.toHaveProperty('wikiSearch');
    const stored = await repository.findOneByOrFail({ id: agentId });
    expect(stored.toolPolicy).toEqual(overrides.toolPolicy);
    expect(stored.contributions).toEqual(overrides.contributions);
    expect(stored.workflowInputs).toEqual(overrides.workflowInputs);
  });

  it('projects omitted fields after disk reload and resolves the definition for execution', async () => {
    const created = await definitions.createAgentDef({ ...baseDefinition });
    await reopenDatabase();

    const stored = await database.getRepository(AgentDefinitionEntity).findOneByOrFail({ id: baseDefinition.id });
    for (const field of optionalFields) expect(stored[field], field).toBeNull();

    const unbound = await resolveDefinition();
    expect(unbound?.contributions).toEqual({ settings: { noteHandoff: false } });
    await database.getRepository(AgentInstanceEntity).save({
      id: 'sqlite-conversation',
      agentDefId: baseDefinition.id,
      status: { state: 'idle' },
    });
    const resolved = await resolveDefinition();
    expect(resolved?.id).toBe(baseDefinition.id);
    expect(resolved?.contributions).toBeUndefined();
    expectOmittedOptionalFields(created);
    expectOmittedOptionalFields(await definitions.getAgentDef(baseDefinition.id));
    expectOmittedOptionalFields((await definitions.getAgentDefs())[0]);
  });

  it('keeps optional fields omitted through an update and persisted script save', async () => {
    await definitions.createAgentDef({ ...baseDefinition });
    await reopenDatabase();

    const updated = await definitions.updateAgentDef({ id: baseDefinition.id, name: 'Renamed definition' });
    expect(updated.name).toBe('Renamed definition');
    expectOmittedOptionalFields(updated);
    const source = 'export default function run(ctx) { ctx.finish("saved"); }';
    const scripted = await definitions.saveAgentLoopScript({
      id: baseDefinition.id,
      source,
    });
    expectOmittedOptionalFields(scripted, 'workflow');
    expect(scripted).toMatchObject({
      workflow: { kind: 'source', source },
    });

    await reopenDatabase();
    expectOmittedOptionalFields(await definitions.getAgentDef(baseDefinition.id), 'workflow');
    expectOmittedOptionalFields((await definitions.getAgentDefs())[0], 'workflow');
    expect(await resolveDefinition()).toMatchObject({
      id: baseDefinition.id,
      workflow: { kind: 'source', source },
    });
  });

  it.each<Partial<AgentDefinition>>([
    {
      avatarUrl: '',
      contributions: { prompts: [] },
      toolPolicy: { allowedTools: [] },
      workflowInputs: {},
      heartbeat: { enabled: false, intervalSeconds: 60, message: '' },
    },
    {
      avatarUrl: 'https://example.test/avatar.png',
      contributions: { prompts: [{ id: 'system', role: 'system' as const, text: 'Configured prompt' }] },
      toolPolicy: { disabledTools: ['wikiSearch'], options: { wikiSearch: { limit: 3 } } },
      workflowInputs: { note: 'test' },
      heartbeat: { enabled: true, intervalSeconds: 60, message: 'Review the calendar' },
    },
  ])('preserves explicit optional configuration after disk reload: $avatarUrl', async optionalConfiguration => {
    await definitions.createAgentDef({ ...baseDefinition, ...optionalConfiguration });
    await reopenDatabase();
    expect(await definitions.getAgentDef(baseDefinition.id)).toMatchObject(optionalConfiguration);
    expect((await definitions.getAgentDefs())[0]).toMatchObject(optionalConfiguration);
    expect(await definitions.updateAgentDef({ id: baseDefinition.id, name: 'Configured definition' })).toMatchObject(optionalConfiguration);
  });
});
