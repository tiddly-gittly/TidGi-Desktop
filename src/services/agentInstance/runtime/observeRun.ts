import { AGENT_RUN_RECONCILE_INTERVAL_MS } from '@/constants/agent';
import type { MemeLoopRunStatus, MemeLoopRuntime } from 'memeloop';
import { concatMap, distinctUntilChanged, filter, firstValueFrom, fromEvent, Observable, takeUntil, takeWhile } from 'rxjs';

type Run = Pick<MemeLoopRunStatus, 'conversationId' | 'runId'>;

function pending(status: MemeLoopRunStatus | undefined) {
  return status?.state === 'accepted' || status?.state === 'queued' || status?.state === 'running';
}

/** Subscribe before reading SQLite, including when resuming a previously accepted run. */
export function observeRun(
  runtime: Pick<MemeLoopRuntime, 'subscribeToUpdates'>,
  { conversationId, runId }: Run,
  read: (id: string) => Promise<MemeLoopRunStatus | undefined>,
) {
  return new Observable<void>(subscriber => {
    let started = false;
    const unsubscribe = runtime.subscribeToUpdates(conversationId, update => {
      if (!('runId' in update) || update.runId !== runId || update.type === 'checkpoint-accepted') return;
      if (update.type === 'agent-step') {
        if (started) return;
        started = true;
      }
      subscriber.next();
    });
    // A different executor can finish a recovered run without a local runtime event.
    const timer = setInterval(() => {
      subscriber.next();
    }, AGENT_RUN_RECONCILE_INTERVAL_MS);
    subscriber.next();
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }).pipe(
    concatMap(async () => {
      const status = await read(runId);
      return status?.conversationId === conversationId ? status : undefined;
    }),
    distinctUntilChanged((a, b) => a?.state === b?.state),
    takeWhile(pending, true),
  );
}

export async function waitForTerminalRun(
  updates: Observable<MemeLoopRunStatus | undefined>,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const stream = signal ? updates.pipe(takeUntil(fromEvent(signal, 'abort'))) : updates;
  const status = await firstValueFrom(stream.pipe(filter(value => !pending(value))), { defaultValue: undefined });
  signal?.throwIfAborted();
  if (!status) throw new Error('durable_agent_run_disappeared');
  return status;
}
