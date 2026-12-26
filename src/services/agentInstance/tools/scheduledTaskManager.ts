/**
 * Desktop task persistence and management. Core owns occurrence planning,
 * active hours and retries. Heartbeats follow the local assistant definition.
 */

import { Cron } from 'croner';
import { previewScheduledTaskCron, withinActiveHours } from 'memeloop';
import type {
  AgentManagementCallOptions,
  CreateScheduledTaskInput,
  ListScheduledTasksOptions,
  ScheduledTask,
  ScheduledTaskPage,
  ScheduledTaskRpcScopedTaskRequest,
  ScheduledTaskRpcUpdatePatch,
  ScheduledTaskState,
  ScheduleHeartbeat,
} from 'memeloop';
import { nanoid } from 'nanoid';
import { In, Repository } from 'typeorm';

import { withAgentTransaction } from '@services/database/agentTransaction';
import { ScheduledTaskEntity } from '@services/database/schema/agent';
import { logger } from '@services/libs/log';
import type { IAgentInstanceService } from '../interface';
import { desktopScheduledExecution } from './scheduledExecution';
import { createScheduledFence } from './scheduledFence';

interface DurableScheduledTaskPagePosition {
  updatedAt: string;
  id: string;
}

interface DurableScheduledTaskPage {
  items: ScheduledTask[];
  revision: string;
  next?: DurableScheduledTaskPagePosition;
}

export type { CreateScheduledTaskInput, ScheduledTask } from 'memeloop';

// ─── Internal runtime entry ───────────────────────────────────────────────────

interface RuntimeEntry {
  task: Pick<ScheduledTaskEntity, 'id' | 'agentInstanceId'>;
  heartbeat: ScheduleHeartbeat;
  controller: AbortController;
  running?: Promise<void>;
  timeoutHandle?: ReturnType<typeof setTimeout>;
}

// ─── Utility helpers ──────────────────────────────────────────────────────────

function entityToScheduledTask(entity: ScheduledTaskEntity): ScheduledTask {
  return {
    id: entity.id,
    agentInstanceId: entity.agentInstanceId,
    agentDefinitionId: entity.agentDefinitionId,
    name: entity.name,
    schedule: entity.schedule,
    payload: entity.payload ?? undefined,
    enabled: entity.enabled,
    deleteAfterRun: entity.deleteAfterRun,
    activeHoursStart: entity.activeHoursStart ?? undefined,
    activeHoursEnd: entity.activeHoursEnd ?? undefined,
    lastRunAt: entity.lastRunAt?.toISOString(),
    lastRunStatus: entity.lastRunStatus ?? undefined,
    lastError: entity.lastError ?? undefined,
    lastFailureAt: entity.lastFailureAt?.toISOString(),
    consecutiveFailures: entity.consecutiveFailures,
    nextRetryAt: entity.nextRetryAt?.toISOString(),
    nextRunAt: entity.nextRunAt?.toISOString(),
    runCount: entity.runCount,
    maxRuns: entity.maxRuns ?? undefined,
    createdBy: entity.createdBy,
    updatedAt: entity.updated.toISOString(),
    state: entity.state,
    executionNodeId: entity.executionNodeId,
    executionNodeLabel: entity.executionNodeLabel ?? undefined,
    originNodeId: entity.originNodeId,
    executionRevision: entity.executionRevision,
    occurrenceId: entity.occurrenceId ?? undefined,
    occurrenceScheduledFor: entity.occurrenceScheduledFor ?? undefined,
    occurrenceAttempt: entity.occurrenceAttempt ?? 0,
  };
}

// ─── Manager ─────────────────────────────────────────────────────────────────

const activeEntries = new Map<string, RuntimeEntry>();
let execution: ReturnType<typeof desktopScheduledExecution> | undefined;
let fence: ReturnType<typeof createScheduledFence>;

let scheduledTaskRepo: Repository<ScheduledTaskEntity> | null = null;
let agentInstanceServiceReference: IAgentInstanceService | null = null;
let getLocalSchedulingIdentity: (() => Promise<{ peerId: string; deviceName?: string }>) | null = null;

async function requireDurableAgentInstance(agentInstanceId: string, expectedDefinitionId?: string): Promise<Awaited<ReturnType<IAgentInstanceService['getAgentMetadata']>>> {
  const agent = await agentInstanceServiceReference?.getAgentMetadata(agentInstanceId);
  if (!agent || agent.closed) throw new Error('scheduled_task_agent_unavailable');
  if (agent.volatile) throw new Error('scheduled_task_volatile_agent');
  if (expectedDefinitionId !== undefined && agent.agentDefId !== expectedDefinitionId) {
    throw new Error('scheduled_task_definition_mismatch');
  }
  return agent;
}

export function initScheduledTaskManager(
  repo: Repository<ScheduledTaskEntity>,
  agentInstanceService: IAgentInstanceService,
  identityProvider: () => Promise<{ peerId: string; deviceName?: string }>,
): void {
  stopAllScheduledTasks();
  fence = createScheduledFence(repo.manager.dataSource);
  scheduledTaskRepo = repo;
  agentInstanceServiceReference = agentInstanceService;
  getLocalSchedulingIdentity = identityProvider;
}

async function getExecution(canSchedule?: (id: string) => Promise<boolean>) {
  if (execution) return execution;
  const { peerId } = await getLocalSchedulingIdentity!();
  return execution ??= desktopScheduledExecution(
    scheduledTaskRepo!,
    peerId,
    agentInstanceServiceReference!,
    entityToScheduledTask,
    canSchedule ?? (async id => {
      const agent = await agentInstanceServiceReference!.getAgentMetadata(id);
      return !!agent && !agent.volatile && !agent.closed;
    }),
    id => fence?.blocked(id) ?? false,
  );
}

async function scheduleEntry(task: ScheduledTaskEntity): Promise<void> {
  await (await getExecution()).upsert(entityToScheduledTask(task));
  const current = await scheduledTaskRepo!.findOne({ where: { id: task.id } });
  if (current) Object.assign(task, current);
}

function validateActiveHours(start?: string | null, end?: string | null): void {
  if ((start && !end) || (!start && end)) throw new Error('scheduled_task_invalid_active_hours');
  for (const value of [start, end]) {
    if (!value) continue;
    const match = /^(\d{2}):(\d{2})$/.exec(value);
    if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
      throw new Error('scheduled_task_invalid_active_hours');
    }
  }
}

function validateSchedule(task: Pick<ScheduledTaskEntity, 'schedule' | 'scheduleKind' | 'activeHoursStart' | 'activeHoursEnd'>): void {
  if (task.schedule.kind !== task.scheduleKind) throw new Error('scheduled_task_schedule_kind_mismatch');
  validateActiveHours(task.activeHoursStart, task.activeHoursEnd);
  if (task.schedule.kind === 'at') {
    if (!Number.isFinite(new Date(task.schedule.wakeAtISO).getTime())) throw new Error('scheduled_task_invalid_at');
    return;
  }
  if (task.schedule.timezone) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: task.schedule.timezone }).format(new Date());
    } catch (error) {
      throw new Error('scheduled_task_invalid_timezone', { cause: error });
    }
  }
  try {
    const cron = new Cron(task.schedule.expression, { timezone: task.schedule.timezone });
    const next = cron.nextRun();
    cron.stop();
    if (!next) throw new Error('no_next_run');
  } catch (error) {
    throw new Error('scheduled_task_invalid_cron', { cause: error });
  }
}

// ─── Cancel an active entry ───────────────────────────────────────────────────

function cancelEntry(taskId: string): void {
  execution?.remove(taskId);
  const entry = activeEntries.get(taskId);
  if (!entry) return;
  if (entry.timeoutHandle) clearTimeout(entry.timeoutHandle);
  activeEntries.delete(taskId);
  entry.controller.abort();
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Restore timers for active, durable conversations on app startup.
 * Called from AgentInstanceService.initialize().
 */
export async function restoreScheduledTasks(
  canSchedule: (agentInstanceId: string) => Promise<boolean>,
): Promise<void> {
  await (await getExecution(canSchedule)).restore();
  for (const beat of fence?.heartbeats() ?? []) {
    if (!beat.config.enabled || activeEntries.has(`__heartbeat:${beat.conversationId}`)) continue;
    if (await canSchedule(beat.conversationId)) resumeHeartbeat(beat);
  }
}

/** Add a new task (persists to DB + starts timer). */
export async function addTask(input: CreateScheduledTaskInput, options: AgentManagementCallOptions = {}): Promise<ScheduledTask> {
  if (!scheduledTaskRepo) throw new Error('ScheduledTaskManager not initialized');
  options.signal?.throwIfAborted();
  if (!getLocalSchedulingIdentity) throw new Error('scheduled_task_identity_unavailable');
  const identity = await getLocalSchedulingIdentity().catch((error: unknown) => {
    throw new Error('scheduled_task_identity_unavailable', { cause: error });
  });
  if (!identity.peerId) throw new Error('scheduled_task_identity_unavailable');
  await requireDurableAgentInstance(input.agentInstanceId, input.agentDefinitionId);
  const agentDefinitionId = input.agentDefinitionId;
  const name = input.name;
  const executionNodeId = input.executionNodeId;
  // A manager owns timers only for its own stable PeerId. Remote creation is
  // routed to that peer's manager; accepting a third-party target here would
  // make the task appear remotely owned while executing on this process.
  if (executionNodeId !== identity.peerId) {
    throw new Error(`scheduled_task_wrong_execution_node:${executionNodeId}`);
  }

  const entity = scheduledTaskRepo.create({
    id: nanoid(),
    agentInstanceId: input.agentInstanceId,
    agentDefinitionId,
    name,
    scheduleKind: input.scheduleKind,
    schedule: input.schedule,
    payload: input.payload ?? null,
    enabled: input.enabled ?? true,
    state: input.enabled === false ? 'paused' : 'active',
    executionNodeId,
    executionNodeLabel: input.executionNodeLabel ?? identity.deviceName ?? null,
    originNodeId: input.originNodeId,
    deleteAfterRun: false,
    activeHoursStart: input.activeHoursStart ?? null,
    activeHoursEnd: input.activeHoursEnd ?? null,
    createdBy: input.createdBy ?? 'settings-ui',
    runCount: 0,
    consecutiveFailures: 0,
  });

  validateSchedule(entity);

  const saved = await withAgentTransaction(scheduledTaskRepo.manager.dataSource, async manager => {
    options.signal?.throwIfAborted();
    const result = await manager.getRepository(ScheduledTaskEntity).save(entity);
    options.signal?.throwIfAborted();
    return result;
  });

  if (saved.enabled) {
    await scheduleEntry(saved);
  }

  logger.info('ScheduledTaskManager: task added', { taskId: saved.id, kind: saved.scheduleKind });
  return entityToScheduledTask(saved);
}

/** Update an existing task (restarts timer). */
export async function updateTask(
  taskId: string,
  patch: ScheduledTaskRpcUpdatePatch,
  options: AgentManagementCallOptions = {},
): Promise<ScheduledTask> {
  if (!scheduledTaskRepo) throw new Error('ScheduledTaskManager not initialized');
  options.signal?.throwIfAborted();
  const persisted = await scheduledTaskRepo.findOne({ where: { id: taskId } });
  if (!persisted) throw new Error(`ScheduledTask not found: ${taskId}`);
  await requireDurableAgentInstance(persisted.agentInstanceId, persisted.agentDefinitionId);
  // Validate a detached candidate so a rejected update cannot mutate the
  // repository-managed entity before save.
  const entity = scheduledTaskRepo.create();
  Object.assign(entity, persisted);

  applyTaskUpdate(entity, persisted, patch);

  validateSchedule(entity);

  options.signal?.throwIfAborted();
  await scheduledTaskRepo.update(taskId, {
    ...mutableTaskFields(entity),
    executionRevision: () => 'executionRevision + 1',
    nextRetryAt: null,
    nextRunAt: () => 'NULL',
  });
  options.signal?.throwIfAborted();
  const updated = await scheduledTaskRepo.findOneByOrFail({ id: taskId });

  cancelEntry(updated.id);
  if (updated.enabled) await scheduleEntry(updated);

  logger.info('ScheduledTaskManager: task updated', { taskId: entity.id });
  return entityToScheduledTask(updated);
}

/** Atomically validate the complete RPC resource tuple and update one task. */
export async function updateTaskScoped(
  scope: ScheduledTaskRpcScopedTaskRequest,
  patch: ScheduledTaskRpcUpdatePatch,
  options: AgentManagementCallOptions = {},
): Promise<ScheduledTask> {
  if (!scheduledTaskRepo) throw new Error('ScheduledTaskManager not initialized');
  options.signal?.throwIfAborted();
  assertScopedUpdateIdentity(scope, patch);
  const entity = await withAgentTransaction(scheduledTaskRepo.manager.dataSource, async manager => {
    const repository = manager.getRepository(ScheduledTaskEntity);
    const where = scopeWhere(scope);
    const persisted = await repository.findOne({ where });
    options.signal?.throwIfAborted();
    if (!persisted) throw new Error('scheduled_task_scope_unavailable');
    const candidate = applyTaskUpdate(repository.create(), persisted, patch);
    validateSchedule(candidate);
    options.signal?.throwIfAborted();
    const result = await repository.createQueryBuilder()
      .update(ScheduledTaskEntity)
      .set({
        ...mutableTaskFields(candidate),
        executionRevision: () => 'executionRevision + 1',
        nextRetryAt: null,
        nextRunAt: () => 'NULL',
      })
      .where('id = :id', { id: where.id })
      .andWhere('agentInstanceId = :agentInstanceId', { agentInstanceId: where.agentInstanceId })
      .andWhere('agentDefinitionId = :agentDefinitionId', { agentDefinitionId: where.agentDefinitionId })
      .andWhere('executionNodeId = :executionNodeId', { executionNodeId: where.executionNodeId })
      .execute();
    options.signal?.throwIfAborted();
    if (result.affected !== 1) throw new Error('scheduled_task_scope_unavailable');
    const updated = await repository.findOne({ where });
    options.signal?.throwIfAborted();
    if (!updated) throw new Error('scheduled_task_scope_unavailable');
    return updated;
  });
  cancelEntry(entity.id);
  if (entity.enabled) await scheduleEntry(entity);
  logger.info('ScheduledTaskManager: task updated', { taskId: entity.id });
  return entityToScheduledTask(entity);
}

/** Read one task by the same complete scope used for mutations. */
export async function getTaskByScope(
  scope: ScheduledTaskRpcScopedTaskRequest,
  options: AgentManagementCallOptions = {},
): Promise<ScheduledTask | undefined> {
  if (!scheduledTaskRepo) throw new Error('ScheduledTaskManager not initialized');
  options.signal?.throwIfAborted();
  const entity = await scheduledTaskRepo.findOne({ where: scopeWhere(scope) });
  options.signal?.throwIfAborted();
  return entity ? entityToScheduledTask(entity) : undefined;
}

/** Atomically match the full scope before soft-deleting a task. */
export async function removeTaskScoped(
  scope: ScheduledTaskRpcScopedTaskRequest,
  options: AgentManagementCallOptions = {},
): Promise<void> {
  if (!scheduledTaskRepo) throw new Error('ScheduledTaskManager not initialized');
  options.signal?.throwIfAborted();
  await withAgentTransaction(scheduledTaskRepo.manager.dataSource, async manager => {
    const where = scopeWhere(scope);
    const result = await manager.getRepository(ScheduledTaskEntity).createQueryBuilder()
      .update(ScheduledTaskEntity)
      .set({ enabled: false, state: 'cancelled', executionRevision: () => 'executionRevision + 1' })
      .where('id = :id', { id: where.id })
      .andWhere('agentInstanceId = :agentInstanceId', { agentInstanceId: where.agentInstanceId })
      .andWhere('agentDefinitionId = :agentDefinitionId', { agentDefinitionId: where.agentDefinitionId })
      .andWhere('executionNodeId = :executionNodeId', { executionNodeId: where.executionNodeId })
      .execute();
    options.signal?.throwIfAborted();
    if (result.affected !== 1) throw new Error('scheduled_task_scope_unavailable');
  });
  cancelEntry(scope.taskId);
  logger.info('ScheduledTaskManager: task removed', { taskId: scope.taskId });
}

function scopeWhere(scope: ScheduledTaskRpcScopedTaskRequest): Pick<ScheduledTaskEntity, 'id' | 'agentInstanceId' | 'agentDefinitionId' | 'executionNodeId'> {
  return {
    id: scope.taskId,
    agentInstanceId: scope.agentInstanceId,
    agentDefinitionId: scope.agentDefinitionId,
    executionNodeId: scope.executionNodeId,
  };
}

/**
 * A scoped mutation may change task configuration, never its resource identity.
 * Keep this check independent from agent metadata: the authenticated RPC grant
 * and the conditional SQL write are the authorization boundary for an existing
 * task, while a metadata lookup would be a separate, racy existence oracle.
 */
function assertScopedUpdateIdentity(scope: ScheduledTaskRpcScopedTaskRequest, patch: ScheduledTaskRpcUpdatePatch): void {
  if (
    patch.executionNodeId !== undefined && patch.executionNodeId !== scope.executionNodeId
  ) {
    throw new Error('scheduled_task_scope_unavailable');
  }
}

function applyTaskUpdate(
  entity: ScheduledTaskEntity,
  persisted: ScheduledTaskEntity,
  input: ScheduledTaskRpcUpdatePatch,
): ScheduledTaskEntity {
  Object.assign(entity, persisted);
  if (input.schedule !== undefined) {
    entity.schedule = input.schedule;
    entity.scheduleKind = input.schedule.kind;
  }
  if (input.name !== undefined) entity.name = input.name;
  if (Object.hasOwn(input, 'payload')) entity.payload = input.payload ?? null;
  if (input.enabled !== undefined) entity.enabled = input.enabled;
  if (input.enabled !== undefined) entity.state = input.enabled ? 'active' : 'paused';
  if (Object.hasOwn(input, 'executionNodeLabel')) entity.executionNodeLabel = input.executionNodeLabel ?? null;
  if (Object.hasOwn(input, 'activeHoursStart')) entity.activeHoursStart = input.activeHoursStart ?? null;
  if (Object.hasOwn(input, 'activeHoursEnd')) entity.activeHoursEnd = input.activeHoursEnd ?? null;
  return entity;
}

function mutableTaskFields(entity: ScheduledTaskEntity): Partial<ScheduledTaskEntity> {
  return {
    occurrenceId: null,
    occurrenceScheduledFor: null,
    occurrenceAttempt: 0,
    consecutiveFailures: 0,
    name: entity.name,
    scheduleKind: entity.scheduleKind,
    schedule: entity.schedule,
    payload: entity.payload,
    enabled: entity.enabled,
    state: entity.state,
    executionNodeLabel: entity.executionNodeLabel,
    deleteAfterRun: entity.deleteAfterRun,
    activeHoursStart: entity.activeHoursStart,
    activeHoursEnd: entity.activeHoursEnd,
    maxRuns: entity.maxRuns,
  };
}

/** Remove a task (stops timer and deletes from DB). */
export async function removeTask(taskId: string): Promise<void> {
  cancelEntry(taskId);
  if (scheduledTaskRepo) {
    await scheduledTaskRepo.update(taskId, { enabled: false, state: 'cancelled', executionRevision: () => 'executionRevision + 1' });
  }
  logger.info('ScheduledTaskManager: task removed', { taskId });
}

/** List all active in-memory tasks. */
export async function getActiveTasks(options: ListScheduledTasksOptions = {}): Promise<ScheduledTask[]> {
  if (!scheduledTaskRepo) return [];
  const states = options.states?.length ? options.states : ['active', 'paused'];
  return (await scheduledTaskRepo.find({
    where: {
      state: In(states),
      ...(options.executionNodeIds?.length ? { executionNodeId: In(options.executionNodeIds) } : {}),
    },
    order: { updated: 'DESC' },
  })).map(entityToScheduledTask);
}

/** List tasks for a specific agent instance. */
export async function getActiveTasksForAgent(
  agentInstanceId: string,
  options: ListScheduledTasksOptions = {},
): Promise<ScheduledTask[]> {
  if (!scheduledTaskRepo) return [];
  const states = options.states?.length ? options.states : ['active', 'paused'];
  return (await scheduledTaskRepo.find({
    where: {
      agentInstanceId,
      state: In(states),
      ...(options.executionNodeIds?.length ? { executionNodeId: In(options.executionNodeIds) } : {}),
    },
    order: { updated: 'DESC' },
  })).map(entityToScheduledTask);
}

interface LocalScheduledTaskCursor {
  version: 1;
  agentInstanceId: string;
  executionNodeId: string;
  states: ScheduledTask['state'][];
  revision: string;
  after: { updatedAt: string; id: string };
}

/** Exact Core management page backed by the private SQLite keyset below. */
export async function getScheduledTaskPageForAgent(
  agentInstanceId: string,
  options: ListScheduledTasksOptions = {},
): Promise<ScheduledTaskPage> {
  if (!getLocalSchedulingIdentity) throw new Error('scheduled_task_identity_unavailable');
  options.signal?.throwIfAborted();
  const identity = await getLocalSchedulingIdentity();
  options.signal?.throwIfAborted();
  const defaultStates: ScheduledTaskState[] = ['active', 'paused'];
  const states: ScheduledTaskState[] = [...(options.states?.length ? options.states : defaultStates)].sort();
  const cursor = options.cursor === undefined
    ? undefined
    : decodeLocalScheduledTaskCursor(options.cursor, agentInstanceId, identity.peerId, states);
  const page = await getDurableScheduledTasksPageForAgent({
    agentInstanceId,
    executionNodeId: identity.peerId,
    states,
    limit: options.limit ?? 100,
    ...(cursor === undefined ? {} : { after: cursor.after, expectedRevision: cursor.revision }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  const maxBytes = options.maxBytes ?? 256 * 1024;
  const items: ScheduledTask[] = [];
  let nextCursor: string | undefined;
  for (let index = 0; index < page.items.length; index += 1) {
    const item = page.items[index];
    if (!item?.updatedAt) throw new Error('scheduled_task_page_missing_updated_at');
    const hasMoreAfter = index + 1 < page.items.length || page.next !== undefined;
    const candidateCursor = hasMoreAfter
      ? encodeLocalScheduledTaskCursor({
        version: 1,
        agentInstanceId,
        executionNodeId: identity.peerId,
        states,
        revision: page.revision,
        after: { updatedAt: item.updatedAt, id: item.id },
      })
      : undefined;
    const candidate: ScheduledTaskPage = {
      items: [...items, item],
      ...(candidateCursor === undefined ? {} : { nextCursor: candidateCursor }),
      hasMoreAfter,
      partial: false,
      sources: [{ executionNodeId: identity.peerId, state: 'online', fromCache: false }],
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes) break;
    items.push(item);
    nextCursor = candidateCursor;
  }
  if (page.items.length > 0 && items.length === 0) throw new Error('scheduled_task_page_item_exceeds_byte_budget');
  return {
    items,
    ...(nextCursor === undefined ? {} : { nextCursor }),
    hasMoreAfter: nextCursor !== undefined,
    partial: false,
    sources: [{ executionNodeId: identity.peerId, state: 'online', fromCache: false }],
  };
}

function encodeLocalScheduledTaskCursor(cursor: LocalScheduledTaskCursor): string {
  return Buffer.from(JSON.stringify(cursor)).toString('base64url');
}

function decodeLocalScheduledTaskCursor(
  value: string,
  agentInstanceId: string,
  executionNodeId: string,
  states: ScheduledTask['state'][],
): LocalScheduledTaskCursor {
  if (!/^[A-Za-z0-9_-]{1,2048}$/u.test(value)) throw new TypeError('invalid scheduled task cursor');
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    throw new TypeError('invalid scheduled task cursor');
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) throw new TypeError('invalid scheduled task cursor');
  const cursor = decoded as LocalScheduledTaskCursor;
  if (
    Object.keys(cursor).some(key => !['version', 'agentInstanceId', 'executionNodeId', 'states', 'revision', 'after'].includes(key)) ||
    cursor.version !== 1 || cursor.agentInstanceId !== agentInstanceId || cursor.executionNodeId !== executionNodeId ||
    !Array.isArray(cursor.states) || cursor.states.length !== states.length || cursor.states.some((state, index) => state !== states[index]) ||
    typeof cursor.revision !== 'string' || !cursor.revision || !cursor.after || typeof cursor.after.id !== 'string' ||
    typeof cursor.after.updatedAt !== 'string'
  ) throw new TypeError('invalid scheduled task cursor');
  return cursor;
}

/**
 * Read one stable, bounded RPC page directly from SQLite. The revision covers
 * every state in the scoped agent/device set, so an archive or other mutation
 * invalidates an older cursor instead of silently skipping or duplicating a
 * row. Concurrent inserts are handled the same way.
 */
async function getDurableScheduledTasksPageForAgent(
  input: {
    agentInstanceId: string;
    executionNodeId: string;
    states: ScheduledTask['state'][];
    limit: number;
    after?: DurableScheduledTaskPagePosition;
    expectedRevision?: string;
    signal?: AbortSignal;
  },
): Promise<DurableScheduledTaskPage> {
  if (!scheduledTaskRepo) throw new Error('ScheduledTaskManager not initialized');
  input.signal?.throwIfAborted();
  if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100) {
    throw new Error('scheduled_task_invalid_page_limit');
  }
  if (input.states.length < 1 || input.states.length > 5 || new Set(input.states).size !== input.states.length) {
    throw new Error('scheduled_task_invalid_states');
  }
  if (input.after && (!input.after.id || !Number.isFinite(new Date(input.after.updatedAt).getTime()))) {
    throw new Error('scheduled_task_invalid_cursor');
  }

  await ensureScheduledTaskRevisionSchema(scheduledTaskRepo);
  input.signal?.throwIfAborted();
  return withAgentTransaction(scheduledTaskRepo.manager.dataSource, async manager => {
    input.signal?.throwIfAborted();
    const repository = manager.getRepository(ScheduledTaskEntity);
    const revisionRows = await manager.query<Array<{ revision?: number | string }>>(
      'SELECT revision FROM scheduled_task_revision WHERE id = 1',
    );
    input.signal?.throwIfAborted();
    const revisionValue = revisionRows[0]?.revision;
    const revision = typeof revisionValue === 'number' || typeof revisionValue === 'string'
      ? String(revisionValue)
      : '0';
    if (input.expectedRevision !== undefined && input.expectedRevision !== revision) {
      throw new Error('scheduled_task_cursor_stale');
    }

    const query = repository.createQueryBuilder('task')
      .where('task.agentInstanceId = :agentInstanceId', { agentInstanceId: input.agentInstanceId })
      .andWhere('task.executionNodeId = :executionNodeId', { executionNodeId: input.executionNodeId })
      .andWhere('task.state IN (:...states)', { states: input.states })
      .orderBy('task.updated', 'DESC')
      .addOrderBy('task.id', 'DESC')
      .take(input.limit + 1);
    if (input.after) {
      query.andWhere(
        '(task.updated < :afterUpdated OR (task.updated = :afterUpdated AND task.id < :afterId))',
        { afterUpdated: new Date(input.after.updatedAt), afterId: input.after.id },
      );
    }
    const rows = await query.getMany();
    input.signal?.throwIfAborted();
    const hasMore = rows.length > input.limit;
    const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
    const last = pageRows.at(-1);
    return {
      items: pageRows.map(entityToScheduledTask),
      revision,
      ...(hasMore && last
        ? { next: { updatedAt: last.updated.toISOString(), id: last.id } }
        : {}),
    };
  });
}

const revisionSchemaManagers = new WeakSet<object>();

async function ensureScheduledTaskRevisionSchema(repository: Repository<ScheduledTaskEntity>): Promise<void> {
  const manager = repository.manager;
  if (revisionSchemaManagers.has(manager)) return;
  await manager.query(
    'CREATE TABLE IF NOT EXISTS scheduled_task_revision (id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL)',
  );
  await manager.query('INSERT OR IGNORE INTO scheduled_task_revision (id, revision) VALUES (1, 0)');
  for (const operation of ['INSERT', 'UPDATE', 'DELETE']) {
    await manager.query(
      `CREATE TRIGGER IF NOT EXISTS scheduled_task_revision_${operation.toLowerCase()} AFTER ${operation} ON scheduled_tasks BEGIN UPDATE scheduled_task_revision SET revision = revision + 1 WHERE id = 1; END`,
    );
  }
  revisionSchemaManagers.add(manager);
}

/** Stop all timers (for app shutdown). */
export function stopAllScheduledTasks(): void {
  execution?.stopAll();
  execution = undefined;
  for (const [id] of activeEntries) cancelEntry(id);
  logger.info('ScheduledTaskManager: all tasks stopped');
}

/** Get next N run times for a cron expression (for UI preview). */
export function getCronPreviewDates(expression: string, timezone?: string, count = 3): string[] {
  try {
    return previewScheduledTaskCron(expression, { count, ...(timezone === undefined ? {} : { timezone }) });
  } catch {
    return [];
  }
}

/**
 * Cancel all tasks for an agent instance (used on closeAgent / deleteAgent).
 */
export async function cancelTasksForAgent(agentInstanceId: string): Promise<void> {
  execution?.cancelConversation(agentInstanceId);
  for (const [id, entry] of activeEntries) {
    if (entry.task.agentInstanceId === agentInstanceId) {
      cancelEntry(id);
    }
  }
  if (scheduledTaskRepo) {
    await scheduledTaskRepo.update(
      { agentInstanceId, state: 'active' },
      { enabled: false, state: 'cancelled', executionRevision: () => 'executionRevision + 1' },
    );
  }
}

// Definition heartbeats keep their completion-relative cadence. Migrated
// conversations restore the transferred cursor instead of deriving another timer.

import type { AgentHeartbeatConfig } from 'memeloop';

/**
 * Start a heartbeat for an agent instance.
 */
export function startHeartbeat(
  agentId: string,
  agentDefinitionId: string,
  config: AgentHeartbeatConfig,
  agentInstanceService: IAgentInstanceService,
  options?: { createdBy?: string; nextRunAt?: string },
): void {
  const scope = fence?.scope(agentId);
  if (scope && (scope.phase !== 'committed' || options?.createdBy === 'agent-definition')) return;
  cancelEntry(`__heartbeat:${agentId}`);
  if (!config.enabled) {
    fence?.rememberHeartbeat(agentId);
    return;
  }

  const intervalMs = Math.max(config.intervalSeconds, 60) * 1000;
  const message = config.message || '[Heartbeat] Periodic check-in. Review your tasks and take any pending actions.';

  const entry: RuntimeEntry = {
    task: { id: `__heartbeat:${agentId}`, agentInstanceId: agentId },
    controller: new AbortController(),
    heartbeat: {
      conversationId: agentId,
      agentDefinitionId,
      config: { ...config },
      nextRunAt: options?.nextRunAt ?? new Date(Date.now() + intervalMs).toISOString(),
    },
  };
  activeEntries.set(entry.task.id, entry);

  const scheduleNext = (first = false): void => {
    if (activeEntries.get(entry.task.id) !== entry || fence?.blocked(agentId)) return;
    if (!first) entry.heartbeat.nextRunAt = new Date(Date.now() + intervalMs).toISOString();
    fence?.rememberHeartbeat(agentId, entry.heartbeat);
    const delay = Math.max(0, Date.parse(entry.heartbeat.nextRunAt) - Date.now());
    entry.timeoutHandle = setTimeout(() => {
      if (activeEntries.get(entry.task.id) !== entry || fence?.blocked(agentId)) return;
      if (Date.parse(entry.heartbeat.nextRunAt) > Date.now()) {
        scheduleNext(true);
        return;
      }
      entry.running = run().finally(() => {
        entry.running = undefined;
        scheduleNext();
      });
    }, Math.min(delay, 2_147_000_000));
    entry.timeoutHandle.unref?.();
  };

  const run = async (): Promise<void> => {
    if (activeEntries.get(entry.task.id) !== entry) return;
    try {
      if (!withinActiveHours(config, new Date())) return;
      const fireIdentity = entry.heartbeat.nextRunAt;
      await agentInstanceService.executeLocalAgentMessage({
        target: { kind: 'local' },
        provenance: {
          conversationId: agentId,
          definitionId: agentDefinitionId,
          requestId: `heartbeat:${agentId}:${fireIdentity}:request`,
          turnId: `heartbeat:${agentId}:${fireIdentity}:turn`,
        },
        message: `[Heartbeat] ${message}`,
      }, { signal: entry.controller.signal });
    } catch (error: unknown) {
      if (!entry.controller.signal.aborted) logger.error('Heartbeat failed to send message', { error, agentId });
    }
  };

  scheduleNext(true);
  logger.info('Heartbeat started', { agentId, intervalMs, createdBy: options?.createdBy ?? 'agent-definition' });
}

/** Stop heartbeat for an agent instance. */
export function stopHeartbeat(agentId: string): void {
  cancelEntry(`__heartbeat:${agentId}`);
  fence?.rememberHeartbeat(agentId);
}

function resumeHeartbeat(beat: ScheduleHeartbeat) {
  startHeartbeat(beat.conversationId, beat.agentDefinitionId, beat.config, agentInstanceServiceReference!, { createdBy: 'handoff', nextRunAt: beat.nextRunAt });
}

/** Private host port; not registered as a model tool or remotely callable RPC. */
export function desktopScheduleRuntime() {
  if (!scheduledTaskRepo || !fence || !getLocalSchedulingIdentity) throw new Error('schedule_handoff_storage_unavailable');
  return {
    repository: scheduledTaskRepo,
    fence,
    identity: getLocalSchedulingIdentity,
    project: entityToScheduledTask,
    getExecution,
    requireDurableAgentInstance,
    resumeHeartbeat,
    heartbeat: (id: string) => activeEntries.get(`__heartbeat:${id}`),
    interrupted: (task: ScheduledTask) => execution?.interrupted(task) ?? false,
    stop: async (id: string) => {
      const beat = activeEntries.get(`__heartbeat:${id}`);
      cancelEntry(`__heartbeat:${id}`);
      await Promise.all([execution?.stopConversation(id), beat?.running]);
    },
  };
}
