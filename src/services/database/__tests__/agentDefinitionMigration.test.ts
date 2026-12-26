/** @vitest-environment node */
import { SQLITE_BINARY_PATH } from '@/constants/paths';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource, TableForeignKey } from 'typeorm';
import { expect, it } from 'vitest';
import { initializePersonaDatabase } from '../personaSchema';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity } from '../schema/agent';

it('reopens native Persona tables without requiring remote definitions or losing message foreign keys', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tidgi-remote-definition-'));
  const open = () =>
    new DataSource({
      type: 'better-sqlite3',
      database: join(directory, 'agents.db'),
      nativeBinding: SQLITE_BINARY_PATH,
      entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity],
    });
  let database = open();
  try {
    await initializePersonaDatabase(database);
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
    await database.getRepository(AgentDefinitionEntity).save({ id: 'local', name: 'Local', description: '', contributions: { prompts: [] } });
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
      await initializePersonaDatabase(database);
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

it.each([
  ['old definitions', 'ALTER TABLE agent_definitions RENAME COLUMN workflow TO scriptReference'],
  ['old instances', 'ALTER TABLE agent_instances RENAME COLUMN contributions TO agentFrameworkConfig'],
  ['hybrid definitions', 'ALTER TABLE agent_definitions ADD COLUMN agentTools text'],
  ['hybrid instances', 'ALTER TABLE agent_instances ADD COLUMN agentFrameworkConfig text'],
  ['missing instances', 'DROP TABLE agent_instances'],
  ['missing definitions', 'DROP TABLE agent_definitions'],
])('blocks %s before synchronization and leaves the file byte-identical', async (_, change) => {
  const directory = await mkdtemp(join(tmpdir(), 'tidgi-agent-schema-'));
  const path = join(directory, 'agents.db');
  const open = () =>
    new DataSource({
      type: 'better-sqlite3',
      database: path,
      nativeBinding: SQLITE_BINARY_PATH,
      entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity, ScheduledTaskEntity],
    });
  const original = open();
  const reopened = open();
  try {
    await initializePersonaDatabase(original);
    await original.getRepository(AgentDefinitionEntity).save({
      id: 'custom',
      name: 'Mine',
      description: '',
      workflow: { kind: 'source', source: 'private' },
    });
    await original.getRepository(AgentInstanceEntity).save({
      id: 'chat',
      agentDefId: 'custom',
      status: { state: 'idle' },
      contributions: { prompts: [{ id: 'private', text: 'keep' }] },
    });
    await original.query(change);
    await original.destroy();
    const before = await readFile(path);
    await expect(initializePersonaDatabase(reopened)).rejects.toMatchObject({ code: 'PERSONA_SCHEMA_MIGRATION_REQUIRED' });
    expect(reopened.isInitialized).toBe(false);
    expect(before.equals(await readFile(path))).toBe(true);
  } finally {
    if (reopened.isInitialized) await reopened.destroy();
    if (original.isInitialized) await original.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});
