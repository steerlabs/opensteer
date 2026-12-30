import { isDeepStrictEqual } from "node:util";
import {
  DeviceIdSchema,
  OpensteerError,
  type DeviceId,
  type RunId,
  type ThreadId,
  type UserId,
  mainComputerDefaultName,
} from "@opensteer/core";
import type { MainComputerStatus } from "@opensteer/protocol/personal-sync";
import { sql, type Kysely, type Selectable } from "kysely";
import { commitPersonalMutation, type PersonalMutationTransaction } from "./personal-mutation.js";
import type { DatabaseSchema, MainComputerStayed, MainComputerTable } from "./schema.js";
import { jsonValue } from "./store-primitives.js";

/**
 * Why this Home may or may not start work, as the person reads it:
 * - `ok`: it may;
 * - `waiting-to-confirm`: its lease ran out and the Account has not confirmed it since;
 * - `moving`: sealed for a move to another computer;
 * - `moved`: the Account moved Opensteer to another computer. Final.
 */
export type MainComputerStanding = "ok" | "waiting-to-confirm" | "moving" | "moved";
/** The same for everything that may hold work: `company` waits for the person's company. */
type HomeStanding = MainComputerStanding | "company";

export type MainComputerRow = Selectable<MainComputerTable> & {
  /** As `readMainComputer` reads it beside the row. */
  readonly databaseBytes?: string;
};

/**
 * Up to here a switch pauses agents for about a minute. The database travels before it; what is left
 * is reading it in on the other computer, which takes about half a minute for every GB.
 */
const switchPause = (databaseBytes: string): "minute" | "minutes" =>
  Number(databaseBytes) < 1_000_000_000 ? "minute" : "minutes";

const databaseBytes = sql<string>`pg_database_size(current_database())::text`;

type StandingFacts = Pick<MainComputerRow, "sealedAt" | "supersededEpoch"> & {
  readonly pendingCompletionTransferId?: string | null;
};

/** What a move makes of the Home, whatever its lease is. */
function moveStanding(row: StandingFacts): Exclude<MainComputerStanding, "ok"> | undefined {
  if (row.supersededEpoch !== null) return "moved";
  if (row.pendingCompletionTransferId != null) return "waiting-to-confirm";
  if (row.sealedAt !== null) return "moving";
  return undefined;
}

/** Whether work may start at `now`; the SQL twin is `homeWorkHeld` in `resource-access.ts`. */
export function mainComputerStanding(
  row: (StandingFacts & Pick<MainComputerRow, "leaseUntil">) | undefined,
  now: Date,
): MainComputerStanding {
  if (!row) return "ok";
  const leased = row.leaseUntil !== null && row.leaseUntil.getTime() > now.getTime();
  return moveStanding(row) ?? (leased ? "ok" : "waiting-to-confirm");
}

/** The steps of a move this Home started, as recorded so a restart resumes it. */
export type MainComputerChangeStep =
  "beginning" | "copying" | "sealing" | "backing-up" | "attaching" | "waiting" | "cancelling";

/**
 * What the apps read about the main computer; undefined on a Home the Account does not manage.
 * Writes compare before and after at one clock reading so `writeMainComputer` publishes only real
 * state changes, while `pausedForMs` reflects how long work has been paused when sent.
 */
export function mainComputerStatus(
  row: MainComputerRow | undefined,
  now = Date.now(),
): MainComputerStatus | undefined {
  if (!row) return undefined;
  const state = moveStanding(row) ?? (row.pausedAt === null ? "ok" : "waiting-to-confirm");
  const recorded = row.change as {
    step?: MainComputerChangeStep;
    fraction?: number;
    minutesLeft?: number;
    waitsForTarget?: true;
    target?: { kind?: string; name?: string; computerId?: string };
    startedAt?: string;
    ahead?: "beginning" | "copying" | "copied";
    waitingFor?: "battery" | "network" | null;
    dismissed?: true;
  } | null;
  // Files that go ahead are no move: every app offers the Cloud Computer they go to, as before.
  const ahead = recorded?.ahead ? recorded : null;
  const change = ahead ? null : recorded;
  const waiting = ahead?.target?.computerId ?? row.waitingCloudComputerId;
  const target =
    change?.target?.kind === "cloud-computer"
      ? ({ kind: "cloud-computer" } as const)
      : change?.target?.kind === "device" && change.target.name
        ? ({ kind: "mac", name: change.target.name } as const)
        : null;
  if (state === "moved")
    return { state, lastBackupAt: null, backingUp: false, change: null, target };
  const restoredFrom =
    typeof row.pendingBackups?.restoredFrom === "string"
      ? row.pendingBackups.restoredFrom
      : row.restoreId && row.leaseRenewedAt?.toISOString();
  return {
    state,
    ...(row.restoreId ? { restoreId: row.restoreId } : {}),
    ...(restoredFrom ? { restoredFrom } : {}),
    ...(state === "waiting-to-confirm" && row.clockWrongAt !== null ? { clockWrong: true } : {}),
    ...(state === "waiting-to-confirm" && row.leaseTakenAt != null
      ? { startedElsewhere: true }
      : {}),
    // Kept for the apps that still read them: nothing here backs up to the account any more.
    lastBackupAt: null,
    backingUp: false,
    change: !change?.step
      ? null
      : change.step === "waiting"
        ? { step: "waiting-for-other-computer" }
        : change.step === "cancelling"
          ? { step: "stopping" }
          : change.step === "copying" || change.step === "backing-up" || change.step === "attaching"
            ? {
                step: "backing-up",
                fraction:
                  change.step === "attaching" ? 1 : Math.min(Math.max(change.fraction ?? 0, 0), 1),
                ...(change.step === "copying"
                  ? {
                      whileWorking: true as const,
                      ...(change.minutesLeft ? { minutesLeft: change.minutesLeft } : {}),
                      ...(change.waitsForTarget ? { waitsForTarget: true as const } : {}),
                    }
                  : {}),
              }
            : { step: "preparing" },
    target: change?.step ? target : null,
    ...(recorded?.startedAt ? { startedAt: recorded.startedAt } : {}),
    ...(state === "moving" && row.sealedAt
      ? { pausedForMs: Math.max(0, Math.trunc(now - row.sealedAt.getTime())) }
      : {}),
    ...(row.databaseBytes ? { pause: switchPause(row.databaseBytes) } : {}),
    ...(row.stayed ? { stayed: row.stayed } : {}),
    ...(state === "ok" && !change?.step && waiting
      ? {
          waitingCloudComputer: {
            computerId: waiting,
            notNow: ahead ? !!ahead.dismissed : row.declinedCloudComputerIds.includes(waiting),
            ...(ahead && ahead.step !== "cancelling"
              ? {
                  copied: Math.min(Math.max(ahead.fraction ?? 0, 0), 1),
                  ...(ahead.waitingFor ? { waitingFor: ahead.waitingFor } : {}),
                }
              : {}),
          },
        }
      : {}),
  };
}

const standingMessages: Record<Exclude<MainComputerStanding, "ok">, string> = {
  "waiting-to-confirm":
    "Opensteer is paused. It can't reach your account right now, so it isn't starting tasks or automations. It continues by itself when it can.",
  moving: "Opensteer is moving to another computer. It continues when the move finishes.",
  moved: "Opensteer moved to another computer and no longer runs here.",
};

export const homeWaitingReason = "home-waiting";

/**
 * Work refused because this Home may not start work now. Nothing was attempted; what is queued
 * stays queued and goes on by itself once the Home may start work again.
 */
export class HomeWorkWaiting extends OpensteerError {
  readonly standing: Exclude<HomeStanding, "ok">;
  constructor(standing: Exclude<MainComputerStanding, "ok">, message?: string);
  /** The company's hold says why itself (`companyHold`). */
  constructor(standing: "company", message: string);
  constructor(standing: Exclude<HomeStanding, "ok">, message?: string) {
    super({
      code: "conflict",
      reason: homeWaitingReason,
      message: message ?? standingMessages[standing as Exclude<MainComputerStanding, "ok">],
      retryable: standing !== "moved",
    });
    this.name = "HomeWorkWaiting";
    this.standing = standing;
  }
}

/**
 * A change the person made while this Home is sealed for a move, refused before anything ran:
 * the snapshot the other computer adopts would not have it. Retryable; nothing is queued.
 */
export function homeMovingRefusal(row: MainComputerRow | undefined): HomeWorkWaiting {
  const target = (row?.change as { target?: { kind?: string; name?: string } } | null | undefined)
    ?.target;
  const name =
    target?.kind === "device" && target.name
      ? target.name
      : target?.kind === "cloud-computer"
        ? "your Cloud Computer"
        : "another computer";
  return new HomeWorkWaiting("moving", `Opensteer is moving to ${name}. Try again in a moment.`);
}

/** Sealed for a move that has not finished: the snapshot is taken, or about to be. */
export function mainComputerSealed(row: MainComputerRow | undefined): boolean {
  return row !== undefined && row.sealedAt !== null && row.supersededEpoch === null;
}

export function isHomeWorkWaiting(error: unknown): error is HomeWorkWaiting {
  return error instanceof HomeWorkWaiting;
}

export async function readMainComputer(
  database: Kysely<DatabaseSchema>,
): Promise<MainComputerRow | undefined> {
  return database
    .selectFrom("mainComputer")
    .selectAll()
    .select(databaseBytes.as("databaseBytes"))
    .where("singletonKey", "=", "primary")
    .executeTakeFirst();
}

/**
 * How every write of the row is made: in one commit with the row of the apps' feed that says what
 * the write changed of `mainComputerStatus`, if it changed anything they read.
 */
async function writeMainComputer<Result>(
  database: Kysely<DatabaseSchema>,
  write: (transaction: PersonalMutationTransaction) => Promise<Result>,
): Promise<Result> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    const now = Date.now();
    const before = mainComputerStatus(await readMainComputer(transaction), now);
    const result = await write(transaction);
    const after = mainComputerStatus(await readMainComputer(transaction), now);
    if (after && !isDeepStrictEqual(before, after))
      mutation.change(
        {
          scopeKey: "shell",
          entityKind: "main-computer",
          entityId: "primary",
          operation: "upsert",
        },
        () => after,
      );
    return result;
  });
}

/** The Home becomes account-managed: from now on it starts work only under a lease. */
export async function ensureMainComputerRow(database: Kysely<DatabaseSchema>): Promise<void> {
  await writeMainComputer(database, (transaction) =>
    transaction
      .insertInto("mainComputer")
      .values({ singletonKey: "primary", change: null })
      .onConflict((conflict) => conflict.column("singletonKey").doNothing())
      .execute(),
  );
}

/**
 * A lease the Account granted this Host process, counted from when it was asked for; it ends a
 * pause. Answers the row as it is now; undefined, and nothing written, once superseded.
 */
export async function recordLeaseRenewed(
  database: Kysely<DatabaseSchema>,
  input: { readonly leaseUntil: Date; readonly renewedAt: Date },
): Promise<MainComputerRow | undefined> {
  return writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({
        leaseUntil: input.leaseUntil,
        leaseRenewedAt: input.renewedAt,
        pausedAt: null,
        updatedAt: new Date(),
      })
      .where("singletonKey", "=", "primary")
      .where("restoreId", "is", null)
      .where("supersededEpoch", "is", null)
      .returningAll()
      .executeTakeFirst(),
  );
}

/**
 * The lease is over: a Host start (it never trusts a lease it finds here), or its clock ran out.
 * Cleared, not shortened, so no clock set back later can make it current again; only a renewal
 * this Host process sends holds one. It is no pause yet: the Account is about to be asked.
 */
export async function endLease(database: Kysely<DatabaseSchema>): Promise<void> {
  await writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({ leaseUntil: null, updatedAt: new Date() })
      .where("singletonKey", "=", "primary")
      .where("leaseUntil", "is not", null)
      .execute(),
  );
}

/**
 * The Account was asked and gives this Host process no lease, so Opensteer is paused, and why: a
 * newer start of this same Opensteer holds it (`leaseTaken`), or not. In one write with the end of
 * the lease, and over the reason of any pause before it.
 */
export async function recordPaused(
  database: Kysely<DatabaseSchema>,
  input: { readonly at: Date; readonly leaseTaken: boolean },
): Promise<void> {
  await writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({
        leaseUntil: null,
        pausedAt: sql<Date>`coalesce(paused_at, ${input.at})`,
        leaseTakenAt: input.leaseTaken ? input.at : null,
        updatedAt: new Date(),
      })
      .where("singletonKey", "=", "primary")
      .execute(),
  );
}

/** The Account refused this computer's proof for its time (`at`), or accepted it (null). */
export async function recordClockWrong(
  database: Kysely<DatabaseSchema>,
  at: Date | null,
): Promise<void> {
  await writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({ clockWrongAt: at })
      .where("singletonKey", "=", "primary")
      .execute(),
  );
}

/**
 * The Account moved Opensteer elsewhere. Durable and final; the first epoch recorded stays. The
 * move's archive key and download token go with it: the archive was adopted, and nothing may
 * download or open it again. The rest of the move stays, so the apps still read where it went.
 */
export async function recordSuperseded(
  database: Kysely<DatabaseSchema>,
  input: { readonly epoch: number; readonly at: Date },
): Promise<void> {
  await writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({
        supersededEpoch: sql<number>`coalesce(superseded_epoch, ${input.epoch})`,
        supersededAt: sql<Date>`coalesce(superseded_at, ${input.at})`,
        change: sql<Record<string, unknown> | null>`change - 'dataKey' - 'downloadToken'`,
        leaseUntil: null,
        pendingCompletionTransferId: null,
        pendingCompletionToken: null,
        updatedAt: new Date(),
      })
      .where("singletonKey", "=", "primary")
      .execute(),
  );
}

/**
 * The Account confirmed this computer as the new main computer: store its returned credential as
 * the active Account link and delete the pending completion record, in one transaction in lock
 * order (`main_computer` -> `personal_remote_account_link`). No lease comes with it; the Home holds
 * one only once it renews.
 */
export async function recordTransferCompleted(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly transferId: string;
    readonly deploymentCredential: string;
    readonly issuer?: string;
  },
): Promise<boolean> {
  const now = new Date();
  return writeMainComputer(database, async (transaction) => {
    const updated = await transaction
      .updateTable("mainComputer")
      .set({
        pendingCompletionTransferId: null,
        pendingCompletionToken: null,
        leaseUntil: null,
        leaseRenewedAt: null,
        clockWrongAt: null,
        updatedAt: now,
      })
      .where("singletonKey", "=", "primary")
      .where("supersededEpoch", "is", null)
      .where("pendingCompletionTransferId", "=", input.transferId)
      .executeTakeFirst();
    if (updated.numUpdatedRows === 0n) return false;
    await sql`select pg_advisory_xact_lock(hashtextextended('personal-remote-access', 0))`.execute(
      transaction,
    );
    const existing = await transaction
      .selectFrom("personalRemoteAccountLink")
      .select("singletonKey")
      .where("singletonKey", "=", "opensteer-account")
      .executeTakeFirst();
    if (existing) {
      await transaction
        .updateTable("personalRemoteAccountLink")
        .set({
          hostCredential: input.deploymentCredential,
          state: "active",
          accountOperation: null,
          updatedAt: now,
        })
        .where("singletonKey", "=", "opensteer-account")
        .executeTakeFirstOrThrow();
    } else if (input.issuer) {
      await transaction
        .insertInto("personalRemoteAccountLink")
        .values({
          singletonKey: "opensteer-account",
          challengeId: input.transferId,
          grantId: input.transferId,
          issuer: input.issuer,
          hostCredential: input.deploymentCredential,
          linkGeneration: "1",
          state: "active",
          subject: input.transferId,
          linkedAt: now,
          updatedAt: now,
        })
        .executeTakeFirstOrThrow();
    }
    return true;
  });
}

/** Admission closes: nothing more starts here until `unsealMainComputer` for the same transfer. */
export async function sealMainComputer(
  database: Kysely<DatabaseSchema>,
  input: { readonly transferId: string; readonly at: Date },
): Promise<void> {
  const sealed = await writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({
        sealedTransferId: input.transferId,
        sealedAt: sql<Date>`coalesce(sealed_at, ${input.at})`,
        updatedAt: new Date(),
      })
      .where("singletonKey", "=", "primary")
      .where("supersededEpoch", "is", null)
      .where((eb) =>
        eb.or([eb("sealedTransferId", "is", null), eb("sealedTransferId", "=", input.transferId)]),
      )
      .executeTakeFirst(),
  );
  if (sealed.numUpdatedRows === 0n)
    throw new OpensteerError({
      code: "conflict",
      message: "Opensteer is already moving, or has moved, to another computer.",
    });
}

/** Reverses only the mark; whatever the seal settled stays settled. Never after superseded. */
export async function unsealMainComputer(
  database: Kysely<DatabaseSchema>,
  transferId: string,
): Promise<boolean> {
  const result = await writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({ sealedTransferId: null, sealedAt: null, updatedAt: new Date() })
      .where("singletonKey", "=", "primary")
      .where("sealedTransferId", "=", transferId)
      .where("supersededEpoch", "is", null)
      .executeTakeFirst(),
  );
  return result.numUpdatedRows > 0n;
}

/** The move this Home started, as one JSON record, or null once it ended, with why if by itself. */
export async function writeMainComputerChange(
  database: Kysely<DatabaseSchema>,
  change: Readonly<Record<string, unknown>> | null,
  stayed: MainComputerStayed | null = null,
): Promise<void> {
  await writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({
        change: change === null ? null : jsonValue(change),
        stayed: stayed && jsonValue(stayed),
        updatedAt: new Date(),
      })
      .where("singletonKey", "=", "primary")
      .execute(),
  );
}

/** The Account's answer: which Cloud Computer is ready for this Opensteer, if any. */
export async function recordWaitingCloudComputer(
  database: Kysely<DatabaseSchema>,
  computerId: string | null,
): Promise<void> {
  const row = await readMainComputer(database);
  if (!row || row.waitingCloudComputerId === computerId) return;
  await writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({ waitingCloudComputerId: computerId, updatedAt: new Date() })
      .where("singletonKey", "=", "primary")
      .execute(),
  );
}

/** The person said "Not now" to moving onto `computerId`, or stopped it. Idempotent. */
export async function recordDeclinedCloudComputer(
  database: Kysely<DatabaseSchema>,
  computerId: string,
): Promise<void> {
  const entry = JSON.stringify([computerId]);
  await writeMainComputer(database, (transaction) =>
    transaction
      .updateTable("mainComputer")
      .set({
        declinedCloudComputerIds: sql<readonly string[]>`
          case
            when declined_cloud_computer_ids @> ${entry}::jsonb then declined_cloud_computer_ids
            else declined_cloud_computer_ids || ${entry}::jsonb
          end
        `,
        updatedAt: new Date(),
      })
      .where("singletonKey", "=", "primary")
      .execute(),
  );
}

/**
 * The name this Home's own computer goes by among the owner's devices ("Tim's MacBook Pro"):
 * the device its main Runner drives, else that Runner's own name; null before one enrolled.
 */
export async function readMainComputerName(
  database: Kysely<DatabaseSchema>,
): Promise<string | null> {
  const row = await database
    .selectFrom("runners")
    .leftJoin("deviceDrivers", (join) =>
      join
        .onRef("deviceDrivers.runnerId", "=", "runners.id")
        .on("deviceDrivers.role", "=", "self")
        .on("deviceDrivers.detachedAt", "is", null),
    )
    .leftJoin("devices", (join) =>
      join.onRef("devices.id", "=", "deviceDrivers.deviceId").on("devices.removedAt", "is", null),
    )
    .select(["devices.name as deviceName", "runners.name as runnerName"])
    .where("runners.kind", "=", "main")
    .where("runners.revokedAt", "is", null)
    .orderBy("runners.createdAt", "desc")
    .limit(1)
    .executeTakeFirst();
  const name = row?.deviceName?.trim() || row?.runnerName?.trim();
  return name && name !== mainComputerDefaultName ? name : null;
}

export interface HomeWorkInFlight {
  /** Runs started and not ended: each is stopped the way the person's Stop of a run does. */
  readonly runs: readonly {
    readonly runId: RunId;
    readonly threadId: ThreadId;
    readonly requestedBy: UserId;
    readonly bindingGeneration: number | null;
  }[];
  readonly runningOccurrences: number;
  readonly dispatchedCommands: number;
  readonly openOperations: number;
  /** Chat replies claimed or being sent: none may leave after the snapshot. */
  readonly activeDeliveries: number;
}

/**
 * The key of a Run's stop for a move: one stop, however often one pause asks. A pause that took too
 * long lets the Run go on with a new attempt, and the next pause of the same move stops that one.
 */
export const moveStopKey = (transferId: string, run: HomeWorkInFlight["runs"][number]) =>
  `seal:${transferId}:${run.runId}:${run.bindingGeneration}`;

/** What a sealed Home still has in flight; a quiesced archive waits until it is all settled. */
export async function readHomeWorkInFlight(
  database: Kysely<DatabaseSchema>,
): Promise<HomeWorkInFlight> {
  const runs = await database
    .selectFrom("runs")
    .select(["id as runId", "threadId", "requestedBy", "bindingGeneration"])
    .where("status", "in", ["starting", "running", "waiting"])
    .orderBy("id")
    .execute();
  const count = async (query: Promise<{ readonly count: string | number | bigint } | undefined>) =>
    Number((await query)?.count ?? 0);
  return {
    runs,
    runningOccurrences: await count(
      database
        .selectFrom("triggerOccurrences")
        .select((eb) => eb.fn.countAll().as("count"))
        .where("status", "=", "running")
        .executeTakeFirst(),
    ),
    dispatchedCommands: await count(
      database
        .selectFrom("commands")
        .select((eb) => eb.fn.countAll().as("count"))
        .where("status", "=", "dispatched")
        .executeTakeFirst(),
    ),
    openOperations: await count(
      database
        .selectFrom("agentOperations")
        .select((eb) => eb.fn.countAll().as("count"))
        .where("state", "=", "handed-off")
        .executeTakeFirst(),
    ),
    activeDeliveries: await count(
      database
        .selectFrom("bridgeDeliveries")
        .select((eb) => eb.fn.countAll().as("count"))
        .where("status", "in", ["leased", "attempt-started"])
        .executeTakeFirst(),
    ),
  };
}

/** Where the person asked to move Opensteer, as the change command names it. */
export type MainComputerTargetRequest =
  | { readonly kind: "device"; readonly deviceId: DeviceId }
  | { readonly kind: "cloud-computer"; readonly computerId: string };

/**
 * The Account's name for a move's target, or the refusal the person reads: a device must be one
 * of this Opensteer's Macs, still there, and not this computer; a Cloud Computer must not be the
 * one Opensteer runs on now.
 */
export async function resolveMainComputerTarget(
  database: Kysely<DatabaseSchema>,
  target: MainComputerTargetRequest,
  self: { readonly cloudComputerId?: string | undefined },
): Promise<
  | { readonly kind: "device"; readonly deviceId: string; readonly name: string }
  | { readonly kind: "cloud-computer"; readonly computerId: string }
> {
  if (target.kind === "cloud-computer") {
    if (self.cloudComputerId === target.computerId)
      throw new OpensteerError({
        code: "conflict",
        message: "Opensteer already runs on this Cloud Computer.",
      });
    return { kind: "cloud-computer", computerId: target.computerId };
  }
  const device = await database
    .selectFrom("devices")
    .select(["id", "name", "kind", "platform", "ownerKind"])
    .where("id", "=", target.deviceId)
    .where("removedAt", "is", null)
    .executeTakeFirst();
  if (!device)
    throw new OpensteerError({
      code: "not_found",
      message: "That device isn't one of this Opensteer's devices.",
    });
  const computer =
    device.kind === "computer" && device.platform ? desktopComputers[device.platform] : undefined;
  if (!computer)
    throw new OpensteerError({
      code: "conflict",
      message: "Only a Mac, Windows PC or Linux computer can become the main computer.",
    });
  const driven = await database
    .selectFrom("deviceDrivers")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select("deviceDrivers.deviceId")
    .where("deviceDrivers.deviceId", "=", device.id)
    .where("deviceDrivers.role", "=", "self")
    .where("deviceDrivers.detachedAt", "is", null)
    .where("runners.kind", "=", "main")
    .where("runners.revokedAt", "is", null)
    .executeTakeFirst();
  if (driven || device.ownerKind === "deployment")
    throw new OpensteerError({
      code: "conflict",
      message: `This ${computer} is already the main computer.`,
    });
  return {
    kind: "device",
    deviceId: device.id,
    name: device.name.trim().slice(0, 120) || computer,
  };
}

/**
 * Whether the target of a move under way was signed out or removed since: no device of this
 * Opensteer any more. A Cloud Computer never is one of them; only the Account knows of it.
 */
export async function mainComputerTargetGone(
  database: Kysely<DatabaseSchema>,
  target:
    { readonly kind: "device"; readonly deviceId: string } | { readonly kind: "cloud-computer" },
): Promise<boolean> {
  if (target.kind === "cloud-computer") return false;
  const device = await database
    .selectFrom("devices")
    .select("id")
    .where("id", "=", DeviceIdSchema.parse(target.deviceId))
    .where("removedAt", "is", null)
    .executeTakeFirst();
  return device === undefined;
}

/**
 * The computers the Opensteer app runs on, which can hold the Home, by what a person calls
 * each. The Account still records any of them as a `mac` main computer: its word for the
 * computer the app runs on.
 */
const desktopComputers: Readonly<Partial<Record<string, string>>> = {
  macos: "Mac",
  windows: "PC",
  linux: "computer",
};

/** Roughly how large this Home's archive is, for a move's progress: its database's size. */
export async function readHomeDatabaseBytes(database: Kysely<DatabaseSchema>): Promise<number> {
  const result = await sql<{ bytes: string }>`select ${databaseBytes} as bytes`.execute(database);
  return Number(result.rows[0]?.bytes ?? 0);
}
