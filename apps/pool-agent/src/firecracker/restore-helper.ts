/**
 * Whether this host wakes guests with the restore helper (host/restore-memory.c), and the one
 * rule for a wake that tries it: any failure of the helper's way before the vCPUs run, while the
 * wake's deadline has not passed, is followed in the same call by Firecracker's file-backed
 * restore of the same image. The helper's way has its own share of the deadline
 * (`helperShareMs`), so a helper that fails late still leaves the file-backed restore its time.
 *
 * The helper is per host, not per image. A helper that fails `limit` wakes in a row by its own
 * fault is turned off; after `cooldownMs` one wake tries it again (one more failure turns it off
 * again), and restarting the agent turns it on at once. Each change is said in the journal and in
 * `restoreHelperStateFile`, which `setup-host.sh check` reads.
 */
import { FirecrackerApiError } from "./api.js";
import { HelperExited } from "./exec.js";

/** What `setup-host.sh check` reads (beside `kvm-pit.json`). */
export const restoreHelperStateFile = "/run/opensteer-pool/restore-helper.json";

/**
 * The helper's way gets this much of a wake's restore deadline (the agent's is 30 s). Measured on
 * c4-standard-16-lssd, cache dropped: the helper's whole restore took 1.9-2.5 s for a 3 GiB guest
 * and 2.0 s for an 8 GiB one (it copies only the resident pages); the file-backed load took
 * 0.10-0.12 s at either size (it maps the file and reads nothing), and a whole fallback, the
 * failed helper attempt and its reset included, 0.2-0.7 s. 20 s is eight times the helper's
 * slowest measured restore, and leaves the file-backed restore 10 s, a hundred times its own.
 */
export const helperShareMs = 20_000;
/** How long the helper stays off after `limit` failures before one wake tries it again. */
export const helperCooldownMs = 15 * 60_000;

/** The helper's exit code when the saved memory file is not root's own one-link regular file. */
const refusedImageExit = 3;

export type RestoreHelperState = "in use" | "off" | "absent" | "untrusted" | "no userfaultfd";

export interface RestoreHelperReport {
  readonly state: RestoreHelperState;
  readonly file: string | null;
  /** The helper's own failures since its last success. */
  readonly failuresInRow: number;
  readonly failures: number;
  readonly fallbacks: number;
  /** Why it is off or last failed. */
  readonly reason: string | null;
  /** When an `off` helper is tried again (ISO time), or null. */
  readonly retryAt: string | null;
}

/**
 * A failure of the helper's way that the helper caused: it would not start, ended before the load
 * finished, did not finish the fill, or did not finish within its share. `counts` is false when it
 * only refused a saved file it must not read (another link to it, made by the slot's own VMM user,
 * is the tenant's doing, not the helper's).
 */
export class HelperFailure extends Error {
  override readonly name = "HelperFailure";
  readonly counts: boolean;
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.counts = !(cause instanceof HelperExited && cause.code === refusedImageExit);
  }
}

/** Firecracker refused the userfaultfd load while the helper was still serving it. */
export class UffdLoadRefused extends Error {
  override readonly name = "UffdLoadRefused";
  constructor(cause: FirecrackerApiError) {
    super(cause.message, { cause });
  }
}

export class RestoreHelperSwitch {
  readonly #limit: number;
  readonly #publish: (report: RestoreHelperReport) => void;
  readonly #now: () => number;
  readonly #cooldownMs: number;
  #file: string | null;
  #state: RestoreHelperState;
  #reason: string | null;
  #retryAt: number | null = null;
  #failuresInRow = 0;
  #failures = 0;
  #fallbacks = 0;

  constructor(
    found: { readonly file: string | null; readonly state: RestoreHelperState; reason?: string },
    publish: (report: RestoreHelperReport) => void,
    options: { readonly limit?: number; readonly cooldownMs?: number; now?: () => number } = {},
  ) {
    this.#file = found.state === "in use" ? found.file : null;
    this.#state = found.state;
    this.#reason = found.reason ?? null;
    this.#publish = publish;
    this.#limit = options.limit ?? 3;
    this.#cooldownMs = options.cooldownMs ?? helperCooldownMs;
    this.#now = options.now ?? Date.now;
    this.#publish(this.report());
  }

  /** The helper to try on this wake, or null for the file-backed restore. */
  get usable(): string | null {
    if (this.#state === "off" && this.#retryAt !== null && this.#now() >= this.#retryAt) {
      // Wakes try it again; the first of its own failures turns it off at once. Wakes that
      // start together after the cooldown may each try it (each falls back by itself if it
      // fails); that costs a fallback each, never a wake.
      this.#state = "in use";
      this.#retryAt = null;
      this.#failuresInRow = this.#limit - 1;
      this.#publish(this.report());
    }
    return this.#state === "in use" ? this.#file : null;
  }

  /** Whether guests booted or woken now have anonymous memory a save can write sparsely. */
  get enabled(): boolean {
    return this.#state === "in use";
  }

  report(): RestoreHelperReport {
    return {
      state: this.#state,
      file: this.#file,
      failuresInRow: this.#failuresInRow,
      failures: this.#failures,
      fallbacks: this.#fallbacks,
      reason: this.#reason,
      retryAt: this.#retryAt === null ? null : new Date(this.#retryAt).toISOString(),
    };
  }

  succeeded(): void {
    if (this.#failuresInRow === 0) return;
    this.#failuresInRow = 0;
    this.#publish(this.report());
  }

  /** A failure of the helper's own (`counted`), or one only said (`counted` false). */
  failed(error: unknown, counted = true): void {
    this.#reason = error instanceof Error ? error.message : String(error);
    if (counted) {
      this.#failures += 1;
      this.#failuresInRow += 1;
      if (this.#state === "in use" && this.#failuresInRow >= this.#limit) {
        this.#state = "off";
        this.#retryAt = this.#now() + this.#cooldownMs;
      }
    }
    this.#publish(this.report());
  }

  fellBack(): void {
    this.#fallbacks += 1;
  }
}

export interface RestoreWays {
  /**
   * The helper's way, bounded by `signal` (the wake's deadline and the helper's share, whichever
   * comes first). Throws HelperFailure for a failure the helper caused, UffdLoadRefused when
   * Firecracker refused its load.
   */
  readonly helper: (file: string, signal: AbortSignal) => Promise<void>;
  /** Ends what the helper's way left (its VMM, its jail), so the File way starts clean. */
  readonly reset: () => Promise<void>;
  readonly file: () => Promise<void>;
  /** The wake's restore deadline. */
  readonly signal: AbortSignal;
  readonly log: (event: Readonly<Record<string, unknown>>) => void;
  readonly shareMs?: number;
}

/**
 * The helper's way when it is on; on any failure of it, and while the wake's deadline has not
 * passed, the File way in the same call.
 *
 * What counts against the helper: a HelperFailure that `counts`, and a refused userfaultfd load
 * once the File way has loaded the same image (otherwise the image, not the helper, is at fault).
 * Nothing counts once the wake's deadline has passed: a slow array is not the helper's fault.
 */
export async function restoreWithFallback(
  helper: RestoreHelperSwitch,
  ways: RestoreWays,
): Promise<"helper" | "file"> {
  const file = helper.usable;
  if (!file) {
    await ways.file();
    return "file";
  }
  const share = AbortSignal.any([ways.signal, AbortSignal.timeout(ways.shareMs ?? helperShareMs)]);
  try {
    await ways.helper(file, share);
    helper.succeeded();
    return "helper";
  } catch (error) {
    if (ways.signal.aborted) throw error;
    const own = error instanceof HelperFailure;
    helper.fellBack();
    if (own) helper.failed(error, error.counts);
    ways.log({
      event: "restore.fallback",
      stage: own ? "helper" : error instanceof UffdLoadRefused ? "load" : "other",
      counted: own ? error.counts : false,
      message: error instanceof Error ? error.message : String(error),
      helper: helper.report().state,
    });
    await ways.reset();
    await ways.file();
    if (error instanceof UffdLoadRefused) helper.failed(error);
    return "file";
  }
}

export type HelperEnd = { readonly value: Record<string, unknown> } | { readonly error: unknown };

/**
 * Firecracker's userfaultfd load, raced against the helper that serves it. Firecracker keeps its
 * own copy of the userfaultfd, so a page fault after the helper has gone blocks the load instead of
 * failing it: whenever the helper ends first, or the share runs out, the helper and this VMM are
 * ended at once (`endVmm`, through its cgroup), so the load fails now and the File way can run.
 */
export async function loadWithHelper(steps: {
  readonly load: () => Promise<void>;
  /** The helper's end, never rejecting (see Helper.done). */
  readonly done: Promise<HelperEnd>;
  readonly cancel: () => void;
  readonly endVmm: () => Promise<unknown>;
  readonly signal: AbortSignal;
}): Promise<void> {
  let ended: HelperEnd | undefined;
  void steps.done.then((end) => (ended = end));
  const loading = steps.load().then(
    () => ({ loaded: true as const }),
    (error: unknown) => ({ loadError: error }),
  );
  let onAbort: (() => void) | undefined;
  const outcome = await Promise.race([
    loading,
    steps.done.then((end) => ({ helperEnded: end })),
    new Promise<{ aborted: true }>((resolve) => {
      onAbort = () => resolve({ aborted: true });
      if (steps.signal.aborted) onAbort();
      else steps.signal.addEventListener("abort", onAbort, { once: true });
    }),
  ]);
  if (onAbort) steps.signal.removeEventListener("abort", onAbort);
  if ("loaded" in outcome) return;
  steps.cancel();
  // A VMM that does not end is the same failure, said as such: the File way cannot use its jail.
  await steps.endVmm().catch((error: unknown) => {
    throw new HelperFailure(new Error(`its VMM did not end: ${String(error)}`, { cause: error }));
  });
  await loading;
  if ("helperEnded" in outcome) {
    const end = outcome.helperEnded;
    throw new HelperFailure(
      "error" in end ? end.error : new Error("ended before the load finished"),
    );
  }
  if ("aborted" in outcome)
    throw new HelperFailure(new Error("the load did not finish within the helper's share"));
  // The load failed first. If the helper had already ended, it is why.
  if (ended && "error" in ended) throw new HelperFailure(ended.error);
  if (outcome.loadError instanceof FirecrackerApiError)
    throw new UffdLoadRefused(outcome.loadError);
  throw outcome.loadError;
}
