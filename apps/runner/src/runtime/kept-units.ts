import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import {
  backgroundEndedText,
  RunIdSchema,
  ThreadIdSchema,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { z } from "zod";
import type { BackgroundWork } from "./background-work.js";
import { listLinuxProcesses } from "./execution-containment.js";

/** Names the task in every command it runs, so also in a unit that `systemd-run -E` hands it to. */
export const taskVariable = "OPENSTEER_TASK";

const origin = { runId: RunIdSchema, threadId: ThreadIdSchema };
const noteSchema = z.strictObject({
  machineBootId: z.string(),
  units: z.array(z.strictObject({ ...origin, name: z.string() })),
  /** Told until the Home has it, through any restart of the Runner. */
  owed: z.array(z.strictObject({ ...origin, reportId: z.uuid(), text: z.string() })),
});
type Note = z.infer<typeof noteSchema>;

interface Unit {
  readonly name: string;
  readonly threadId: ThreadId;
}

/**
 * What tasks keep running beyond their engines, as units of their person's systemd. A restart of
 * the Runner leaves them alone, but Linux ends them when it restarts, and nothing else knows whose
 * they were. They are noted on disk, and after such a restart each task is told what it lost.
 */
export class KeptUnits {
  readonly #file: string;
  readonly #background: Pick<BackgroundWork, "tell">;
  readonly #list: () => Promise<readonly Unit[] | undefined>;
  readonly #lastRuns = new Map<ThreadId, RunId>();
  #note: Note;
  #missed: readonly Unit[] = [];
  #work: Promise<void>;
  #timer: NodeJS.Timeout | undefined;
  /** Whether the timer waits because a Run ended. */
  #due = false;
  #closed = false;

  constructor(options: {
    readonly file: string;
    readonly background: Pick<BackgroundWork, "tell">;
    readonly machineBootId: string;
    readonly list?: () => Promise<readonly Unit[] | undefined>;
  }) {
    this.#file = options.file;
    this.#background = options.background;
    this.#list = options.list ?? listUnits;
    this.#note = { machineBootId: options.machineBootId, units: [], owed: [] };
    this.#work = this.#open().catch(() => undefined);
  }

  /** A Run is over: looks soon what its task keeps running. One look serves many Runs. */
  look(threadId: ThreadId, runId: RunId): void {
    this.#lastRuns.set(threadId, runId);
    if (this.#due || this.#closed) return;
    this.#due = true;
    this.#wait(2_000);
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
    if (this.#due) await this.#look();
    await this.#work;
  }

  async #open() {
    const before = noteSchema.parse(JSON.parse(await readFile(this.#file, "utf8")));
    if (before.machineBootId === this.#note.machineBootId) this.#note = before;
    else {
      const lost = Map.groupBy(before.units, ({ threadId }) => threadId);
      await this.#save({
        ...this.#note,
        owed: [
          ...before.owed,
          ...[...lost.values()].map((units) => ({
            reportId: randomUUID(),
            runId: units[0]!.runId,
            threadId: units[0]!.threadId,
            text: backgroundEndedText(
              "This computer was started again. No longer running:",
              units.map(({ name }) => ({ label: name })),
            ),
          })),
        ],
      });
    }
    for (const report of this.#note.owed) this.#background.tell({ ...report, wakes: false }, true);
    if (!this.#due) this.#wait();
  }

  #look(): Promise<void> {
    this.#due = false;
    return this.#then(async () => {
      const found = await this.#list();
      if (found) await this.#keep(found);
    }).then(() => {
      if (!this.#due) this.#wait();
    });
  }

  /**
   * A unit is forgotten only when two looks in a row miss it: as a computer goes down, its units
   * end before this Runner does, and a look in between must not take them for ended by themselves.
   */
  async #keep(found: readonly Unit[]) {
    const same = (left: Unit) => (right: Unit) =>
      left.name === right.name && left.threadId === right.threadId;
    const missed = this.#note.units.filter((unit) => !found.some(same(unit)));
    const units = [
      ...found.flatMap((unit) => {
        const runId = this.#note.units.find(same(unit))?.runId ?? this.#lastRuns.get(unit.threadId);
        return runId ? [{ name: unit.name, runId, threadId: unit.threadId }] : [];
      }),
      ...missed.filter((unit) => !this.#missed.some(same(unit))),
    ];
    this.#missed = missed;
    if (JSON.stringify(units) !== JSON.stringify(this.#note.units))
      await this.#save({ ...this.#note, units });
  }

  /** While there are any, so that one that ended by itself is not called lost later. */
  #wait(ms = 60_000) {
    clearTimeout(this.#timer);
    if (this.#closed || !(this.#due || this.#note.units.length)) return;
    this.#timer = setTimeout(() => void this.#look(), ms).unref();
  }

  #then(work: () => Promise<void>): Promise<void> {
    return (this.#work = this.#work.then(work).catch(() => undefined));
  }

  async #save(note: Note) {
    this.#note = note;
    await writeFile(`${this.#file}.new`, JSON.stringify(note), { mode: 0o600 });
    await rename(`${this.#file}.new`, this.#file);
  }
}

/** Each running unit of the person's systemd whose processes name a task. */
async function listUnits(): Promise<readonly Unit[] | undefined> {
  const { incomplete, processes } = await listLinuxProcesses(taskVariable);
  if (incomplete) return;
  const units = new Map<string, Unit>();
  for (const { pid, scope } of processes) {
    const task = ThreadIdSchema.safeParse(scope);
    if (!task.success) continue;
    const group = await readFile(`/proc/${pid}/cgroup`, "utf8").catch(() => "");
    const name = /\/user@\d+\.service\/(?:.*\/)?([^/\n]+\.(?:service|scope))/u.exec(group)?.[1];
    if (name) units.set(`${task.data} ${name}`, { name, threadId: task.data });
  }
  return [...units.values()].sort((left, right) => (left.name < right.name ? -1 : 1));
}
