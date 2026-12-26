import type { Database } from 'better-sqlite3';
import { readSchedules, type ScheduleHeartbeat, type ScheduleManifest, type ScheduleRepair } from 'memeloop';
import type { DataSource } from 'typeorm';

export interface ScheduledBatch {
  phase: 'frozen' | 'accepted' | 'committed';
  manifest: ScheduleManifest;
  repairs: ScheduleRepair[];
}

export interface ScheduledHandoffScope {
  transferId: string;
  generation: number;
  phase: ScheduledBatch['phase'];
  heartbeat: string | null;
}

/** Synchronous reads matter here: definition heartbeats start before restore().
 * Batch writes use the manager's existing withAgentTransaction boundary. */
export function createScheduledFence(dataSource: DataSource) {
  const database = (dataSource.driver as unknown as { databaseConnection?: Database } | undefined)?.databaseConnection;
  // Repository-only hosts can run local timers, but cannot issue a stop receipt.
  if (!database) return;
  database.exec(`
    CREATE TABLE IF NOT EXISTS schedule_handoffs (
      transferId TEXT PRIMARY KEY, phase TEXT NOT NULL, manifest TEXT NOT NULL, repairs TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS schedule_handoff_scope (
      conversationId TEXT PRIMARY KEY, transferId TEXT NOT NULL, generation INTEGER NOT NULL, heartbeat TEXT
    );
  `);
  for (const operation of ['INSERT', 'UPDATE']) {
    database.exec(`
      CREATE TRIGGER IF NOT EXISTS schedule_guard_${operation} BEFORE ${operation} ON scheduled_tasks
      WHEN EXISTS (SELECT 1 FROM schedule_handoff_scope JOIN schedule_handoffs USING (transferId)
        WHERE conversationId = NEW.agentInstanceId AND phase != 'committed')
      BEGIN SELECT RAISE(ABORT, 'schedule_handoff_frozen'); END;
    `);
  }
  const current = database.prepare<[string], ScheduledHandoffScope>(`
    SELECT transferId, generation, phase, heartbeat FROM schedule_handoff_scope JOIN schedule_handoffs USING (transferId)
    WHERE conversationId = ?
  `);
  const scope = (id: string) => current.get(id);
  const blocked = (id: string) => {
    const row = scope(id);
    return !!row && row.phase !== 'committed';
  };
  const load = (transferId: string): ScheduledBatch | undefined => {
    const row = database.prepare<[string], { phase: ScheduledBatch['phase']; manifest: string; repairs: string }>(
      'SELECT * FROM schedule_handoffs WHERE transferId = ?',
    ).get(transferId);
    if (row) return { phase: row.phase, manifest: readSchedules(JSON.parse(row.manifest)), repairs: JSON.parse(row.repairs) as ScheduleRepair[] };
    return undefined;
  };
  const save = ({ phase, manifest, repairs }: ScheduledBatch) => {
    database.prepare('INSERT INTO schedule_handoffs VALUES (?, ?, ?, ?)').run(
      manifest.transferId,
      phase,
      JSON.stringify(manifest),
      JSON.stringify(repairs),
    );
    const bind = database.prepare('INSERT OR REPLACE INTO schedule_handoff_scope VALUES (?, ?, ?, NULL)');
    for (const id of manifest.conversationIds) bind.run(id, manifest.transferId, manifest.generation);
  };
  const commit = (transferId: string, repairs: ScheduleRepair[]) => {
    const updated = database.prepare("UPDATE schedule_handoffs SET phase = 'committed', repairs = ? WHERE transferId = ? AND phase = 'accepted'")
      .run(JSON.stringify(repairs), transferId);
    if (updated.changes !== 1) throw new Error('schedule_handoff_not_accepted');
  };
  const setHeartbeat = database.prepare('UPDATE schedule_handoff_scope SET heartbeat = ? WHERE conversationId = ?');
  const rememberHeartbeat = (id: string, beat?: ScheduleHeartbeat) => {
    const row = scope(id);
    if (row?.phase === 'committed') setHeartbeat.run(beat ? JSON.stringify(beat) : null, id);
  };
  const heartbeats = (): ScheduleHeartbeat[] =>
    database.prepare<[], { heartbeat: string }>(`
    SELECT heartbeat FROM schedule_handoff_scope JOIN schedule_handoffs USING (transferId)
    WHERE phase = 'committed' AND heartbeat IS NOT NULL
  `).all().map(row => JSON.parse(row.heartbeat) as ScheduleHeartbeat);
  return { scope, blocked, load, save, commit, rememberHeartbeat, heartbeats };
}
