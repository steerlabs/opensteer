import { randomUUID } from "node:crypto";
import {
  backgroundEndedText,
  runBackgroundMaxMs,
  utf8Tail,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import type { HarnessBackgroundEvent } from "@opensteer/harness";
import {
  backgroundWorkMaxItems,
  type BackgroundWorkItem,
  type RunnerOperationalReport,
} from "@opensteer/protocol";

type Snapshot = Extract<RunnerOperationalReport, { type: "runner.background-work" }>;
type Report = Extract<RunnerOperationalReport, { type: "runner.background-report" }>;

interface Running extends BackgroundWorkItem {
  /** The Run that started it, which its report continues. */
  readonly runId: RunId;
  /** The first list it was in. */
  readonly since: number;
  readonly output: string;
  readonly lastActivity: number;
  /** The agent detached it from its engine. It keeps nothing alive: its task only hears of its end. */
  readonly detached?: true;
}

interface Session {
  readonly threadId: ThreadId;
  runId: RunId;
  readonly running: Map<string, Running>;
  state: "live" | "stopping" | "retiring";
  /** Its engine is ending: what runs now is what its task will hear of. */
  ending?: true;
  scrub: (text: string) => string;
  listener?: NodeJS.Timeout;
  detachedCheck?: NodeJS.Timeout;
}

/** Whether the session's engine has to stay for what runs. */
const holds = ({ running }: Session) => [...running.values()].some(({ detached }) => !detached);

const listenerId = "runner:listener";
const outputMaxBytes = 4096;

/**
 * What tasks left running after their replies. The Home holds the list of what runs now, replaced
 * whole by each later one. A report is told once: it stays owed until the Home has it.
 */
export class BackgroundWork {
  readonly #sessions = new Map<string, Session>();
  readonly #latest = new Map<ThreadId, Snapshot>();
  readonly #reports = new Map<string, Report>();
  /** Those a later Runner tells again by itself. */
  readonly #onDisk = new Set<string>();
  readonly #send: (report: Snapshot | Report) => Promise<void> | undefined;
  #sequence = 0;
  #retry: NodeJS.Timeout | undefined;

  constructor(send: (report: Snapshot | Report) => Promise<void> | undefined) {
    this.#send = send;
  }

  bind(
    scope: string,
    { threadId, runId }: { readonly threadId: ThreadId; readonly runId: RunId },
    scrub: (text: string) => string,
    probe?: () => Promise<number | undefined>,
  ) {
    const session: Session = this.#sessions.get(scope) ?? {
      threadId,
      runId,
      running: new Map(),
      state: "live",
      scrub,
    };
    this.#sessions.set(scope, session);
    session.runId = runId;
    session.scrub = scrub;
    session.state = "live";
    delete session.ending;
    return (event: HarnessBackgroundEvent) => {
      if (this.#sessions.get(scope) !== session || session.state !== "live") return;
      const previous = session.running.get(event.id);
      if (event.type === "running") {
        const output =
          event.output === undefined
            ? (previous?.output ?? "")
            : utf8Tail(scrub(event.output), outputMaxBytes);
        this.#run(session, {
          id: event.id,
          kind: event.kind,
          label: scrub(event.label).slice(0, 500),
          output,
          lastActivity: previous && output === previous.output ? previous.lastActivity : Date.now(),
        });
        return;
      }
      if (!previous) return;
      session.running.delete(event.id);
      this.#publish(session);
      // A command can finish after spawning a server of its own.
      if (probe && !holds(session)) {
        void probe()
          .then((port) => {
            if (port && !holds(session)) this.listen(scope, port, probe);
          })
          .catch(() => undefined);
      }
      if (event.wake && event.outcome !== "cancelled")
        this.tell({
          reportId: event.wakeId ?? randomUUID(),
          threadId,
          runId: previous.runId,
          text: scrub(event.wake).slice(0, 16_000),
          wakes: true,
        });
    };
  }

  /** Only what runs, and what it is called, is worth telling the Home as it changes. */
  #run(session: Session, item: Omit<Running, "runId" | "since">) {
    const previous = session.running.get(item.id);
    const { runId = session.runId, since = this.#sequence + 1 } = previous ?? {};
    session.running.set(item.id, { ...item, runId, since });
    if (previous?.label !== item.label || previous.kind !== item.kind) this.#publish(session);
  }

  #publish({ threadId, running }: Session) {
    const snapshot: Snapshot = {
      type: "runner.background-work",
      threadId,
      sequence: ++this.#sequence,
      items: [...running.values()]
        .slice(-backgroundWorkMaxItems)
        .map(({ id, kind, label }) => ({ id, kind, label })),
    };
    this.#latest.set(threadId, snapshot);
    this.#deliver(snapshot);
  }

  /** Tells a task something of its work, until the Home has it. With `onDisk` a restart may come. */
  tell(report: Omit<Report, "type">, onDisk = false) {
    if (onDisk) this.#onDisk.add(report.reportId);
    const owed: Report = { ...report, type: "runner.background-report" };
    this.#reports.set(owed.reportId, owed);
    this.#deliver(owed);
    this.#retry ??= setInterval(() => {
      for (const pending of this.#reports.values()) this.#deliver(pending);
    }, 5000).unref();
  }

  #deliver(message: Snapshot | Report) {
    void this.#send(message)
      ?.then(() => {
        // An empty list the Home has is nothing to say again.
        if (
          message.type === "runner.background-work" &&
          !message.items.length &&
          this.#latest.get(message.threadId) === message
        )
          this.#latest.delete(message.threadId);
      })
      .catch(() => undefined);
  }

  /** Follows a server that no command of the engine stands for, until its port closes. */
  listen(scope: string, port: number, probe: () => Promise<number | undefined>) {
    const session = this.#sessions.get(scope);
    if (!session || session.state !== "live" || session.listener) return;
    const live = () => this.#sessions.get(scope) === session && session.state === "live";
    const follow = (current: number) => {
      this.#run(session, {
        id: listenerId,
        kind: "command",
        label: "Server listening on port " + current,
        output: "",
        lastActivity: session.running.get(listenerId)?.lastActivity ?? Date.now(),
      });
      session.listener = setTimeout(() => {
        void probe().then(
          (next) => {
            if (!live()) return;
            if (next !== undefined) return follow(next);
            delete session.listener;
            session.running.delete(listenerId);
            this.#publish(session);
          },
          () => {
            if (live()) session.listener?.refresh();
          },
        );
      }, 30_000).unref();
    };
    follow(port);
  }

  /**
   * Lists what the agent detached from its engine (`nohup`, `&`, `tmux`) and follows it to its
   * end. It can be ended with the engine at any time, and what is in the list its task hears of,
   * also when this computer starts again. A look that finds no answer leaves the list as it was.
   */
  async follow(
    scope: string,
    look: () => Promise<readonly { readonly id: string; readonly program: string }[] | undefined>,
  ): Promise<void> {
    const session = this.#sessions.get(scope);
    if (!session || session.ending) return;
    const found = await look().catch(() => undefined);
    // A look that began before its engine's end may come back when all has ended already.
    if (this.#sessions.get(scope) !== session || session.ending) return;
    if (found) {
      const ids = new Set(found.map(({ id }) => id));
      let ended = false;
      for (const { id, detached } of session.running.values())
        if (detached && !ids.has(id)) ended = session.running.delete(id);
      if (ended) this.#publish(session);
      for (const { id, program } of found)
        this.#run(session, {
          id,
          kind: "command",
          label: session.scrub(program).slice(0, 500),
          output: "",
          lastActivity: session.running.get(id)?.lastActivity ?? Date.now(),
          detached: true,
        });
    }
    clearTimeout(session.detachedCheck);
    if (!found || [...session.running.values()].some(({ detached }) => detached))
      session.detachedCheck = setTimeout(() => void this.follow(scope, look), 30_000).unref();
  }

  running(scope: string) {
    const session = this.#sessions.get(scope);
    return !!session && holds(session);
  }

  /** The latest output of everything `threadId` has running. */
  read(threadId: ThreadId) {
    return [...this.#sessions.values()]
      .filter((session) => session.threadId === threadId)
      .flatMap(({ running }) => [...running.values()])
      .slice(-backgroundWorkMaxItems)
      .map(({ id, output }) => ({ id, text: output }));
  }

  /** Even a silent server, or an answer waiting for acknowledgment, needs this process. */
  canRestart() {
    for (const session of this.#sessions.values()) if (holds(session)) return false;
    // Only what an agent detached is still listed then. It ends with this process, and is told so.
    const told = [...this.#latest.values()].every(({ items }) => items.length > 0);
    return told && [...this.#reports.keys()].every((id) => this.#onDisk.has(id));
  }

  /** Quiet work keeps its engine, but may let the computer sleep. */
  holdsComputer() {
    const cutoff = Date.now() - runBackgroundMaxMs;
    for (const { running } of this.#sessions.values())
      for (const { detached, lastActivity } of running.values())
        if (!detached && lastActivity > cutoff) return true;
    return false;
  }

  replay() {
    for (const snapshot of this.#latest.values()) this.#deliver(snapshot);
    for (const report of this.#reports.values()) this.#deliver(report);
  }

  acknowledge(id: string) {
    this.#reports.delete(id);
    this.#onDisk.delete(id);
    if (this.#reports.size) return;
    clearInterval(this.#retry);
    this.#retry = undefined;
  }

  /**
   * Whoever stopped the task wants nothing more from what it had running (in list `through`, or
   * now): none of it wakes the task. False when all of that has ended.
   */
  stop(threadId: ThreadId, through?: number): boolean {
    const sessions = [...this.#sessions.values()].filter(
      (session) =>
        session.threadId === threadId &&
        (through === undefined ||
          [...session.running.values()].some(({ since }) => since <= through)),
    );
    for (const session of sessions) session.state = "stopping";
    for (const report of this.#reports.values())
      if (report.wakes && report.threadId === threadId) this.acknowledge(report.reportId);
    return sessions.length > 0;
  }

  /** An engine may report cancellation as it closes. The Runner knows why it closed. */
  retiring(scope: string) {
    const session = this.#sessions.get(scope);
    if (!session) return;
    if (session.state === "live") session.state = "retiring";
    session.ending = true;
    clearTimeout(session.detachedCheck);
  }

  /** The session ended, and what it had running with it, which its agent does not know. */
  retire(scope: string, proven: boolean, reason = "Stopped because the AI session ended.") {
    const session = this.#sessions.get(scope);
    if (!session) return;
    this.#sessions.delete(scope);
    clearTimeout(session.listener);
    clearTimeout(session.detachedCheck);
    const lost = [...session.running.values()];
    if (!lost.length) return;
    session.running.clear();
    this.tell({
      reportId: randomUUID(),
      threadId: session.threadId,
      runId: lost[0]!.runId,
      text: backgroundEndedText(
        !proven
          ? "Stopping this could not be confirmed. It may still be running on this computer."
          : session.state === "stopping"
            ? "Stopped with the task."
            : reason,
        lost,
      ),
      wakes: false,
    });
    this.#publish(session);
  }

  /** The Home finds what was lost by this boot's end, and tells the task. */
  close() {
    clearInterval(this.#retry);
    for (const { detachedCheck, listener } of this.#sessions.values()) {
      clearTimeout(listener);
      clearTimeout(detachedCheck);
    }
    this.#sessions.clear();
    this.#latest.clear();
    this.#reports.clear();
  }
}
