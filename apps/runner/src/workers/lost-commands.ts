import { watch, type FSWatcher } from "node:fs";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { ThreadIdSchema, type RunId, type ThreadId } from "@opensteer/core";
import { z } from "zod";
import type { BackgroundWork } from "../runtime/background-work.js";

/** Names the folder in which `pcc run` leaves a note of a command it has no answer for. */
export const lossesVariable = "OPENSTEER_LOSSES";

const noteName = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.json$/u;
// Facts only: any program here can write one, so none may put words of its own into a task.
const noteSchema = z.strictObject({
  program: z.string(),
  ran: z.boolean(),
  task: ThreadIdSchema,
});

/**
 * Tells a task that a command it sent to an extra computer gave no answer, also where a pipe or
 * `2>/dev/null` hides what `pcc run` says of it itself. It waits a moment for its note to go, so
 * that the task usually hears of it with the output.
 */
export class LostCommands {
  readonly directory: string;
  readonly #runOf: (threadId: ThreadId) => RunId | undefined;
  readonly #tell: BackgroundWork["tell"];
  readonly #told = new Set<string>();
  #watcher: FSWatcher | undefined;
  #work: Promise<void>;
  #closed = false;

  constructor(options: {
    readonly directory: string;
    /** The Run a task is in, or the last one whose engine still stands. */
    readonly runOf: (threadId: ThreadId) => RunId | undefined;
    readonly tell: BackgroundWork["tell"];
  }) {
    this.directory = options.directory;
    this.#runOf = options.runOf;
    this.#tell = options.tell;
    this.#work = this.#open().catch(() => undefined);
  }

  /** The Home has it, or its task was stopped: whoever left the note waits no longer. */
  acknowledge(reportId: string): Promise<void> {
    return this.#then(async () => {
      if (this.#told.delete(reportId)) await this.#remove(reportId);
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#watcher?.close();
    await this.#work;
  }

  async #open() {
    // The Runs of an earlier Runner ended with it, and their tasks hear of that.
    await rm(this.directory, { force: true, recursive: true });
    await mkdir(this.directory, { mode: 0o700, recursive: true });
    if (this.#closed) return;
    this.#watcher = watch(this.directory, { persistent: false }, () => {
      void this.#then(() => this.#look());
    });
    // Without it `pcc run` still says so itself.
    this.#watcher.on("error", () => this.#watcher?.close());
    await this.#look();
  }

  async #look() {
    for (const name of await readdir(this.directory)) {
      if (this.#closed) return;
      const reportId = noteName.exec(name)?.[1];
      if (!reportId || this.#told.has(reportId)) continue;
      const note = await readFile(join(this.directory, name), "utf8")
        .then((text) => noteSchema.parse(JSON.parse(text)))
        .catch(() => undefined);
      if (this.#closed) return;
      const runId = note && this.#runOf(note.task);
      if (!note || !runId) {
        await this.#remove(reportId);
        continue;
      }
      this.#told.add(reportId);
      this.#tell({ reportId, runId, text: lossText(note), threadId: note.task, wakes: true });
    }
  }

  #remove(reportId: string) {
    return rm(join(this.directory, `${reportId}.json`), { force: true });
  }

  #then(work: () => Promise<void>): Promise<void> {
    return (this.#work = this.#work.then(work).catch(() => undefined));
  }
}

function lossText({ program, ran }: Pick<z.infer<typeof noteSchema>, "program" | "ran">): string {
  const command = /^[\w.+-]{1,64}$/u.test(program) ? `\`${program}\`` : "a command";
  return (
    ran
      ? [
          `\`pcc run\` lost ${command}: it may have run, but did not end cleanly.`,
          "What you have of its output may be cut off, and no output is no result.",
          "Check stderr, the files it returned and any other effects. It was not started again. If the result is missing and repeating the command is safe, run it again.",
        ]
      : [
          `\`pcc run\` did not start ${command}.`,
          "Check stderr and `pcc status` for the reason and whether an extra computer is available.",
          "No output is no result.",
        ]
  ).join(" ");
}
