import type { DataSource } from 'typeorm';
import { AgentDefinitionEntity, AgentInstanceEntity } from './schema/agent';

export class PersonaSchemaMigrationRequired extends Error {
  readonly code = 'PERSONA_SCHEMA_MIGRATION_REQUIRED';

  constructor(table: string) {
    super(`Incompatible ${table} schema. Convert the database with the offline Persona migrator before opening it.`);
  }
}

/** Never let TypeORM infer renames or drop columns on an unconverted database. */
export async function initializePersonaDatabase(database: DataSource): Promise<void> {
  if (database.options.synchronize || database.options.migrationsRun || database.options.dropSchema) {
    throw new Error('Persona schema must be checked before modifying the database');
  }
  await database.initialize();
  try {
    const tables = [AgentDefinitionEntity, AgentInstanceEntity].map(entity => database.getMetadata(entity));
    const existing: Array<{ name: string }> = await database.query(
      `SELECT name FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'`,
    );
    if (existing.length) {
      for (const table of tables) {
        const columns: Array<{ name: string; type: string; notnull: number }> = await database.query(`PRAGMA table_xinfo("${table.tableName}")`);
        const known = new Set(table.columns.map(column => column.databaseName));
        const required = ['contributions', 'toolPolicy', 'workflowInputs'];
        if (table.target === AgentDefinitionEntity) required.push('workflow');
        if (
          !existing.some(row => row.name === table.tableName) ||
          columns.some(column => !known.has(column.name)) ||
          required.some(name => !columns.some(column => column.name === name && column.type.toLowerCase() === 'text' && !column.notnull))
        ) throw new PersonaSchemaMigrationRequired(table.tableName);
      }
    }
    await database.synchronize();
  } catch (error) {
    await database.destroy();
    throw error;
  }
}
