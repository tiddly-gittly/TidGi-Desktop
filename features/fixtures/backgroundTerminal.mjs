/* global setTimeout:readonly */
// This runs inside the packaged app's script worker, not in the Cucumber process.
// Keep the worker source executable without a TypeScript transpilation step.
/**
 * @typedef {import('memeloop').BackgroundTaskView} Task
 * @typedef {Awaited<ReturnType<import('memeloop').BackgroundTaskService['get']>>} TaskDetails
 * @typedef {Awaited<ReturnType<import('memeloop').BackgroundTaskService['list']>>} TaskPage
 * @typedef {{sessionId: string, output: string}} TerminalOutput
 * @typedef {{'terminal-start': Task, 'terminal-get-output': string | TerminalOutput, 'background-task-cancel': Task}} Replies
 * @param {{tools: {
 *   call(name: 'background-task-read', input: {taskId: string}): Promise<TaskDetails>;
 *   call(name: 'background-task-read', input: {cursor?: string, limit?: number}): Promise<TaskPage>;
 *   call<K extends keyof Replies>(name: K, input: object): Promise<Replies[K]>;
 * }}} context
 */
export default async function checkTerminals({ tools }) {
  /** @param {string} taskId */
  const get = taskId => tools.call('background-task-read', { taskId });
  /** @param {Task} task */
  const cancel = ({ taskId, revision }) => tools.call('background-task-cancel', { taskId, revision });
  /**
   * @param {Task[]} items
   * @param {string} id
   */
  const find = (items, id) => items.find(task => task.taskId === id && task.kind === 'terminal');
  /**
   * @param {string} description
   * @param {() => Promise<TaskDetails | false | undefined>} check
   */
  async function waitFor(description, check) {
    const deadline = Date.now() + 60_000;
    do {
      const value = await check();
      if (value) return value;
      await new Promise(resolve => setTimeout(resolve, 750));
    } while (Date.now() < deadline);
    throw new Error(`Timed out waiting for ${description}`);
  }

  // The SDK unwraps the tool result. Cold startup of the first process must not
  // consume any of the time available to observe and cancel the second one.
  /** @type {Task | undefined} */
  let active;
  try {
    const fast = await tools.call('terminal-start', { command: 'node', args: ['-p', "['TIDGI', 6 * 7].join('_')"], label: 'E2E finish' });
    active = fast;
    if (!fast.taskId) throw new Error('Expected a short-command receipt');
    const completed = await waitFor('short command to finish', async () => {
      const { items } = await tools.call('background-task-read', {});
      return find(items, fast.taskId)?.state === 'finished' && get(fast.taskId);
    });
    active = undefined;
    const { result } = completed;
    if (completed.taskId !== fast.taskId || completed.state !== 'finished' || !result?.ok || result.exitCode !== 0) {
      throw new Error(`Short command failed: ${JSON.stringify(completed)}`);
    }
    const output = result.summary.trim().split('\n').at(-1);
    if (output !== 'TIDGI_42') throw new Error(`Unexpected command output: ${String(output)}`);

    // Also bound the child lifetime if the worker is terminated before finally.
    const slow = await tools.call('terminal-start', {
      command: 'node',
      args: ['-e', "console.log('TIDGI_READY'); setTimeout(() => {}, 120000)"],
      label: 'E2E cancel',
      timeoutMs: 130_000,
    });
    active = slow;
    if (!slow.taskId || slow.taskId === fast.taskId) throw new Error('Expected two distinct task receipts');
    const running = await waitFor('the target process to report readiness', async () => {
      const pending = await get(slow.taskId);
      if (pending.state !== 'active') throw new Error(`Target stopped before cancellation: ${pending.state}`);
      if (!pending.resourceId) return;
      const raw = await tools.call('terminal-get-output', { sessionId: pending.resourceId });
      const stdout = typeof raw === 'string' ? /** @type {TerminalOutput} */ (JSON.parse(raw)) : raw;
      if (stdout.sessionId === pending.resourceId && stdout.output.trim() === 'TIDGI_READY') return pending;
    });
    // Binding the terminal session is private and must not invalidate the receipt.
    if (running.taskId !== slow.taskId || running.revision !== slow.revision) throw new Error('Start receipt changed during binding');
    const cancelled = await cancel(slow);
    if (cancelled.taskId !== slow.taskId || cancelled.state !== 'cancelled' || cancelled.ok !== false) throw new Error('Cancellation was not confirmed');
    active = undefined;
    const stopped = await get(slow.taskId);
    if (
      stopped.taskId !== slow.taskId || stopped.resourceId !== running.resourceId || stopped.state !== 'cancelled' ||
      stopped.result?.ok !== false || stopped.result.summary !== 'Cancelled'
    ) throw new Error(`Invalid cancellation receipt: ${JSON.stringify(stopped)}`);
    const { items } = await tools.call('background-task-read', {});
    const finished = find(items, fast.taskId);
    const target = find(items, slow.taskId);
    if (finished?.state !== 'finished' || finished.ok !== true || target?.state !== 'cancelled' || target.ok !== false) {
      throw new Error(`Unexpected final task states: ${JSON.stringify(items)}`);
    }
    /** @param {Task['state']} state */
    const count = state => items.filter(task => task.kind === 'terminal' && task.state === state).length;
    return `${output}; exit=${String(result.exitCode)}; finished=${String(count('finished'))}; cancelled=${String(count('cancelled'))}`;
  } finally {
    if (active?.taskId) {
      const task = await get(active.taskId);
      if (task.state === 'active') await cancel(task);
    }
  }
}
