import type { HostSnapshot, TaskEntry, TaskListState, ThreadSummary } from "./client.js";
import type { ThreadView } from "./thread-state.js";

export function applyThreadView<T extends ThreadSummary>(thread: T, view: ThreadView): T {
  for (const key of Object.keys(view) as (keyof ThreadView)[]) {
    if (view[key] !== thread[key]) return { ...thread, ...view };
  }
  return thread;
}

/** Thread state follows every held copy without replacing its reply preview or Request count. */
export function withThreadState<Snapshot extends HostSnapshot>(
  snapshot: Snapshot,
  viewOf: (thread: ThreadSummary) => ThreadView,
): Snapshot {
  const threadState = <T extends ThreadSummary>(thread: T): T =>
    applyThreadView(thread, viewOf(thread));
  const entries = (held: readonly TaskEntry[]): readonly TaskEntry[] => {
    const updated = held.map((entry) => {
      const thread = threadState(entry.thread);
      if (
        entry.failureCode !== undefined &&
        thread.failureCode !== undefined &&
        entry.failureCode !== thread.failureCode
      )
        return { ...entry, thread, failureCode: thread.failureCode };
      return thread === entry.thread ? entry : { ...entry, thread };
    });
    return updated.every((entry, index) => entry === held[index]) ? held : updated;
  };
  const taskList = (held: TaskListState): TaskListState => {
    const updated = entries(held.entries);
    return updated === held.entries ? held : { ...held, entries: updated };
  };
  const threads = snapshot.threads.map(threadState);
  const tasks = snapshot.tasks ? taskList(snapshot.tasks) : null;
  const activeTasks = entries(snapshot.activeTasks);
  const doneTasks = Object.fromEntries(
    Object.entries(snapshot.doneTasks).map(([key, held]) => [key, taskList(held)]),
  );
  const assignments = Object.fromEntries(
    Object.entries(snapshot.assignments).map(([id, assignment]) => {
      const held = threads.find(({ id }) => id === assignment.workerThread.id);
      const workerThread =
        held &&
        (held.title !== assignment.workerThread.title ||
          held.icon !== assignment.workerThread.icon ||
          held.color !== assignment.workerThread.color)
          ? { ...assignment.workerThread, title: held.title, icon: held.icon, color: held.color }
          : assignment.workerThread;
      return [
        id,
        workerThread === assignment.workerThread ? assignment : { ...assignment, workerThread },
      ];
    }),
  );
  return {
    ...snapshot,
    threads: threads.every((thread, index) => thread === snapshot.threads[index])
      ? snapshot.threads
      : threads,
    assignments: Object.entries(assignments).every(
      ([id, assignment]) => assignment === snapshot.assignments[id],
    )
      ? snapshot.assignments
      : assignments,
    tasks,
    activeTasks,
    doneTasks: Object.entries(doneTasks).every(([key, held]) => held === snapshot.doneTasks[key])
      ? snapshot.doneTasks
      : doneTasks,
  };
}
