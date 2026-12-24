/** @vitest-environment node */
import { SQLITE_BINARY_PATH } from '@/constants/paths';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource, TableForeignKey } from 'typeorm';
import { expect, it } from 'vitest';
import { memeLoopMigrations } from '../migrations';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity } from '../schema/agent';

it('reopens a populated legacy database without requiring remote definitions or losing message foreign keys', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tidgi-remote-definition-'));
  const open = () =>
    new DataSource({
      type: 'better-sqlite3',
      database: join(directory, 'agents.db'),
      nativeBinding: SQLITE_BINARY_PATH,
      entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity],
      migrations: memeLoopMigrations,
      migrationsRun: true,
      synchronize: true,
    });
  let database = open();
  try {
    await database.initialize();
    const runner = database.createQueryRunner();
    await runner.createForeignKey(
      'agent_instances',
      new TableForeignKey({
        columnNames: ['agentDefId'],
        referencedTableName: 'agent_definitions',
        referencedColumnNames: ['id'],
      }),
    );
    await runner.release();
    await database.getRepository(AgentDefinitionEntity).save({ id: 'local', name: 'Local', description: '', systemPrompt: '', tools: [], version: '1' });
    const status = { state: 'completed' as const, modified: new Date(0) };
    await database.getRepository(AgentInstanceEntity).save({ id: 'old', agentDefId: 'local', name: 'Keep me', status });
    await database.getRepository(AgentInstanceMessageEntity).save({
      messageId: 'message',
      conversationId: 'old',
      turnId: 'turn',
      timestamp: 1,
      originNodeId: 'desktop',
      originSequence: 1,
      lamportClock: 1,
      role: 'user',
      content: 'Keep this message',
    });
    expect(await database.query('PRAGMA foreign_key_list(agent_instances)')).toMatchObject([{ table: 'agent_definitions' }]);
    await database.destroy();

    for (const firstOpen of [true, false]) {
      database = open();
      await database.initialize();
      const instances = database.getRepository(AgentInstanceEntity);
      if (firstOpen) await instances.save({ id: 'remote', agentDefId: 'personal-mjs', status });
      expect(await instances.findOneOrFail({ where: { id: 'old' }, relations: { agentDefinition: true, messages: true } })).toMatchObject({
        name: 'Keep me',
        agentDefinition: { id: 'local' },
        messages: [{ messageId: 'message', content: 'Keep this message' }],
      });
      expect(await instances.findOneByOrFail({ id: 'remote' })).toMatchObject({ agentDefId: 'personal-mjs' });
      expect(await database.query('PRAGMA foreign_keys')).toEqual([{ foreign_keys: 1 }]);
      expect(await database.query('PRAGMA foreign_key_list(agent_instance_messages)')).toMatchObject([{ table: 'agent_instances' }]);
      expect(await database.query('PRAGMA foreign_key_check')).toEqual([]);
      await database.destroy();
    }
  } finally {
    if (database.isInitialized) await database.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});

it('opens a database from before the agent definition fields were required and keeps custom definitions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tidgi-agent-schema-'));
  const options = { type: 'better-sqlite3', database: join(directory, 'agents.db'), nativeBinding: SQLITE_BINARY_PATH } as const;
  const legacy = new DataSource(options);
  const upgraded = new DataSource({
    ...options,
    entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity],
    migrations: memeLoopMigrations,
    migrationsRun: true,
    synchronize: true,
  });
  try {
    await legacy.initialize();
    await legacy.query(`
      CREATE TABLE agent_definitions (
        id varchar PRIMARY KEY NOT NULL, name varchar, description text, agentFrameworkConfig text, agentFrameworkID varchar,
        builtinVersion varchar, isCustomized boolean,
        createdAt datetime NOT NULL DEFAULT (datetime('now')),
        updatedAt datetime NOT NULL DEFAULT (datetime('now'))
      )
    `);
    const agentFrameworkConfig = { prompts: [{ text: 'Keep this instruction' }] };
    await legacy.query(
      'INSERT INTO agent_definitions (id, agentFrameworkConfig, agentFrameworkID, builtinVersion, isCustomized) VALUES (?, ?, ?, ?, ?)',
      ['custom-agent', JSON.stringify(agentFrameworkConfig), 'agent-tool-loop', '7', 1],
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
      loopId: 'agent-tool-loop',
      agentFrameworkConfig,
    });
    const columns: Array<{ name: string }> = await upgraded.query('PRAGMA table_info(agent_definitions)');
    expect(columns.map(column => column.name)).not.toContain('agentFrameworkID');
  } finally {
    if (upgraded.isInitialized) await upgraded.destroy();
    if (legacy.isInitialized) await legacy.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});
