import { reconcileTaskWorkRow } from "./task-work-state.js";
import { personalShellMaxTasks, type ScopedHostMessage } from "@opensteer/protocol/personal-sync";

type Frame = Extract<
  ScopedHostMessage,
  { type: "host.snapshot" | "host.changes" | "host.synchronized" }
>;
type ShellSnapshot = Extract<
  Extract<Frame, { type: "host.snapshot" }>["snapshot"],
  { tasks: unknown }
>;
type Task = ShellSnapshot["tasks"][number];
type TaskChange = Task | { readonly id: string; readonly removed: true };
type Visit = ShellSnapshot["visits"][number];

/**
 * The shell is the latest snapshot's rows plus every upsert since. Lists are sorted locally from
 * fields the rows carry; nothing here asks the Host to resend the shell.
 */
interface ShellState {
  readonly history: number;
  readonly generation: number;
  readonly through: string | null;
  readonly synchronized: boolean;
  readonly snapshot: ShellSnapshot | null;
  readonly tasks: ReadonlyMap<string, Task>;
  readonly taskChanges: readonly TaskChange[];
  readonly visits: ReadonlyMap<string, Visit>;
}

const emptyShell: ShellState = {
  history: 0,
  generation: 0,
  through: null,
  synchronized: false,
  snapshot: null,
  tasks: new Map(),
  taskChanges: [],
  visits: new Map(),
};

function newer(prior: { readonly revision: string } | undefined, revision: string) {
  return !prior || BigInt(prior.revision) < BigInt(revision);
}

export class PersonalShellStore {
  readonly #listeners = new Set<() => void>();
  readonly #taskSequences = new WeakMap<Task, string>();
  #state = emptyShell;

  getSnapshot = () => this.#state;

  taskSequence(row: Task) {
    return this.#taskSequences.get(row);
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  begin(generation: number, retain: boolean) {
    if (generation <= this.#state.generation) return;
    this.#replace({
      ...(retain ? this.#state : emptyShell),
      taskChanges: emptyShell.taskChanges,
      generation,
      history: this.#state.history,
      synchronized: false,
    });
  }

  /** Starts a new history for the same viewer, as when the Host's sequence moved back. */
  resetHistory() {
    this.#replace({ ...this.#state, history: this.#state.history + 1, through: null });
  }

  apply(frame: Frame) {
    const old = this.#state;
    if (
      frame.subscriptionId !== "shell" ||
      frame.scope.kind !== "shell" ||
      frame.generation !== old.generation
    )
      return false;
    switch (frame.type) {
      case "host.synchronized": {
        if (old.through !== frame.throughSequence) return false;
        const snapshot =
          old.snapshot && frame.shellProgress
            ? { ...old.snapshot, ...frame.shellProgress }
            : old.snapshot;
        if (!old.synchronized || snapshot !== old.snapshot)
          this.#replace({ ...old, snapshot, synchronized: true });
        return true;
      }
      case "host.snapshot": {
        // After `host.synchronized` a snapshot is the Host's inline repair of this scope.
        if (!("tasks" in frame.snapshot)) return false;
        const snapshot = frame.snapshot;
        const tasks = new Map(
          snapshot.tasks.map((task) => {
            this.#taskSequences.set(task, frame.throughSequence);
            return [task.id, task];
          }),
        );
        this.#replace({
          ...old,
          through: frame.throughSequence,
          snapshot,
          tasks,
          taskChanges: emptyShell.taskChanges,
          visits: new Map(snapshot.visits.map((visit) => [visit.threadId, visit])),
        });
        return true;
      }
      case "host.changes": {
        if (
          frame.fromSequence !== old.through ||
          BigInt(frame.throughSequence) <= BigInt(frame.fromSequence)
        )
          return false;
        let tasks: Map<string, Task> | undefined;
        const taskChanges: TaskChange[] = [];
        let visits: Map<string, Visit> | undefined;
        let snapshot =
          old.snapshot && frame.shellProgress
            ? { ...old.snapshot, ...frame.shellProgress }
            : old.snapshot;
        for (const change of frame.changes) {
          const id = change.entityId;
          switch (change.entityKind) {
            case "task": {
              const prior = (tasks ?? old.tasks).get(id);
              if (change.operation === "remove") {
                taskChanges.push({ id, removed: true });
                if (prior) (tasks ??= new Map(old.tasks)).delete(id);
              } else {
                const next = reconcileTaskWorkRow(
                  prior,
                  prior && this.taskSequence(prior),
                  change.value,
                  change.sequence,
                );
                if (next.row !== prior) {
                  this.#taskSequences.set(next.row, next.sequence);
                  taskChanges.push(next.row);
                  (tasks ??= new Map(old.tasks)).set(id, next.row);
                }
              }
              break;
            }
            case "visit": {
              const prior = (visits ?? old.visits).get(id);
              if (change.operation === "remove") {
                if (prior) (visits ??= new Map(old.visits)).delete(id);
              } else if (newer(prior, change.value.revision))
                (visits ??= new Map(old.visits)).set(id, change.value);
              break;
            }
            case "main-computer":
              if (snapshot)
                snapshot = {
                  ...snapshot,
                  mainComputer: change.operation === "remove" ? undefined : change.value,
                };
              break;
          }
        }
        this.#replace({
          ...old,
          through: frame.throughSequence,
          snapshot,
          tasks: tasks ?? old.tasks,
          taskChanges: taskChanges.length ? taskChanges : emptyShell.taskChanges,
          visits: visits ?? old.visits,
        });
        return true;
      }
    }
  }

  checkpoint(state = this.#state): ShellSnapshot | undefined {
    const { snapshot } = state;
    if (!snapshot) return;
    // Changes add rows to those of the Host's cut. Finished tasks go first: a cut holds only open
    // ones, and Done is read by itself. A resume replays only what came after its cursor, so
    // where the open ones alone don't fit, the last complete checkpoint stays.
    const tasks =
      state.tasks.size <= personalShellMaxTasks
        ? state.tasks
        : new Map([...state.tasks].filter(([, { doneAt }]) => doneAt === null));
    if (tasks.size > personalShellMaxTasks) return;
    const visits = [...state.visits.values()];
    return {
      ...snapshot,
      tasks: [...tasks.values()],
      activeTaskIds: snapshot.activeTaskIds.filter((id) => tasks.has(id)),
      recentTaskIds: snapshot.recentTaskIds.filter((id) => tasks.has(id)),
      // Those of the tasks saved last, so none of them reads as unseen.
      visits: [
        ...visits.filter(({ threadId }) => !tasks.has(threadId)),
        ...visits.filter(({ threadId }) => tasks.has(threadId)),
      ].slice(-256),
    };
  }

  #replace(state: ShellState) {
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
}
