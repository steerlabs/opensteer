import { GroupMemory } from "./group-memory.js";
import {
  workerRecovery,
  forget,
  type Attempt,
  type Hold,
  type Release,
} from "./worker-recovery.js";
import { isAbsolute, join } from "node:path";
import { delay } from "@opensteer/shared/delay";
import { resolveCommand } from "@opensteer/shared/command";
import { accessSync, constants, existsSync, lstatSync } from "node:fs";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { randomUUID } from "node:crypto";
import type {
  HarnessAdapter,
  HarnessWorkerContext,
  HarnessWorkerLaunch,
  HarnessWorkerRelay,
} from "@opensteer/harness";
import { RunMemory, fits } from "./run-memory.js";
import { runnerAvailableMemoryBytes, runnerMemoryBytes } from "../runtime/warm-engine-pool.js";
import { PccClient, PccRefusal, pccSocket, type Worker, type WorkerLayout } from "./pcc-client.js";
import { cleanupConcurrency, cleanupMs, workerRunLimit } from "./worker-commands.js";
import { sharedLaunch, pinnedSsh, type WorkerRun, type WorkerStart } from "./ssh-launch.js";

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
const remotePlacementMs = attachMs + 12_000 + 8000;

type Request = Omit<
  WorkerStart,
  "plan" | "urls" | "layout" | "resolvedExecutable" | "shutdown" | "onLocal" | "onRemote"
> &
  Attempt & {
    engine: string;
    progress?: (state: "checking" | "worker" | "local" | "waiting") => void;
    adapter: Pick<HarnessAdapter, "workerLaunch">;
    context: HarnessWorkerContext;
    onRetired?: () => void;
    relieve?: (required: number) => Promise<void>;
    warm: boolean;
    voice: boolean;
    urls: Promise<readonly string[]>;
  };

type Prepared = Pick<WorkerStart, "plan" | "resolvedExecutable" | "urls">;

interface Opening {
  readonly id: string;
  readonly result: Promise<void>;
  readonly cold: boolean;
  failed?: { readonly error: unknown };
}

interface RoomMatch {
  readonly worker: Held;
  readonly bytes: number;
  readonly free?: number;
  readonly source: "new" | "idle" | "held";
}

interface Slot {
  stop?: (() => void) | undefined;
  close: WorkerRun["close"];
}

type Ssh = Awaited<ReturnType<typeof pinnedSsh>>;
type Log = (event: string, fields: Record<string, unknown>) => void;

type Status = Awaited<ReturnType<PccClient["status"]>>;
interface Start {
  bootstrapClose?: Slot["close"];
  slot?: Slot;
  bytes: number;
  memory?: GroupMemory;
}
interface Held {
  limit: number;
  id: string;
  ssh: Ssh;
  layout: WorkerLayout;
  bytes: number;
  starts: Set<Start>;
  checkingIdle?: Promise<boolean>;
  reusable?: boolean;
  leaseUntil: number;
  maxUntil: string | undefined;
  renewalMs: number;
  retirement?: Promise<Release>;
  timer?: NodeJS.Timeout;
  idle?: NodeJS.Timeout;
}

function bounded<T>(task: Promise<T>, signal: AbortSignal, until: number, limit = Infinity) {
  return withTimeout(task, Math.max(0, Math.min(limit, until - Date.now())), {
    signal,
    timeoutError: () => new Error("Worker placement timed out"),
  });
}

function accepting(worker: Held) {
  return (
    !worker.retirement &&
    !worker.checkingIdle &&
    worker.leaseUntil > Date.now() &&
    !!worker.maxUntil &&
    Date.parse(worker.maxUntil) > Date.now()
  );
}

function withoutRelay({ relay: _, ...plan }: HarnessWorkerLaunch): HarnessWorkerLaunch {
  return plan;
}

/** This computer's folder that no worker mounts, when PCC names one. */
export function pccPrivateRoot() {
  const root = process.env.PCC_PRIVATE_DIR;
  if (!root || !isAbsolute(root)) return;
  try {
    if (!lstatSync(root).isDirectory()) return;
    accessSync(root, constants.W_OK | constants.X_OK);
    return join(root, "opensteer");
  } catch {
    return;
  }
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
  readonly #recovery;
  readonly #client: PccClient;
  readonly memory: RunMemory;
  readonly #available: () => number | undefined;
  readonly #ssh: typeof pinnedSsh;
  readonly #shutdown = new AbortController();
  #closing?: Promise<void>;
  readonly #reported = new Set<string>();
  readonly #held = new Map<string, Held>();

  readonly #waiting = new Map<(handoff?: Iterable<Opening>) => void, string | undefined>();
  readonly #opening = new Map<string, Opening>();
  readonly #changeListeners = new Set<() => void>();
  #changeVersion = 0;
  #creating = 0;
  #unreported = 0;
  #status?: Status;
  #checking = false;
  #nextOverflow = 0;
  #relieving: Promise<void> | undefined;
  #failedAt = -Infinity;
  #allowanceTimer: NodeJS.Timeout | undefined;
  #checkedAt = -Infinity;
  readonly #log: Log | undefined;

  get #enabled() {
    const status = this.#status;
    return (
      !!status?.available &&
      status.limit > 0 &&
      (!status.expiresAt ||
        Date.parse(status.expiresAt) > Math.max(Date.now(), Date.parse(status.now)))
    );
  }

  get #drain() {
    const status = this.#status;
    return !this.#enabled || !status || status.limit < Math.max(status.active, this.#held.size);
  }

  reserveCheck(bytes: number) {
    if (this.#waiting.size) return undefined;
    return this.memory.reserveCheck(bytes, this.#available());
  }

  static onComputer(
    runnerId: string,
    available?: () => number | undefined,
    report?: (message: string) => void,
    log?: Log,
    total: () => number = runnerMemoryBytes,
  ) {
    if (process.platform !== "linux") return undefined;
    const privateRoot = pccPrivateRoot();

    if (!privateRoot) {
      if (existsSync(pccSocket) || process.env.PCC_PRIVATE_DIR !== undefined)
        report?.(
          "Worker placement disabled. PCC_PRIVATE_DIR must be an absolute, writable directory.",
        );
      return;
    }
    return new WorkerPlacement(
      new PccClient(runnerId),
      available,
      pinnedSsh,
      join(privateRoot, "workers", runnerId),
      { report, total, log },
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
      total?: () => number;
    } = {},
  ) {
    this.memory = new RunMemory(options.total ?? runnerMemoryBytes, () => {
      if (!this.#opening.size) this.#notifyChange();
    });
    this.#log = options.log;
    this.#report = options.report;
    this.#recovery = workerRecovery(client, records, this.#shutdown.signal, {
      available: () => this.canPlace,
      report: options.report,
      event: (id, event) => this.#event(id, event),
      refusal: (id, error) => this.#refusal(id, error),
    });
    this.#client = client;
    this.#available = available;
    this.#ssh = ssh;
  }

  get canPlace() {
    return !this.#shutdown.signal.aborted && existsSync(this.#client.socketPath);
  }

  async #refresh(interval = allowanceCheckMs) {
    if (
      this.#checking ||
      !this.canPlace ||
      Date.now() - this.#checkedAt < interval ||
      Date.now() - this.#failedAt < allowanceCheckMs
    )
      return;
    // A status includes only creates acknowledged before we asked for it.
    const confirmed = this.#unreported;
    this.#checking = true;
    try {
      const signal = AbortSignal.any([this.#shutdown.signal, AbortSignal.timeout(3000)]);
      const status = await this.#client.status(signal);
      this.#unreported -= confirmed;
      this.#status = status;
      this.#checkedAt = Date.now();
      if (!this.#opening.size) this.#notifyChange();
      if (status.reason) this.#refusal("status", new PccRefusal(status.reason, false));
      if (this.#drain)
        for (const worker of this.#held.values()) {
          if (worker.idle) void this.#retire(worker);
        }
    } catch (error) {
      this.#failedAt = Date.now();
      this.#refusal("status", error);
    } finally {
      this.#checking = false;
    }
  }

  enabled() {
    void this.#refresh();
    return this.canPlace && this.#enabled;
  }

  shutdown() {
    clearInterval(this.#allowanceTimer);
    this.#shutdown.abort();
    return (this.#closing ??= Promise.all([
      ...[...this.#held.values()].map((worker) => this.#retire(worker)),
      ...[...this.#opening.keys()]
        .filter((id) => !this.#held.has(id))
        .map((id) => this.#recovery.release(id)),
    ]).then(() => undefined));
  }

  #refusal(id: string, error: unknown) {
    if (!(error instanceof PccRefusal)) return;
    this.#warn(id + ":" + error.reason, "PCC refused " + id + " (" + error.reason + ").");
  }

  #warn(key: string, message: string) {
    if (this.#reported.has(key)) return;
    this.#reported.add(key);
    this.#report?.(message);
  }

  #event(workerId: string, event: string, fields?: Record<string, unknown>) {
    this.#log?.("worker.lifecycle", { workerId, event, ...fields });
  }

  #notifyChange() {
    this.#changeVersion += 1;
    for (const listener of this.#changeListeners) listener();
    this.#changeListeners.clear();
  }

  #readAvailable() {
    try {
      return this.#available();
    } catch {
      return undefined;
    }
  }

  sweep(hold: Hold) {
    return this.#recovery.sweep(hold, (id) => this.#held.has(id) || this.#opening.has(id));
  }

  async place(input: Request): Promise<PlacedRun | undefined> {
    const began = performance.now();
    const until = Date.now() + capacityWaitMs;
    const stopped = AbortSignal.any([input.signal, this.#shutdown.signal]);
    let estimateBytes = 0;
    let available: number | undefined;
    let workerId: string | undefined;
    let workerAvailableBytes: number | undefined;
    let state: "checking" | "waiting" | undefined;
    let decided = false;

    const show = (next: "checking" | "waiting") => {
      if (next === state || stopped.aborted || decided) return;
      state = next;
      input.progress?.(next);
    };
    const decision = (outcome: "local" | "fallback" | "placed", reason: string) => {
      if (decided) return;
      decided = true;
      if (outcome === "placed") input.progress?.("worker");
      else if (state) input.progress?.("local");
      this.#log?.("run.placement", {
        runId: input.runId,
        driverKind: input.engine,
        outcome,
        reason,
        elapsedMs: Math.round(performance.now() - began),
        estimateBytes,
        availableBytes: available,
        workerId,
        workerAvailableBytes,
      });
    };
    const local = (reason: string, outcome: "local" | "fallback" = "fallback") => {
      if (!stopped.aborted) estimateBytes = this.memory.reserveLocal(input.runId, input.engine);
      decision(outcome, stopped.aborted ? "cancelled" : reason);
      return undefined;
    };

    if (input.voice) return local("voice", "local");
    if (!this.canPlace) return local("no-socket");
    if (this.#status && !this.#enabled)
      return local(this.#status.available ? "workers-off" : "unavailable");

    // Only the head can spend capacity. Cancelling any other request simply
    // removes it. Every deadline starts on arrival, including time in line.
    let wake: ((handoff?: Iterable<Opening>) => void) | undefined;
    let onAbort: (() => void) | undefined;
    const observedOpenings = new Set<Opening>();
    const trackOpenings = (extra?: Iterable<Opening>) => {
      for (const entry of this.#opening.values()) observedOpenings.add(entry);
      if (extra) {
        for (const entry of extra) {
          if (entry.failed || this.#opening.has(entry.id)) observedOpenings.add(entry);
        }
      }
    };
    const leave = (handoff?: Iterable<Opening>) => {
      if (!wake) return;
      if (onAbort) stopped.removeEventListener("abort", onAbort);
      const wasHead = this.#waiting.keys().next().value === wake;
      this.#waiting.delete(wake);
      if (wasHead) this.#waiting.keys().next().value?.(handoff);
      wake = undefined;
      onAbort = undefined;
    };

    let stage = input.warm ? "warm" : "unsupported-engine";
    let remote = !input.warm && !!input.adapter.workerLaunch;
    let prepared: Prepared | undefined;
    let short: Held | undefined;
    let orderFailed = false;

    try {
      while (!stopped.aborted) {
        if (!wake) {
          const turn = Promise.withResolvers<void>();
          wake = (handoff) => {
            if (!stopped.aborted) trackOpenings(handoff);
            turn.resolve();
          };
          this.#waiting.set(wake, remote ? input.engine : undefined);
          if (this.#waiting.size > 1) {
            onAbort = () => turn.resolve();
            stopped.addEventListener("abort", onAbort, { once: true });
            show("waiting");
            if (!stopped.aborted) await turn.promise;
            continue;
          }
          trackOpenings();
        }

        available = this.#readAvailable();
        if (available === undefined && !this.#status) return local("unknown-memory");
        const required = this.memory.required(input.engine);
        if (available !== undefined && available >= required) return local("headroom", "local");

        const remaining = until - Date.now();
        const status =
          Date.now() - this.#checkedAt < 2 * allowanceCheckMs ? this.#status : undefined;
        // A ready worker leaves the pool count as soon as we claim it.
        const ready =
          [...this.#opening.values()].some((w) => !w.cold) ||
          (status && status.ready > 0 && status.active < status.limit && !this.#drain);
        // An idle computer waits only for a worker that this run can use.
        if (this.memory.idle && (!remote || (!this.#held.size && !ready && this.#status)))
          return local("idle", "local");
        if (remaining <= 0 && Date.now() >= this.#nextOverflow) {
          this.#nextOverflow = Date.now() + overflowSpacingMs;
          return local(stage);
        }

        const changeVersion = this.#changeVersion;
        if (remote && remaining > 0 && this.canPlace) {
          try {
            if (!prepared) {
              const result = await this.#prepareLaunch(input, stopped, until);
              if ("failedStage" in result) {
                stage = result.failedStage;
                remote = false;
              } else {
                prepared = result.prepared;
              }
              continue;
            }
            trackOpenings();
            const openingBefore = this.#opening.size;
            const found = await this.#room(input.engine, short, stopped, until);
            stopped.throwIfAborted();
            if (!found) {
              const failedOrder = [...observedOpenings].find((entry) => entry.failed);
              if (failedOrder?.failed) {
                observedOpenings.delete(failedOrder);
                const hasSibling =
                  this.#opening.size > 0 || [...observedOpenings].some((entry) => !entry.failed);
                for (const entry of observedOpenings) {
                  if (!this.#opening.has(entry.id)) observedOpenings.delete(entry);
                }
                stage =
                  failedOrder.failed.error instanceof PccRefusal
                    ? failedOrder.failed.error.reason
                    : "attach";
                orderFailed = true;
                remote = hasSibling;
                continue;
              }
              for (const entry of observedOpenings) {
                if (!this.#opening.has(entry.id) && !entry.failed) observedOpenings.delete(entry);
              }
            }
            if (
              Date.now() >= until ||
              openingBefore !== this.#opening.size ||
              (status && status !== this.#status)
            )
              continue;
            const order = !found && !orderFailed && status && !this.#drain && this.#orders(status);
            const layout = found?.worker.layout ?? (order ? status.layout : undefined);
            stage = "private-path";
            if (
              layout &&
              !sharedLaunch(layout, input, prepared.plan, prepared.resolvedExecutable, () =>
                this.#warn(
                  "install",
                  "PCC workers cannot access the Runner's Node or browser harness installation. Install the Runner under a shared root such as /opt.",
                ),
              )
            )
              throw new Error(stage);
            if (found) {
              const { worker, source } = found;
              workerId = worker.id;
              workerAvailableBytes = found.free;
              // A rejected attempt can still be cleaning up on the previous worker.
              estimateBytes = found.bytes;
              const start: Start = { bytes: found.bytes };
              clearTimeout(worker.idle);
              delete worker.idle;
              worker.starts.add(start);
              // The reservation covers the engine until its memory shows up.
              observedOpenings.clear();
              leave();
              input.mark?.("reserveEnd");
              show("checking");
              const result = await this.#launch(
                worker,
                start,
                input,
                prepared,
                until,
                () => decision("placed", source),
                () => local("ssh-before-write"),
                () => decision("fallback", "cancelled-before-launch"),
              );
              if (typeof result !== "string") return result;
              stage = result;
              // Rejoin at the tail with the original deadline. Try one other worker.
              remote = stage === "worker-memory" && !short;
              short = worker;
              continue;
            }
            if (order) {
              stage = "worker-too-small";
              this.#orderWorkers(status, input.engine, order, remaining, show);
              trackOpenings();
            }
            stage = this.#waitStage(status, short);
            if (!this.#opening.size || this.#unreported) void this.#refresh(1000);
          } catch (error) {
            if (error instanceof PccRefusal) stage = error.reason;
            remote = false;
            continue;
          }
        }

        // A permission expiring while requests wait cannot free local RAM.
        if (!this.#status) return local(stage);
        const opening = remote ? [...this.#opening.values()] : [];
        const waited = await this.#waitForCapacity({
          remaining,
          required,
          opening,
          input,
          stopped,
          show,
          changeVersion,
        });
        if (waited && !stopped.aborted) {
          for (const entry of opening) {
            if (entry.failed) observedOpenings.delete(entry);
          }
          const hasSibling =
            waited.keepRemote &&
            (this.#opening.size > 0 || [...observedOpenings].some((entry) => !entry.failed));
          for (const entry of observedOpenings) {
            if (!this.#opening.has(entry.id)) observedOpenings.delete(entry);
          }
          stage = waited.stage;
          orderFailed = true;
          remote = hasSibling;
        }
      }
      return local("cancelled");
    } finally {
      leave(stopped.aborted ? observedOpenings : undefined);
    }
  }

  async #prepareLaunch(
    input: Request,
    stopped: AbortSignal,
    until: number,
  ): Promise<{ prepared: Prepared } | { failedStage: string }> {
    let stage = "sign-in";
    try {
      const plan = await bounded(input.adapter.workerLaunch!(input.context), stopped, until, 3000);
      input.mark?.("workerLaunchEnd");
      if (!plan) return { failedStage: stage };
      stage = "executable";
      const resolvedExecutable = isAbsolute(plan.executable)
        ? plan.executable
        : resolveCommand(plan.executable, {
            platform: "linux",
            environment: input.context.environment,
            cwd: input.cwd,
          })?.path;
      if (!resolvedExecutable) return { failedStage: stage };
      stage = "services";
      void this.#refresh();
      const urls = await bounded(input.urls, stopped, until);
      if (urls.length !== 2) return { failedStage: stage };
      return { prepared: { plan, resolvedExecutable, urls } };
    } catch (error) {
      return { failedStage: error instanceof PccRefusal ? error.reason : stage };
    }
  }

  #orderWorkers(
    status: Status,
    engine: string,
    order: number,
    remaining: number,
    show: (next: "checking" | "waiting") => void,
  ) {
    const bytes = status.worker.memoryMiB * 1024 ** 2;
    if (!fits(bytes, [], this.memory.estimate(engine, bytes), true))
      throw new Error("worker-too-small");
    const deadline = AbortSignal.any([this.#shutdown.signal, AbortSignal.timeout(remaining)]);
    const cold = !status.ready;
    for (let i = 0; i < order; i++) {
      const id = randomUUID();
      const result = this.#open(id, deadline, status, cold, () => show("checking")).finally(() => {
        this.#opening.delete(id);
      });
      const entry: Opening = { id, result, cold };
      result.catch((error: unknown) => {
        entry.failed = { error };
      });
      this.#opening.set(id, entry);
    }
  }

  #waitStage(status: Status | undefined, short: Held | undefined): string {
    if (!status) return "status";
    if (!status.available) return "unavailable";
    if (!status.limit) return "workers-off";
    if (short) return "worker-memory";
    return Math.max(status.active, this.#held.size) >= status.limit ? "worker-limit" : "none-ready";
  }

  async #waitForCapacity({
    remaining,
    required,
    opening,
    input,
    stopped,
    show,
    changeVersion,
  }: {
    readonly remaining: number;
    readonly required: number;
    readonly opening: readonly Opening[];
    readonly input: Request;
    readonly stopped: AbortSignal;
    readonly show: (next: "checking" | "waiting") => void;
    readonly changeVersion: number;
  }): Promise<{ readonly stage: string; readonly keepRemote: boolean } | undefined> {
    if (opening.every((w) => w.cold)) {
      show("waiting");
      if (input.relieve && !this.#relieving)
        this.#relieving = input
          .relieve(required)
          .catch(() => undefined)
          .finally(() => {
            this.#relieving = undefined;
          });
    }
    const tickAbort = new AbortController();
    const tickSignal = AbortSignal.any([stopped, tickAbort.signal]);
    const tick = delay(remaining > 0 ? Math.min(250, remaining) : 250, tickSignal).catch(
      () => undefined,
    );
    let onChange: (() => void) | undefined;
    const changed =
      this.#changeVersion !== changeVersion
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            onChange = resolve;
            this.#changeListeners.add(resolve);
          });
    try {
      await Promise.race([...opening.map((w) => w.result), tick, changed]);
      return undefined;
    } catch (error) {
      // A sibling order may have attached in the same tick. Use it
      // without repeatedly ordering a replacement for the failed one.
      return {
        stage: error instanceof PccRefusal ? error.reason : "attach",
        keepRemote: opening.length > 1,
      };
    } finally {
      if (onChange) this.#changeListeners.delete(onChange);
      tickAbort.abort();
    }
  }

  #orders(status: Status) {
    const bytes = status.worker.memoryMiB * 1024 ** 2;
    const limit = workerRunLimit(status.worker.vcpus);
    let needed = 0;
    let free = 0;
    let slots = 0;
    for (const engine of this.#waiting.values()) {
      if (!engine) continue;
      const cost = this.memory.estimate(engine, bytes);
      if (!slots || !fits(free, [], cost, true)) {
        needed++;
        free = bytes;
        slots = limit;
      }
      free -= cost;
      slots--;
    }
    const pending = this.#creating + this.#unreported;
    const active = Math.max(status.active + pending, this.#held.size + this.#opening.size);
    // With an empty pool, confirm each cold order before spending again.
    const supply = status.ready || (status.poolStarting ? 0 : 1);
    return Math.max(
      0,
      Math.min(needed - this.#opening.size, status.limit - active, supply - pending),
    );
  }

  async #probeWorker(
    worker: Held,
    engine: string,
    signal: AbortSignal,
    until: number,
  ): Promise<RoomMatch | undefined> {
    if (worker.checkingIdle) await bounded(worker.checkingIdle, signal, until);
    if (this.#drain || !accepting(worker)) return undefined;
    const bytes = this.memory.estimate(engine, worker.bytes);
    // A fresh worker reports its real headroom in the SSH bootstrap.
    if (!worker.starts.size && !worker.reusable) return { worker, bytes, source: "new" };
    const free = await bounded(worker.ssh.memoryBytes(), signal, until, probeMs).catch(() => 0);
    signal.throwIfAborted();
    if (!this.#drain && accepting(worker) && fits(free, worker.starts, bytes, true))
      return { worker, bytes, free, source: worker.idle ? "idle" : "held" };
    return undefined;
  }

  async #room(
    engine: string,
    short: Held | undefined,
    signal: AbortSignal,
    until: number,
  ): Promise<RoomMatch | undefined> {
    if (this.#drain) return undefined;
    const candidates = [...this.#held.values()].filter(
      (worker) => worker !== short && worker.starts.size < worker.limit,
    );
    if (!candidates.length) return undefined;
    if (candidates.length === 1) return this.#probeWorker(candidates[0]!, engine, signal, until);

    // Probe eligible workers concurrently to bound stalls, while selecting in
    // #held order so runs pack onto existing workers before touching fresh ones.
    const probe = new AbortController();
    const probeSignal = AbortSignal.any([signal, probe.signal]);
    const probes = candidates.map((worker) =>
      this.#probeWorker(worker, engine, probeSignal, until).then(
        (match) => ({ ok: true as const, match }),
        (error: unknown) => ({ ok: false as const, error }),
      ),
    );
    try {
      let firstError: unknown;
      for (const result of probes) {
        const outcome = await result;
        signal.throwIfAborted();
        if (!outcome.ok) firstError ??= outcome.error;
        else if (
          outcome.match &&
          !this.#drain &&
          accepting(outcome.match.worker) &&
          outcome.match.worker.starts.size < outcome.match.worker.limit
        )
          return outcome.match;
      }
      if (firstError !== undefined) throw firstError;
      return undefined;
    } finally {
      probe.abort();
    }
  }

  async #launch(
    worker: Held,
    start: Start,
    input: Request,
    { plan, resolvedExecutable, urls }: Prepared,
    until: number,
    onRemote: () => void,
    onLocal: () => void,
    cancelled: () => void,
  ): Promise<PlacedRun | string> {
    const budget = Math.max(0, Math.min(until - Date.now(), remotePlacementMs));
    const launch = AbortSignal.any([
      input.signal,
      this.#shutdown.signal,
      AbortSignal.timeout(budget),
    ]);
    let stage = "draining";
    let relay: HarnessWorkerRelay | undefined;
    const closeRelay = () => relay?.close().catch(() => undefined);
    let marker: string | undefined;
    try {
      launch.throwIfAborted();
      if (this.#drain || !accepting(worker)) throw new Error("Worker draining");
      // A subscription is relayed from the computer through this Run's SSH
      // connection. The relay also serves a local fallback, on the same port.
      stage = "relay";
      const openingRelay = plan.relay?.();
      const started =
        openingRelay &&
        (await bounded(openingRelay, launch, until, budget).catch((error) => {
          void openingRelay.then((late) => late.close()).catch(() => undefined);
          throw error;
        }));
      relay = started;
      launch.throwIfAborted();
      const command: HarnessWorkerLaunch = started
        ? {
            ...withoutRelay(plan),
            credentials: { ...plan.credentials, ...started.environment },
            signInFailure: () => started.failure(),
          }
        : plan;

      let closing: ReturnType<WorkerRun["close"]> | undefined;
      let localFallback = false;
      let launched = false;
      stage = "ssh-start";
      start.memory = new GroupMemory();
      let bounced = false;
      const pending = worker.ssh.start({
        retired: () => bounced || this.#drain || !accepting(worker),
        memory: start.memory,
        onRemote: () => {
          launched = true;
          onRemote();
        },
        onLocal: () => {
          localFallback = true;
          // The driver's synchronous spawn hook cannot yield to the queue.
          onLocal();
          delete start.slot;
          void this.#finish(worker, start, marker);
        },
        ...input,
        plan: command,
        urls: relay ? [...urls, relay.url] : urls,
        signal: launch,
        shutdown: this.#shutdown.signal,
        layout: worker.layout,
        resolvedExecutable,
      });
      const slot: Slot = {
        stop: () => {
          if (launched) input.onRetired?.();
          else bounced = true;
        },
        close: () =>
          (closing ??= withTimeout(
            bounced && pending.disconnect
              ? pending.disconnect().then(() => ({ empty: true, oom: false }))
              : pending.close(),
            cleanupMs * Math.ceil(Math.max(1, worker.starts.size) / cleanupConcurrency),
            {
              timeoutError: () => new Error("Worker stop unconfirmed"),
            },
          ).catch(() => ({ empty: false, oom: false }))),
      };
      // Retirement owns the bounded SSH cleanup even before admission. Only
      // an admitted slot takes priority over other memory reservations.
      start.bootstrapClose = slot.close;
      // Start the durable marker while SSH is opening. Both must finish
      // before launch, including on failure so a late write can't leak.
      const [bootstrap, saved] = await Promise.allSettled([
        bounded(pending.ready, launch, until, budget).then(() => input.mark?.("bootstrapReady")),
        this.#recovery.record(worker.id, input).then((file) => {
          marker = file;
          if (file) input.mark?.("markerSynced");
        }),
      ]);
      if (bootstrap.status === "rejected") throw bootstrap.reason;
      if (saved.status === "rejected") {
        stage = "marker";
        throw saved.reason;
      }
      stage = "draining";
      launch.throwIfAborted();
      if (this.#drain || !accepting(worker)) throw new Error("Worker draining");

      // MemAvailable can fall between reservation and the launch frame.
      const free = start.memory.availableBefore;
      // Earlier reservations and any sibling already admitted take priority.
      const starts = [...worker.starts];
      const index = starts.indexOf(start);
      const prior = starts.filter((other, i) => i < index || !!other.slot);
      if (free !== undefined && !fits(free, prior, start.bytes, true)) {
        stage = "worker-memory";
        throw new Error(stage);
      }
      delete start.bootstrapClose;
      start.slot = slot;
      return {
        command,
        wrap: pending.wrap,
        maxUntil: this.#deadline(worker),
        finish: async (failed) => {
          if (localFallback || bounced) void pending.close().catch(() => undefined);
          try {
            if (localFallback) return { oom: false, local: true };
            if (!launched) cancelled();
            slot.stop = undefined;
            const [reason, result] = await Promise.all([
              failed && !this.#shutdown.signal.aborted
                ? this.#client.get(worker.id, AbortSignal.timeout(750)).then(
                    (m) => m.endReason,
                    () => undefined,
                  )
                : undefined,
              this.#finish(worker, start, marker, launched ? !failed : undefined),
            ]);
            return { ...result, reservation: start.bytes, ...(reason ? { reason } : {}) };
          } finally {
            await closeRelay();
          }
        },
      };
    } catch {
      // No launch frame was possible yet. Free only this reservation.
      void closeRelay();
      void this.#finish(worker, start, marker);
      delete start.memory;
      return stage;
    }
  }

  #deadline(worker: Held) {
    const expiry = this.#status?.expiresAt;
    return expiry && worker.maxUntil && Date.parse(expiry) < Date.parse(worker.maxUntil)
      ? expiry
      : worker.maxUntil;
  }

  async #open(
    id: string,
    signal: AbortSignal,
    status: Status,
    cold: boolean,
    connecting: () => void,
  ) {
    const seconds = status.limits.defaultLeaseSeconds;
    const began = performance.now();
    this.#event(id, "creating");

    let ssh: Ssh | undefined;
    try {
      const attach = cold ? signal : AbortSignal.any([signal, AbortSignal.timeout(attachMs)]);

      this.#creating++;
      let machine = await this.#client.create(id, seconds, attach).finally(() => {
        this.#unreported++;
        if (--this.#creating === 0) void this.#refresh(0);
      });
      if (!cold) connecting();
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
      signal.throwIfAborted();
      const worker: Held = {
        id,
        ssh,
        layout: status.layout,
        limit: workerRunLimit(status.worker.vcpus),
        bytes: status.worker.memoryMiB * 1024 ** 2,
        starts: new Set(),
        renewalMs: Math.min((seconds * 1000) / 3, 300_000),
        leaseUntil: Date.parse(machine.leaseUntil),
        maxUntil: machine.maxUntil ?? undefined,
      };
      if (this.#drain || !accepting(worker)) throw new Error("Worker draining");
      this.#event(id, "attached", { elapsedMs: Math.round(performance.now() - began) });
      this.#held.set(id, worker);
      this.#allowanceTimer ??= setInterval(() => {
        void this.#refresh(0);
      }, allowanceCheckMs).unref();
      this.#renew(worker, seconds);

      if (!this.#waiting.size && (!cold || [...this.#held.values()].some((other) => other.idle)))
        void this.#retire(worker);
      else worker.idle = setTimeout(() => void this.#retire(worker), idleMs).unref();
    } catch (error) {
      this.#refusal(id, error);
      this.#event(id, "attach-failed", {
        reason: error instanceof PccRefusal ? error.reason : "unavailable",
      });
      // Even a lost create response may have committed the reservation.
      if (!this.#shutdown.signal.aborted) void this.#recovery.release(id);
      void ssh?.close().catch(() => undefined);
      throw error;
    }
  }

  #renew(worker: Held, seconds: number) {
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
      const starts = [...worker.starts];
      if (!this.#shutdown.signal.aborted) for (const start of starts) start.slot?.stop?.();
      await Promise.all(starts.map((start) => start.slot?.close() ?? start.bootstrapClose?.()));
      void worker.ssh.close().catch(() => undefined);
      const release = await this.#recovery.release(worker.id);
      this.#held.delete(worker.id);
      this.#notifyChange();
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
    marker: string | undefined,
    reuse?: boolean,
  ): Promise<WorkerEnd> {
    // No launch frame was possible on refusal. Keep its cleanup attached to
    // the worker until it settles, without delaying the caller's local fallback.
    if (start.bootstrapClose) await start.bootstrapClose();
    const { empty, ...result } = start.slot
      ? await start.slot.close()
      : { empty: true, oom: false };
    held.starts.delete(start);
    if (reuse !== undefined) held.reusable = reuse && !result.oom;
    if (empty && held.starts.size) this.#notifyChange();
    let release: Release | undefined;
    if (!empty) release = await this.#retire(held);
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
        this.#notifyChange();
      } else await this.#retire(held);
    }
    if (release?.unproven)
      return { ...result, unproven: release.unproven.then(() => forget(marker)) };
    await forget(marker);
    return result;
  }
}
