import { randomUUID } from "node:crypto";
import type {
  BrowserProfileId,
  BrowserSourceId,
  CommandRequestOutcome,
  UserId,
} from "@opensteer/core";
import { SignInCopyStatusSchema, type SignInCopyStatus } from "@opensteer/protocol/browser-sources";
import { commitPersonalMutation } from "./personal-mutation.js";
import { sql, type Kysely } from "kysely";
import { withDatabaseTransaction } from "./connection.js";
import type { DatabaseSchema } from "./schema.js";
import { idempotencyConflict, jsonValue } from "./store-primitives.js";

type CopyProfiles = {
  readonly from: BrowserProfileId | BrowserSourceId;
  readonly to: BrowserProfileId;
};
/** Only the personal command door supplies this metadata. The receipt itself stays replayable. */
export type AttemptOutcome = CommandRequestOutcome & {
  readonly copy?: CopyProfiles & {
    readonly dismissed?: boolean;
    readonly reason?: string;
    readonly partial?: SignInCopyStatus["result"];
  };
};

/**
 * A command with an effect outside the database is recorded before it acts and settled after
 * (G4): in its connection's Disconnect set while it runs, so a Disconnect waits for its evidence,
 * and never sent again by the Home. One that a restart cut off is unknown.
 */
export interface CommandAttemptInput {
  readonly requestedBy: UserId;
  readonly callerKey: string;
  /** The connection whose Disconnect waits on it; null for the person and your own agents. */
  readonly connectionId: string | null;
  readonly type: string;
  readonly idempotencyKey: string;
  readonly copy?: CopyProfiles;
}

/** The attempt begun, or the earlier one of the same caller and key that answers instead (K1). */
export type CommandAttemptBegin =
  | { readonly kind: "begun"; readonly id: string }
  | {
      readonly kind: "prior";
      readonly state: "running" | "unknown" | "done";
      readonly outcome?: CommandRequestOutcome;
    };

/**
 * Records the attempt, in one transaction with the last admission (`readmit`, G3): nothing
 * outside the database is touched before both commit, and a refusal records nothing. One key is
 * one attempt (K1): an earlier attempt of the same caller and key answers instead, running or
 * unknown (it may have happened: never sent again), or done (the handler's own lookup replays
 * it). Only one that failed, so nothing happened, lets the key be sent again. Two at once: the
 * index lets one in, and the other finds it.
 */
export async function beginCommandAttempt(
  database: Kysely<DatabaseSchema>,
  input: CommandAttemptInput,
  readmit?: (transaction: Kysely<DatabaseSchema>) => Promise<void>,
): Promise<CommandAttemptBegin> {
  const begin = async (transaction: Kysely<DatabaseSchema>): Promise<CommandAttemptBegin> => {
    await readmit?.(transaction);
    const id = `cat_${randomUUID()}`;
    const inserted = await transaction
      .insertInto("commandAttempts")
      .values({
        id,
        requestedBy: input.requestedBy,
        callerKey: input.callerKey,
        connectionId: input.connectionId,
        type: input.type,
        idempotencyKey: input.idempotencyKey,
        ...(input.copy
          ? { outcome: jsonValue({ status: "running", copy: input.copy } as const) }
          : {}),
        settledAt: null,
      })
      .onConflict((conflict) =>
        conflict
          .columns(["requestedBy", "callerKey", "idempotencyKey"])
          // Not as a parameter: a plan for any value could not tell which index is meant.
          .where("state", "<>", sql.lit("failed"))
          .doNothing(),
      )
      .returning("id")
      .executeTakeFirst();
    if (inserted) return { kind: "begun", id };
    const prior = await transaction
      .selectFrom("commandAttempts")
      .select(["state", "type", "outcome"])
      .where("requestedBy", "=", input.requestedBy)
      .where("callerKey", "=", input.callerKey)
      .where("idempotencyKey", "=", input.idempotencyKey)
      .where("state", "<>", "failed")
      .executeTakeFirstOrThrow();
    // The key was used for another command: this one did nothing.
    if (prior.type !== input.type) throw idempotencyConflict(input.idempotencyKey);
    return {
      kind: "prior",
      state: prior.state as "running" | "unknown" | "done",
      ...(prior.outcome ? { outcome: prior.outcome } : {}),
    };
  };
  if (!input.copy) return withDatabaseTransaction(database, begin);
  return commitPersonalMutation(database, async (tx, mutation) => {
    const started = await begin(tx);
    if (started.kind === "begun") mutation.bumpResource("browser-profile");
    return started;
  });
}

/** Settles a running attempt as what is known of its effect; a settled one is left as it is. */
export async function settleCommandAttempt(
  database: Kysely<DatabaseSchema>,
  id: string,
  state: "done" | "failed" | "unknown",
  outcome?: AttemptOutcome,
): Promise<void> {
  const settle = (tx: Kysely<DatabaseSchema>) =>
    tx
      .updateTable("commandAttempts")
      .set({ state, settledAt: new Date(), ...(outcome ? { outcome: jsonValue(outcome) } : {}) })
      .where("id", "=", id)
      .where("state", "=", "running")
      .executeTakeFirst();
  if (outcome?.copy) {
    await commitPersonalMutation(database, async (tx, mutation) => {
      if ((await settle(tx)).numUpdatedRows) mutation.bumpResource("browser-profile");
    });
  } else await settle(database);
}

/** At startup: what was running when the Home stopped may have happened, so it is unknown. */
export async function recoverCommandAttempts(
  database: Kysely<DatabaseSchema>,
): Promise<{ readonly recovered: number }> {
  // Ordinary startup only probes command_attempts_running. If there is work, recheck under
  // the fence so recovery and the profile revision commit together, even across another crash.
  const interrupted = await database
    .selectFrom("commandAttempts")
    .select("id")
    .where("state", "=", sql.lit("running"))
    .limit(sql.lit(1))
    .executeTakeFirst();
  if (!interrupted) return { recovered: 0 };
  return commitPersonalMutation(database, async (tx, mutation) => {
    const running = await tx
      .selectFrom("commandAttempts")
      .select(["id", "type", "callerKey"])
      .where("state", "=", "running")
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    if (!running.length) return { recovered: 0 };
    await tx
      .updateTable("commandAttempts")
      .set({ state: "unknown", settledAt: new Date() })
      .where(
        "id",
        "in",
        running.map((row) => row.id),
      )
      .execute();
    if (running.some((row) => row.type === "browser.sign-in.copy" && row.callerKey === "person"))
      mutation.bumpResource("browser-profile");
    return { recovered: running.length };
  });
}

/** Pick the latest first, including dismissals. An older result must never reappear. */
export async function personalSignInCopies(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  profiles: readonly BrowserProfileId[],
): Promise<SignInCopyStatus[]> {
  if (!profiles.length) return [];
  const target = sql<string>`outcome->'copy'->>'to'`;
  const rows = await database
    .selectFrom("commandAttempts")
    .distinctOn(target)
    .select(["id", "state", "settledAt", "outcome"])
    .where("requestedBy", "=", owner)
    .where("callerKey", "=", "person")
    .where("type", "=", "browser.sign-in.copy")
    .where(target, "in", profiles)
    .orderBy(target)
    .orderBy("startedAt", "desc")
    .orderBy("id", "desc")
    .execute();
  return rows.flatMap(({ id, state, settledAt, outcome }) => {
    const copy = (outcome as AttemptOutcome | null)?.copy;
    if (!copy || copy.dismissed) return [];
    // The ledger state wins even after a restart left an interrupted copy's original metadata.
    const status = SignInCopyStatusSchema.safeParse({
      id,
      state,
      from: copy.from,
      to: copy.to,
      settledAt: settledAt?.toISOString(),
      reason: copy.reason,
      result: outcome?.status === "done" ? outcome.result : copy.partial,
    });
    return status.success ? [status.data] : [];
  });
}

export async function dismissSignInCopy(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  id: string,
): Promise<void> {
  await commitPersonalMutation(database, async (tx, mutation) => {
    const updated = await tx
      .updateTable("commandAttempts")
      .set({ outcome: sql`jsonb_set(outcome, '{copy,dismissed}', 'true')` })
      .where("id", "=", id)
      .where("requestedBy", "=", owner)
      .where("callerKey", "=", "person")
      .where("type", "=", "browser.sign-in.copy")
      .where("state", "!=", "running")
      .where(sql<boolean>`outcome ? 'copy' and not (outcome->'copy' ? 'dismissed')`)
      .executeTakeFirst();
    if (updated.numUpdatedRows) mutation.bumpResource("browser-profile");
  });
}
