/** @vitest-environment node */
import { SQLITE_BINARY_PATH } from '@/constants/paths';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { expect, it } from 'vitest';
import { CompleteAgentDefinitions1796256000000 } from '../migrations/CompleteAgentDefinitions';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity } from '../schema/agent';

it('opens a database from before the agent definition fields were required and keeps custom definitions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tidgi-agent-schema-'));
  const options = { type: 'better-sqlite3', database: join(directory, 'agents.db'), nativeBinding: SQLITE_BINARY_PATH } as const;
  const legacy = new DataSource(options);
  const upgraded = new DataSource({
    ...options,
    entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity],
    migrations: [CompleteAgentDefinitions1796256000000],
    migrationsRun: true,
    synchronize: true,
  });
  try {
    await legacy.initialize();
    await legacy.query(`
      CREATE TABLE agent_definitions (
        id varchar PRIMARY KEY NOT NULL, name varchar, description text, agentFrameworkConfig text,
        builtinVersion varchar, isCustomized boolean,
        createdAt datetime NOT NULL DEFAULT (datetime('now')),
        updatedAt datetime NOT NULL DEFAULT (datetime('now'))
      )
    `);
    const agentFrameworkConfig = { prompts: [{ text: 'Keep this instruction' }] };
    await legacy.query(
      'INSERT INTO agent_definitions (id, agentFrameworkConfig, builtinVersion, isCustomized) VALUES (?, ?, ?, ?)',
      ['custom-agent', JSON.stringify(agentFrameworkConfig), '7', 1],
    );
    await legacy.destroy();

    await upgraded.initialize();
    await expect(upgraded.getRepository(AgentDefinitionEntity).findOneByOrFail({ id: 'custom-agent' })).resolves.toMatchObject({
      name: 'custom-agent',
      description: '',
      systemPrompt: '',
      tools: [],
      version: '7',
      isCustomized: true,
      agentFrameworkConfig,
    });
  } finally {
    if (upgraded.isInitialized) await upgraded.destroy();
    if (legacy.isInitialized) await legacy.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});
