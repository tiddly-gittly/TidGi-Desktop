/** @vitest-environment node */
import { SQLITE_BINARY_PATH } from '@/constants/paths';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DataSource } from 'typeorm';
import { expect, it } from 'vitest';
import { memeLoopMigrations } from '../migrations';
import { CompleteAgentDefinitions1796256000000 } from '../migrations/CompleteAgentDefinitions';
import { MigrateAgentToolSettings1796342400000 } from '../migrations/MigrateAgentToolSettings';
import { AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity } from '../schema/agent';

const sqlite = { type: 'better-sqlite3', nativeBinding: SQLITE_BINARY_PATH, database: ':memory:' } as const;

it('upgrades saved definitions and conversation overrides once, retaining prompts, approvals and tool settings', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tidgi-tool-migration-'));
  const options = {
    ...sqlite,
    database: join(directory, 'agents.db'),
    entities: [AgentDefinitionEntity, AgentInstanceEntity, AgentInstanceMessageEntity],
    synchronize: true,
    migrationsRun: true,
  };
  const legacy = new DataSource({ ...options, migrations: [CompleteAgentDefinitions1796256000000] });
  const upgraded = new DataSource({ ...options, migrations: memeLoopMigrations });
  try {
    await legacy.initialize();
    await legacy.query('ALTER TABLE agent_definitions ADD COLUMN agentFrameworkID varchar');
    const script = {
      id: 'script',
      toolId: 'zxScript',
      enabled: false,
      approval: { mode: 'confirm', denyPatterns: ['sensitive'], timeoutMs: 500 },
      zxScriptParam: { workingDirectory: 'notes', dynamicPosition: 'tool-specific', response: ['handler setting'] },
    };
    const search = { id: 'fullReplacement', toolId: 'wikiSearch', enabled: true, wikiSearchParam: { sourceType: 'wiki' } };
    const retired = { toolId: 'fullReplacement', enabled: false };
    const position = { toolId: 'dynamicPosition', enabled: false };
    const workflowInputs = { personality: '我的个性文本', optional: '' };
    const response = [{ id: 'user', text: 'Preserve custom text' }];
    const config = {
      prompts: [{ id: 'personality', text: '请保留我的语气。', dynamicPosition: 'deferToEnd', children: [{ id: 'blank', text: '', dynamicPosition: 'deferToEnd' }] }],
      workflowInputs,
      response,
      plugins: [retired, script, position, search, { toolId: 'fullReplacement' }],
      disabledTools: ['custom', 'custom'],
    };
    const agentTools = [
      { toolId: 'zxScript', enabled: true },
      { toolId: 'alarmClock', enabled: false, parameters: { alarmClockParam: { delay: 5 } } },
      { toolId: 'fullReplacement', enabled: false },
    ];
    await legacy.query(
      `
      INSERT INTO agent_definitions (id, name, description, systemPrompt, tools, version, isCustomized, approvedScriptDigest,
        agentFrameworkID, agentFrameworkConfig, agentTools, updatedAt)
      VALUES ('custom', 'Local', '', '', '[]', '7', 1, 'approved', 'agent-agent-loop', ?, ?, '2024-01-01 00:00:00')
    `,
      [JSON.stringify(config), JSON.stringify(agentTools)],
    );
    const instance = { prompts: [], plugins: [retired, script, position], disabledTools: ['local', 'local', 'dynamicPosition'], response: [] };
    await legacy.query(
      `
      INSERT INTO agent_instances (id, agentDefId, status, agentFrameworkConfig, modified)
      VALUES ('chat', 'custom', '{}', ?, '2024-01-01 00:00:00')
    `,
      [JSON.stringify(instance)],
    );
    await legacy.destroy();

    await upgraded.initialize();
    const definition = await upgraded.getRepository(AgentDefinitionEntity).findOneByOrFail({ id: 'custom' });
    expect(definition).toMatchObject({
      loopId: 'agent-agent-loop',
      systemPrompt: '',
      isCustomized: true,
      approvedScriptDigest: 'approved',
      updatedAt: new Date('2024-01-01T00:00:00Z'),
    });
    expect(definition).not.toHaveProperty('agentFrameworkID');
    expect(definition.agentTools).toEqual(agentTools.slice(0, 2));
    expect(definition.agentFrameworkConfig).toEqual({
      prompts: [{ id: 'personality', text: '请保留我的语气。', children: [{ id: 'blank', text: '' }] }],
      workflowInputs,
      plugins: [script, search],
      disabledTools: ['custom', 'zxScript', 'alarmClock'],
    });
    const chat = await upgraded.getRepository(AgentInstanceEntity).findOneByOrFail({ id: 'chat' });
    expect(chat.agentFrameworkConfig).toEqual({ prompts: [], plugins: [script], disabledTools: ['local', 'zxScript'] });
    expect(chat.modified).toEqual(new Date('2024-01-01T00:00:00Z'));

    const runner = upgraded.createQueryRunner();
    const before = await runner.query('SELECT total_changes()');
    await new MigrateAgentToolSettings1796342400000().up(runner);
    expect(await runner.query('SELECT total_changes()')).toEqual(before);
    await runner.release();

    // A later editor change must not be reinterpreted as a legacy setting on every startup.
    const edited = JSON.stringify({ prompts: [], plugins: [script], disabledTools: [] });
    await upgraded.query('UPDATE agent_instances SET agentFrameworkConfig = ? WHERE id = ?', [edited, 'chat']);
    await upgraded.destroy();
    await upgraded.initialize();
    expect(await upgraded.query('SELECT agentFrameworkConfig FROM agent_instances')).toEqual([{ agentFrameworkConfig: edited }]);
    expect(await upgraded.query('SELECT * FROM agent_definitions_legacy_responses')).toEqual([{ id: 'custom', response: JSON.stringify(response) }]);
    expect(await upgraded.query(`SELECT name FROM sqlite_master WHERE name = 'agent_instances_legacy_responses'`)).toEqual([]);
    expect(await upgraded.query('PRAGMA foreign_key_check')).toEqual([]);
    expect(await upgraded.showMigrations()).toBe(false);
    await upgraded.getRepository(AgentDefinitionEntity).delete('custom');
    expect(await upgraded.query('SELECT * FROM agent_definitions_legacy_responses')).toEqual([]);
  } finally {
    if (upgraded.isInitialized) await upgraded.destroy();
    if (legacy.isInitialized) await legacy.destroy();
    await rm(directory, { recursive: true, force: true });
  }
});

it('backfills only missing known loops and keeps system prompt inheritance on tool-only definitions', async () => {
  const database = await new DataSource({ ...sqlite, migrations: [MigrateAgentToolSettings1796342400000] }).initialize();
  try {
    await database.query(`
      CREATE TABLE agent_definitions (id varchar PRIMARY KEY, loopId varchar, agentFrameworkID varchar, systemPrompt text, agentTools text)
    `);
    await database.query(`
      INSERT INTO agent_definitions VALUES
        ('a', NULL, 'agent-tool-loop', 'Keep this fallback', '[{"toolId":"wikiSearch","enabled":false}]'),
        ('b', 'custom-loop', 'agent-agent-loop', '', '[{"toolId":"zxScript","enabled":true}]'),
        ('c', NULL, 'obsolete-handler', '', '[{"toolId":"fullReplacement","enabled":false}]'),
        ('d', NULL, NULL, '', NULL)
    `);
    await database.runMigrations();
    expect(await database.query('SELECT loopId, systemPrompt, agentFrameworkConfig FROM agent_definitions ORDER BY id')).toEqual([
      { loopId: 'agent-tool-loop', systemPrompt: 'Keep this fallback', agentFrameworkConfig: JSON.stringify({ plugins: [], disabledTools: ['wikiSearch'] }) },
      { loopId: 'custom-loop', systemPrompt: '', agentFrameworkConfig: null },
      { loopId: null, systemPrompt: '', agentFrameworkConfig: null },
      { loopId: null, systemPrompt: '', agentFrameworkConfig: null },
    ]);
  } finally {
    await database.destroy();
  }
});

it('leaves unreadable and unrelated data intact and migrates valid rows beyond the first page', async () => {
  const database = await new DataSource({ ...sqlite, migrations: [MigrateAgentToolSettings1796342400000] }).initialize();
  try {
    await database.query('CREATE TABLE agent_instances (id varchar PRIMARY KEY, agentFrameworkConfig text)');
    const unchanged = [null, '{bad json', '[]', '"custom"', '{ "plugins": [], "prompts": [] }', '{"plugins":{"custom":true}}'];
    for (const [index, value] of unchanged.entries()) {
      await database.query('INSERT INTO agent_instances VALUES (?, ?)', [`old-${index}`, value]);
    }
    const plugins = 'null,{"toolId":" ","enabled":false},{"toolId":"wikiSearch","enabled":0},{"toolId":"custom","externalId":9223372036854775807}';
    await database.query(
      `
      WITH RECURSIVE numbers(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM numbers WHERE x < 105)
      INSERT INTO agent_instances SELECT 'page-' || x, ? FROM numbers
    `,
      [`{"plugins":[{"toolId":"fullReplacement"},${plugins}]}`],
    );
    await database.runMigrations();
    expect(await database.query(`SELECT agentFrameworkConfig FROM agent_instances WHERE id LIKE 'old-%' ORDER BY id`))
      .toEqual(unchanged.map(agentFrameworkConfig => ({ agentFrameworkConfig })));
    expect(await database.query('SELECT count(*) AS count FROM agent_instances WHERE agentFrameworkConfig = ?', [`{"plugins":[${plugins}]}`]))
      .toEqual([{ count: 105 }]);
  } finally {
    await database.destroy();
  }
});

it('rolls back the response archive and previous rows together if a later update fails', async () => {
  const database = await new DataSource({ ...sqlite, migrations: [MigrateAgentToolSettings1796342400000] }).initialize();
  try {
    await database.query('CREATE TABLE agent_instances (id varchar PRIMARY KEY, agentFrameworkConfig text)');
    const original = JSON.stringify({ prompts: [], plugins: [], response: [{ text: 'Recoverable' }] });
    await database.query(`INSERT INTO agent_instances VALUES ('a', ?), ('b', ?)`, [original, original]);
    await database.query(`
      CREATE TRIGGER simulate_failure BEFORE UPDATE ON agent_instances WHEN OLD.id = 'b'
      BEGIN SELECT RAISE(ABORT, 'simulated failure'); END
    `);
    await expect(database.runMigrations()).rejects.toThrow('simulated failure');
    expect(await database.query('SELECT count(*) AS count FROM agent_instances WHERE agentFrameworkConfig = ?', [original])).toEqual([{ count: 2 }]);
    expect(await database.query(`SELECT name FROM sqlite_master WHERE name = 'agent_instances_legacy_responses'`)).toEqual([]);
    expect(await database.showMigrations()).toBe(true);
    await database.query('DROP TRIGGER simulate_failure');
    await database.runMigrations();
    expect(await database.query('SELECT count(*) AS count FROM agent_instances_legacy_responses')).toEqual([{ count: 2 }]);
    expect(await database.showMigrations()).toBe(false);
  } finally {
    await database.destroy();
  }
});
