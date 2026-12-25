/** @vitest-environment node */
import 'reflect-metadata';

import type { AgentDefinition, PromptNode } from 'memeloop';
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

const optionalFields = ['avatarUrl', 'loopId', 'agentFrameworkConfig', 'agentTools', 'heartbeat'] as const;
const baseDefinition: AgentDefinition = {
  id: 'sqlite-definition',
  name: 'SQLite definition',
  description: 'Persistence regression fixture',
  systemPrompt: '',
  tools: [],
  version: '1',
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
  vi.spyOn(instances, 'getAgentMetadata').mockResolvedValue(undefined);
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
  it('upgrades a v0.15.1 installation only where the original single system node is unchanged', async () => {
    const templates = (await definitions.getAgentTemplates()).slice(0, 5);
    expect(templates).toHaveLength(5);
    const disabledTools = ['wikiSearch'];
    const installed = templates.map((template, index) => {
      const { id, name, description, version, loopId, scriptReference, systemPrompt } = template;
      const original = { id: 'builtin-system', role: 'system' as const, text: systemPrompt };
      // v0.15.1 / memeloop 0.4.1 persisted the flattened system text in both places.
      const prompts: PromptNode[] = [
        [original],
        [{ ...original, enabled: true }],
        [{ ...original, text: `${systemPrompt} (my edit)` }],
        [{ ...original, enabled: false }],
        [],
      ][index];
      return {
        id,
        name,
        description,
        version,
        loopId,
        scriptReference,
        systemPrompt,
        tools: [],
        isCustomized: index !== 0,
        agentFrameworkConfig: { prompts, plugins: [], disabledTools },
      };
    });
    await database.getRepository(AgentDefinitionEntity).save(installed);
    for (let boot = 0; boot < 2; boot++) {
      await reopenDatabase();
      Object.assign(definitions, { databaseService: { initializeDatabase: async () => {}, getDatabase: async () => database } });
      await definitions.initialize();
      for (const [index, row] of installed.entries()) {
        const stored = await database.getRepository(AgentDefinitionEntity).findOneByOrFail({ id: row.id });
        const expected = index < 2 ? templates[index].agentFrameworkConfig!.prompts : row.agentFrameworkConfig.prompts;
        if (index < 2) expect(expected[0].children?.length).toBeGreaterThan(0);
        expect(stored.agentFrameworkConfig).toEqual({ ...row.agentFrameworkConfig, prompts: expected });
        expect(stored.systemPrompt).toBe(row.systemPrompt);
      }
    }
  });

  it.each([
    { customized: false, disabled: false, available: true },
    { customized: false, disabled: true, available: false },
    // Editing a persona's prompt no longer freezes the host's tool catalog.
    { customized: true, disabled: false, available: true },
    { customized: true, disabled: true, available: false },
  ])('resolves a pre-zx conversation after bundled profile refresh: %o', async ({ customized, disabled, available }) => {
    const definitionId = getDefaultAgentDefinitionId();
    const builtin = (await definitions.getAgentTemplates()).find(definition => definition.id === definitionId)!;
    const savedConfig = {
      prompts: [{ id: 'builtin-system', text: 'Saved conversation prompt' }],
      plugins: disabled ? [{ id: 'saved-zx', toolId: 'zxScript', enabled: false }] : [],
    };
    await database.getRepository(AgentDefinitionEntity).save({
      ...builtin,
      agentTools: builtin.agentTools?.filter(tool => tool.toolId !== 'zxScript'),
      isCustomized: customized,
    });
    const agentId = 'existing-conversation';
    await database.getRepository(AgentInstanceEntity).save({
      id: agentId,
      agentDefId: definitionId,
      status: { state: 'idle' },
      agentFrameworkConfig: savedConfig,
    });
    await reopenDatabase();
    Object.assign(definitions, { databaseService: { initializeDatabase: async () => {}, getDatabase: async () => database } });
    await definitions.initialize();
    await reopenDatabase();
    const instances = new AgentInstanceService();
    const repository = database.getRepository(AgentInstanceEntity);
    vi.spyOn(instances, 'getAgentMetadata').mockImplementation(id => getAgentMetadata(repository, id));
    const resolved = await resolveDesktopAgentDefinition({ agentId, definitionId, agentDefinitionService: definitions, agentInstanceService: instances });
    const plugin = resolved?.agentFrameworkConfig?.plugins.find(item => item.toolId === 'zxScript');
    if (available) expect(plugin).toMatchObject({ enabled: true, approval: { mode: 'confirm' } });
    else expect(plugin).toMatchObject({ enabled: false });
    expect(resolved?.agentTools?.some(tool => tool.toolId === 'zxScript')).toBe(available);
    expect(resolved?.agentFrameworkConfig?.prompts).toEqual(savedConfig.prompts);
    expect((await repository.findOneByOrFail({ id: agentId })).agentFrameworkConfig).toEqual(savedConfig);
  });

  it('projects omitted fields after disk reload and resolves the definition for execution', async () => {
    const created = await definitions.createAgentDef({ ...baseDefinition });
    await reopenDatabase();

    const stored = await database.getRepository(AgentDefinitionEntity).findOneByOrFail({ id: baseDefinition.id });
    for (const field of optionalFields) expect(stored[field], field).toBeNull();

    const resolved = await resolveDefinition();
    expect(resolved).toMatchObject({ id: baseDefinition.id, agentFrameworkConfig: { prompts: [], plugins: [] } });
    expect(resolved).not.toHaveProperty('agentTools');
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
      loopId: 'agent-tool-loop',
      source,
    });
    expectOmittedOptionalFields(scripted, 'loopId');
    expect(scripted).toMatchObject({
      loopId: 'agent-tool-loop',
      scriptReference: { kind: 'source', source },
    });

    await reopenDatabase();
    expectOmittedOptionalFields(await definitions.getAgentDef(baseDefinition.id), 'loopId');
    expectOmittedOptionalFields((await definitions.getAgentDefs())[0], 'loopId');
    expect(await resolveDefinition()).toMatchObject({
      id: baseDefinition.id,
      loopId: 'agent-tool-loop',
      scriptReference: { kind: 'source', source },
      agentFrameworkConfig: { prompts: [], plugins: [] },
    });
  });

  it.each([
    {
      avatarUrl: '',
      agentFrameworkConfig: { prompts: [], plugins: [] },
      agentTools: [],
      heartbeat: { enabled: false, intervalSeconds: 60, message: '' },
    },
    {
      avatarUrl: 'https://example.test/avatar.png',
      loopId: 'agent-tool-loop',
      agentFrameworkConfig: { prompts: [{ id: 'system', role: 'system' as const, text: 'Configured prompt' }], plugins: [] },
      agentTools: [{ toolId: 'wikiSearch', enabled: false, parameters: { limit: 3 } }],
      heartbeat: { enabled: true, intervalSeconds: 60, message: 'Review the calendar' },
    },
  ])('preserves explicit optional configuration after disk reload: $loopId', async optionalConfiguration => {
    await definitions.createAgentDef({ ...baseDefinition, ...optionalConfiguration });
    await reopenDatabase();
    expect(await definitions.getAgentDef(baseDefinition.id)).toMatchObject(optionalConfiguration);
    expect((await definitions.getAgentDefs())[0]).toMatchObject(optionalConfiguration);
    expect(await definitions.updateAgentDef({ id: baseDefinition.id, name: 'Configured definition' })).toMatchObject(optionalConfiguration);
  });
});
