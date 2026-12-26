import { HostClientRequestError, type HostClient, type HostSnapshot } from "./client.js";
import { assignmentPresentation } from "./assignment-presentation.js";
import { hostSnapshotStore } from "./host-snapshot-store.js";
import { heldThread, taskCanBeDone } from "./task-list.js";
import { threadStopTarget } from "./thread-activity.js";
import { taskWorkView } from "./task-work-view.js";

export type ReviewedAction =
  | { readonly kind: "stop-node"; readonly threadId: string; readonly nodeId: string }
  | { readonly kind: "stop-run"; readonly threadId: string }
  | { readonly kind: "stop-task"; readonly threadId: string }
  | { readonly kind: "stop-assignment"; readonly assignmentId: string }
  | { readonly kind: "task-done"; readonly threadId: string; readonly done: boolean }
  | { readonly kind: "close-view"; readonly viewId: string; readonly generation: number };

export interface ActionReview {
  readonly action: ReviewedAction;
  readonly current: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
  readonly cancel: () => void;
  /** Single use, including a retained callback after dismissal or a state change. */
  readonly confirm: () => Promise<boolean>;
}

/** A review authorizes exactly the consequence shown, never whatever action replaces it. */
export function reviewHostAction(
  client: HostClient,
  action: ReviewedAction,
  perform: () => Promise<unknown> = () => performAction(client, action),
): ActionReview | null {
  const store = hostSnapshotStore(client);
  const detail = "threadId" in action ? client.getThreadTranscript(action.threadId) : undefined;
  const state = () => actionState(store.getSnapshot(), action, detail?.getSnapshot());
  const expected = state();
  if (expected === null) return null;
  let active = true;
  const current = () => {
    if (active && state() !== expected) active = false;
    return active;
  };
  return {
    action,
    current,
    cancel: () => {
      active = false;
    },
    subscribe: (listener) => {
      const check = () => {
        if (!current()) listener();
      };
      const release = store.subscribe(check);
      const releaseDetail = detail?.subscribe(check);
      return () => {
        release();
        releaseDetail?.();
      };
    },
    confirm: async () => {
      if (!current()) return false;
      active = false;
      try {
        await perform();
        return true;
      } catch (error) {
        // An obsolete action needs no error panel. Current failures still explain themselves.
        if (state() !== expected) return false;
        if (
          error instanceof HostClientRequestError &&
          (error.code === "conflict" || error.code === "not_found")
        ) {
          await client.refresh().catch(() => undefined);
          if (state() !== expected) return false;
        }
        throw error;
      }
    },
  };
}

function actionState(
  snapshot: HostSnapshot,
  action: ReviewedAction,
  detail?: import("./scoped-thread-reader.js").ThreadViewState,
): string | null {
  if (snapshot.connection !== "connected" || snapshot.session !== "authenticated" || !snapshot.user)
    return null;
  const viewer = snapshot.user.id;
  const runQueue = detail?.runQueue ?? snapshot.runQueue;
  const stopTarget = (threadId: string) => {
    const thread = snapshot.threads.find((item) => item.id === threadId);
    return thread ? (threadStopTarget({ thread, runQueue })?.id ?? null) : null;
  };
  switch (action.kind) {
    case "stop-node": {
      const node = detail?.entries.find(
        (entry) => entry.kind === "node" && entry.nodeId === action.nodeId,
      );
      return node?.kind === "node" &&
        node.status === "running" &&
        node.stopSupported &&
        !node.stopping
        ? JSON.stringify([viewer, action, node.runId])
        : null;
    }
    case "stop-run": {
      const runId = stopTarget(action.threadId);
      return runId ? JSON.stringify([viewer, action, runId]) : null;
    }
    case "stop-task": {
      const thread = heldThread(snapshot, action.threadId);
      if (!thread || thread.purpose === "voice") return null;
      const runId = threadStopTarget({ thread, runQueue })?.id ?? null;
      return runId !== null || taskWorkView(thread).stoppable
        ? JSON.stringify([viewer, action, runId])
        : null;
    }
    case "stop-assignment": {
      const assignment = snapshot.assignments[action.assignmentId];
      if (!assignment) return null;
      const presentation = assignmentPresentation(assignment, snapshot);
      return presentation.open && presentation.stopBlocked === null
        ? JSON.stringify([
            viewer,
            action,
            assignment.workerThread.id,
            assignment.currentRunId,
            assignment.currentRunStatus !== null &&
              ["completed", "failed", "interrupted"].includes(assignment.currentRunStatus),
            stopTarget(assignment.workerThread.id),
          ])
        : null;
    }
    case "task-done": {
      const thread = heldThread(snapshot, action.threadId);
      if (
        thread === null ||
        !taskCanBeDone(snapshot, thread) ||
        (thread.doneAt !== null) === action.done
      )
        return null;
      // A chat works on its own, and ending it means the same whether or not it is at work.
      return thread.chat
        ? JSON.stringify([viewer, action])
        : JSON.stringify([
            viewer,
            action,
            thread.doneAt,
            thread.status,
            thread.inputQueuePaused,
            thread.pendingRequests,
            stopTarget(action.threadId),
            Object.values(snapshot.assignments)
              .filter(
                (item) =>
                  item.parentThreadId === action.threadId ||
                  item.workerThread.id === action.threadId,
              )
              .map((item) => [item.id, item.status, item.currentRunId])
              .sort(),
          ]);
    }
    case "close-view": {
      const view = snapshot.machines
        .flatMap((machine) => machine.computerUse?.ownerViews ?? [])
        .find((view) => view.viewId === action.viewId);
      return view && view.generation === action.generation && view.state !== "closed"
        ? JSON.stringify([viewer, action])
        : null;
    }
  }
}

async function performAction(client: HostClient, action: ReviewedAction): Promise<unknown> {
  switch (action.kind) {
    case "stop-node":
      return client.stopNode(action.threadId, action.nodeId);
    case "stop-run":
      return client.stopRun(action.threadId);
    case "stop-task":
      return client.stopTask(action.threadId);
    case "stop-assignment":
      return client.cancelAssignment(action.assignmentId);
    case "task-done":
      return client.setTaskDone(action.threadId, action.done);
    case "close-view":
      return client.closeComputerView(action.viewId, action.generation);
  }
}
