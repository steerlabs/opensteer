import type { SDKMessage, SDKTaskNotificationMessage } from "@anthropic-ai/claude-agent-sdk";
import type { HarnessBackgroundEvent, HarnessSessionContext } from "@opensteer/harness";
import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";

type Report = NonNullable<HarnessSessionContext["onBackgroundWork"]>;
type RunningItem = Extract<HarnessBackgroundEvent, { type: "running" }>;
type Outcome = Extract<HarnessBackgroundEvent, { type: "ended" }>["outcome"];

/** A scheduled wake-up or `/loop` or cron job, as Claude's Stop hook lists it. */
export interface ClaudeSessionCron {
  readonly id: string;
  readonly schedule: string;
  readonly recurring: boolean;
  readonly prompt: string;
  /** Not in the SDK's types; absent, the job is never taken as the reason for a turn. */
  readonly next_fire_at?: number;
}

interface TrackedCron {
  readonly itemId: string;
  readonly cron: ClaudeSessionCron;
  readonly dueAt: number;
}

/** A turn Claude started by itself between Runs, with everything it has sent so far. */
interface HeldTurn {
  readonly wakeId: string;
  readonly frames: SDKMessage[];
  answered: boolean;
}

/**
 * Claude starts the turn for finished work within a fraction of a second. Work
 * whose turn has not started after this ends without waking the task; a later
 * turn wakes it anyway.
 */
const nativeTurnGraceMs = 5_000;
/** Claude Code spreads wake-ups by firing some up to this much early. */
const earlyFireMarginMs = 120_000;
const outputTailBytes = 2_000;

/**
 * What a Claude process keeps between Runs: commands and monitors nobody waits
 * on, scheduled jobs, and the turns Claude starts by itself for them. Claude
 * announces no reason with such a turn, so the reason is the work that just
 * ended, a job that is due, or a running monitor.
 */
export class ClaudeSessionWork {
  readonly #report: () => Report | undefined;
  readonly #items = new Map<string, RunningItem>();
  /** Every task that ever left its Run: its late frames are never a later Run's. */
  readonly #left = new Set<string>();
  readonly #finished = new Map<
    string,
    { readonly outcome: Outcome; readonly summary: string; readonly output?: string }
  >();
  #finishedTimer: NodeJS.Timeout | undefined;
  readonly #crons = new Map<string, TrackedCron>();
  #occurrence = 0;
  #held: HeldTurn[] = [];
  readonly #takenWakes = new Set<string>();

  constructor(report: () => Report | undefined) {
    this.#report = report;
  }

  /** Whether ending the process now would lose something. */
  get active(): boolean {
    return this.#items.size > 0 || this.#crons.size > 0 || this.holding;
  }

  /** Whether Claude has started, or is about to start, a turn no Run has taken. */
  get holding(): boolean {
    return this.#held.length > 0 || this.#finished.size > 0;
  }

  owns(taskId: string): boolean {
    return this.#left.has(taskId);
  }

  isRunning(taskId: string): boolean {
    return this.#items.has(taskId) && !this.#finished.has(taskId);
  }

  runningIds(): readonly string[] {
    return [...this.#items.keys()].filter((id) => this.isRunning(id));
  }

  /** A command or monitor stays behind as its Run ends. */
  leave(taskId: string, item: Omit<RunningItem, "id" | "type">): void {
    const running: RunningItem = { ...item, id: taskId, type: "running" };
    this.#left.add(taskId);
    this.#items.set(taskId, running);
    this.#report()?.(running);
  }

  /** The scheduled jobs Claude lists as each of its turns ends, all of them every time. */
  schedule(crons: readonly ClaudeSessionCron[]): void {
    const listed = new Set(crons.map(({ id }) => id));
    for (const [id, { dueAt, itemId }] of this.#crons) {
      if (listed.has(id)) continue;
      this.#crons.delete(id);
      const fired = Date.now() >= dueAt - earlyFireMarginMs;
      this.#report()?.({ id: itemId, outcome: fired ? "completed" : "cancelled", type: "ended" });
    }
    for (const cron of crons) {
      const known = this.#crons.get(cron.id);
      const dueAt = cron.next_fire_at ?? Number.POSITIVE_INFINITY;
      if (known) this.#crons.set(cron.id, { ...known, cron, dueAt });
      else this.#trackCron(cron, dueAt);
    }
  }

  /**
   * A task that stayed behind ended. Inside a Run, Claude tells itself about it
   * there; between Runs the turn it starts for it wakes the task.
   */
  async finish(message: SDKTaskNotificationMessage, insideRun: boolean): Promise<void> {
    const item = this.#items.get(message.task_id);
    if (!item || this.#finished.has(message.task_id)) return;
    const output = await readTail(message.output_file);
    const ended = {
      outcome:
        message.status === "completed"
          ? ("completed" as const)
          : message.status === "failed"
            ? ("failed" as const)
            : ("cancelled" as const),
      summary: message.summary || `${item.label} ended`,
      ...(output ? { output } : {}),
    };
    this.#finished.set(message.task_id, ended);
    if (insideRun || this.#openTurn()) this.settleFinished();
    else {
      this.#finishedTimer ??= setTimeout(() => this.settleFinished(), nativeTurnGraceMs);
      this.#finishedTimer.unref();
    }
  }

  /** Reports what ended without a turn of its own, once nothing more can wake for it. */
  settleFinished(wake?: { readonly wake: string; readonly wakeId: string }): void {
    clearTimeout(this.#finishedTimer);
    this.#finishedTimer = undefined;
    let owed = wake;
    for (const [id, { outcome, output }] of this.#finished) {
      this.#items.delete(id);
      this.#report()?.({ id, outcome, ...(output ? { output } : {}), ...owed, type: "ended" });
      owed = undefined;
    }
    this.#finished.clear();
  }

  /** Keeps a frame of a turn no Run has taken; false when the frame is none. */
  hold(message: SDKMessage): boolean {
    let turn = this.#openTurn();
    if (!turn) {
      if (!startsTurn(message)) return false;
      turn = { answered: false, frames: [], wakeId: randomUUID() };
      this.#held.push(turn);
      this.#wake(turn.wakeId);
    }
    turn.frames.push(message);
    if (message.type === "result") turn.answered = true;
    return true;
  }

  /** Whether a Run or steered input only announces a turn Claude has already started. */
  took(wakeId: string | undefined): boolean {
    return (
      wakeId !== undefined &&
      (this.#takenWakes.has(wakeId) || this.#held.some((turn) => turn.wakeId === wakeId))
    );
  }

  /** Hands every held turn to the Run that starts first, in the order Claude ran them. */
  take(): { readonly frames: readonly SDKMessage[]; readonly turns: number } {
    this.settleFinished();
    const held = this.#held;
    this.#held = [];
    for (const { wakeId } of held) this.#takenWakes.add(wakeId);
    return { frames: held.flatMap(({ frames }) => frames), turns: held.length };
  }

  /** The process is gone, and everything it kept with it. */
  end(): void {
    clearTimeout(this.#finishedTimer);
    this.#finishedTimer = undefined;
    this.#held = [];
    const report = this.#report();
    for (const id of this.#items.keys())
      report?.({ id, outcome: this.#finished.get(id)?.outcome ?? "cancelled", type: "ended" });
    for (const { itemId } of this.#crons.values())
      report?.({ id: itemId, outcome: "cancelled", type: "ended" });
    this.#items.clear();
    this.#finished.clear();
    this.#crons.clear();
  }

  #openTurn(): HeldTurn | undefined {
    const last = this.#held.at(-1);
    return last && !last.answered ? last : undefined;
  }

  #trackCron(cron: ClaudeSessionCron, dueAt: number): void {
    // Each time a job comes due is an item of its own, so every one can wake the task.
    const itemId = `scheduled:${cron.id}:${(this.#occurrence += 1)}`;
    this.#crons.set(cron.id, { cron, dueAt, itemId });
    this.#report()?.({ id: itemId, kind: "scheduled", label: cronLabel(cron), type: "running" });
  }

  /** Says why Claude started a turn by itself, on the item that caused it. */
  #wake(wakeId: string): void {
    const report = this.#report();
    const summary = [...this.#finished.values()][0]?.summary;
    if (summary !== undefined) {
      this.settleFinished({ wake: summary, wakeId });
      return;
    }
    const now = Date.now();
    const soonest = [...this.#crons.values()].sort((a, b) => a.dueAt - b.dueAt)[0];
    const monitor = [...this.#items.values()].find((item) => item.kind === "monitor");
    if (soonest && now >= soonest.dueAt - (monitor ? 0 : earlyFireMarginMs)) {
      const { cron, itemId } = soonest;
      this.#crons.delete(cron.id);
      const wake = `${cronLabel(cron)}: ${cron.prompt}`;
      report?.({ id: itemId, outcome: "completed", type: "ended", wake, wakeId });
      if (cron.recurring) this.#trackCron(cron, Number.POSITIVE_INFINITY);
      return;
    }
    // A monitor's event ends nothing, so the turn it caused is an item of its own.
    const label = monitor ? `${monitor.label} reported an event` : "Claude continued by itself";
    const id = `turn:${wakeId}`;
    report?.({ id, kind: monitor ? "monitor" : "scheduled", label, type: "running" });
    report?.({ id, outcome: "completed", type: "ended", wake: label, wakeId });
  }
}

function cronLabel(cron: ClaudeSessionCron): string {
  return cron.recurring ? `Scheduled job (${cron.schedule})` : "Scheduled wake-up";
}

/** The first root frame of a turn. Claude echoes a control request's effect as a replay, in none. */
function startsTurn(message: SDKMessage): boolean {
  if (message.type === "system") return message.subtype === "init";
  if (message.type === "user" && "isReplay" in message && message.isReplay) return false;
  return (
    (message.type === "user" || message.type === "assistant" || message.type === "stream_event") &&
    !message.parent_tool_use_id
  );
}

async function readTail(path: string | undefined): Promise<string | undefined> {
  if (!path) return undefined;
  const file = await open(path, "r").catch(() => undefined);
  if (!file) return undefined;
  try {
    const { size } = await file.stat();
    const length = Math.min(size, outputTailBytes);
    const buffer = Buffer.alloc(length);
    await file.read(buffer, 0, length, size - length);
    return (
      buffer
        .toString("utf8")
        .replace(/^\uFFFD+/u, "")
        .trim() || undefined
    );
  } catch {
    return undefined;
  } finally {
    await file.close();
  }
}
