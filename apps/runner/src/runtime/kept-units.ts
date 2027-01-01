import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import {
  backgroundEndedText,
  RunIdSchema,
  ThreadIdSchema,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { keptServicesMaxItems, type KeptService } from "@opensteer/protocol";
import { syncDirectory } from "@opensteer/shared/privateFiles";
import { z } from "zod";
import type { BackgroundWork } from "./background-work.js";
import {
  executionScopeVariable,
  linuxPrograms,
  listLinuxProcesses,
} from "./execution-containment.js";

/** Names the task in every command it runs, so also in a unit that `systemd-run -E` hands it to. */
export const taskVariable = "OPENSTEER_TASK";

const origin = { runId: RunIdSchema, threadId: ThreadIdSchema };
const noteSchema = z.strictObject({
  machineBootId: z.string(),
  units: z.array(z.strictObject({ ...origin, since: z.string().optional(), name: z.string() })),
  /** Told until the Home has it, through any restart of the Runner. */
  owed: z.array(z.strictObject({ ...origin, reportId: z.uuid(), text: z.string() })),
});
type Note = z.infer<typeof noteSchema>;
/** A Run, and when it began by this computer's clock. A note of an older Runner has no time. */
type NotedRun = Pick<Note["units"][number], "runId" | "since">;

interface Unit {
  readonly name: string;
  readonly threadId: ThreadId;
  /** Its program, folder and port, for people. */
  readonly label?: string;
}
type NamedUnit = Pick<Unit, "name" | "threadId">;
/** The list for the Home, and whether there are more than it holds. */
interface KeptServiceList {
  readonly services: readonly KeptService[];
  readonly more?: true;
}
const same = (left: NamedUnit) => (right: NamedUnit) =>
  left.name === right.name && left.threadId === right.threadId;

/**
 * What tasks keep running beyond their engines, as units of their person's systemd. A restart of
 * the Runner leaves them alone, but Linux ends them when it restarts, and nothing else knows whose
 * they were. They are noted on disk, and after such a restart each task is told what it lost. The
 * Home has the list of what runs now, sent whole whenever it changes, and can end one of them.
 */
export class KeptUnits {
  readonly #file: string;
  readonly #background: Pick<BackgroundWork, "tell">;
  readonly #list: () => Promise<readonly Unit[] | undefined>;
  readonly #end: (name: string, until: AbortSignal) => Promise<unknown>;
  readonly #send: (list: KeptServiceList) => void;
  /** The last list a look found, and what of it was sent. */
  #services: KeptServiceList | undefined;
  #sent: string | undefined;
  readonly #lifetime = new AbortController();
  readonly #lastRuns = new Map<ThreadId, NotedRun>();
  /** Runs that began before a look had found what their tasks' Runs before them set up: `after` it. */
  readonly #begun = new Map<ThreadId, { readonly run: NotedRun; readonly after: number }>();
  /** How many looks were asked for, and the latest of them that had an answer. */
  #looks = 0;
  #answered = 0;
  #next: Promise<void> | undefined;
  #note: Note;
  #missed: readonly Unit[] = [];
  #work: Promise<void>;
  #timer: NodeJS.Timeout | undefined;
  /** Whether the timer waits because a Run ended. */
  #due = false;
  /** The last look found no answer, or it could not be noted: nobody knows what runs. */
  #unanswered = false;
  #closed = false;

  constructor(options: {
    readonly file: string;
    readonly background: Pick<BackgroundWork, "tell">;
    readonly machineBootId: string;
    readonly list?: () => Promise<readonly Unit[] | undefined>;
    readonly end?: (name: string, until: AbortSignal) => Promise<unknown>;
    /** Takes the whole list for the Home, which can be away. */
    readonly send?: (list: KeptServiceList) => void;
  }) {
    this.#file = options.file;
    this.#background = options.background;
    this.#list = options.list ?? listUnits;
    this.#end = options.end ?? endUnit;
    this.#send = options.send ?? (() => undefined);
    this.#note = { machineBootId: options.machineBootId, units: [], owed: [] };
    this.#work = this.#open().catch(() => undefined);
  }

  /** A Run begins: what its task sets up from here on is this Run's, whichever look finds it. */
  began(threadId: ThreadId, runId: RunId): void {
    const after = this.#due && !this.#next ? this.#looks + 1 : this.#looks;
    const run = { runId, since: new Date().toISOString() };
    if (this.#answered >= after) this.#lastRuns.set(threadId, run);
    else this.#begun.set(threadId, { run, after });
  }

  /** A Run is over: looks soon what its task keeps running. One look serves many Runs. */
  look(threadId: ThreadId, runId: RunId): void {
    this.#over(threadId, runId);
    if (this.#due || this.#closed) return;
    this.#due = true;
    this.#wait(2_000);
  }

  /**
   * The same at once, for a Home that keeps the list: it has it before it hears that the Run is
   * over, so nobody is told that all has ended while this still runs.
   */
  lookNow(threadId: ThreadId, runId: RunId): Promise<void> {
    this.#over(threadId, runId);
    return this.#look();
  }

  /** While nobody has looked since a Run before, what is found next can still be that one's. */
  #over(threadId: ThreadId, runId: RunId) {
    if (this.#begun.has(threadId) || this.#lastRuns.get(threadId)?.runId === runId) return;
    this.#lastRuns.set(threadId, { runId });
  }

  /** What was sent last may not have arrived. It goes again with the next look or connection. */
  unsent(): void {
    this.#sent = undefined;
  }

  /** A Home is connected: it is sent what runs, after a first look if there was none. */
  replay(): void {
    this.#sent = undefined;
    if (this.#services) this.#publish();
    else if (!this.#closed) void this.#look();
  }

  /**
   * Ends one unit, if it still is that task's. What the next look finds is the evidence. One that
   * would not end is named to the Home again with a later look, not at once.
   */
  stop(threadId: ThreadId, name: string): Promise<void> {
    const asked = { name, threadId };
    return this.#then(async () => {
      const unit = (await this.#list())?.find(same(asked));
      if (unit) await this.#end(name, this.#lifetime.signal).catch(() => undefined);
      const left = await this.#list();
      if (!left) return;
      if (left.some(same(asked))) {
        this.#sent = undefined;
        await this.#keep(left, false);
        return;
      }
      const runId = this.#runOf(asked)?.runId;
      // Ended on purpose: a restart of the computer later is not what ended it.
      await this.#save({ ...this.#note, units: this.#note.units.filter((is) => !same(asked)(is)) });
      // The Home asked, so it may have missed the list without it.
      this.#sent = undefined;
      await this.#keep(left);
      if (unit && runId)
        this.#background.tell({
          reportId: randomUUID(),
          runId,
          threadId,
          text: backgroundEndedText("Stopped.", [{ label: unit.label ?? name }]),
          wakes: false,
        });
    }).then(() => {
      if (!this.#due) this.#wait();
    });
  }

  acknowledge(reportId: string): Promise<void> {
    return this.#then(async () => {
      const owed = this.#note.owed.filter((report) => report.reportId !== reportId);
      if (owed.length < this.#note.owed.length) await this.#save({ ...this.#note, owed });
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearTimeout(this.#timer);
    // What was told to end goes on ending without this Runner.
    this.#lifetime.abort();
    if (this.#due || this.#unanswered) await this.#look();
    await this.#work;
  }

  async #open() {
    const before = noteSchema.parse(JSON.parse(await readFile(this.#file, "utf8")));
    if (before.machineBootId === this.#note.machineBootId) this.#note = before;
    else {
      const lost = Map.groupBy(before.units, ({ threadId }) => threadId);
      this.#note = {
        ...this.#note,
        owed: [
          ...before.owed,
          ...[...lost].map(([threadId, units]) => ({
            reportId: lostReportId(before.machineBootId, threadId),
            runId: units[0]!.runId,
            threadId,
            text: backgroundEndedText(
              "This computer was started again. No longer running:",
              units.map(({ name }) => ({ label: name })),
            ),
          })),
        ],
      };
      // On a full disk they are told all the same, and the next Runner tells the same once more.
      await this.#save(this.#note).catch(() => undefined);
    }
    for (const report of this.#note.owed) this.#background.tell({ ...report, wakes: false }, true);
    if (!this.#due) this.#wait();
  }

  #look(): Promise<void> {
    this.#due = false;
    // One that has not begun yet sees what every caller until then set up.
    if (this.#next) return this.#next;
    const look = ++this.#looks;
    return (this.#next = this.#then(async () => {
      this.#next = undefined;
      this.#unanswered = true;
      const found = await this.#list();
      if (!found) return;
      const noted = this.#keep(found);
      this.#answered = look;
      for (const [threadId, { run, after }] of this.#begun) {
        if (after > look) continue;
        this.#lastRuns.set(threadId, run);
        this.#begun.delete(threadId);
      }
      await noted;
      this.#unanswered = false;
    }).then(() => {
      if (!this.#due) this.#wait();
    }));
  }

  /**
   * A unit is forgotten only when two looks in a row miss it: as a computer goes down, its units
   * end before this Runner does, and a look in between must not take them for ended by themselves.
   */
  async #keep(found: readonly Unit[], publish = true) {
    const known = found.map((unit) => ({ ...unit, run: this.#runOf(unit) }));
    this.#services = {
      services: known
        .slice(0, keptServicesMaxItems)
        .map(({ name, threadId, run, label = name }) => ({
          name,
          threadId,
          label: label.slice(0, 500).toWellFormed(),
          ...run,
        })),
      ...(known.length > keptServicesMaxItems ? { more: true as const } : {}),
    };
    if (publish) this.#publish();
    const missed = this.#note.units.filter((unit) => !found.some(same(unit)));
    const units = [
      ...known.flatMap(({ name, run, threadId }) => (run ? [{ name, threadId, ...run }] : [])),
      ...missed.filter((unit) => !this.#missed.some(same(unit))),
    ];
    this.#missed = missed;
    if (JSON.stringify(units) !== JSON.stringify(this.#note.units))
      await this.#save({ ...this.#note, units });
  }

  #runOf(unit: NamedUnit): NotedRun | undefined {
    // One that the last look missed had ended: what has its name now was set up anew.
    const noted = this.#missed.some(same(unit)) ? undefined : this.#note.units.find(same(unit));
    if (!noted) return this.#lastRuns.get(unit.threadId);
    return { runId: noted.runId, ...(noted.since ? { since: noted.since } : {}) };
  }

  #publish() {
    const said = JSON.stringify(this.#services);
    if (!this.#services || said === this.#sent) return;
    this.#sent = said;
    this.#send(this.#services);
  }

  /** While there are any, or may be, so that one that ended by itself is not called lost later. */
  #wait(ms = 60_000) {
    clearTimeout(this.#timer);
    const runs = this.#note.units.length || this.#services?.services.length;
    if (this.#closed || !(this.#due || this.#unanswered || runs)) return;
    this.#timer = setTimeout(() => void this.#look(), ms).unref();
  }

  #then(work: () => Promise<void>): Promise<void> {
    return (this.#work = this.#work.then(work).catch(() => undefined));
  }

  async #save(note: Note) {
    const file = await open(`${this.#file}.new`, "w", 0o600);
    try {
      await file.writeFile(JSON.stringify(note));
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(`${this.#file}.new`, this.#file);
    await syncDirectory(dirname(this.#file));
    this.#note = note;
  }
}

/** The same for the same loss, so that the Home takes a second telling for the first. */
function lostReportId(machineBootId: string, threadId: ThreadId): string {
  const hash = createHash("sha256").update(`${machineBootId} ${threadId}`).digest("hex");
  return hash.replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/u, "$1-$2-8$3-a$4-$5");
}

const userUnit = /\/user@\d+\.service\/(?:[A-Za-z0-9:_@.-]+\.slice\/)*([^/\n]+)/u;

function isUnitName(name: string): boolean {
  // Keep systemd's \xHH escapes literal from the cgroup path through to systemctl.
  return (
    name.length <= 255 &&
    /^(?![@-])(?:[A-Za-z0-9:_@.-]|\\x[0-9a-fA-F]{2})+(?<!@)\.(?:service|scope)$/u.test(name)
  );
}

async function unitOf(pid: number | "self") {
  const cgroup = await readFile(`/proc/${pid}/cgroup`, "utf8").catch(() => null);
  if (cgroup === null) return null;
  const name = userUnit.exec(cgroup)?.[1];
  return name && isUnitName(name) ? name : undefined;
}

/** Check the current process, never the last unit list: a PID can be reused. */
async function keptUnitOf(pid: number, threadId: ThreadId, own: string | null | undefined) {
  const environment = await readFile(`/proc/${pid}/environ`, "latin1").catch(() => "");
  const name = await unitOf(pid);
  if (!name || own === null || name === own) return;
  const fields = environment.split("\0");
  if (fields.some((field) => field.startsWith(executionScopeVariable + "="))) return;
  const tasks = fields.filter((field) => field.startsWith(taskVariable + "="));
  return tasks.length === 1 && tasks[0] === taskVariable + "=" + threadId ? name : undefined;
}

export async function ownsKeptListener(threadId: ThreadId, pid: number) {
  return process.platform === "linux" && !!(await keptUnitOf(pid, threadId, await unitOf("self")));
}

/**
 * Each running unit of the person's systemd whose processes name a task. The Runner can be such a
 * unit itself, and what it runs for a task names that task, too: it carries an execution's scope.
 */
export async function listUnits(): Promise<readonly Unit[] | undefined> {
  const { incomplete, processes } = await listLinuxProcesses(taskVariable);
  if (incomplete) return;
  const own = await unitOf("self");
  if (own === null) return;
  const units = new Map<string, NamedUnit & { readonly pids: number[] }>();
  for (const { pid, scope } of processes) {
    const task = ThreadIdSchema.safeParse(scope);
    if (!task.success) continue;
    const name = await keptUnitOf(pid, task.data, own);
    if (!name) continue;
    const unit = units.get(`${task.data} ${name}`) ?? { name, threadId: task.data, pids: [] };
    unit.pids.push(pid);
    units.set(`${task.data} ${name}`, unit);
  }
  const programs = await linuxPrograms([...units.values()].flatMap(({ pids }) => pids));
  return [...units.values()]
    .map(({ name, threadId, pids }) => {
      const found = pids.flatMap((pid) => programs.get(pid) ?? []);
      // Of a shell and the server it started, the one that answers says what this is.
      const main = found.find(({ place }) => /, port \d+$/u.test(place)) ?? found[0];
      return { name, threadId, ...(main ? { label: main.program + main.place } : {}) };
    })
    .sort((left, right) => {
      const [one, other] = [`${left.name} ${left.threadId}`, `${right.name} ${right.threadId}`];
      return one < other ? -1 : one > other ? 1 : 0;
    });
}

/** Longer than systemd waits before it kills what does not end when asked. */
const endUnitMs = 100_000;

async function endUnit(name: string, signal: AbortSignal): Promise<void> {
  if (!isUnitName(name) || signal.aborted) return;
  // A Runner that is a service of the computer has no login of its own to say where that is.
  const directory = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.()}`;
  const systemctl = (verb: "disable" | "stop") =>
    promisify(execFile)("systemctl", ["--user", verb, "--", name], {
      env: { ...process.env, XDG_RUNTIME_DIR: directory },
      signal,
      timeout: endUnitMs,
    });
  // A transient unit can have no file to disable and still needs a separate stop.
  await systemctl("disable").catch(() => undefined);
  if (!signal.aborted) await systemctl("stop");
}
