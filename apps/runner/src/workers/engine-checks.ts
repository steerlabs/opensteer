import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, realpath, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  engineFileIdentity,
  type WorkerEngine,
  type WorkerEngineNotes,
  type WorkerEngineVerdicts,
} from "@opensteer/harness";
import { isRecord } from "@opensteer/shared/isRecord";
import type { ExecutionContainment } from "../runtime/execution-containment.js";
import { trackMemory } from "./run-memory.js";
import type { WorkerPlacement } from "./worker-placement.js";

const minute = 60_000;
/** A check takes a few seconds, and up to twenty on a busy computer. */
const checkMs = 30_000;
/** An engine told to stop gets this long before its processes are ended. */
export const engineCheckStopMs = 5_000;
/** One that could not be finished is tried again after these pauses, the last repeating. */
const retryMs = [2 * minute, 10 * minute, 30 * minute] as const;
/** Without the memory for a check, it waits this long for some. */
const memoryWaitMs = 2 * minute;
/** An engine that was refused is looked at again, should something around it have changed. */
const accountPauseMs = 30 * minute;
const refusedMs = 24 * 60 * minute;
/** Engines update themselves, and workers come and go, without telling the Runner. */
const lookAgainMs = 15 * minute;
/** Whether workers can be used is known soon after the Runner starts, or may never be. */
const unavailableMs = 5_000;
/** Both engines stay under 200 MiB; placement estimates no run below this either. */
const checkBytes = 512 * 1024 ** 2;

const verdictsFile = "verdicts.json";
const directoryPrefix = "check-";

/** What is known of one engine. Only `passed` places its subscription runs. */
interface Verdict {
  /** The exact copy of the engine this is about, and the check it was made with. */
  readonly identity: string;
  readonly outcome: "passed" | "refused" | "unfinished";
  /** When it is checked again; never, for a copy that passed. */
  readonly again?: number;
  /** Failed attempts in a row, for `unfinished`. */
  readonly attempts?: number;
}

export interface EngineChecksOptions {
  /** Where verdicts are kept and checks run: the Runner's private folder, one Runner's alone. */
  readonly directory: string;
  readonly containment: Pick<ExecutionContainment, "groupDirectory" | "terminate" | "wrap">;
  readonly workers: Pick<WorkerPlacement, "reserveCheck">;
  /** Leave startup memory to the Runner's installation probes before starting a self-check. */
  readonly probingInstallations?: () => boolean;
  /** The engines whose subscription runs could be placed now; undefined while none can be. */
  readonly engines: () => Promise<readonly WorkerEngine[] | undefined>;
  readonly log?: ((event: string, fields: Record<string, unknown>) => void) | undefined;
}

/**
 * Whether the installed engines may run a subscription on a worker. Each copy
 * is checked ahead of need, since a run is placed when memory is short and
 * waits for nothing. A copy that passed is remembered across restarts until
 * anything about it changes; one check runs at a time.
 */
export class EngineChecks {
  readonly #options: EngineChecksOptions;
  /** By the engine's name and the file it starts from. */
  readonly #verdicts = new Map<string, Verdict>();
  readonly #unfinished = new Map<string, Verdict>();
  /** Which copy each engine handed to a run was. */
  readonly #copies = new WeakMap<WorkerEngine, Copy>();
  readonly #checking = new Map<string, Promise<void>>();
  readonly #logged = new Map<string, string>();
  readonly #shutdown = new AbortController();
  #last: Promise<void> = Promise.resolve();
  #looking: Promise<void> | undefined;
  #lookAgain = false;
  #unavailable = 0;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: EngineChecksOptions) {
    this.#options = options;
    const { directory } = options;
    try {
      // A Runner that was killed leaves its check's folder; its processes are reaped by boot.
      for (const name of readdirSync(directory))
        if (name.startsWith(directoryPrefix))
          void rm(join(directory, name), { recursive: true, force: true, maxRetries: 3 }).catch(
            () => undefined,
          );
      const saved: unknown = JSON.parse(readFileSync(join(directory, verdictsFile), "utf8"));
      for (const [key, verdict] of Object.entries(isRecord(saved) ? saved : {}))
        if (isVerdict(verdict)) this.#verdicts.set(key, verdict);
    } catch {
      // Nothing is known yet, or it cannot be read: every engine is checked anew.
    }
  }

  /** Never waits for a check: until one passed, the run stays on this computer. */
  async placeable(engine: WorkerEngine, account?: string): Promise<boolean> {
    const copy = await this.#copy(engine);
    if (!copy) return false;
    const known = this.#known(copy);
    if (!known) {
      if (this.#options.probingInstallations?.()) void this.lookAhead();
      else void this.#check(engine, copy);
    }
    if (known?.outcome !== "passed") return false;
    return !account || !this.#known({ ...copy, key: this.#accountKey(account, copy) });
  }

  #accountKey(account: string, copy: Copy) {
    return `account:${account}:${copy.key}`;
  }

  // An account's sign-in can fail on an engine that passed its self-check.
  // Keep the check intact for every other account and after a new sign-in.
  forAccount(account: string): WorkerEngineVerdicts {
    return {
      placeable: (engine) => this.placeable(engine, account),
      distrust: (engine, pauseMs = accountPauseMs) => {
        const copy = this.#copies.get(engine);
        if (!copy || this.#known(copy)?.outcome !== "passed") return;
        const block = { ...copy, key: this.#accountKey(account, copy) };
        if (this.#known(block)) return;
        this.#record(block, { outcome: "refused", again: Date.now() + pauseMs });
        // No engine response, assistant text or credential can enter the log.
        this.#log(engine, block, { outcome: "distrusted", reason: "Worker sign-in refused" });
      },
    };
  }

  signedIn(account: string) {
    let changed = false;
    for (const key of this.#verdicts.keys())
      if (key.startsWith("account:" + account + ":")) {
        this.#verdicts.delete(key);
        this.#logged.delete(key);
        changed = true;
      }
    if (changed) this.#save();
    void this.lookAhead();
  }

  /** Checks every engine that needs it, and looks again when the next one is due. */
  lookAhead(): Promise<void> {
    this.#lookAgain = true;
    return (this.#looking ??= (async () => {
      let available = false;
      while (this.#lookAgain && !this.#shutdown.signal.aborted) {
        this.#lookAgain = false;
        const engines = await (this.#options.probingInstallations?.()
          ? undefined
          : this.#options.engines().catch(() => undefined));
        available = engines !== undefined;
        for (const engine of engines ?? []) {
          const copy = await this.#copy(engine);
          if (copy && !this.#known(copy)) await this.#check(engine, copy);
        }
      }
      this.#looking = undefined;
      this.#unavailable = available ? 0 : this.#unavailable + 1;
      this.#schedule(
        available
          ? lookAgainMs
          : Math.min(minute, unavailableMs * 2 ** Math.min(this.#unavailable - 1, 4)),
      );
    })());
  }

  /** Ends a running check and everything it started. */
  async shutdown(): Promise<void> {
    clearTimeout(this.#timer);
    this.#shutdown.abort(new Error("the Runner stopped"));
    await this.#looking;
    await this.#last;
  }

  #schedule(atMost = lookAgainMs): void {
    clearTimeout(this.#timer);
    if (this.#shutdown.signal.aborted) return;
    const now = Date.now();
    // One already past belongs to an engine no account uses any more.
    const waits = [...this.#verdicts.values(), ...this.#unfinished.values()].flatMap(
      ({ again = 0 }) => (again > now ? again - now : []),
    );
    this.#timer = setTimeout(() => void this.lookAhead(), Math.min(atMost, ...waits)).unref();
  }

  // Each driver supplies the version for its installed copy.
  async #copy(engine: WorkerEngine): Promise<Copy | undefined> {
    try {
      const [path, version] = await Promise.all([realpath(engine.executable), engine.version()]);
      if (!version?.trim()) return undefined;
      const file = await engineFileIdentity(path);
      if (!file) return undefined;
      const identity = [engine.revision, file, version].join(":");
      const copy = { key: `${engine.name}:${engine.executable}`, identity, version };
      this.#copies.set(engine, copy);
      return copy;
    } catch (error) {
      // Being replaced, or gone. The next look or run finds it as it is then.
      this.#log(
        engine,
        { key: `${engine.name}:${engine.executable}`, identity: "" },
        { outcome: "unfinished", reason: errorText(error), stage: "identifying it" },
      );
      return undefined;
    }
  }

  /** Undefined when this copy is to be checked now. */
  #known({ key, identity }: Copy): Verdict | undefined {
    const latest = this.#unfinished.get(key);
    const verdict = latest?.identity === identity ? latest : this.#verdicts.get(key);
    if (verdict?.identity !== identity) return undefined;
    if (verdict.again === undefined) return verdict;
    const wait = verdict.again - Date.now();
    // Further off than any pause means the clock was set back.
    return wait > 0 && wait <= refusedMs ? verdict : undefined;
  }

  #check(engine: WorkerEngine, copy: Copy): Promise<void> {
    // An update can arrive while the old copy is still being examined.
    const key = copy.key + "\0" + copy.identity;
    const running = this.#checking.get(key);
    if (running) return running;
    const check = this.#last
      .then(() => this.#examine(engine, copy))
      .catch(() => undefined)
      .finally(() => {
        this.#checking.delete(key);
        this.#schedule();
      });
    this.#checking.set(key, check);
    this.#last = check;
    return check;
  }

  async #examine(engine: WorkerEngine, copy: Copy): Promise<void> {
    const { containment, directory: root, workers } = this.#options;
    const { signal: shutdown } = this.#shutdown;
    if (shutdown.aborted) return;
    const before = this.#unfinished.get(copy.key);
    const attempts = before?.identity === copy.identity ? (before.attempts ?? 0) : 0;
    const memory = workers.reserveCheck(checkBytes);
    if (!memory) {
      this.#record(copy, { outcome: "unfinished", attempts, again: Date.now() + memoryWaitMs });
      return this.#log(engine, copy, {
        outcome: "waiting",
        reason: "this computer has too little free memory for the check",
      });
    }
    const id = `engine-check-${randomUUID()}`;
    const directory = join(root, directoryPrefix + randomUUID());
    const notes: WorkerEngineNotes = { stage: "starting", otherHosts: new Set() };
    const deadline = new AbortController();
    const signal = AbortSignal.any([shutdown, deadline.signal]);
    let timer = setTimeout(
      () => deadline.abort(new Error(`it took longer than ${checkMs / 1000} seconds`)),
      checkMs,
    ).unref();
    const began = performance.now();
    let finding: { outcome: Verdict["outcome"]; reason?: string };
    let finish: (() => unknown) | undefined;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const wrapProcessLaunch = containment.wrap(id, (launch) => launch);
      const group = containment.groupDirectory(id);
      if (group) {
        const tracked = trackMemory(group, false);
        finish = tracked;
        memory.track(tracked.memory);
      }
      finding = await Promise.race([
        engine.examine({ directory, notes, signal, wrapProcessLaunch }),
        // Aborted, it stops its engine itself. This is for one that does not return.
        new Promise<never>((_resolve, reject) => {
          const stopping = () => {
            clearTimeout(timer);
            timer = setTimeout(() => reject(signal.reason as Error), engineCheckStopMs).unref();
          };
          signal.addEventListener("abort", stopping, { once: true });
        }),
      ]);
    } catch (error) {
      finding = {
        outcome: "unfinished",
        reason: errorText(signal.aborted ? signal.reason : error),
      };
    } finally {
      clearTimeout(timer);
      // Its memory is free, and its folder quiet, only once all of it is gone.
      await containment.terminate(id).catch(() => undefined);
      finish?.();
      memory.release();
      await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
    }
    // Says nothing about the engine; the next start of the Runner checks it.
    if (shutdown.aborted && finding.outcome === "unfinished") return;
    const { outcome, reason } = finding;
    const retry = retryMs[Math.min(attempts, retryMs.length - 1)]!;
    const again =
      outcome === "passed" ? undefined : Date.now() + (outcome === "refused" ? refusedMs : retry);
    this.#record(copy, {
      outcome,
      ...(again === undefined ? {} : { again }),
      ...(outcome === "unfinished" ? { attempts: attempts + 1 } : {}),
    });
    this.#log(engine, copy, {
      outcome,
      ...(reason ? { reason } : {}),
      ...(outcome === "passed" ? {} : { stage: notes.stage }),
      ...(outcome === "unfinished" ? { retryInMinutes: retry / minute } : {}),
      ...(notes.version ? { version: notes.version } : {}),
      ...(notes.otherHosts.size ? { otherHosts: [...notes.otherHosts].slice(0, 10) } : {}),
      elapsedMs: Math.round(performance.now() - began),
    });
  }

  #record({ key, identity }: Copy, verdict: Omit<Verdict, "identity">): void {
    if (verdict.outcome === "unfinished") {
      this.#unfinished.set(key, { identity, ...verdict });
      return;
    }
    this.#unfinished.delete(key);
    this.#verdicts.set(key, { identity, ...verdict });
    this.#save();
  }

  #save() {
    const file = join(this.#options.directory, verdictsFile);
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      const temporary = `${file}.${process.pid}`;
      writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.#verdicts)), { mode: 0o600 });
      renameSync(temporary, file);
    } catch {
      // It is remembered for as long as this Runner lives.
    }
  }

  /** A finding that only repeats the last one about the same copy is not said again. */
  #log(engine: WorkerEngine, copy: Copy, fields: Record<string, unknown>): void {
    const said = JSON.stringify([copy.identity, fields.outcome, fields.reason]);
    if (this.#logged.get(copy.key) === said) return;
    this.#logged.set(copy.key, said);
    this.#options.log?.("worker.engine-check", {
      engine: engine.name,
      version: copy.version,
      executable: engine.executable,
      ...fields,
    });
  }
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

interface Copy {
  readonly key: string;
  readonly identity: string;
  readonly version?: string | undefined;
}

function isVerdict(value: unknown): value is Verdict {
  return (
    isRecord(value) &&
    typeof value.identity === "string" &&
    ((value.outcome === "passed" && value.again === undefined) ||
      (value.outcome === "refused" && typeof value.again === "number"))
  );
}
