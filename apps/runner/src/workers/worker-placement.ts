import { GroupMemory } from "./group-memory.js";
import { RunIdSchema, ThreadIdSchema, createId, type RunId, type ThreadId } from "@opensteer/core";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { delay } from "@opensteer/shared/delay";
import { resolveCommand } from "@opensteer/shared/command";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { randomUUID } from "node:crypto";
import type {
  HarnessAdapter,
  HarnessWorkerContext,
  HarnessWorkerLaunch,
  HarnessWorkerRelay,
} from "@opensteer/harness";
import { signInRenewalsUnderWay } from "@opensteer/harness";
import { RunMemory, fits, requiredMemory } from "./run-memory.js";
import { runnerAvailableMemoryBytes, runnerMemoryBytes } from "../runtime/warm-engine-pool.js";
import {
  PccClient,
  PccRefusal,
  pccSocket,
  releaseTimeoutMs,
  type Worker,
  type WorkerLayout,
} from "./pcc-client.js";
import { cleanupConcurrency, cleanupMs, workerRunLimit } from "./worker-commands.js";
import { pinnedSsh, type WorkerRun, type WorkerStart } from "./ssh-launch.js";

const socketPollMs = 2_000;
/** An engine that only renews a sign-in holds well under this (2.1.294 about 85 MiB). */
const signInRenewalBytes = 128 * 1024 ** 2;
const minimumRemainingAgeMs = 60 * 60_000;

// PCC allows 15s for attachment. Leave another 12s for SSH and 8s for
// the socket calls, sudo and the shared-file checks, independent of sign-in.
const attachMs = 15_000;
// Trial 5 measured 43–46s for cold starts and up to 58s for refill.
export const capacityWaitMs = 65_000;
// Re-read pressure between forced starts even if the whole burst expired together.
const overflowSpacingMs = 3000;
// Trial 5: 3.2s to first SSH, about $0.07/hour. Keep an already used
// worker past one refill (~49s) and erasure (~21s) for about $0.0018.
const idleMs = 90_000;
// An allowance change has no push notification. Observe it independently
// of placement so a held worker never waits for Account on the launch path.
const allowanceCheckMs = 15_000;
const probeMs = 1500;
const idleCheckMs = 6000; // Overall bound for file removal and a possibly cold Docker daemon.
const sshMs = 12_000;
const remotePlacementMs = attachMs + sshMs + 8000;

interface Attempt {
  threadId: ThreadId;
  runId: RunId;
  bindingGeneration: number;
}

interface Slot {
  stop?: (() => void) | undefined;
  close: WorkerRun["close"];
}

type Release = { unproven?: Promise<void> };

function shared(layout: WorkerLayout, path: string, writable = false): boolean {
  if (!isAbsolute(path) || path.split("/").includes("..")) return false;
  const allowed = (name: string) => {
    const under = (root: string) =>
      name === root || name.startsWith(root === "/" ? "/" : root + "/");
    return (
      !layout.private.some(under) &&
      (layout.readWrite.some(under) || (!writable && layout.readOnly.some(under)))
    );
  };
  if (!allowed(resolve(path))) return false;
  // The MCP file, instructions and store entries may be created later.
  // Resolve their existing prefix too, including symlinks out of the share.
  let parent = path;
  while (!lstatSync(parent, { throwIfNoEntry: false })) parent = dirname(parent);
  return allowed(resolve(realpathSync.native(parent), relative(parent, path)));
}

function sharedLaunch(
  layout: WorkerLayout,
  input: Pick<WorkerStart, "checks" | "cwd">,
  plan: HarnessWorkerLaunch,
  executable: string,
) {
  const { checks } = input;
  const read = [
    input.cwd,
    executable,
    plan.script,
    plan.skillPlugin?.projectRoot,
    ...(plan.skillPlugin?.paths ?? []).flatMap((path) => [
      path,
      join(path, ".claude-plugin", "plugin.json"),
    ]),
    ...(checks?.files ?? []),
    ...(checks?.directories ?? []),
  ];
  const write = [
    plan.store,
    ...plan.links.map((name) => join(plan.store, name)),
    plan.mcpConfig,
    checks?.instructions,
    ...(checks?.writable ?? []),
  ];
  return (
    read.every((path) => path === undefined || shared(layout, path)) &&
    write.every((path) => path === undefined || shared(layout, path, true))
  );
}

type Ssh = Awaited<ReturnType<typeof pinnedSsh>>;
type Log = (event: string, fields: Record<string, unknown>) => void;

interface Start {
  engine: string;
  base?: boolean;
  source?: "new" | "joining" | "held" | "idle";
  workerId?: string;
  available?: number;
  runId: RunId;
  bytes: number;
  memory?: GroupMemory;
  shared?: string;
  connecting: () => void;
  waiting?: () => void;
  seeking?: boolean;
  skipped?: Set<string>;
  launchedAt?: number;
  until?: number;
}

function room(available: number, worker: Pick<Held, "starts" | "limit">, bytes: number) {
  if (worker.starts.size >= worker.limit || !fits(available, worker.starts, bytes, true))
    return false;
  // Give each cohort a second to fault in its working set before the next probe.
  const now = Date.now();
  return (
    [...worker.starts].filter((run) => run.launchedAt === undefined || now - run.launchedAt < 1000)
      .length < 4
  );
}

interface Held {
  limit: number;
  id: string;
  ssh: Ssh;
  layout: WorkerLayout;
  bytes: number;
  starts: Set<Start>;
  probe?: Promise<number>;
  checkingIdle?: Promise<boolean>;
  reusable?: boolean;
  leaseUntil: number;
  maxUntil: string | undefined;
  renewalMs: number;
  slots: Set<Slot>;
  retirement?: Promise<Release>;
  timer?: NodeJS.Timeout;
  idle?: NodeJS.Timeout;
}

function accepting(worker: Held) {
  const now = Date.now();
  return (
    !worker.retirement &&
    !worker.checkingIdle &&
    worker.leaseUntil - now > worker.renewalMs &&
    !!worker.maxUntil &&
    Date.parse(worker.maxUntil) - now >= minimumRemainingAgeMs
  );
}

function withoutRelay({ relay: _, ...plan }: HarnessWorkerLaunch): HarnessWorkerLaunch {
  return plan;
}

/** This computer's folder that no worker mounts, when PCC names one. */
export function pccPrivateRoot() {
  const root = process.env.PCC_PRIVATE_DIR;
  return root && isAbsolute(root) ? join(root, "opensteer") : undefined;
}

export interface WorkerEnd {
  readonly reservation?: number;
  readonly reason?: string;
  readonly oom: boolean;
  readonly engineLost?: boolean | undefined;
  readonly peakBytes?: number | undefined;
  memory?: GroupMemory | undefined;
  readonly local?: boolean;
  readonly unproven?: Promise<void>;
}

export interface PlacedRun {
  readonly command: HarnessWorkerLaunch;
  readonly wrap: WorkerRun["wrap"];
  readonly maxUntil: string | undefined;
  finish(failed: boolean): Promise<WorkerEnd>;
}

export class WorkerPlacement {
  readonly #report: ((message: string) => void) | undefined;
  readonly #records: string | undefined;
  readonly #legacyRecords: string | undefined;
  readonly #client: PccClient;
  readonly #total: () => number;
  readonly #available: () => number | undefined;
  readonly #ssh: typeof pinnedSsh;
  readonly #shutdown = new AbortController();
  #closing?: Promise<void>;
  readonly #reported = new Set<string>();
  readonly #held = new Map<string, Held>();
  readonly #waiting = new Set<Start>();
  readonly #opening = new Map<
    string,
    {
      layout: WorkerLayout;
      bytes: number;
      limit: number;
      starts: Set<Start>;
      result: Promise<Held>;
      cold: boolean;
    }
  >();
  #checking = false;
  #nextOverflow = 0;
  #relieving: Promise<void> | undefined;
  #snapshot?: { status: Awaited<ReturnType<PccClient["status"]>>; confirmed: number };
  #issued = 0;
  #confirmed = 0;
  #failedAt = -Infinity;
  #reportedInstall = false;
  #allowanceTimer: NodeJS.Timeout | undefined;
  #checkedAt = -Infinity;
  #enabled = false;
  #drain = false;
  readonly #local = new Set<Start>();
  readonly #memory: RunMemory;
  readonly #log: Log | undefined;

  #localEstimate(engine: string, shared?: string) {
    const overlapping = shared && [...this.#local].some((run) => run.shared === shared);
    return this.#memory.estimate(
      shared ? engine + (overlapping ? ":turn" : ":shared") : engine,
      this.#total(),
    );
  }

  /**
   * What runs on this computer, and the engines held to renew a sign-in: those
   * belong to no Run, and one just started is not in what is available yet.
   */
  #onComputer() {
    return [...this.#local, ...signInRenewalsUnderWay().map(() => ({ bytes: signInRenewalBytes }))];
  }

  required(engine: string, shared?: string) {
    return requiredMemory(
      this.#onComputer(),
      this.#localEstimate(engine, shared),
      false,
      this.#total(),
    );
  }

  track(runId: RunId, memory: GroupMemory) {
    for (const start of this.#local) if (start.runId === runId) start.memory = memory;
  }

  finished(
    runId: RunId,
    engine: string,
    peak: number | undefined,
    oom: boolean,
    completed = true,
    reservation?: number,
  ) {
    for (const start of this.#local) {
      if (start.runId !== runId) continue;
      this.#local.delete(start);
      reservation = start.bytes;
      if (start.shared) {
        const other = [...this.#local].find((run) => run.shared === start.shared);
        if (start.base && other) {
          other.bytes = start.bytes;
          other.base = true;
        }
        const turns = start.memory?.concurrency ?? 1;
        if (turns > 1) {
          // A shared peak is aggregate. Amortize it over concurrent turns,
          // never feed the whole server into the dedicated engine history.
          engine = start.engine + ":turn";
          if (peak) peak = Math.ceil(peak / turns);
          reservation = this.#memory.estimate(engine);
        }
      }
    }
    if (reservation) this.#memory.observe(engine, peak, { reservation, completed, oom });
  }

  /**
   * Admits a check of an installed engine as a run is admitted, and counts it
   * beside them until it is released. Undefined without room for it now, or
   * while a run waits for room itself.
   */
  reserveCheck(bytes: number) {
    if (this.#waiting.size) return undefined;
    const available = this.#available();
    if (
      available === undefined ||
      !fits(available, this.#onComputer(), bytes, false, this.#total())
    )
      return undefined;
    const check: Start = {
      runId: createId("run"),
      engine: "engine-check",
      bytes,
      connecting: () => {},
    };
    this.#local.add(check);
    return {
      track: (memory: GroupMemory) => {
        check.memory = memory;
      },
      release: () => {
        this.#local.delete(check);
      },
    };
  }

  static onComputer(
    runnerId: string,
    directory: string,
    available?: () => number | undefined,
    report?: (message: string) => void,
    log?: Log,
    total: () => number = runnerMemoryBytes,
  ) {
    if (process.platform !== "linux") return undefined;
    const privateRoot = pccPrivateRoot();
    if (!privateRoot && !existsSync(pccSocket)) return undefined;
    const shared = join(directory, "private", "workers", runnerId);
    if (!privateRoot)
      report?.(
        "PCC_PRIVATE_DIR is missing or relative. Worker stop records are in the shared Runner data directory.",
      );
    return new WorkerPlacement(
      new PccClient(runnerId),
      available,
      pinnedSsh,
      privateRoot ? join(privateRoot, "workers", runnerId) : shared,
      {
        report,
        total,
        log,
        ...(privateRoot ? { legacyRecords: shared } : {}),
        history: join(privateRoot ?? join(directory, "private"), "memory", runnerId + ".json"),
      },
    );
  }

  constructor(
    client: PccClient,
    available: () => number | undefined = runnerAvailableMemoryBytes,
    ssh = pinnedSsh,
    records?: string,
    options: {
      report?: ((message: string) => void) | undefined;
      log?: Log | undefined;
      legacyRecords?: string;
      history?: string;
      total?: () => number;
    } = {},
  ) {
    this.#total = options.total ?? runnerMemoryBytes;
    this.#log = options.log;
    this.#memory = new RunMemory(options.history);
    this.#report = options.report;
    this.#legacyRecords = options.legacyRecords;
    this.#records = records;
    this.#client = client;
    this.#available = available;
    this.#ssh = ssh;
  }

  get canPlace() {
    return !this.#shutdown.signal.aborted && existsSync(this.#client.socketPath);
  }

  #refresh(interval = allowanceCheckMs) {
    if (
      this.#checking ||
      !this.canPlace ||
      Date.now() - this.#checkedAt < interval ||
      Date.now() - this.#failedAt < allowanceCheckMs
    )
      return;
    // A status request accounts for every create acknowledged before it
    // started, including machines still booting. Later creates are pending.
    const confirmed = this.#confirmed;
    this.#checking = true;
    void this.#client
      .status(AbortSignal.any([this.#shutdown.signal, AbortSignal.timeout(3000)]))
      .then((status) => {
        this.#snapshot = { status, confirmed };
        this.#checkedAt = Date.now();
        this.#enabled = status.available && status.limit > 0;
        this.#drain =
          !this.#enabled ||
          status.limit < Math.max(status.active, this.#held.size) ||
          status.limits.maxAgeSeconds * 1000 < minimumRemainingAgeMs ||
          (!!status.expiresAt &&
            Date.parse(status.expiresAt) - Date.parse(status.now) < minimumRemainingAgeMs);
        if (this.#drain)
          for (const worker of this.#held.values()) {
            if (worker.idle) void this.#retire(worker);
          }
      })
      .catch((error: unknown) => {
        this.#failedAt = Date.now();
        this.#refusal("status", error);
      })
      .finally(() => {
        this.#checking = false;
      });
  }

  enabled() {
    this.#refresh();
    return this.canPlace && this.#enabled;
  }

  reserveLocal(runId: RunId, engine: string, shared?: string) {
    this.#local.add({
      runId,
      engine,
      bytes: this.#localEstimate(engine, shared),
      connecting: () => {},
      ...(shared ? { shared, base: ![...this.#local].some((run) => run.shared === shared) } : {}),
    });
  }

  shutdown() {
    clearInterval(this.#allowanceTimer);
    this.#shutdown.abort();
    return (this.#closing ??= Promise.all([
      ...[...this.#held.values()].map((worker) => this.#retire(worker)),
      ...[...this.#opening.keys()]
        .filter((id) => !this.#held.has(id))
        .map((id) => this.#release(id)),
    ]).then(() => undefined));
  }

  #refusal(id: string, error: unknown) {
    if (!(error instanceof PccRefusal)) return;
    const key = id + ":" + error.reason;
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    this.#report?.("PCC refused " + id + " (" + error.reason + ").");
  }

  #event(workerId: string, event: string, fields?: Record<string, unknown>) {
    this.#log?.("worker.lifecycle", { workerId, event, ...fields });
  }

  async #closed(id: string, signal?: AbortSignal) {
    try {
      if ((await this.#client.release(id, signal)).accessClosed !== true) return false;
    } catch (error) {
      this.#refusal(id, error);
      if (!(error instanceof PccRefusal && error.accessClosed)) return false;
    }
    this.#event(id, "closed");
    return true;
  }

  async #release(id: string, signal = AbortSignal.timeout(releaseTimeoutMs)): Promise<Release> {
    if (this.canPlace || this.#shutdown.signal.aborted) {
      if (await this.#closed(id, signal)) return {};
    }
    this.#event(id, "closure-pending");
    const proof = Promise.withResolvers<void>();
    void this.#retry(async () => {
      if (!(await this.#closed(id))) return false;
      proof.resolve();
      return true;
    });
    return { unproven: proof.promise };
  }

  // Keep checking for the local socket while backing off calls to PCC. A
  // returning agent gets an immediate attempt and a fresh retry schedule.
  async #retry(attempt: () => Promise<boolean>) {
    const shutdown = this.#shutdown.signal;
    let backoff = this.canPlace ? socketPollMs : 0;
    let remaining = backoff;
    while (!shutdown.aborted) {
      await delay(socketPollMs, shutdown).catch(() => undefined);
      if (!this.canPlace) {
        backoff = remaining = 0;
        continue;
      }
      remaining -= socketPollMs;
      if (remaining > 0) continue;
      if (await attempt()) return;
      backoff = backoff ? Math.min(backoff * 2, 60_000) : socketPollMs;
      remaining = backoff;
    }
  }

  async sweep(hold: (attempt: Attempt, proof: Promise<void>) => void) {
    const deadline = AbortSignal.timeout(releaseTimeoutMs);
    const old = new Map<string, Promise<Release>>();
    const recovery: Promise<void>[] = [];
    // An update can switch storage while the previous boot still has stops
    // awaiting proof. Both directories share one release per worker.
    for (const directory of [this.#records, this.#legacyRecords]) {
      if (!directory) continue;
      let names: string[] = [];
      try {
        names = readdirSync(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          this.#report?.("Unable to read the Runner's PCC conversation records.");
      }
      for (const name of names) {
        const [id, run, generation, thread, extra] = name.split(".");
        if (!id || !/^[0-9a-f-]{36}$/u.test(id) || extra !== undefined) continue;
        const marker = join(directory, name);
        const release = old.get(id) ?? this.#release(id, deadline);
        old.set(id, release);
        recovery.push(
          release.then(async ({ unproven }) => {
            if (!unproven) return this.#forget(marker);
            const proof = unproven.then(() => this.#forget(marker));
            // Pre-launch reservations from older builds have no attempt identity.
            const runId = RunIdSchema.safeParse(run);
            const threadId = ThreadIdSchema.safeParse(thread);
            const bindingGeneration = Number(generation);
            if (
              runId.success &&
              threadId.success &&
              Number.isSafeInteger(bindingGeneration) &&
              bindingGeneration > 0
            )
              hold({ runId: runId.data, threadId: threadId.data, bindingGeneration }, proof);
          }),
        );
      }
    }
    const sweepListed = async (signal = AbortSignal.timeout(releaseTimeoutMs)) => {
      try {
        const workers = await this.#client.list(signal);
        await Promise.all(
          workers.map(async ({ id }) => {
            if (!old.has(id) && !this.#held.has(id) && !this.#opening.has(id))
              await this.#release(id, signal);
          }),
        );
        return true;
      } catch (error) {
        this.#refusal("list", error);
        return false;
      }
    };
    // A late agent must not delay attach. Only the initial attempt shares
    // the startup deadline, and a late list must leave this boot's runs alone.
    if (!this.canPlace || !(await sweepListed(deadline))) void this.#retry(sweepListed);
    await Promise.all(recovery);
  }

  async #forget(marker: string | undefined) {
    if (marker) await rm(marker, { force: true }).catch(() => undefined);
  }

  async place(
    input: Omit<
      WorkerStart,
      "plan" | "urls" | "layout" | "resolvedExecutable" | "shutdown" | "onLocal" | "onRemote"
    > &
      Attempt & {
        engine: string;
        shared?: string | undefined;
        progress?: (state: "checking" | "worker" | "local" | "waiting") => void;
        adapter: Pick<HarnessAdapter, "workerLaunch">;
        context: HarnessWorkerContext;
        onRetired?: () => void;
        relieve?: (required: number) => Promise<void>;
        warm: boolean;
        voice: boolean;
        urls: Promise<readonly string[]>;
      },
    retry?: { skip: string; began: number; until: number },
  ): Promise<PlacedRun | undefined> {
    const began = retry?.began ?? performance.now();
    const localEstimate = this.#localEstimate(input.engine, input.shared);
    let connecting = !!retry;
    let waiting = false;
    const start: Start = {
      engine: input.engine,
      runId: input.runId,
      bytes: localEstimate,
      ...(input.shared ? { shared: input.shared } : {}),
      waiting: () => {
        if (input.signal.aborted || decided) return;
        if (input.relieve && !this.#relieving && this.#waiting.values().next().value === start)
          this.#relieving = input
            .relieve(this.required(start.engine, start.shared))
            .catch(() => undefined)
            .finally(() => {
              this.#relieving = undefined;
            });
        if (waiting) return;
        waiting = true;
        connecting = false;
        input.progress?.("waiting");
      },
      connecting: () => {
        if (connecting || input.signal.aborted || decided) return;
        connecting = true;
        input.progress?.("checking");
      },
    };
    let available: number | undefined;
    let stage = "memory";
    const until = retry?.until ?? Date.now() + capacityWaitMs;
    const stopped = AbortSignal.any([input.signal, this.#shutdown.signal]);
    let decided = false;
    const decision = (outcome: "local" | "fallback" | "placed", reason: string) => {
      if (decided) return;
      decided = true;
      if (outcome === "placed") input.progress?.("worker");
      else if (connecting || waiting) input.progress?.("local");
      this.#log?.("run.placement", {
        runId: input.runId,
        driverKind: input.engine,
        outcome,
        reason,
        elapsedMs: Math.round(performance.now() - began),
        estimateBytes: start.bytes,
        availableBytes: available,
        workerId: start.workerId,
        workerAvailableBytes: start.available,
      });
    };
    start.until = until;
    const local = async (reason: string, outcome: "local" | "fallback" = "fallback") => {
      try {
        while (!stopped.aborted && !this.#takeLocal(start, this.#enabled ? "wait" : "immediate")) {
          this.#waiting.add(start);
          start.waiting?.();
          const remaining = until - Date.now();
          await delay(remaining > 0 ? Math.min(250, remaining) : 250, stopped).catch(
            () => undefined,
          );
        }
      } finally {
        this.#waiting.delete(start);
      }
      decision(outcome, stopped.aborted ? "cancelled" : reason);
      return undefined;
    };
    let held: Held | undefined;
    let run: WorkerRun | undefined;
    let marker: string | undefined;
    let relay: HarnessWorkerRelay | undefined;
    try {
      stopped.throwIfAborted();
      // A call ends if its engine has not started within 30 seconds, so it
      // never queues. It still reserves its memory against later starts.
      if (input.voice) {
        this.#takeLocal(start, "immediate");
        return local("voice", "local");
      }
      if (!this.canPlace) return local("no-socket");
      available = this.#available();
      if (available === undefined) return local("unknown-memory");
      if (this.#takeLocal(start, "fit", available)) return local("headroom", "local");
      this.#waiting.add(start);
      if (input.warm) return local("warm", "local");
      if (!input.adapter.workerLaunch) return local("unsupported-engine", "local");
      stage = "sign-in";
      const plan = await withTimeout(
        input.adapter.workerLaunch(input.context),
        Math.max(0, Math.min(3000, until - Date.now())),
        {
          signal: stopped,
          timeoutError: () => new Error("Checking worker credentials timed out"),
        },
      );
      input.mark?.("workerLaunchEnd");
      if (!plan) return local(stage);
      stage = "executable";
      const resolvedExecutable = isAbsolute(plan.executable)
        ? plan.executable
        : resolveCommand(plan.executable, {
            platform: "linux",
            environment: input.context.environment,
            cwd: input.cwd,
          })?.path;
      if (!resolvedExecutable) return local(stage);
      this.#refresh();
      stage = "services";
      const urls = await withTimeout(input.urls, Math.max(0, until - Date.now()), {
        signal: stopped,
        timeoutError: () => new Error("Worker services timed out"),
      });
      if (urls.length !== 2) return local(stage);
      stage = "status";
      const deadline = AbortSignal.any([
        AbortSignal.timeout(Math.max(0, until - Date.now())),
        this.#shutdown.signal,
      ]);
      const checked = new WeakSet<WorkerLayout>();
      const reservation = await this.#reserve(
        start,
        AbortSignal.any([input.signal, deadline]),
        deadline,
        (layout) => {
          if (checked.has(layout)) return true;
          if (input.checks?.executables.some((path) => !shared(layout, path))) {
            if (!this.#reportedInstall) {
              this.#reportedInstall = true;
              this.#report?.(
                "PCC workers cannot access the Runner's Node or browser harness installation. Install the Runner under a shared root such as /opt.",
              );
            }
            return false;
          }
          if (!sharedLaunch(layout, input, plan, resolvedExecutable)) return false;
          checked.add(layout);
          return true;
        },
        until,
        retry?.skip,
      );
      input.mark?.("reserveEnd");
      if (typeof reservation === "string")
        return local(reservation, reservation === "headroom" ? "local" : "fallback");
      this.#waiting.delete(start);
      const remaining = Math.max(0, Math.min(until - Date.now(), remotePlacementMs));
      const signal = AbortSignal.any([stopped, deadline, AbortSignal.timeout(remaining)]);
      held = reservation;
      start.connecting();
      stage = "draining";
      signal.throwIfAborted();
      if (!accepting(held)) throw new Error("Worker draining");
      // A subscription is relayed from the computer through this Run's SSH
      // connection. The relay also serves a local fallback, on the same port.
      stage = "relay";
      const openingRelay = plan.relay?.();
      const started =
        openingRelay &&
        (await withTimeout(openingRelay, remaining, {
          signal,
          timeoutError: () => new Error("Worker relay timed out"),
        }).catch((error) => {
          void openingRelay.then((late) => late.close()).catch(() => undefined);
          throw error;
        }));
      relay = started;
      signal.throwIfAborted();
      const command: HarnessWorkerLaunch = started
        ? {
            ...withoutRelay(plan),
            credentials: { ...plan.credentials, ...started.environment },
            signInFailure: () => started.failure(),
          }
        : plan;
      const closeRelay = () => relay?.close().catch(() => undefined);
      const worker = held;
      let closing: ReturnType<WorkerRun["close"]> | undefined;
      let localFallback = false;
      stage = "ssh-start";
      start.memory = new GroupMemory();
      let bounced = false;
      const pending = held.ssh.start({
        retired: () => bounced,
        memory: start.memory,
        onRemote: () => {
          start.launchedAt = Date.now();
          decision("placed", start.source!);
        },
        onLocal: () => {
          localFallback = true;
          // The driver's synchronous spawn hook cannot yield to the queue.
          delete start.shared;
          this.#takeLocal(start, "immediate");
          decision("fallback", "ssh-before-write");
          worker.slots.delete(slot);
          void this.#finish(worker, start, undefined, marker);
        },
        ...input,
        plan: command,
        urls: relay ? [...urls, relay.url] : urls,
        signal,
        shutdown: this.#shutdown.signal,
        layout: held.layout,
        resolvedExecutable,
      });
      const slot: Slot = {
        stop: () => {
          if (decided) input.onRetired?.();
          else bounced = true;
        },
        close: () =>
          (closing ??= withTimeout(
            bounced && pending.disconnect
              ? pending.disconnect().then(() => ({ empty: true, oom: false }))
              : pending.close(),
            cleanupMs * Math.ceil(Math.max(1, worker.slots.size) / cleanupConcurrency),
            {
              timeoutError: () => new Error("Worker stop unconfirmed"),
            },
          ).catch(() => ({ empty: false, oom: false }))),
      };
      run = pending;
      // Start the durable marker while SSH is opening. Both must finish
      // before launch, including on failure so a late write can't leak.
      const saveMarker = async () => {
        if (this.#records) {
          await mkdir(this.#records, { recursive: true, mode: 0o700 });
          const file = join(
            this.#records,
            [worker.id, input.runId, input.bindingGeneration, input.threadId].join("."),
          );
          await writeFile(file, "", { mode: 0o600, flag: "wx", flush: true });
          marker = file;
          const directory = await open(this.#records, "r");
          try {
            await directory.sync();
            input.mark?.("markerSynced");
          } finally {
            await directory.close();
          }
        }
      };
      const [bootstrap, saved] = await Promise.allSettled([
        withTimeout(pending.ready, Math.max(0, Math.min(remaining, until - Date.now())), {
          signal,
          timeoutError: () => new Error("Worker SSH timed out"),
        }).then(() => input.mark?.("bootstrapReady")),
        saveMarker(),
      ]);
      if (bootstrap.status === "rejected") throw bootstrap.reason;
      if (saved.status === "rejected") {
        stage = "marker";
        throw saved.reason;
      }
      stage = "draining";
      signal.throwIfAborted();
      if (this.#drain || !accepting(held)) throw new Error("Worker draining");
      // Opening reservations use advertised RAM. Before sending a launch
      // frame, admit them in order against the bootstrap's real MemAvailable.
      if (start.memory.availableBefore !== undefined) {
        stage = "worker-memory";
        start.available = start.memory.availableBefore;
        const ordered = [...worker.starts];
        if (!fits(start.available, ordered.slice(0, ordered.indexOf(start)), start.bytes, true))
          throw new Error("Worker no longer has room");
      }
      worker.slots.add(slot);
      return {
        command,
        wrap: pending.wrap,
        maxUntil: worker.maxUntil,
        finish: async (failed) => {
          if (localFallback) {
            void pending.close().catch(() => undefined);
            await closeRelay();
            return { oom: false, local: true };
          }
          if (bounced) void pending.close().catch(() => undefined);
          const launched = decided;
          if (!launched) decision("fallback", "cancelled-before-launch");
          slot.stop = undefined;
          const [reason, result] = await Promise.all([
            failed && !this.#shutdown.signal.aborted
              ? this.#client.get(worker.id, AbortSignal.timeout(750)).then(
                  (m) => m.endReason,
                  () => undefined,
                )
              : undefined,
            // The engine is gone before its relay is.
            (async () => {
              try {
                return await this.#finish(
                  worker,
                  start,
                  slot,
                  marker,
                  launched ? !failed : undefined,
                );
              } finally {
                await closeRelay();
              }
            })(),
          ]);
          return { ...result, reservation: start.bytes, ...(reason ? { reason } : {}) };
        },
      };
    } catch (error) {
      // No launch frame was possible yet, so the bootstrap cannot be a
      // writer. Close it in the background without retiring healthy siblings.
      void run?.close().catch(() => undefined);
      void relay?.close().catch(() => undefined);
      if (held) void this.#finish(held, start, undefined, marker);
      if (
        held &&
        !retry &&
        stage === "worker-memory" &&
        !decided &&
        !stopped.aborted &&
        Date.now() < until
      )
        return this.place(input, { skip: held.id, began, until });
      return local(
        input.signal.aborted || this.#shutdown.signal.aborted
          ? "cancelled"
          : error instanceof PccRefusal
            ? error.reason
            : start.workerId && !held
              ? "attach"
              : stage,
      );
    }
  }

  async #reserve(
    start: Start,
    signal: AbortSignal,
    deadline: AbortSignal,
    eligible: (layout: WorkerLayout) => boolean,
    until: number,
    skip?: string,
  ) {
    let reason = "worker-limit";
    start.seeking = true;
    if (skip) start.skipped = new Set([skip]);
    try {
      for (;;) {
        signal.throwIfAborted();
        if (!this.canPlace) return "no-socket";
        if (this.#takeLocal(start)) return "headroom";
        if (Date.now() >= until) return skip ? "worker-memory" : reason;
        const result = await this.#tryReserve(start, signal, deadline, eligible, until);
        if (result !== "worker-limit" && result !== "none-ready") return result;
        reason = result;
        start.waiting?.();
        this.#refresh(1000);
        const remaining = until - Date.now();
        if (remaining <= 0) return skip ? "worker-memory" : reason;
        await delay(Math.min(250, remaining), signal);
      }
    } catch (error) {
      if (deadline.aborted && !this.#shutdown.signal.aborted)
        return skip ? "worker-memory" : "capacity-timeout";
      throw error;
    } finally {
      delete start.seeking;
    }
  }

  #takeLocal(start: Start, mode: "fit" | "wait" | "immediate" = "fit", available?: number) {
    if (this.#local.has(start)) return true;
    if (mode !== "immediate" && available === undefined) {
      try {
        available = this.#available();
      } catch {
        // A failed probe cannot prevent a local launch.
      }
    }
    const now = Date.now();
    // A smaller request can pass an older one only when the older one cannot
    // use this room. Forced starts remain ordered even if all deadlines tie.
    if (available !== undefined) {
      const expired = mode === "wait" && start.until! <= now;
      const full = this.#local.size > 0 && available < this.required(start.engine, start.shared);
      for (const earlier of this.#waiting) {
        if (earlier === start) break;
        if (
          !this.#local.size ||
          available >= this.required(earlier.engine, earlier.shared) ||
          (full && expired && earlier.until! <= now)
        )
          return false;
      }
      if (full) {
        if (!expired || now < this.#nextOverflow) return false;
        this.#nextOverflow = now + overflowSpacingMs;
      }
    }
    start.bytes = this.#localEstimate(start.engine, start.shared);
    if (start.shared) start.base = ![...this.#local].some((run) => run.shared === start.shared);
    this.#local.add(start);
    this.#waiting.delete(start);
    return true;
  }

  async #tryReserve(
    start: Start,
    signal: AbortSignal,
    deadline: AbortSignal,
    eligible: (layout: WorkerLayout) => boolean,
    until: number,
  ) {
    signal.throwIfAborted();
    // A new arrival may probe just before an older waiter's next turn.
    // Do not spend a slot the older run can take on this machine.
    const owed = (bytes: number, id?: string, available = bytes, live: Iterable<Start> = []) => {
      for (const prior of this.#waiting) {
        if (prior === start) break;
        if (!prior.seeking || prior.workerId || (id && prior.skipped?.has(id))) continue;
        if (fits(available, live, this.#memory.estimate(prior.engine, bytes), true)) return true;
      }
      return false;
    };
    const joinOpening = () => {
      for (const [id, opening] of this.#opening) {
        if (start.skipped?.has(id)) continue;
        start.bytes = this.#memory.estimate(start.engine, opening.bytes);
        if (
          !room(opening.bytes, opening, start.bytes) ||
          owed(opening.bytes, id, opening.bytes, opening.starts)
        )
          continue;
        if (!eligible(opening.layout)) return "private-path";
        start.source = "joining";
        start.workerId = id;
        opening.starts.add(start);
        return this.#join(opening.result, signal, start, opening.cold, until);
      }
      return undefined;
    };
    if (!this.#drain) {
      const pending = joinOpening();
      if (pending) return pending;
      for (const worker of this.#held.values()) {
        if (start.skipped?.has(worker.id)) continue;
        if (worker.checkingIdle)
          await withTimeout(worker.checkingIdle, idleCheckMs, {
            signal,
            timeoutError: () => new Error("Worker idle check timed out"),
          });
        if (!accepting(worker) || worker.starts.size >= worker.limit) continue;
        if (!eligible(worker.layout)) return "private-path";
        // The shared read belongs to the worker. Each caller can stop
        // waiting independently, without cancelling a sibling's probe.
        worker.probe ??= withTimeout(worker.ssh.memoryBytes(), probeMs, {
          timeoutError: () => new Error("Worker memory read timed out"),
        })
          .catch(() => 0)
          .finally(() => {
            delete worker.probe;
          });
        const available = await withTimeout(worker.probe, probeMs, {
          signal,
          timeoutError: () => new Error("Worker memory read timed out"),
        }).catch(() => 0);
        signal.throwIfAborted();
        if (!available) (start.skipped ??= new Set()).add(worker.id);
        start.bytes = this.#memory.estimate(start.engine, worker.bytes);
        if (this.#drain || !accepting(worker) || !room(available, worker, start.bytes)) continue;
        if (owed(worker.bytes, worker.id, available, worker.starts)) continue;
        start.source = worker.idle ? "idle" : "held";
        start.workerId = worker.id;
        start.available = available;
        clearTimeout(worker.idle);
        delete worker.idle;
        worker.starts.add(start);
        return worker;
      }
    }

    if (!this.#snapshot || Date.now() - this.#checkedAt >= 2 * allowanceCheckMs) return "status";
    const { status, confirmed } = this.#snapshot;
    signal.throwIfAborted();
    if (status.reason) this.#refusal("status", new PccRefusal(status.reason, false));
    if (!eligible(status.layout)) return "private-path";
    if (!status.available) return status.reason ?? "unavailable";
    if (status.limit === 0) return "workers-off";
    if (this.#drain) return status.active > status.limit ? "worker-limit" : "near-expiry";
    const bytes = status.worker.memoryMiB * 1024 ** 2;
    const joining = joinOpening();
    if (joining) return joining;
    start.bytes = this.#memory.estimate(start.engine, bytes);
    if (!fits(bytes, [], start.bytes, true)) return "worker-too-small";
    // No await between this observation and registering the opening. A
    // concurrent status reply may not yet include any of our pending creates.
    if (this.#confirmed > confirmed && !this.#checking) this.#refresh(0);
    const pending = this.#issued - confirmed;
    if (status.limit <= Math.max(status.active + pending, this.#held.size + this.#opening.size))
      return "worker-limit";
    if (owed(bytes)) return "none-ready";
    const cold = status.ready <= pending;
    if (cold && (status.poolStarting || pending || until - Date.now() < capacityWaitMs - attachMs))
      return "none-ready";
    // A ready attach took ~3.2s. Leave it five seconds even after a slow refill.
    if (!cold && until - Date.now() < 5000) return "none-ready";
    if (cold && this.#takeLocal(start)) return "headroom";
    const id = randomUUID();
    start.source = "new";
    start.workerId = id;
    const starts = new Set([start]);
    const result = this.#open(id, deadline, status, starts, cold).finally(() => {
      this.#opening.delete(id);
    });
    this.#opening.set(id, {
      layout: status.layout,
      limit: workerRunLimit(status.worker.vcpus),
      result,
      cold,
      bytes,
      starts,
    });
    return this.#join(result, signal, start, cold, until);
  }

  async #join(
    result: Promise<Held>,
    signal: AbortSignal,
    start: Start,
    cold: boolean,
    until: number,
  ) {
    // A cold reservation still competes for local room in its original order.
    let timer: NodeJS.Timeout | undefined;
    let reserved = false;
    let localWon = false;
    try {
      let capacity: Promise<Held | "headroom"> = result;
      if (cold) {
        start.waiting?.();
        const local = new Promise<"headroom">((resolve, reject) => {
          timer = setInterval(() => {
            try {
              if (signal.aborted) return;
              if (this.#takeLocal(start)) resolve("headroom");
              else start.waiting?.();
            } catch (error) {
              reject(error);
            }
          }, 250);
        });
        capacity = Promise.race([result, local]);
      }
      const attached = await withTimeout(capacity, Math.max(1, until - Date.now()), {
        signal,
        timeoutError: () => new Error("Worker attachment timed out"),
      });
      localWon = attached === "headroom";
      reserved = !localWon;
      return attached;
    } finally {
      clearInterval(timer);
      // Neither a cancellation nor a local admission waits for siblings.
      if (!reserved)
        void result.then(
          (worker) => {
            if (localWon) worker.reusable ??= true;
            return this.#finish(worker, start, undefined, undefined);
          },
          () => undefined,
        );
    }
  }

  async #open(
    id: string,
    signal: AbortSignal,
    status: Awaited<ReturnType<PccClient["status"]>>,
    starts: Set<Start>,
    cold: boolean,
  ) {
    const seconds = status.limits.defaultLeaseSeconds;
    const began = performance.now();
    this.#event(id, "creating");

    let ssh: Ssh | undefined;
    try {
      const attach = cold ? signal : AbortSignal.any([signal, AbortSignal.timeout(attachMs)]);
      this.#issued++;
      let machine = await this.#client.create(id, seconds, attach).finally(() => {
        this.#confirmed++;
      });
      if (!cold) for (const start of starts) start.connecting();
      while (machine.state === "starting" || machine.state === "unavailable") {
        machine = await this.#client.wait(
          id,
          machine.version,
          Math.min(10, status.limits.maxWaitSeconds),
          attach,
        );
      }
      if (machine.id !== id || machine.state !== "running" || !machine.ssh || !machine.leaseUntil)
        throw new Error("Worker unavailable");
      ssh = await this.#ssh(id, machine.ssh);
      const leaseUntil = Date.parse(machine.leaseUntil);
      signal.throwIfAborted();
      const worker: Held = {
        id,
        ssh,
        layout: status.layout,
        limit: workerRunLimit(status.worker.vcpus),
        bytes: status.worker.memoryMiB * 1024 ** 2,
        starts,
        slots: new Set(),
        renewalMs: Math.min((seconds * 1000) / 3, 300_000),
        leaseUntil,
        maxUntil: machine.maxUntil ?? undefined,
      };
      if (this.#drain || !accepting(worker)) throw new Error("Worker draining");
      this.#event(id, "attached", { elapsedMs: Math.round(performance.now() - began) });
      this.#held.set(id, worker);
      this.#allowanceTimer ??= setInterval(() => {
        this.#refresh(0);
      }, allowanceCheckMs).unref();
      this.#renew(worker, seconds);
      return worker;
    } catch (error) {
      this.#refusal(id, error);
      this.#event(id, "attach-failed", {
        reason: error instanceof PccRefusal ? error.reason : "unavailable",
      });
      // Even a lost create response may have committed the reservation.
      if (!this.#shutdown.signal.aborted) void this.#release(id);
      void ssh?.close().catch(() => undefined);
      throw error;
    }
  }

  #renew(worker: Held, seconds: number) {
    if (!this.#held.has(worker.id) || worker.retirement) return;
    const update = (result: Worker | undefined) => {
      if (worker.retirement) return;
      worker.leaseUntil =
        result?.state === "running" && result.leaseUntil ? Date.parse(result.leaseUntil) : 0;
      worker.maxUntil = result?.maxUntil ?? undefined;
      this.#event(worker.id, accepting(worker) ? "renewed" : "draining", { state: result?.state });
      if (result?.state === "ended" || result?.state === "erased") {
        if (worker.idle) void this.#retire(worker);
        return;
      }
      this.#renew(worker, seconds);
    };
    worker.timer = setTimeout(() => {
      void this.#client
        .extend(worker.id, seconds)
        .catch((error: unknown) => {
          this.#refusal(worker.id, error);
          return this.#client.get(worker.id);
        })
        .then(update, (error: unknown) => {
          this.#refusal(worker.id, error);
          update(undefined);
        });
    }, worker.renewalMs);
    worker.timer.unref();
  }

  #retire(worker: Held): Promise<Release> {
    if (worker.retirement) return worker.retirement;
    this.#event(worker.id, "retiring");
    clearTimeout(worker.timer);
    clearTimeout(worker.idle);
    delete worker.idle;

    // Join only the process cleanups. A sibling's finish itself waits for
    // this release, so awaiting whole Runs here would deadlock.
    worker.retirement = (async () => {
      if (!this.#shutdown.signal.aborted) for (const slot of worker.slots) slot.stop?.();
      if (worker.slots.size) await Promise.all([...worker.slots].map((slot) => slot.close()));
      void worker.ssh.close().catch(() => undefined);
      const release = await this.#release(worker.id);
      this.#held.delete(worker.id);
      if (!this.#held.size) {
        clearInterval(this.#allowanceTimer);
        this.#allowanceTimer = undefined;
      }
      return release;
    })();
    return worker.retirement;
  }

  async #finish(
    held: Held,
    start: Start,
    slot: Slot | undefined,
    marker: string | undefined,
    reuse?: boolean,
  ): Promise<WorkerEnd> {
    const result = slot ? await slot.close() : { empty: true, oom: false };
    if (slot) held.slots.delete(slot);
    held.starts.delete(start);
    if (reuse !== undefined) held.reusable = reuse && !result.oom;
    let release: Release | undefined;
    if (!result.empty) release = await this.#retire(held);
    else if (!held.starts.size) {
      // Do not hand an unrelated run a private folder or a process left
      // behind by its predecessor. This check never retires active siblings.
      let clean = false;
      if (held.reusable && !this.#drain && accepting(held)) {
        held.checkingIdle = withTimeout(held.ssh.idle(), idleCheckMs, {
          timeoutError: () => new Error("Worker idle check timed out"),
        }).catch(() => false);
        clean = await held.checkingIdle;
        delete held.checkingIdle;
      }
      if (
        clean &&
        !this.#drain &&
        accepting(held) &&
        ![...this.#held.values()].some((other) => other.idle && accepting(other))
      ) {
        this.#event(held.id, "idle");
        held.idle = setTimeout(() => void this.#retire(held), idleMs);
        held.idle.unref();
      } else await this.#retire(held);
    }
    if (!result.empty && release?.unproven)
      return {
        oom: result.oom,
        peakBytes: result.peakBytes,
        memory: result.memory,
        unproven: release.unproven.then(() => this.#forget(marker)),
      };
    await this.#forget(marker);
    return {
      oom: result.oom,
      engineLost: result.engineLost,
      peakBytes: result.peakBytes,
      memory: result.memory,
    };
  }
}
