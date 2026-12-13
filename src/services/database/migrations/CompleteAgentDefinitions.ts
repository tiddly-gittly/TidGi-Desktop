import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CompleteAgentDefinitions1796256000000 implements MigrationInterface {
  readonly name = 'CompleteAgentDefinitions1796256000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    const definitions = await queryRunner.getTable('agent_definitions');
    if (!definitions) return;

    if (!definitions.findColumnByName('systemPrompt')) {
      await queryRunner.query(`ALTER TABLE "agent_definitions" ADD COLUMN "systemPrompt" text NOT NULL DEFAULT ''`);
    }
    if (!definitions.findColumnByName('tools')) {
      await queryRunner.query(`ALTER TABLE "agent_definitions" ADD COLUMN "tools" text NOT NULL DEFAULT '[]'`);
    }
    if (!definitions.findColumnByName('version')) {
      await queryRunner.query(`ALTER TABLE "agent_definitions" ADD COLUMN "version" varchar NOT NULL DEFAULT '1'`);
      if (definitions.findColumnByName('builtinVersion')) {
        await queryRunner.query(`UPDATE "agent_definitions" SET "version" = "builtinVersion" WHERE "builtinVersion" IS NOT NULL`);
      }
    }
    await queryRunner.query(`
      UPDATE "agent_definitions"
      SET "name" = COALESCE("name", "id"),
          "description" = COALESCE("description", '')
      WHERE "name" IS NULL OR "description" IS NULL
    `);
    if (definitions.findColumnByName('isCustomized')) {
      await queryRunner.query(`UPDATE "agent_definitions" SET "isCustomized" = 0 WHERE "isCustomized" IS NULL`);
    }
  }

  async down(): Promise<void> {
    // Keep the populated fields when undoing the migration record.
  }
}
