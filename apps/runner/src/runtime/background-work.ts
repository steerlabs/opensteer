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
  /** The agent detached it from its engine. It ends with that, but no restart waits for it. */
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

/** What a person reads. The program that listens on a port says so itself, with its folder. */
const shown = (running: ReadonlyMap<string, Running>) => {
  const port = running.get(listenerId)?.label.slice(listenerLabel.length);
  const items = [...running.values()];
  return port && items.some((item) => item.detached && item.label.endsWith(`, port ${port}`))
    ? items.filter(({ id }) => id !== listenerId)
    : items;
};

/** Whether a restart has to wait for what runs. */
const holds = ({ running }: Session) => [...running.values()].some(({ detached }) => !detached);

const listenerId = "runner:listener";
const listenerLabel = "Server listening on port ";
const askAgainMs = 10 * 60_000;
/** Stands for programs that a look could not name, so that a Stop reaches them, too. */
const unclearId = "runner:unclear";
const unclearHoldsMs = 5 * 60_000;
const outputMaxBytes = 4096;
/** Tasks whose empty list is said again to a new connection, the latest ones. */
const clearedMax = 500;

/**
 * What tasks left running after their replies. The Home holds the list of what runs now, replaced
 * whole by each later one. A report is told once: it stays owed until the Home has it.
 */
export class BackgroundWork {
  readonly #sessions = new Map<string, Session>();
  readonly #latest = new Map<ThreadId, Snapshot>();
  /** Empty lists already sent: a line that was dead by then took them all the same. */
  readonly #cleared = new Map<ThreadId, Snapshot>();
  readonly #reports = new Map<string, { readonly report: Report; readonly since: number }>();
  /** Those a later Runner tells again by itself. */
  readonly #onDisk = new Set<string>();
  readonly #send: (report: Snapshot | Report) => Promise<void> | undefined;
  #sequence = 0;
  #retry: NodeJS.Timeout | undefined;
  #ask: NodeJS.Timeout | undefined;

  readonly #settled: (reportId: string) => void;

  constructor(
    send: (report: Snapshot | Report) => Promise<void> | undefined,
    /** The Home has this report, or a Stop took it back. */
    settled: (reportId: string) => void = () => undefined,
  ) {
    this.#send = send;
    this.#settled = settled;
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
          label: scrub(event.label).slice(0, 500).toWellFormed(),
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
        this.tell(
          {
            reportId: event.wakeId ?? randomUUID(),
            threadId,
            runId: previous.runId,
            text: scrub(event.wake).slice(0, 16_000).toWellFormed(),
            wakes: true,
          },
          false,
          previous.since,
        );
    };
  }

  /** Only what runs, and what it is called, is worth telling the Home as it changes. */
  #run(session: Session, item: Omit<Running, "runId" | "since">) {
    const previous = session.running.get(item.id);
    const { runId = session.runId, since = this.#sequence + 1 } = previous ?? {};
    session.running.set(item.id, { ...item, runId, since });
    if (previous?.label !== item.label || previous.kind !== item.kind) this.#publish(session);
  }

  #publish({ threadId, running }: Pick<Session, "threadId" | "running">) {
    const snapshot: Snapshot = {
      type: "runner.background-work",
      threadId,
      sequence: ++this.#sequence,
      items: shown(running)
        .slice(-backgroundWorkMaxItems)
        .map(({ id, kind, label }) => ({ id, kind, label })),
    };
    this.#latest.set(threadId, snapshot);
    this.#cleared.delete(threadId);
    this.#deliver(snapshot);
    // The Home answers a list with a stop once its task may not work here any more.
    this.#ask ??= setInterval(() => {
      for (const current of this.#latest.values()) this.#deliver(current);
    }, askAgainMs).unref();
  }

  /** Tells a task something of its work, until the Home has it. With `onDisk` a restart may come. */
  tell(report: Omit<Report, "type">, onDisk = false, since = 0) {
    if (onDisk) this.#onDisk.add(report.reportId);
    const owed: Report = { ...report, type: "runner.background-report" };
    this.#reports.set(owed.reportId, { report: owed, since });
    this.#deliver(owed);
    this.#retry ??= setInterval(() => {
      for (const { report: pending } of this.#reports.values()) this.#deliver(pending);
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
        ) {
          this.#latest.delete(message.threadId);
          this.#cleared.set(message.threadId, message);
          if (this.#cleared.size > clearedMax)
            this.#cleared.delete(this.#cleared.keys().next().value!);
        }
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
        label: listenerLabel + current,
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
   * If that names nothing yet, and `more` than the engine is known to run, it says so.
   */
  async follow(
    scope: string,
    look: () => Promise<readonly { readonly id: string; readonly program: string }[] | undefined>,
    more = false,
  ): Promise<void> {
    const session = this.#sessions.get(scope);
    if (!session || session.ending) return;
    const found = await look().catch(() => undefined);
    // A look that began before its engine's end may come back when all has ended already.
    if (this.#sessions.get(scope) !== session || session.ending) return;
    if (!found && more && ![...session.running.values()].some(({ detached }) => detached))
      this.#run(session, {
        id: unclearId,
        kind: "command",
        label: "Programs that could not be checked",
        output: "",
        lastActivity: Date.now(),
        detached: true,
      });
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
          label: session.scrub(program).slice(0, 500).toWellFormed(),
          output: "",
          lastActivity: session.running.get(id)?.lastActivity ?? Date.now(),
          detached: true,
        });
    }
    clearTimeout(session.detachedCheck);
    if (!found || [...session.running.values()].some(({ detached }) => detached))
      session.detachedCheck = setTimeout(() => void this.follow(scope, look), 30_000).unref();
  }

  /**
   * Whether ending this engine would end a program with it. All of them are in its task's list,
   * where a Stop reaches them. What could not be checked counts for a short while only.
   */
  keepsEngine(scope: string): boolean {
    const running = this.#sessions.get(scope)?.running.values() ?? [];
    return [...running].some(
      ({ id, lastActivity }) => id !== unclearId || Date.now() - lastActivity < unclearHoldsMs,
    );
  }

  /** The latest Run of `threadId` whose engine still stands, and none once it was stopped. */
  runOf(threadId: ThreadId): RunId | undefined {
    return [...this.#sessions.values()].findLast(
      (session) => session.threadId === threadId && session.state === "live",
    )?.runId;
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
    return !this.owesEnds();
  }

  /** Whether something ended that only this process can still tell the Home, whatever else runs. */
  owesEnds(): boolean {
    return (
      [...this.#latest.values()].some(({ items }) => items.length === 0) ||
      [...this.#reports.keys()].some((id) => !this.#onDisk.has(id))
    );
  }

  /** Quiet work keeps its engine, but may let the computer sleep. */
  holdsComputer(includeListeners = true) {
    const cutoff = Date.now() - runBackgroundMaxMs;
    for (const { running } of this.#sessions.values())
      for (const { detached, id, lastActivity } of running.values())
        if (!detached && (includeListeners || id !== listenerId) && lastActivity > cutoff)
          return true;
    return false;
  }

  replay() {
    for (const snapshot of this.#latest.values()) this.#deliver(snapshot);
    for (const snapshot of this.#cleared.values()) this.#deliver(snapshot);
    for (const { report } of this.#reports.values()) this.#deliver(report);
  }

  acknowledge(id: string) {
    this.#reports.delete(id);
    this.#onDisk.delete(id);
    this.#settled(id);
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
    for (const { report, since } of this.#reports.values())
      if (
        report.wakes &&
        report.threadId === threadId &&
        (through === undefined || since <= through)
      )
        this.acknowledge(report.reportId);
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
    const lost = shown(session.running);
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
            ? "Stopped."
            : reason,
        lost,
      ),
      wakes: false,
    });
    // What may still run stays in the list until its end is proven (`ended`).
    if (proven) this.#publish(session);
  }

  /** The end of what `threadId` had running is proven now, where it could not be before. */
  ended(threadId: ThreadId) {
    const live = [...this.#sessions.values()].some((session) => session.threadId === threadId);
    if (!live && this.#latest.get(threadId)?.items.length)
      this.#publish({ threadId, running: new Map() });
  }

  /** The Home finds what was lost by this boot's end, and tells the task. */
  close() {
    clearInterval(this.#retry);
    clearInterval(this.#ask);
    for (const { detachedCheck, listener } of this.#sessions.values()) {
      clearTimeout(listener);
      clearTimeout(detachedCheck);
    }
    this.#sessions.clear();
    this.#latest.clear();
    this.#cleared.clear();
    this.#reports.clear();
  }
}
