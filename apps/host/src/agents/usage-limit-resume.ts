import type {
  EnvironmentId,
  HarnessInstanceId,
  ModelSelection,
  RequestId,
  ThreadId,
} from "@opensteer/core";
import {
  usageLimitBlocks,
  usageLimitResumesAt,
  usageResetGraceMs,
  type HarnessInstanceCatalog,
} from "@opensteer/protocol";

/** A task paused because its account ran out of usage, as the Home stores the ask. */
export interface UsageLimitAsk {
  readonly requestId: RequestId;
  readonly threadId: ThreadId;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly environmentId: EnvironmentId;
  readonly modelSelection: ModelSelection | null;
  /**
   * When the Home dispatched the refused Run, or when the ask opened without one. Only a reset
   * after it can lift the limit that paused the task, however soon after the refusal it fell; a
   * continuation's own dispatch comes after the reset it woke for, so that reset never wakes it.
   */
  readonly pausedAt: Date;
  /** When the ask opened. Only a reading taken after it can withdraw a dated continuation. */
  readonly createdAt: Date;
  /** When the Home dated its continuation (`settlement.resumesAt`), or null before it has. */
  readonly resumesAt: Date | null;
}

function connectedUsage(catalog: HarnessInstanceCatalog | null) {
  if (!catalog || !("connections" in catalog)) return undefined;
  return catalog.connections.find((connection) => connection.status === "connected")?.usage;
}

/** When a usage-limited task may continue, by its account's latest reading (`usageLimitResumesAt`). */
export function usageLimitResumeAt(
  ask: Pick<UsageLimitAsk, "pausedAt" | "modelSelection">,
  catalog: HarnessInstanceCatalog | null,
): number | null {
  const usage = connectedUsage(catalog);
  if (!usage || !ask.modelSelection) return null;
  return usageLimitResumesAt(usage, ask.modelSelection, ask.pausedAt.getTime());
}

/**
 * Whether the account's latest reading withdraws a dated continuation: taken after the pause and
 * before the reset it waited for, it finds the task's model still blocked and dates no reset at
 * all. A reading without usage, or a healthy one, says nothing either way and leaves the time; one
 * taken after the reset leaves it to the continuation, whose run the provider answers itself.
 */
function withdrawsContinuation(
  ask: Pick<UsageLimitAsk, "pausedAt" | "createdAt" | "modelSelection">,
  catalog: HarnessInstanceCatalog | null,
  resumesAt: number,
): boolean {
  const usage = connectedUsage(catalog);
  if (!usage || !ask.modelSelection) return false;
  const observedAt = Date.parse(usage.observedAt);
  return (
    observedAt > ask.createdAt.getTime() &&
    observedAt < resumesAt - usageResetGraceMs &&
    usageLimitResumesAt(usage, ask.modelSelection, ask.pausedAt.getTime()) === null &&
    usageLimitBlocks(usage, ask.modelSelection)
  );
}

/**
 * Continues tasks paused by a usage limit once their limit resets, as the Home's request deadlines
 * see it. Each ask keeps the time its account's reading dated (`resumesAt`), so a restart, or a
 * reading after the reset that no longer shows the limit, loses nothing; a later reading only
 * moves it later. Nothing is kept here.
 */
export interface UsageLimitResumeOptions {
  readonly asks: () => Promise<readonly UsageLimitAsk[]>;
  readonly catalog: (
    environmentId: EnvironmentId,
    harnessInstanceId: HarnessInstanceId,
  ) => Promise<HarnessInstanceCatalog | null>;
  /** Stores a later continuation time on the ask, or withdraws its time with null. */
  readonly date: (requestId: RequestId, resumesAt: Date | null) => Promise<unknown>;
  /** Settles these asks of one task on one account whose time has come by `now`; answers how many it settled. */
  readonly resume: (
    harnessInstanceId: HarnessInstanceId,
    threadId: ThreadId,
    requestIds: readonly RequestId[],
    now: Date,
  ) => Promise<number>;
}

export class UsageLimitResume {
  readonly #options: UsageLimitResumeOptions;

  constructor(options: UsageLimitResumeOptions) {
    this.#options = options;
  }

  /** The earliest time a paused task may continue, or null when none is dated. */
  async next(): Promise<Date | null> {
    const times = (await this.#dated()).map(({ at }) => at);
    return times.length > 0 ? new Date(Math.min(...times)) : null;
  }

  /** Continues every task whose limit has reset by `now`; answers how many asks it settled. */
  async settle(now: Date): Promise<number> {
    const due = new Map<string, UsageLimitAsk[]>();
    for (const { ask, at } of await this.#dated()) {
      if (at > now.getTime()) continue;
      const key = `${ask.harnessInstanceId}\n${ask.threadId}`;
      due.set(key, [...(due.get(key) ?? []), ask]);
    }
    let settled = 0;
    for (const asks of due.values()) {
      const [first] = asks;
      if (!first) continue;
      settled += await this.#options.resume(
        first.harnessInstanceId,
        first.threadId,
        asks.map((ask) => ask.requestId),
        now,
      );
    }
    return settled;
  }

  async #dated(): Promise<{ readonly ask: UsageLimitAsk; readonly at: number }[]> {
    const asks = await this.#options.asks();
    const catalogs = new Map<string, Promise<HarnessInstanceCatalog | null>>();
    const dated: { readonly ask: UsageLimitAsk; readonly at: number }[] = [];
    for (const ask of asks) {
      const key = `${ask.environmentId}\n${ask.harnessInstanceId}`;
      let catalog = catalogs.get(key);
      if (!catalog) {
        catalog = this.#options.catalog(ask.environmentId, ask.harnessInstanceId);
        catalogs.set(key, catalog);
      }
      const reading = await catalog;
      const stored = ask.resumesAt?.getTime() ?? null;
      const read = usageLimitResumeAt(ask, reading);
      if (read !== null && (stored === null || read > stored)) {
        await this.#options.date(ask.requestId, new Date(read));
        dated.push({ ask, at: read });
      } else if (stored !== null && withdrawsContinuation(ask, reading, stored)) {
        // The task now waits for a reading that dates the limit again, or for its person.
        await this.#options.date(ask.requestId, null);
      } else if (stored !== null) {
        dated.push({ ask, at: stored });
      }
    }
    return dated;
  }
}
