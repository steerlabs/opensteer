import { OpensteerError } from "@opensteer/core";
import {
  isTaskInboxFull,
  type AutomationFailureStore,
  type PendingAutomationFailure,
} from "@opensteer/database";
import type { CommandService } from "@opensteer/orchestration";
import { DeadlineDrain, retryWithBackoff } from "@opensteer/shared/deadlineDrain";

type FailureStore = Pick<
  AutomationFailureStore,
  "listDue" | "nextDeadline" | "retryLater" | "settle"
>;

/**
 * Tells the task an automation works for that it stopped: its one scheduled
 * run failed, or it was paused after repeated failures. That is its anchor, or
 * the nearest listed task above an automation that runs in its own task. The
 * message wakes that task's agent, whose reply is what reaches the person — the same
 * way an answered Request continues the Thread that asked it.
 */
export class AutomationFailureService {
  readonly #commands: Pick<CommandService, "enqueueThreadInput">;
  readonly #onError: (error: unknown) => void;
  readonly #store: FailureStore;
  readonly #drains: DeadlineDrain;

  constructor(options: {
    readonly commands: Pick<CommandService, "enqueueThreadInput">;
    readonly onError: (error: unknown) => void;
    readonly store: FailureStore;
  }) {
    this.#commands = options.commands;
    this.#onError = options.onError;
    this.#store = options.store;
    this.#drains = new DeadlineDrain({ drain: () => this.#drainOnce(), onError: this.#onError });
  }

  start(): void {
    this.#drains.start();
  }

  notify(): void {
    this.#drains.wake();
  }

  close(): Promise<void> {
    return this.#drains.close();
  }

  async #drainOnce(): Promise<Date | null | typeof retryWithBackoff> {
    const due = await this.#store.listDue();
    // A notice whose write fails does not end the batch: the rest still get
    // their turn, and the failures are thrown together so the pass retries.
    const failures: unknown[] = [];
    for (const notice of due) {
      try {
        await this.#deliver(notice);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "Automation notices failed");
    // Every listed notice was settled or given a durable retry time, so a pass
    // that listed some made progress. One that listed none while a notice is
    // still due (one the listing cannot reach) backs off instead of spinning.
    const next = await this.#store.nextDeadline();
    return due.length === 0 && next && next.getTime() <= Date.now() ? retryWithBackoff : next;
  }

  async #deliver(notice: PendingAutomationFailure): Promise<void> {
    try {
      const delivered = await this.#commands.enqueueThreadInput({
        content: [{ text: noticeText(notice), type: "text" }],
        idempotencyKey: `automation-failure:${notice.id}`,
        policy: "queue",
        requestedBy: notice.createdBy,
        source: { kind: "automation", noticeId: notice.id, triggerId: notice.triggerId },
        threadId: notice.destinationThreadId,
      });
      await this.#store.settle({
        id: notice.id,
        reason:
          delivered.disposition === "cancelled" ? "The anchor Thread refused the message" : null,
      });
    } catch (error) {
      if (error instanceof OpensteerError && !error.retryable && !isTaskInboxFull(error)) {
        await this.#store.settle({ id: notice.id, reason: failureReason(error) });
        return;
      }
      await this.#store.retryLater({ error: failureReason(error), id: notice.id });
      this.#onError(error);
    }
  }
}

/** What the agent reads: which automation stopped, where it runs, why, and that it will not run. */
function noticeText(notice: PendingAutomationFailure): string {
  const automation =
    notice.destinationThreadId === notice.anchorThreadId
      ? `The automation "${notice.triggerName}"`
      : `The automation "${notice.triggerName}", which runs in its own task ${JSON.stringify(notice.anchorThreadTitle)} (${notice.anchorThreadId}),`;
  if (notice.reason === "outcome-unknown") {
    // Opensteer cannot know whether the script's effects happened, and running
    // it again is the agent's decision, not something to do silently.
    const headline = /^Automation script exited with code\b/iu.test(notice.detail)
      ? `${automation} ended without saying whether its effect happened during its only scheduled run, so its outcome is unknown. It was not run again.`
      : /^Outcome unknown: the computer reconnected without this firing/iu.test(notice.detail)
        ? `${automation} lost contact with its computer during its only scheduled run, so its outcome is unknown. It may not have finished, and it will not run again on its own.`
        : `${automation} has no confirmed result for its scheduled run. Its outcome is unknown. Opensteer did not retry it.`;
    return [
      headline,
      "",
      `Check what it already did, then run it again with opensteer_automation_control action "run_now" (automationId ${notice.triggerId}) if it still needs to happen.`,
      "",
      `Detail: ${JSON.stringify(notice.detail)}`,
    ].join("\n");
  }
  if (notice.reason === "started-unknown") {
    return `${automation} has an unknown outcome. Opensteer does not know whether its effect happened, so it was not run again. Check what happened before starting any more work.\n\nDetail: ${JSON.stringify(notice.detail)}`;
  }
  if (notice.reason === "final-occurrence-interrupted") {
    return [
      `${automation} was interrupted on its only scheduled run when Opensteer restarted or its computer disconnected. It may not have finished, and it will not run again on its own.`,
      "",
      `Check what it already did, then run it again with opensteer_automation_control action "run_now" (automationId ${notice.triggerId}) if it still needs to happen.`,
      "",
      `Detail: ${JSON.stringify(notice.detail)}`,
    ].join("\n");
  }
  if (notice.reason === "started-failing") {
    return `${automation} started failing. It is still active.\n\nIts latest error, as reported: ${JSON.stringify(notice.detail)}`;
  }
  if (notice.reason === "skipped-after-move") {
    return `${automation} did not catch up the run that came due while Opensteer was moving to another computer. It is still active.\n\nDetail: ${JSON.stringify(notice.detail)}`;
  }
  if (notice.reason === "skipped-after-restore") {
    return `${automation} did not catch up the runs it missed while Opensteer was being restored from a backup. It is still active.\n\nDetail: ${JSON.stringify(notice.detail)}`;
  }
  if (notice.reason === "skipped-overdue") {
    return `${automation} skipped the runs that came due more than a day ago, while Opensteer could not start anything. It is still active.\n\nDetail: ${JSON.stringify(notice.detail)}`;
  }
  if (notice.reason === "overran-schedule") {
    return `${automation} was still running when its next scheduled run came due, so one waiting run was queued and further overlapping ticks collapse into it. It is still active.\n\nDetail: ${JSON.stringify(notice.detail)}`;
  }
  if (notice.reason === "watch-halted") {
    return `${automation} stopped and will not restart on its own because Opensteer could not verify that every process from its previous run ended. Check its computer for any leftover processes, then pause and resume the automation to start a fresh run.\n\nDetail: ${JSON.stringify(notice.detail)}`;
  }
  if (notice.reason === "watch-crash-loop") {
    return `${automation} keeps stopping and restarting. It is still active and retrying with backoff.\n\nLatest exit and error: ${JSON.stringify(notice.detail)}`;
  }
  const ended =
    notice.reason === "final-occurrence-failed"
      ? `${automation} failed on its only scheduled run, so it will not run again.`
      : `${automation} was paused after repeated failures and will not run again until it is fixed and resumed.`;
  // The program's own words are quoted as data, so they read as its error and
  // never as something Opensteer is saying.
  return `${ended}\n\nIts error, as the program reported it: ${JSON.stringify(notice.detail)}`;
}

function failureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "Automation failure delivery failed";
  return message.trim().slice(0, 500) || "Automation failure delivery failed";
}
