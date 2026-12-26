import type { CopilotSession, SessionEvent } from "@microsoft/copilot-sdk";
import type { HarnessBackgroundEvent, HarnessSessionContext } from "@opensteer/harness";
import { utf8Tail } from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { startsCopilotWork } from "./turn.js";

type Report = NonNullable<HarnessSessionContext["onBackgroundWork"]>;
type Outcome = Extract<HarnessBackgroundEvent, { type: "ended" }>["outcome"];
type Task = Awaited<ReturnType<CopilotSession["rpc"]["tasks"]["list"]>>["tasks"][number];

interface BackgroundShell {
  readonly callId: string | undefined;
  readonly label: string;
  output: string;
}

/** What Copilot sent that no Run has taken: an event, or a question it waits on. */
export type HeldWork =
  | { readonly event: SessionEvent; readonly type: "event" }
  | { readonly cancel: () => void; readonly open: () => void; readonly type: "request" };

interface Wake {
  readonly held: HeldWork[];
  readonly id: string;
  offered: boolean;
}

/** Copilot starts the turn for finished work at once. After this, the work ended without one. */
const wakeGraceMs = 5_000;
const outputTailBytes = 2_000;

/**
 * What a Copilot conversation keeps between Runs: commands left running, and
 * the turns Copilot starts by itself when one ends. Such a turn is held whole
 * until the Home starts the Run that shows it.
 */
export class CopilotSessionWork {
  readonly #report: () => Report | undefined;
  /** The call that started each shell a command was left running in. */
  readonly #calls = new Map<string, string>();
  readonly #shells = new Map<string, BackgroundShell>();
  readonly #taken = new Set<string>();
  /** Commands that ended, until it is known whether Copilot starts a turn for them. */
  readonly #ended = new Map<string, Outcome>();
  #graceTimer: NodeJS.Timeout | undefined;
  #wake: Wake | undefined;

  constructor(report: () => Report | undefined) {
    this.#report = report;
  }

  /** Whether Copilot has started a turn no Run has taken. */
  get holding(): boolean {
    return this.#wake !== undefined;
  }

  /** Remembers the call that left `shellId` running. */
  leftRunning(shellId: string, callId: string): void {
    this.#calls.set(shellId, callId);
  }

  /**
   * Brings the running commands in line with Copilot's own list, the one place
   * that is complete. Inside a Run the agent hears of an end itself; between
   * Runs the turn Copilot starts for it wakes the task.
   */
  reconcile(tasks: readonly Task[], insideRun: boolean): void {
    const running = new Map(
      tasks.flatMap((task) =>
        task.type === "shell" && task.status === "running" && task.executionMode !== "sync"
          ? [[task.id, task] as const]
          : [],
      ),
    );
    for (const [id, task] of running) {
      if (this.#shells.has(id)) continue;
      const shell = {
        callId: this.#calls.get(id),
        label: task.description.trim() || task.command,
        output: "",
      };
      this.#shells.set(id, shell);
      this.#show(id, shell);
    }
    for (const id of this.#shells.keys()) {
      if (running.has(id) || this.#ended.has(id)) continue;
      const status = tasks.find((task) => task.id === id)?.status;
      this.#finish(id, status === "completed" || status === "failed" ? status : "cancelled");
    }
    if (insideRun) this.#settleEnded();
  }

  /** Takes an event that came while no Run was active. */
  hold(event: SessionEvent): void {
    if (event.type === "tool.shell_output") {
      for (const [id, shell] of this.#shells) {
        if (shell.callId !== event.data.toolCallId) continue;
        shell.output = utf8Tail(shell.output + event.data.text, outputTailBytes);
        this.#show(id, shell);
      }
      return;
    }
    const finished =
      event.type === "system.notification" &&
      (event.data.kind.type === "shell_completed" ||
        event.data.kind.type === "shell_detached_completed")
        ? event.data.kind
        : undefined;
    const works = startsCopilotWork(event);
    if (!this.#wake) {
      if (!works && event.type !== "system.notification") return;
      this.#wake = { held: [], id: randomUUID(), offered: false };
    }
    this.#wake.held.push({ event, type: "event" });
    if (finished)
      this.#finish(
        finished.shellId,
        finished.type === "shell_completed" && finished.exitCode ? "failed" : "completed",
      );
    if (works) this.#offer(this.#wake);
  }

  /** Takes a question Copilot asked while no Run was active. */
  holdRequest(request: Extract<HeldWork, { type: "request" }>): void {
    this.#wake ??= { held: [], id: randomUUID(), offered: false };
    this.#wake.held.push(request);
    this.#offer(this.#wake);
  }

  /** Whether an input only announces a turn Copilot has already started. */
  took(wakeId: string | undefined): boolean {
    return wakeId !== undefined && (this.#wake?.id === wakeId || this.#taken.has(wakeId));
  }

  /** Hands what Copilot did by itself to the Run that starts first. */
  take(): readonly HeldWork[] {
    this.#settleEnded();
    const wake = this.#wake;
    this.#wake = undefined;
    if (wake?.offered) this.#taken.add(wake.id);
    return wake?.held ?? [];
  }

  /** The process is gone, and everything it kept with it. */
  end(): void {
    this.#settleEnded();
    for (const held of this.#wake?.held ?? []) if (held.type === "request") held.cancel();
    this.#wake = undefined;
    for (const id of this.#shells.keys()) this.#end(id, "cancelled");
  }

  #finish(id: string, outcome: Outcome): void {
    if (!this.#shells.has(id)) return;
    this.#ended.set(id, outcome);
    this.#graceTimer ??= setTimeout(() => {
      this.#settleEnded();
      if (this.#wake?.offered === false) this.#wake = undefined;
    }, wakeGraceMs);
    this.#graceTimer.unref();
  }

  /** Asks the Home for the Run that shows this turn, on the work that caused it. */
  #offer(wake: Wake): void {
    if (wake.offered) return;
    wake.offered = true;
    const [cause] = this.#ended.keys();
    if (cause !== undefined) {
      this.#settleEnded({ wake: `${this.#shells.get(cause)!.label} finished`, wakeId: wake.id });
      return;
    }
    const label = "GitHub Copilot continued by itself";
    const id = `turn:${wake.id}`;
    this.#report()?.({ id, kind: "scheduled", label, type: "running" });
    this.#report()?.({ id, outcome: "completed", type: "ended", wake: label, wakeId: wake.id });
  }

  /** Reports what ended. The first carries the wake, when there is one. */
  #settleEnded(wake?: { readonly wake: string; readonly wakeId: string }): void {
    clearTimeout(this.#graceTimer);
    this.#graceTimer = undefined;
    let owed = wake;
    for (const [id, outcome] of this.#ended) {
      this.#end(id, outcome, owed);
      owed = undefined;
    }
    this.#ended.clear();
  }

  #end(id: string, outcome: Outcome, wake?: { readonly wake: string; readonly wakeId: string }) {
    const shell = this.#shells.get(id);
    if (!shell) return;
    this.#shells.delete(id);
    this.#calls.delete(id);
    this.#report()?.({
      id,
      outcome,
      ...(shell.output ? { output: shell.output } : {}),
      ...wake,
      type: "ended",
    });
  }

  #show(id: string, { callId, label, output }: BackgroundShell): void {
    this.#report()?.({
      ...(callId ? { callId } : {}),
      id,
      kind: "command",
      label,
      ...(output ? { output } : {}),
      type: "running",
    });
  }
}
