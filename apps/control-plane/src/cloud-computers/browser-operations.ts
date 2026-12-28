import { setTimeout as delay } from "node:timers/promises";
import { sql, type Kysely, type Transaction } from "kysely";
import { databasePoolSize } from "../database/database.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { firstFleet, newClaim, type BrowserFleet } from "./browser-fleet.js";
import type { BrowserControllerPort, ControllerRequest } from "./cloud-browser.js";

type Db = Kysely<ControlPlaneDatabaseSchema>;
type Tx = Transaction<ControlPlaneDatabaseSchema>;
type Lane = "open" | "exit" | "stop";
type Work<T> = (operation: BrowserOperation) => Promise<T>;
export type BrowserJob = { lane: "exit" | "stop"; browser: string; run: Work<void> };

type BrowserTable = "cloudComputerBrowsers";
export type BrowserPlan<T> =
  | { done: T }
  | {
      request: ControllerRequest;
      lockOwner?: (tx: Tx) => Promise<unknown>;
      commit: (tx: Tx, reply: unknown, superseded: boolean) => Promise<T>;
    };
type Waiting = { person: boolean; resume: () => void };
const queueMs = 4500;
const leaseMs = 10000;
const callMs = 7000;
const requestMs = 9000;
class Busy extends Error {}
class Occupied extends Busy {}
function busy(error: unknown) {
  return (
    error instanceof Busy ||
    (error instanceof Error &&
      "code" in error &&
      // A lock not granted in time, a statement out of time, or the loser of a deadlock.
      ["55P03", "57014", "40P01"].includes(String(error.code)))
  );
}

async function within<T>(work: Promise<T>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Busy()), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class BrowserOperation {
  readonly #fleet: BrowserFleet;
  readonly #waitForClaim: boolean;
  readonly #deadline: number;
  /** For a read outside a transaction, before the first call. */
  readonly db: Db;
  readonly #send: BrowserControllerPort;
  constructor(
    db: Db,
    send: BrowserControllerPort,
    started = performance.now(),
    waitForClaim = false,
    fleet: BrowserFleet = firstFleet,
  ) {
    this.#fleet = fleet;
    this.#waitForClaim = waitForClaim;
    this.#deadline = started + requestMs;
    this.db = db;
    this.#send = send;
  }

  remaining() {
    const ms = Math.floor(this.#deadline - performance.now());
    if (ms <= 0) throw new Busy();
    return ms;
  }

  async transaction<T>(work: (tx: Tx) => Promise<T>) {
    this.remaining();
    return this.db.transaction().execute(async (tx) => {
      const ms = this.remaining();
      await sql`select set_config('lock_timeout',${String(Math.min(ms, 250))},true),
        set_config('statement_timeout',${String(Math.min(ms, 1000))},true)`.execute(tx);
      const result = await work(tx);
      this.remaining();
      return result;
    });
  }

  // Even the read-only calls and device heartbeats use the same deadline.
  async call(request: ControllerRequest) {
    const ms = Math.min(callMs, this.remaining());
    if (ms < 500) throw new Busy();
    const started = performance.now();
    const result = await within(this.#send(request, AbortSignal.timeout(ms - 100)), ms);
    if (performance.now() - started >= ms) throw new Busy();
    this.remaining();
    return result;
  }

  async available(tx: Tx, browser: string, table: BrowserTable = "cloudComputerBrowsers") {
    const row = await tx
      .selectFrom(table)
      .where("browser", "=", browser)
      .where(sql<boolean>`(claim_id is null or claim_until<=clock_timestamp())`)
      .select("browser")
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!row) throw new Occupied();
  }

  // The plan lives only in this process. The row contains the claim and
  // counter, never a request, login, ticket or response. Each call is one
  // independent claim, including the two halves of agent bootstrap.
  async dispatch<T>(
    browser: string,
    prepare: (tx: Tx) => Promise<BrowserPlan<T>>,
    options: { table?: BrowserTable; beforeClaim?: (tx: Tx) => Promise<unknown> } = {},
  ): Promise<T> {
    const { table = "cloudComputerBrowsers" } = options;
    const claimId = newClaim(this.#fleet);
    const take = () =>
      this.transaction(async (tx) => {
        // The sign-in precedes the browser in the same transaction, just
        // as it does at revocation. A failed claim rolls both changes back.
        await options.beforeClaim?.(tx);
        await this.available(tx, browser, table);
        const plan = await prepare(tx);
        if ("done" in plan) return plan;
        const { path, body } = plan.request;
        const issue = path === "/first" || path === "/open" || path === "/agent";
        const { operationNumber } = await tx
          .updateTable(table)
          .where("browser", "=", browser)
          .set({
            claimId,
            claimUntil: sql<Date>`clock_timestamp()+${leaseMs}*interval '1 millisecond'`,
            ...(issue ? { operationNumber: sql<string>`operation_number+1` } : {}),
          })
          .returning("operationNumber")
          .executeTakeFirstOrThrow();
        if (issue) body.order = operationNumber;
        if (path === "/end" && !body.order) throw new Error("Missing browser end order");
        return { ...plan, operationNumber };
      });
    const plan = await this.#take(take);
    if ("done" in plan) return plan.done;
    const reply = await this.call(plan.request).catch(() => undefined);
    const release = (tx: Tx) =>
      tx
        .updateTable(table)
        .where("browser", "=", browser)
        .where("claimId", "=", claimId)
        .set({ claimId: null, claimUntil: null });
    try {
      return await this.transaction(async (tx) => {
        await plan.lockOwner?.(tx);
        const current = await release(tx)
          .where(sql<boolean>`claim_until>clock_timestamp()`)
          .returning("operationNumber")
          .executeTakeFirst();
        if (!current) throw new Busy();
        return plan.commit(tx, reply, current.operationNumber !== plan.operationNumber);
      });
    } catch (error) {
      // A validation failure must not make a healthy registration wait for
      // lease expiry. A competing takeover can never lose its own claim.
      await this.transaction((tx) => release(tx).execute()).catch(() => undefined);
      throw error;
    }
  }

  async #take<T>(take: () => Promise<T>) {
    // Only a different replica can still own the claim after local admission.
    // Retry outside PostgreSQL. Stops remain durable for the next scan.
    let pause = 10;
    for (;;) {
      try {
        return await take();
      } catch (error) {
        if (
          !(error instanceof Occupied) ||
          !this.#waitForClaim ||
          this.remaining() <= requestMs - queueMs
        )
          throw error;
        await delay(pause);
        pause = Math.min(100, pause * 2);
      }
    }
  }
}

// One instance per Account store. Admit the complete operation before its
// first checkout. Only same-owner opens can queue. On the ten-slot
// production pool at most four opens, two exit operations and two stops can
// hold connections, leaving two for authentication and cancellation.
//
// A second browser service has an instance of its own. Its calls wait in places
// of their own, so one that never answers takes none from the first service's
// people. Its connections are its own as well, one in production: no operation
// holds one while its call is out.
export class BrowserOperations {
  readonly #fleet: BrowserFleet;
  readonly #db: Db;
  readonly #controller: BrowserControllerPort | undefined;
  readonly #limit: Record<Lane, number>;
  readonly #running = { open: 0, exit: 0, stop: 0 };
  readonly #outbound = { open: 0, exit: 0, stop: 0 };
  readonly #interactive: number;
  readonly #active = new Map<string, Promise<void>>();
  readonly #queues = new Map<string, Waiting[]>();
  #pending: BrowserJob[] = [];

  constructor(
    db: Db,
    controller: BrowserControllerPort | undefined,
    fleet: BrowserFleet = firstFleet,
  ) {
    this.#fleet = fleet;
    this.#db = db;
    this.#controller = controller;
    const size = databasePoolSize(db);
    if (fleet === firstFleet) {
      this.#limit = { open: 4, exit: 2, stop: size >= 5 ? 2 : 1 };
      this.#interactive = Math.max(1, size - this.#limit.stop - 1);
    } else {
      // No exits: nobody's own computer carries a browser there.
      this.#limit = { open: 4, exit: 0, stop: 2 };
      this.#interactive = 4;
    }
  }

  #available(lane: Lane) {
    return (
      this.#running[lane] < this.#limit[lane] &&
      this.#outbound[lane] < this.#limit[lane] &&
      (lane === "stop" || this.#running.open + this.#running.exit < this.#interactive)
    );
  }

  async #run<T>(lane: Lane, work: Work<T>, started = performance.now()) {
    if (!this.#available(lane)) throw new Busy();
    this.#running[lane]++;
    try {
      const op = new BrowserOperation(
        this.#db,
        async (request, signal) => {
          // A broken adapter that ignores its own timeout still occupies its
          // outbound slot until it settles, even after the request times out.
          if (this.#outbound[lane] >= this.#limit[lane]) throw new Busy();
          this.#outbound[lane]++;
          try {
            return await this.#controller?.(request, signal);
          } finally {
            this.#outbound[lane]--;
          }
        },
        started,
        lane === "open",
        this.#fleet,
      );
      const result = await work(op);
      op.remaining();
      return result;
    } finally {
      this.#running[lane]--;
    }
  }

  // Bound the caller even during a slow database checkout. #run retains its
  // slot and the database still owns the transaction until settlement. An
  // expired operation cannot dispatch a later call or return a ticket.
  async open<T>(work: Work<T>, key?: string, person = false) {
    const start = performance.now();
    const run = () => this.#run("open", work, start);
    try {
      return await within(key ? this.#serial(key, person, run) : run(), requestMs);
    } catch (error) {
      if (!busy(error)) throw error;
      return { waiting: "opening" } as const;
    }
  }

  // One short in-process queue per owner, before acquiring an open slot.
  // Only hand off permission to try. Never share a result between callers.
  async #serial<T>(key: string, person: boolean, run: () => Promise<T>) {
    let queue = this.#queues.get(key);
    if (queue) {
      if (queue.length >= 16) throw new Busy();
      const { resolve, promise } = Promise.withResolvers<void>();
      const waiter = { person, resume: resolve };
      queue.push(waiter);
      try {
        await within(promise, queueMs);
      } catch (error) {
        const index = queue.indexOf(waiter);
        if (index >= 0) queue.splice(index, 1);
        throw error;
      }
    } else {
      if (!this.#available("open")) throw new Busy();
      queue = [];
      this.#queues.set(key, queue);
    }
    try {
      return await run();
    } finally {
      const next = queue.findIndex((w) => w.person);
      if (queue.length) queue.splice(Math.max(0, next), 1)[0]!.resume();
      else this.#queues.delete(key);
    }
  }
  async exit<T>(work: Work<T>) {
    try {
      return await within(this.#run("exit", work), requestMs);
    } catch (error) {
      if (!busy(error)) throw error;
      throw new ControlPlaneError("unavailable", "Exit unavailable");
    }
  }

  // The database owns retries. Replace the bounded snapshot each tick rather
  // than appending duplicate jobs. One slow browser occupies one worker only.
  schedule(jobs: BrowserJob[], report: () => void) {
    this.#pending = jobs;
    const pump = () => {
      for (;;) {
        const index = this.#pending.findIndex(
          (j) => !this.#active.has(j.browser) && this.#available(j.lane),
        );
        if (index < 0) return;
        const job = this.#pending.splice(index, 1)[0]!;
        const task = this.#run(job.lane, job.run)
          .catch((error) => {
            if (!busy(error)) report();
          })
          .finally(() => {
            this.#active.delete(job.browser);
            pump();
          });
        this.#active.set(job.browser, task);
      }
    };
    pump();
  }
  async finish(shutdown = false) {
    if (shutdown) this.#pending = [];
    while (this.#active.size) await Promise.all(this.#active.values());
  }
}
