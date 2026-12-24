import type { MigrationInterface, QueryRunner } from 'typeorm';

interface LegacyRow {
  id: string;
  agentFrameworkConfig: string | null;
  agentTools: string | null;
}

type AgentTable = 'agent_definitions' | 'agent_instances';
const retiredPlugins = new Set(['fullReplacement', 'dynamicPosition']);

function parse(value: string | null): unknown {
  if (value === null) return null;
  try {
    return JSON.parse(value);
  } catch {
    // Never replace unreadable user data with a default configuration.
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function entries(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isToolId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !retiredPlugins.has(value);
}

function collectPositionPaths(nodes: unknown, path: string, removed: string[]): void {
  for (const [index, node] of entries(nodes).entries()) {
    if (!isRecord(node)) continue;
    const current = `${path}[${index}]`;
    if (Object.hasOwn(node, 'dynamicPosition')) removed.push(`${current}.dynamicPosition`);
    if (Array.isArray(node.children)) collectPositionPaths(node.children, `${current}.children`, removed);
  }
}

async function preserveCustomResponse(runner: QueryRunner, table: AgentTable, id: string): Promise<void> {
  // Old response trees may contain user-written text. Keep them out of the strict runtime schema
  // but tie their lifetime to the original definition or conversation.
  await runner.query(`
    CREATE TABLE IF NOT EXISTS "${table}_legacy_responses" (
      "id" varchar PRIMARY KEY REFERENCES "${table}" ("id") ON DELETE CASCADE,
      "response" text NOT NULL
    )
  `);
  await runner.query(
    `
    INSERT INTO "${table}_legacy_responses" ("id", "response")
    SELECT "id", "agentFrameworkConfig" -> '$.response' FROM "${table}" WHERE "id" = ?
  `,
    [id],
  );
}

async function migrateRow(runner: QueryRunner, table: AgentTable, row: LegacyRow): Promise<void> {
  const config = parse(row.agentFrameworkConfig);
  if (config !== null && !isRecord(config)) return;

  const plugins = entries(config?.plugins);
  const tools = entries(parse(row.agentTools));
  // Retired prompt modifiers also appeared as handler declarations in old personas.
  // Edit only matching entries so custom parameters (including large IDs) stay intact.
  if (table === 'agent_definitions') {
    const paths: string[] = [];
    for (let index = tools.length - 1; index >= 0; index--) {
      const tool = tools[index];
      if (isRecord(tool) && typeof tool.toolId === 'string' && retiredPlugins.has(tool.toolId)) paths.push(`$[${index}]`);
    }
    for (let start = 0; start < paths.length; start += 100) {
      const batch = paths.slice(start, start + 100);
      await runner.query(`UPDATE "agent_definitions" SET "agentTools" = json_remove("agentTools", ${batch.map(() => '?').join(', ')}) WHERE "id" = ?`, [...batch, row.id]);
    }
  }
  const previous = entries(config?.disabledTools);
  const disabled = new Set(previous.filter(isToolId));
  for (const tool of [...plugins, ...tools]) {
    if (isRecord(tool) && tool.enabled === false && isToolId(tool.toolId)) disabled.add(tool.toolId);
  }

  // SQLite edits only the target paths, preserving e.g. large numeric IDs in custom tool parameters.
  // An absent prompt tree still inherits systemPrompt; an explicit [] suppresses it.
  let expression = config === null ? `'{"plugins":[]}'` : '"agentFrameworkConfig"';
  const parameters: string[] = [];
  const removed: string[] = [];
  // json_remove applies paths in sequence, so lower indices must remain stable.
  for (let index = plugins.length - 1; index >= 0; index--) {
    const plugin = plugins[index];
    if (isRecord(plugin) && typeof plugin.toolId === 'string' && retiredPlugins.has(plugin.toolId)) removed.push(`$.plugins[${index}]`);
  }
  collectPositionPaths(config?.prompts, '$.prompts', removed);
  if (config && Object.hasOwn(config, 'response')) {
    if (config.response != null && !(Array.isArray(config.response) && config.response.length === 0)) {
      await preserveCustomResponse(runner, table, row.id);
    }
    removed.push('$.response');
  }
  // Large prompt trees can exceed SQLite's function argument limit.
  for (let index = 0; index < removed.length; index += 100) {
    const paths = removed.slice(index, index + 100);
    expression = `json_remove(${expression}, ${paths.map(() => '?').join(', ')})`;
    parameters.push(...paths);
  }
  const ids = [...disabled];
  if ((config?.disabledTools == null || Array.isArray(config.disabledTools)) && (ids.length !== previous.length || ids.some((id, index) => id !== previous[index]))) {
    expression = `json_set(${expression}, '$.disabledTools', json(?))`;
    parameters.push(JSON.stringify(ids));
  }
  if (parameters.length === 0) return;
  await runner.query(`UPDATE "${table}" SET "agentFrameworkConfig" = ${expression} WHERE "id" = ?`, [...parameters, row.id]);
}

export class MigrateAgentToolSettings1796342400000 implements MigrationInterface {
  readonly name = 'MigrateAgentToolSettings1796342400000';

  async up(runner: QueryRunner): Promise<void> {
    for (const name of ['agent_definitions', 'agent_instances'] as const) {
      const table = await runner.getTable(name);
      if (!table) continue;

      // Startup migrations precede TypeORM schema synchronization on older installations.
      if (name === 'agent_definitions' && table.findColumnByName('agentFrameworkID')) {
        if (!table.findColumnByName('loopId')) {
          await runner.query('ALTER TABLE "agent_definitions" ADD COLUMN "loopId" varchar');
        }
        await runner.query(`
          UPDATE "agent_definitions" SET "loopId" = "agentFrameworkID"
          WHERE "loopId" IS NULL AND "agentFrameworkID" IN ('agent-tool-loop', 'agent-agent-loop')
        `);
      }

      const hasTools = name === 'agent_definitions' && table.findColumnByName('agentTools');
      if (!table.findColumnByName('agentFrameworkConfig')) {
        if (!hasTools) continue;
        await runner.query('ALTER TABLE "agent_definitions" ADD COLUMN "agentFrameworkConfig" text');
      }

      // A long-lived installation can have many conversations with large prompt trees.
      let after: string | undefined;
      const batchSize = 100;
      while (true) {
        const rows = await runner.query(
          `
          SELECT "id", "agentFrameworkConfig", ${hasTools ? '"agentTools"' : 'NULL'} AS "agentTools"
          FROM "${name}"
          WHERE ("agentFrameworkConfig" IS NOT NULL ${hasTools ? 'OR "agentTools" IS NOT NULL' : ''})
            ${after === undefined ? '' : 'AND "id" > ?'}
          ORDER BY "id" LIMIT ${batchSize}
        `,
          after === undefined ? [] : [after],
        ) as LegacyRow[];
        for (const row of rows) await migrateRow(runner, name, row);
        if (rows.length < batchSize) break;
        after = rows[rows.length - 1].id;
      }
    }
  }

  async down(): Promise<void> {
    // Undoing the migration record must not re-enable tools or discard later user edits.
  }
}
