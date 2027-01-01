import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { storableJson } from "./storable-json.js";
import { runAccount } from "./run-attempts.js";
import { executionDate } from "./personal-transaction.js";
import { finishAiSetup, requirePersonalOwner } from "./personal-settings-store.js";
import {
  managedByCompany,
  accountAnswer,
  accountOwnerStays,
  accountRefusal,
  companyAccountSays,
  applyModelAccess,
  modelAccessCovers,
  sameAccountOwner,
  usable,
  type AllowedModels,
  type ModelAccess,
  type ModelSelection,
  type HarnessAccentColor,
  type HarnessId,
  type EnvironmentId,
  type HarnessInstanceId,
  type HarnessInstanceStateKind,
  type UserId,
  OpensteerError,
  raisedBeforeEffect,
  HarnessInstanceIdSchema,
  createId,
  nonTerminalRunStatuses,
  type ExecutionPreferences,
  ExecutionPreferencesSchema,
  emptyExecutionPreferences,
  type ExecutionChoice,
  type ThreadAccessMode,
  rememberExecutionChoice as rememberExecutionChoiceInStore,
  threadAccessModeAtMost,
} from "@opensteer/core";
import {
  type HarnessInstanceCatalog,
  type HarnessModelDescriptor,
  maxHarnessInstancesPerEnvironment,
} from "@opensteer/protocol";
import { type Kysely, type Transaction, sql } from "kysely";
import { type DatabaseSchema } from "./schema.js";
import { assertRaisedWithinCeiling } from "./access-ceiling.js";
import { choicesWithinLimits, companyOf, wholeCompanyOf } from "./company.js";
import { executionEnvironmentAdmitted } from "./resource-access.js";
import {
  lockCommandIdempotency,
  findCommandByIdempotency,
  idempotencyConflict,
  jsonValue,
  principalIdForUser,
  boundedLimit,
} from "./store-primitives.js";
import { isDeepStrictEqual } from "node:util";

export interface HarnessInstanceRecord {
  readonly accentColor?: HarnessAccentColor | null | undefined;
  /** The account of a former main computer it took the place of (`FollowingWork`). */
  readonly cameFrom?: HarnessInstanceId | null;
  /** Who was signed in to that one. For the person's own screens: agents never read it. */
  readonly wasSignedInAs?: string | null;
  /** Account lists include unresolved provider refusals, independently of the local catalog. */
  readonly reportedSignedOut?: boolean;
  readonly config: unknown;
  readonly driverKind: HarnessId;
  readonly enabled: boolean;
  readonly environmentId: EnvironmentId;
  /** Models the person says this account runs that its engine does not list. */
  readonly extraModels?: readonly HarnessModelDescriptor[];
  readonly id: HarnessInstanceId;
  /**
   * Which account of this driver this work location means when nobody names
   * one. At most one enabled profile per `(environment, driver)` carries it.
   */
  readonly isDefault: boolean;
  readonly name: string;
  /** The company's key of an account it gave; null for the person's own. */
  readonly providedBy: string | null;
  /** When this profile was retired. Null is the only live value. */
  readonly removedAt: Date | null;
  readonly runtimeRevision: number;
  /** Who this account talks to; one of the sources its engine declares. */
  readonly sourceId: string;
  readonly stateKind: HarnessInstanceStateKind;
}

/** What an account took the place of when Opensteer moved to its computer. */
export type AccountOrigin = Required<Pick<HarnessInstanceRecord, "cameFrom" | "wasSignedInAs">>;

/**
 * One AI engine profile to create. `idempotency` is present only for a create a
 * person requested: reconciles and seeding have no requester to key a command
 * against, and the pair travels together so neither half can go missing.
 */
export interface CreateHarnessInstanceInput extends Partial<AccountOrigin> {
  readonly accentColor?: HarnessAccentColor | null;
  readonly config: unknown;
  readonly driverKind: HarnessId;
  readonly enabled?: boolean;
  readonly environmentId: EnvironmentId;
  readonly extraModels?: readonly HarnessModelDescriptor[] | undefined;
  readonly id?: HarnessInstanceId;
  readonly idempotency?: { readonly key: string; readonly requestedBy: UserId };
  readonly name: string;
  /** Only `provided-accounts.ts` names one: the company's key of the account it gives. */
  readonly providedBy?: string;
  /**
   * One of the sources the engine declares; the caller has already checked it.
   * Legacy internal callers omit this and retain the original first-party
   * source, whose identifier is the driver kind.
   */
  readonly sourceId?: string;
  readonly stateKind: HarnessInstanceStateKind;
}

export interface HarnessCatalogRecord {
  readonly capturedAt: Date;
  readonly catalog: HarnessInstanceCatalog;
  readonly environmentId: EnvironmentId;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly lastReadyAt?: Date | null | undefined;
  readonly retained?: boolean | undefined;
}

/**
 * What the recorded catalogs are worth now, where a rule outside the database decides it: the Home
 * sets one on its store, and every reader there sees its answer.
 */
export interface HarnessCatalogView {
  /** For a catalog somebody already read, inside a transaction for one. */
  now(environmentId: EnvironmentId, catalog: HarnessInstanceCatalog): HarnessInstanceCatalog;
  read<T extends Pick<HarnessCatalogRecord, "catalog" | "environmentId" | "harnessInstanceId">>(
    rows: readonly T[],
  ): Promise<readonly T[]>;
}

export interface HarnessCatalogRetentionMetadata {
  readonly lastReadyAt?: Date | null;
  readonly retained: boolean;
}

/** Exactly what a `HarnessInstanceRecord` is made of, in one place. */
const harnessInstanceColumns = [
  "accentColor",
  "cameFrom",
  "config",
  "driverKind",
  "enabled",
  "environmentId",
  "extraModels",
  "id",
  "isDefault",
  "name",
  "providedBy",
  "removedAt",
  "runtimeRevision",
  "sourceId",
  "stateKind",
  "wasSignedInAs",
] as const;

export const harnessListColumns = [
  ...harnessInstanceColumns,
  sql<boolean>`auth_refused_at is not null`.as("reportedSignedOut"),
] as const;

function harnessCreateCommandPayload(payload: unknown): {
  readonly harnessInstanceId: HarnessInstanceId;
  readonly request: Readonly<Record<string, unknown>>;
} {
  if (
    typeof payload !== "object" ||
    payload === null ||
    !("harnessInstanceId" in payload) ||
    typeof payload.harnessInstanceId !== "string" ||
    !("request" in payload) ||
    typeof payload.request !== "object" ||
    payload.request === null ||
    Array.isArray(payload.request)
  ) {
    throw new OpensteerError({ code: "internal", message: "Stored AI engine command is invalid" });
  }
  return {
    harnessInstanceId: HarnessInstanceIdSchema.parse(payload.harnessInstanceId),
    request: payload.request as Readonly<Record<string, unknown>>,
  };
}

/**
 * What makes two creates "the same request". The generated id is deliberately
 * absent: a retry that re-rolls its id is still the same intent, and the stored
 * command already names the row the first attempt produced.
 */
function canonicalHarnessCreateRequest(
  input: CreateHarnessInstanceInput,
): Readonly<Record<string, unknown>> {
  return {
    ...(input.accentColor === undefined ? {} : { accentColor: input.accentColor }),
    config: input.config,
    driverKind: input.driverKind,
    enabled: input.enabled ?? true,
    environmentId: input.environmentId,
    name: input.name,
    sourceId: input.sourceId ?? input.driverKind,
    stateKind: input.stateKind,
  };
}

export async function createHarnessInstance(
  database: Kysely<DatabaseSchema>,
  input: CreateHarnessInstanceInput,
): Promise<HarnessInstanceRecord> {
  const id = input.id ?? createId("harnessInstance");
  return commitPersonalMutation(database, async (transaction, mutation) => {
    // Adding a profile is a person clicking a button, and a retried click
    // must not leave two. Reconciles and seeding create profiles with no
    // requester at all, so the idempotent path exists only where a request
    // named one.
    if (input.idempotency) {
      const { key, requestedBy } = input.idempotency;
      await lockCommandIdempotency(transaction, requestedBy, key);
      const existing = await findCommandByIdempotency(transaction, requestedBy, key);
      if (existing) {
        if (existing.type !== "harness.create") throw idempotencyConflict(key);
        const stored = harnessCreateCommandPayload(existing.payload);
        if (!isDeepStrictEqual(stored.request, canonicalHarnessCreateRequest(input))) {
          throw idempotencyConflict(key);
        }
        return await transaction
          .selectFrom("harnessInstances")
          .select(harnessInstanceColumns)
          .where("id", "=", stored.harnessInstanceId)
          .executeTakeFirstOrThrow();
      }
    }
    // Every create for one environment locks the same durable parent before
    // it counts or inserts profiles. A count inside a transaction is not by
    // itself a fence under Postgres MVCC: two writers could both observe 99
    // and commit 101. The parent-row lock makes the cap and ambient-profile
    // checks one serialized decision without a separate lock table.
    const environment = await transaction
      .selectFrom("executionEnvironments")
      .select("id")
      .where("id", "=", input.environmentId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!environment) {
      throw new OpensteerError({ code: "not_found", message: "Work location not found" });
    }
    // One driver has at most one ambient profile per environment, and the
    // database enforces it with a partial unique index. The index alone would
    // surface as a raw 23505 and reach a caller as an unexplained 500, so the
    // same rule is checked here — under the transaction that performs the
    // insert — to give the settings surface a conflict it can render.
    if (input.stateKind === "ambient") {
      const existingAmbient = await transaction
        .selectFrom("harnessInstances")
        .select("id")
        .where("driverKind", "=", input.driverKind)
        .where("environmentId", "=", input.environmentId)
        .where("removedAt", "is", null)
        .where("stateKind", "=", "ambient")
        .executeTakeFirst();
      if (existingAmbient) {
        throw new OpensteerError({
          code: "conflict",
          message: "This work location already has an existing CLI profile for this AI engine",
        });
      }
    }
    // A work location's whole desired profile set travels in one reconcile
    // message, which is bounded by the protocol. One profile past that bound
    // makes the set unrepresentable, so the bound is enforced where profiles
    // are created — as a conflict the settings surface can render — rather
    // than discovered as a rejected reconcile nobody asked for. Tombstones do
    // not ride the wire, so only live rows count and removing a profile frees
    // its slot.
    const live = await transaction
      .selectFrom("harnessInstances")
      .select(({ fn }) => fn.countAll<string>().as("count"))
      .where("environmentId", "=", input.environmentId)
      .where("removedAt", "is", null)
      .executeTakeFirstOrThrow();
    if (Number(live.count) >= maxHarnessInstancesPerEnvironment) {
      throw new OpensteerError({
        code: "conflict",
        message: `This work location already has the maximum of ${maxHarnessInstancesPerEnvironment} AI engines; remove one before adding another`,
      });
    }
    // Every (work location, driver) pair with an enabled account needs one a
    // caller reaches without naming it. The environment lock above
    // serializes this read against every lifecycle mutation, so two first
    // enabled profiles cannot both claim it and hit the partial unique index
    // as a raw 23505. A disabled profile is deliberately never the default;
    // the first one later enabled claims the empty slot.
    const existingDefault = await transaction
      .selectFrom("harnessInstances")
      .select("id")
      .where("driverKind", "=", input.driverKind)
      .where("environmentId", "=", input.environmentId)
      .where("isDefault", "=", true)
      .where("removedAt", "is", null)
      .executeTakeFirst();
    const row = await transaction
      .insertInto("harnessInstances")
      .values({
        accentColor: input.accentColor ?? null,
        cameFrom: input.cameFrom ?? null,
        config: jsonValue(input.config),
        driverKind: input.driverKind,
        enabled: input.enabled ?? true,
        environmentId: input.environmentId,
        ...(input.extraModels ? { extraModels: jsonValue(input.extraModels) } : {}),
        id,
        isDefault: (input.enabled ?? true) && !existingDefault,
        name: input.name,
        ...(input.providedBy === undefined ? {} : { providedBy: input.providedBy }),
        runtimeRevision: 1,
        sourceId: input.sourceId ?? input.driverKind,
        stateKind: input.stateKind,
        wasSignedInAs: input.wasSignedInAs ?? null,
      })
      .returning(harnessInstanceColumns)
      .executeTakeFirstOrThrow();
    if (input.idempotency) {
      const { key, requestedBy } = input.idempotency;
      await transaction
        .insertInto("commands")
        .values({
          actorPrincipalId: await principalIdForUser(transaction, requestedBy),
          authoritySource: jsonValue({ kind: "user-session", userId: requestedBy }),
          dispatcherId: null,
          environmentId: null,
          id: createId("command"),
          idempotencyKey: key,
          lastError: null,
          payload: jsonValue({
            harnessInstanceId: row.id,
            request: canonicalHarnessCreateRequest(input),
            type: "harness.create",
          }),
          requestedBy,
          runId: null,
          status: "succeeded",
          threadId: null,
          type: "harness.create",
        })
        .executeTakeFirstOrThrow();
    }
    mutation.bumpResource("harness");
    return row;
  });
}

/**
 * The live AI engine profiles, newest environments last. Removed profiles are
 * excluded here because every caller of this method is deciding what may run
 * now — desired state for a Runner, placement candidates, the bootstrap
 * listing — and a tombstone answers none of those questions.
 *
 * `environmentIds` filters in SQL rather than leaving the caller to trim the
 * result: a bootstrap that read every profile and then discarded the ones it
 * could not see would silently lose profiles once a Deployment held more than
 * the limit.
 */
export async function listHarnessInstances(
  database: Kysely<DatabaseSchema>,
  options: {
    readonly environmentIds?: readonly EnvironmentId[];
    /**
     * Tombstones too. Only one caller wants them: the seeding pass that
     * creates a default profile for a driver the first time a Runner
     * advertises it. A tombstone is the Host's durable record that somebody
     * already removed that profile, and reading past it is what made a
     * removed profile reappear on the next reconnect.
     */
    readonly includeRemoved?: boolean;
    readonly limit?: number;
  } = {},
): Promise<readonly HarnessInstanceRecord[]> {
  if (options.environmentIds?.length === 0) return [];
  let query = database
    .selectFrom("harnessInstances")
    .select(harnessListColumns)
    .orderBy("createdAt", "asc")
    .limit(boundedLimit(options.limit ?? 1_000, 1_000));
  if (!options.includeRemoved) query = query.where("removedAt", "is", null);
  if (options.environmentIds) {
    query = query.where("environmentId", "in", options.environmentIds);
  }
  return await query.execute();
}

/** Remembers what each account took the place of. */
export async function recordAccountOrigins(
  database: Kysely<DatabaseSchema>,
  origins: ReadonlyMap<HarnessInstanceId, AccountOrigin>,
): Promise<void> {
  if (origins.size === 0) return;
  await commitPersonalMutation(database, async (transaction, mutation) => {
    for (const [id, origin] of [...origins].sort(([a], [b]) => (a < b ? -1 : 1)))
      await transaction.updateTable("harnessInstances").set(origin).where("id", "=", id).execute();
    mutation.bumpResource("harness");
  });
}

/** Authorized profiles use stable keyset paging; legacy inspection includes only enabled ones. */
export async function listAgentHarnessInstancesForUser(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  options: {
    readonly includeDisabled?: boolean;
    readonly environmentId?: EnvironmentId;
    readonly afterId?: HarnessInstanceId;
    readonly id?: HarnessInstanceId;
    readonly limit?: number;
    /** The account of the chat that asks: only those of its owner are for it. */
    readonly sameOwnerAs?: HarnessInstanceId | undefined;
  } = {},
): Promise<readonly HarnessInstanceRecord[]> {
  let query = database
    .selectFrom("harnessInstances")
    .select(harnessListColumns)
    .where("harnessInstances.removedAt", "is", null)
    .where(executionEnvironmentAdmitted(sql.ref("harnessInstances.environmentId"), userId))
    .orderBy("harnessInstances.id", "asc")
    .limit(boundedLimit(options.limit ?? 65, 1_000));
  if (!options.includeDisabled) query = query.where("harnessInstances.enabled", "=", true);
  if (options.environmentId)
    query = query.where("harnessInstances.environmentId", "=", options.environmentId);
  if (options.afterId) query = query.where("harnessInstances.id", ">", options.afterId);
  if (options.id) query = query.where("harnessInstances.id", "=", options.id);
  if (options.sameOwnerAs && companyOf(database).current)
    query = query.where(
      sql<boolean>`(harness_instances.provided_by is null) = (
        select asking.provided_by is null from harness_instances asking
        where asking.id = ${options.sameOwnerAs})`,
    );
  return query.execute();
}

/**
 * One profile by id, tombstones included. Removal disables the profile, so
 * the `enabled` guard every execution path already applies also refuses a
 * removed one; returning the tombstone is what lets a management route
 * recognise an already-removed profile and retry its Runner-side cleanup.
 */
export async function getHarnessInstance(
  database: Kysely<DatabaseSchema>,
  id: HarnessInstanceId,
): Promise<HarnessInstanceRecord | null> {
  const row = await database
    .selectFrom("harnessInstances")
    .select(harnessInstanceColumns)
    .where("id", "=", id)
    .executeTakeFirst();
  return row ?? null;
}

// Default succession can touch a sibling with a lower ID. The environment
// fence already serializes lifecycle writes; take its complete profile set in
// the order declared in ./lock-order.ts before selecting the changed profile.
async function lockHarnessSiblings(
  transaction: Transaction<DatabaseSchema>,
  environmentId: EnvironmentId,
): Promise<void> {
  await transaction
    .selectFrom("harnessInstances")
    .select("id")
    .where("environmentId", "=", environmentId)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
}

/** Refuses to edit, sign out of or remove an account the company gave. */
export function assertPersonsOwnAccount(
  database: Kysely<DatabaseSchema>,
  { providedBy }: Pick<HarnessInstanceRecord, "providedBy">,
): void {
  if (providedBy === null) return;
  throw managedByCompany(companyAccountSays.managed(companyOf(database).policy));
}

export async function updateHarnessInstance(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly accentColor?: HarnessAccentColor | null | undefined;
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly config?: unknown;
    readonly expectedRuntimeRevision?: number;
    readonly enabled?: boolean;
    readonly extraModels?: readonly HarnessModelDescriptor[];
    readonly id: HarnessInstanceId;
    readonly name?: string;
    /** The company itself changes the account it gave (`company-accounts.ts`). */
    readonly byCompany?: true;
    /** Its AI service, which only the company changes on an account that exists. */
    readonly sourceId?: string;
  },
): Promise<HarnessInstanceRecord> {
  return commitPersonalMutation(database, (transaction, mutation) =>
    administrationCommand(transaction, input.administration, async () => {
      // Resolve the immutable parent without taking a profile lock, then take
      // the same parent lock create/default/remove use before locking the
      // profile. Keeping this environment-then-profile order prevents two
      // lifecycle writers from waiting on one another in opposite directions.
      const identity = await transaction
        .selectFrom("harnessInstances")
        .select("environmentId")
        .where("id", "=", input.id)
        .executeTakeFirst();
      if (!identity) {
        throw new OpensteerError({ code: "not_found", message: "AI engine not found" });
      }
      const environment = await transaction
        .selectFrom("executionEnvironments")
        .select("id")
        .where("id", "=", identity.environmentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!environment) {
        throw new OpensteerError({ code: "not_found", message: "Work location not found" });
      }
      await lockHarnessSiblings(transaction, identity.environmentId);
      const current = await transaction
        .selectFrom("harnessInstances")
        .selectAll()
        .where("id", "=", input.id)
        .where("environmentId", "=", identity.environmentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!current) {
        throw new OpensteerError({ code: "not_found", message: "AI engine not found" });
      }
      if (current.removedAt) {
        throw new OpensteerError({ code: "not_found", message: "AI engine not found" });
      }
      // Its switch is the person's, as on any account.
      if (
        !input.byCompany &&
        [input.accentColor, input.config, input.extraModels, input.name, input.sourceId].some(
          (change) => change !== undefined,
        )
      )
        assertPersonsOwnAccount(transaction, current);
      if (
        input.expectedRuntimeRevision !== undefined &&
        current.runtimeRevision !== input.expectedRuntimeRevision
      ) {
        throw new OpensteerError({
          code: "conflict",
          message: "This account's settings changed. Refresh before saving again.",
          retryable: true,
        });
      }
      const configChanged =
        (input.config !== undefined && !isDeepStrictEqual(current.config, input.config)) ||
        (input.sourceId !== undefined && input.sourceId !== current.sourceId);
      // Turning a profile off retires it from desired state, and the Runner's
      // reconciliation closes its shared adapter — which ends every session on
      // it. So the refusal and the write have to be one decision: a caller that
      // asked "is it idle?" outside this transaction can be overtaken by a run
      // that binds before the write lands, and the reconcile then closes the
      // adapter under it.
      //
      // Serialized against run binding via the row lock: the `forNoKeyUpdate` above
      // holds this profile row for the rest of the transaction, and
      // `acquireExecutionBinding` — the one place a run is bound to a profile
      // for execution — takes the same row `forShare` and re-reads `enabled`
      // under it. Postgres therefore orders the two outcomes rather than
      // letting them race: either the binding commits first and this query sees
      // its non-terminal run, or this commits first and the binding is refused.
      if ((input.enabled === false && current.enabled) || configChanged) {
        const inUse = input.byCompany
          ? // The company's change makes new work wait, so only what a computer has counts.
            await hasWorkUnderWay(transaction, input.id)
          : await hasActiveRunForHarness(transaction, current.environmentId, input.id);
        if (inUse) {
          throw new OpensteerError({
            code: "conflict",
            message:
              "This AI engine is still running work (including any voice call); stop it or wait for it to finish before changing its configuration or turning it off",
            retryable: true,
          });
        }
      }
      // The name holds the revision the row carries right now; a
      // runtime-affecting change is what advances it.
      const currentRevision = current.runtimeRevision;
      const enabling = input.enabled === true && !current.enabled;
      const disablingDefault = input.enabled === false && current.enabled && current.isDefault;
      let claimsDefault = false;
      if (enabling) {
        const existingDefault = await transaction
          .selectFrom("harnessInstances")
          .select("id")
          .where("driverKind", "=", current.driverKind)
          .where("environmentId", "=", current.environmentId)
          .where("isDefault", "=", true)
          .where("removedAt", "is", null)
          .executeTakeFirst();
        claimsDefault = !existingDefault;
      }
      const row = await transaction
        .updateTable("harnessInstances")
        .set({
          ...(input.accentColor === undefined ? {} : { accentColor: input.accentColor }),
          ...(configChanged
            ? {
                ...(input.config === undefined ? {} : { config: jsonValue(input.config) }),
                runtimeRevision: currentRevision + 1,
              }
            : {}),
          ...(input.sourceId === undefined ? {} : { sourceId: input.sourceId }),
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
          ...(input.extraModels === undefined ? {} : { extraModels: jsonValue(input.extraModels) }),
          ...(disablingDefault ? { isDefault: false } : {}),
          ...(claimsDefault ? { isDefault: true } : {}),
          ...(input.name === undefined ? {} : { name: input.name }),
          updatedAt: new Date(),
        })
        .where("id", "=", input.id)
        .returning(harnessInstanceColumns)
        .executeTakeFirstOrThrow();
      if (disablingDefault) {
        const successor = await transaction
          .selectFrom("harnessInstances")
          .select("id")
          .where("driverKind", "=", current.driverKind)
          .where("environmentId", "=", current.environmentId)
          .where("enabled", "=", true)
          .where("removedAt", "is", null)
          .orderBy("createdAt")
          .orderBy("id")
          .limit(1)
          .executeTakeFirst();
        if (successor) {
          await transaction
            .updateTable("harnessInstances")
            .set({ isDefault: true, updatedAt: new Date() })
            .where("id", "=", successor.id)
            .execute();
        }
      }
      // A catalog describes what a profile offers, so it must not outlive the
      // configuration that produced it — nor a profile that has been turned
      // off. Leaving a disabled profile's catalog in place served a stale
      // answer to every client and left it to the UI to hide.
      if (configChanged || input.enabled === false) {
        await transaction
          .deleteFrom("harnessCatalogs")
          .where("harnessInstanceId", "=", input.id)
          .execute();
      }
      mutation.bumpResource("harness");
      if (configChanged || input.enabled !== undefined || input.extraModels !== undefined) {
        mutation.bumpResource("harness-catalog");
        mutation.bumpResource("environment");
      }
      return row;
    }),
  );
}

/**
 * Names which account of one AI engine this work location reaches when a
 * caller does not choose. Clearing the old default and setting the new one
 * has to be a single decision: the partial unique index admits one live
 * default per `(environment, driver)`, so two overlapping writes would leave
 * the pair with none or fail on the index. The environment lock is the same
 * one creation and removal take, which is what orders this against a profile
 * appearing or being retired underneath it.
 *
 * A profile that is turned off is refused rather than silently promoted:
 * placement never selects a disabled profile, so accepting it would record a
 * default nothing can use.
 */
export async function setDefaultHarnessInstance(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly environmentId: EnvironmentId;
    readonly harnessInstanceId: HarnessInstanceId;
  },
): Promise<HarnessInstanceRecord> {
  return commitPersonalMutation(database, (transaction, mutation) =>
    administrationCommand(transaction, input.administration, async () => {
      const environment = await transaction
        .selectFrom("executionEnvironments")
        .select("id")
        .where("id", "=", input.environmentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!environment) {
        throw new OpensteerError({ code: "not_found", message: "Work location not found" });
      }
      await lockHarnessSiblings(transaction, input.environmentId);
      const current = await transaction
        .selectFrom("harnessInstances")
        .select(harnessInstanceColumns)
        .where("id", "=", input.harnessInstanceId)
        .where("environmentId", "=", input.environmentId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!current || current.removedAt) {
        throw new OpensteerError({ code: "not_found", message: "AI engine not found" });
      }
      if (!current.enabled) {
        throw new OpensteerError({
          code: "conflict",
          message: "Turn this AI engine on before making it the default",
        });
      }
      if (current.isDefault) return current;
      mutation.bumpResource("harness");
      await transaction
        .updateTable("harnessInstances")
        .set({ isDefault: false, updatedAt: new Date() })
        .where("driverKind", "=", current.driverKind)
        .where("environmentId", "=", input.environmentId)
        .where("isDefault", "=", true)
        .where("removedAt", "is", null)
        .execute();
      return await transaction
        .updateTable("harnessInstances")
        .set({ isDefault: true, updatedAt: new Date() })
        .where("id", "=", input.harnessInstanceId)
        .returning(harnessInstanceColumns)
        .executeTakeFirstOrThrow();
    }),
  );
}

/**
 * Retires one AI engine profile. Threads reach `archived`, never deletion, so
 * a profile that ever ran anything can never be hard-deleted without taking
 * that history with it — which is why removal is a tombstone: the row stays
 * for the archive's foreign keys, and `removedAt` takes it out of every live
 * listing, desired state, and catalog.
 *
 * Only a Thread that is still working refuses removal. Once it is committed
 * the profile can no longer be selected or dispatched, so the caller's
 * Runner-side credential cleanup is a retryable step after this returns
 * rather than a step this transaction depends on: a crash in between leaves a
 * tombstone whose cleanup the next removal attempt performs.
 */
export async function removeHarnessInstance(
  database: Kysely<DatabaseSchema>,
  environmentId: EnvironmentId,
  harnessInstanceId: HarnessInstanceId,
  /** The company takes back what it gave, whatever tasks still have it chosen. */
  byCompany = false,
): Promise<HarnessInstanceRecord> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    // Pair with profile creation's environment lock. A concurrent removal
    // commits its tombstone before the waiting creator counts live profiles,
    // so freeing the final slot and filling it are one deterministic order.
    const environment = await transaction
      .selectFrom("executionEnvironments")
      .select("id")
      .where("id", "=", environmentId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!environment) {
      throw new OpensteerError({ code: "not_found", message: "Work location not found" });
    }
    await lockHarnessSiblings(transaction, environmentId);
    const current = await transaction
      .selectFrom("harnessInstances")
      .select(harnessInstanceColumns)
      .where("id", "=", harnessInstanceId)
      .where("environmentId", "=", environmentId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!current) throw new OpensteerError({ code: "not_found", message: "AI engine not found" });
    if (current.removedAt) return current;
    if (!byCompany) assertPersonsOwnAccount(transaction, current);
    const liveThread = byCompany
      ? undefined
      : await transaction
          .selectFrom("threads")
          .select("id")
          .where("harnessInstanceId", "=", harnessInstanceId)
          .where("status", "!=", "archived")
          .executeTakeFirst();
    if (liveThread) {
      throw new OpensteerError({
        code: "conflict",
        message:
          "An AI engine still selected by an open Thread cannot be removed; archive or move those Threads first",
      });
    }
    const row = await transaction
      .updateTable("harnessInstances")
      .set({ enabled: false, isDefault: false, removedAt: new Date(), updatedAt: new Date() })
      .where("id", "=", harnessInstanceId)
      .returning(harnessInstanceColumns)
      .executeTakeFirstOrThrow();
    // Retiring the default must not leave enabled survivors without one. A
    // disabled account is not usable placement, so the stable successor is
    // the oldest remaining enabled profile.
    if (current.isDefault) {
      const successor = await transaction
        .selectFrom("harnessInstances")
        .select("id")
        .where("driverKind", "=", current.driverKind)
        .where("environmentId", "=", environmentId)
        .where("enabled", "=", true)
        .where("removedAt", "is", null)
        .orderBy("createdAt")
        .orderBy("id")
        .limit(1)
        .executeTakeFirst();
      if (successor) {
        await transaction
          .updateTable("harnessInstances")
          .set({ isDefault: true, updatedAt: new Date() })
          .where("id", "=", successor.id)
          .execute();
      }
    }
    await transaction
      .deleteFrom("harnessCatalogs")
      .where("harnessInstanceId", "=", harnessInstanceId)
      .execute();
    mutation.bumpResource("harness");
    mutation.bumpResource("harness-catalog");
    mutation.bumpResource("environment");
    return row;
  });
}

// A database handle belongs to one Home. Cache only the irreversible, committed
// answer, never a pending write or the absence of an owner.
const setupComplete = new WeakSet<Kysely<DatabaseSchema>>();

async function lockDueSetup(database: Kysely<DatabaseSchema>, tx: Transaction<DatabaseSchema>) {
  const settings = await tx
    .selectFrom("personalSettings")
    .select("aiSetupDoneAt")
    .executeTakeFirst();
  if (!settings) return false;
  if (settings.aiSetupDoneAt !== null) {
    if (!database.isTransaction) setupComplete.add(database);
    return false;
  }
  await tx
    .selectFrom("personalSettings")
    .select("singletonKey")
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
  return true;
}

/**
 * Keeps what a Runner just reported about its AI engines. Every caller is a
 * path that already had a fresh answer in hand — a Runner connecting, a
 * dispatch re-check — so capture never costs an inspection of its own.
 */
export async function recordHarnessCatalogs(
  database: Kysely<DatabaseSchema>,
  input: {
    readonly catalogs: readonly HarnessInstanceCatalog[];
    readonly inspectedAt?: number;
    readonly environmentId: EnvironmentId;
    readonly expectedRevisions: ReadonlyMap<HarnessInstanceId, number>;
    /** Records nothing once this Runner connection generation is superseded. */
    readonly connectionGeneration?: number;
    readonly retention?: ReadonlyMap<HarnessInstanceId, HarnessCatalogRetentionMetadata>;
  },
): Promise<readonly HarnessInstanceCatalog[]> {
  for (const catalog of input.catalogs) {
    if (!input.expectedRevisions.has(catalog.harnessInstanceId)) {
      throw new Error(
        `Harness catalog ${catalog.harnessInstanceId} has no expected runtime revision`,
      );
    }
  }
  return commitPersonalMutation(database, async (transaction, mutation) => {
    // Deterministic lock order keeps overlapping multi-profile captures from
    // deadlocking when their request order differs.
    const catalogs = [...input.catalogs].sort((left, right) =>
      left.harnessInstanceId.localeCompare(right.harnessInstanceId),
    );
    if (catalogs.length === 0) return [];
    // Settings precede Runner and profile locks. Only a still-due row can be
    // locked, and only an accepted observation below may finish setup.
    const due =
      !setupComplete.has(database) &&
      catalogs.some((c) => c.status === "ready") &&
      (await lockDueSetup(database, transaction));
    if (
      !(await connectionStillCurrent(transaction, input.environmentId, input.connectionGeneration))
    )
      return [];
    const harnesses = await transaction
      .selectFrom("harnessInstances")
      .select([
        "driverKind",
        "enabled",
        "environmentId",
        "id",
        "removedAt",
        "runtimeRevision",
        "authRefusedAt",
        "providedBy",
      ])
      .$if(Boolean(due), (q) => q.select("extraModels"))
      .where(
        "id",
        "in",
        catalogs.map((catalog) => catalog.harnessInstanceId),
      )
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .execute();
    const harnessesById = new Map(harnesses.map((harness) => [harness.id, harness]));
    const accepted = catalogs.filter((catalog) => {
      const harness = harnessesById.get(catalog.harnessInstanceId);
      return (
        harness?.environmentId === input.environmentId &&
        harness.driverKind === catalog.driverKind &&
        harness.enabled &&
        harness.removedAt === null &&
        harness.runtimeRevision === input.expectedRevisions.get(catalog.harnessInstanceId)
      );
    });
    if (
      due &&
      accepted.some(
        (c) =>
          c.status === "ready" &&
          (c.models.some((model) => !model.unavailableReason) ||
            harnessesById
              .get(c.harnessInstanceId)
              ?.extraModels?.some((model) => !model.unavailableReason)),
      )
    )
      await finishAiSetup(transaction, mutation);
    const replacements = accepted.filter(
      (catalog): catalog is Extract<HarnessInstanceCatalog, { status: "ready" }> =>
        catalog.status === "ready" && catalog.supersededContinuationIdentities.length > 0,
    );
    let adoptedContinuation = false;
    if (replacements.length) {
      const threads = await transaction
        .selectFrom("threads")
        .select("id")
        .where("environmentId", "=", input.environmentId)
        .where((eb) =>
          eb.exists(
            eb
              .selectFrom("providerSessions")
              .select("id")
              .whereRef("providerSessions.threadId", "=", "threads.id")
              .where("active", "=", true)
              .where((match) =>
                match.or(
                  replacements.map((catalog) =>
                    match.and([
                      match(
                        sql<string>`continuation_identity ->> 'driverKind'`,
                        "=",
                        catalog.driverKind,
                      ),
                      match(sql<string>`continuation_identity ->> 'continuationKey'`, "in", [
                        ...catalog.supersededContinuationIdentities,
                      ]),
                    ]),
                  ),
                ),
              ),
          ),
        )
        .orderBy("id", "asc")
        .forNoKeyUpdate()
        .execute();
      if (threads.length)
        await transaction
          .selectFrom("providerSessions")
          .select("id")
          .where(
            "threadId",
            "in",
            threads.map(({ id }) => id),
          )
          .where("active", "=", true)
          .orderBy("id", "asc")
          .forNoKeyUpdate()
          .execute();
      let adopted = false;
      for (const catalog of replacements) {
        if (
          await adoptSupersededContinuationIdentities(transaction, input.environmentId, catalog)
        ) {
          adopted = true;
        }
      }
      adoptedContinuation = adopted;
    }
    // Publish catalogs only after every affected Thread and provider row is fenced.
    const existingRows = accepted.length
      ? await transaction
          .selectFrom("harnessCatalogs")
          .select(["capturedAt", "catalog", "harnessInstanceId", "lastReadyAt", "retained"])
          .where("environmentId", "=", input.environmentId)
          .where(
            "harnessInstanceId",
            "in",
            accepted.map((catalog) => catalog.harnessInstanceId),
          )
          .execute()
      : [];
    const existingById = new Map(existingRows.map((row) => [row.harnessInstanceId, row]));
    const capturedAt = executionDate(transaction);
    const inspectedAt = input.inspectedAt ?? capturedAt.getTime();
    const currentCatalogs: HarnessInstanceCatalog[] = [];
    let semanticChange = adoptedContinuation;
    for (const observation of accepted) {
      // A refusal overrides repeated local "ready" checks until the Runner
      // catches up (requires sign-in) or proves it signed in after the refusal.
      // Subtracting age at reply from the Home's request time gives a lower
      // bound on completion without comparing two computers' clocks.
      let proofAt = observation.status === "authentication-required" ? inspectedAt : undefined;
      let catalog = observation;
      if (observation.status === "ready" && observation.signInAgeMs !== undefined) {
        const { signInAgeMs, ...snapshot } = observation;
        catalog = snapshot;
        if (input.inspectedAt !== undefined) proofAt = input.inspectedAt - signInAgeMs;
      }
      const harness = harnessesById.get(catalog.harnessInstanceId);
      // The engine passes on what the company's gateway answered, which may repeat the key.
      if (harness?.providedBy) {
        const given = wholeCompanyOf(transaction).current?.rules?.accounts.get(harness.providedBy);
        const name = given?.name ?? "This AI account";
        catalog =
          catalog.status === "ready" && input.retention?.get(catalog.harnessInstanceId)?.retained
            ? { ...catalog, detail: companyAccountSays.unreachable(name) }
            : accountAnswer({ ...harness, name }, catalog);
      }
      catalog = storableJson(catalog);
      const refusedAt = harness?.authRefusedAt;
      if (refusedAt && proofAt !== undefined && refusedAt.getTime() < proofAt) {
        await transaction
          .updateTable("harnessInstances")
          .set({ authRefusedAt: null, authRefusedRunId: null })
          .where("id", "=", catalog.harnessInstanceId)
          .execute();
        mutation.bumpResource("harness");
      }
      const existing = existingById.get(catalog.harnessInstanceId);
      const retention = input.retention?.get(catalog.harnessInstanceId);
      const nextRetained = retention?.retained ?? false;
      const nextLastReadyAt =
        retention?.lastReadyAt !== undefined
          ? retention.lastReadyAt
          : catalog.status === "ready" && !nextRetained
            ? capturedAt
            : (existing?.lastReadyAt ?? null);
      if (
        !existing ||
        existing.retained !== nextRetained ||
        !isDeepStrictEqual(existing.catalog, catalog)
      ) {
        semanticChange = true;
      }
      currentCatalogs.push(catalog);
      await transaction
        .insertInto("harnessCatalogs")
        .values({
          capturedAt,
          catalog: jsonValue(catalog),
          environmentId: input.environmentId,
          harnessInstanceId: catalog.harnessInstanceId,
          lastReadyAt: nextLastReadyAt,
          retained: nextRetained,
        })
        .onConflict((conflict) =>
          conflict.columns(["environmentId", "harnessInstanceId"]).doUpdateSet({
            capturedAt,
            catalog: jsonValue(catalog),
            lastReadyAt: nextLastReadyAt,
            retained: nextRetained,
          }),
        )
        .execute();
      // Only a capture that passed the Runner generation and revision fences
      // can be evidence for a waiting Request, regardless of who refreshed it.
      const usage = catalog.connections.find(
        (connection) => connection.status === "connected",
      )?.usage;
      const exhaustedUsage = usage?.windows.some(
        (window) => window.usedPercent >= 100 && window.resetsAt !== null,
      )
        ? usage
        : undefined;
      mutation.react({
        type: "harnessCatalogRecorded",
        environmentId: input.environmentId,
        harnessInstanceId: catalog.harnessInstanceId,
        status: catalog.status,
        inspectedAt,
        ...(exhaustedUsage ? { exhaustedUsage } : {}),
      });
    }
    // Apps join catalogs to environments themselves, so the environments did not change.
    if (semanticChange) mutation.bumpResource("harness-catalog");
    // The caller learns exactly what this transaction stored.
    return currentCatalogs;
  });
}

/**
 * Moves Threads pinned to a retired continuation identity onto the identity
 * that replaced it.
 *
 * A Runner retires an identity when the store behind it outlives the narrower
 * thing the old key named — a profile, or one login to it. The Thread's
 * provider conversation did not move, so refusing to follow would strand it
 * with native history it can no longer resume. The update is idempotent: once
 * a Thread carries the new key it no longer matches, and a Runner that keeps
 * republishing the same retired keys changes nothing.
 */
async function adoptSupersededContinuationIdentities(
  transaction: Transaction<DatabaseSchema>,
  environmentId: EnvironmentId,
  catalog: HarnessInstanceCatalog,
): Promise<boolean> {
  if (catalog.status !== "ready") return false;
  const superseded = catalog.supersededContinuationIdentities;
  if (superseded.length === 0) return false;
  await sql`set local opensteer.continuation_adoption = 'on'`.execute(transaction);
  const updatedThreads = await transaction
    .updateTable("threads")
    .set({ updatedAt: new Date() })
    .where("environmentId", "=", environmentId)
    .where((expression) =>
      expression.exists(
        expression
          .selectFrom("providerSessions")
          .select("providerSessions.id")
          .whereRef("providerSessions.threadId", "=", "threads.id")
          .where("providerSessions.active", "=", true)
          .where(
            sql<string>`provider_sessions.continuation_identity ->> 'driverKind'`,
            "=",
            catalog.driverKind,
          )
          .where(
            sql<string>`provider_sessions.continuation_identity ->> 'continuationKey'`,
            "in",
            superseded,
          ),
      ),
    )
    .executeTakeFirst();
  const updatedSessions = await transaction
    .updateTable("providerSessions")
    .set({ continuationIdentity: jsonValue(catalog.continuationIdentity), updatedAt: new Date() })
    .where("active", "=", true)
    .where(sql<string>`continuation_identity ->> 'driverKind'`, "=", catalog.driverKind)
    .where(sql<string>`continuation_identity ->> 'continuationKey'`, "in", superseded)
    .where((expression) =>
      expression.exists(
        expression
          .selectFrom("threads")
          .select("threads.id")
          .whereRef("threads.id", "=", "providerSessions.threadId")
          .where("threads.environmentId", "=", environmentId),
      ),
    )
    .executeTakeFirst();
  return (
    (updatedThreads?.numUpdatedRows ?? 0n) > 0n || (updatedSessions?.numUpdatedRows ?? 0n) > 0n
  );
}

/**
 * Forgets what one profile last reported.
 *
 * Signing a profile out invalidates its catalog outright: the models it
 * advertised are no longer reachable and the connection it described is gone.
 * The re-inspection that follows a logout may itself fail, so the stale
 * "connected" answer has to be dropped first — otherwise every client keeps
 * being told the profile is signed in until something else happens to look.
 */
/**
 * True unless a caller fenced to a Runner connection generation has been
 * superseded: an older registration's follow-up must not erase or overwrite
 * what a newer connection of the same Runner recorded. Read in the writing
 * transaction, under a share lock on the Runner row its registration updates.
 */
async function connectionStillCurrent(
  tx: Transaction<DatabaseSchema>,
  environmentId: EnvironmentId,
  connectionGeneration: number | undefined,
): Promise<boolean> {
  if (connectionGeneration === undefined) return true;
  const runner = await tx
    .selectFrom("executionEnvironments")
    .innerJoin("runners", "runners.id", "executionEnvironments.runnerId")
    .select("runners.connectionGeneration")
    .where("executionEnvironments.id", "=", environmentId)
    .forShare("runners")
    .executeTakeFirst();
  return !runner || Number(runner.connectionGeneration) === connectionGeneration;
}

export async function discardHarnessCatalog(
  database: Kysely<DatabaseSchema>,
  environmentId: EnvironmentId,
  harnessInstanceId: HarnessInstanceId,
  connectionGeneration?: number,
): Promise<void> {
  await commitPersonalMutation(database, async (tx, mutation) => {
    if (!(await connectionStillCurrent(tx, environmentId, connectionGeneration))) return;
    const deleted = await tx
      .deleteFrom("harnessCatalogs")
      .where("environmentId", "=", environmentId)
      .where("harnessInstanceId", "=", harnessInstanceId)
      .executeTakeFirst();
    if (deleted.numDeletedRows > 0) mutation.bumpResource("harness-catalog");
  });
}

// Personal settings is a singleton. Read limits in the same snapshot as the catalog.
const modelLimits = sql<AllowedModels | null>`(select execution_preferences->'allowedModels' from personal_settings where singleton_key='personal')`;

type LimitedAccount = Pick<HarnessInstanceRecord, "providedBy">;
/** What `usable` asks about but the model, for any account of this Home. */
export type AccountModelAccess = (account: LimitedAccount) => ModelAccess;

/** Every limit in force now, read once for all the accounts a caller has at hand. */
export async function getModelAccess(
  database: Kysely<DatabaseSchema>,
): Promise<AccountModelAccess> {
  const { allowedModels } = await database
    .selectNoFrom(modelLimits.as("allowedModels"))
    .executeTakeFirstOrThrow();
  return modelAccess(database, allowedModels);
}

function modelAccess(
  database: Kysely<DatabaseSchema>,
  allowed: AllowedModels | null,
): AccountModelAccess {
  const company = wholeCompanyOf(database);
  return ({ providedBy }) => ({
    account: company.account(providedBy),
    allowed,
    policy: company.policy,
  });
}

/**
 * Why the company does not let an account run a model that a task already has, for work that goes
 * on with it unasked; null when it does. A Home without a company reads nothing.
 */
export async function companyModelRefusal(
  database: Kysely<DatabaseSchema>,
  id: HarnessInstanceId,
  model: Pick<ModelSelection, "providerId" | "modelId">,
): Promise<string | null> {
  const company = companyOf(database);
  if (!company.current) return null;
  const account = await database
    .selectFrom("harnessInstances")
    .select("providedBy")
    .where("id", "=", id)
    .executeTakeFirst();
  if (!account) return null;
  const answer = usable({ ...modelAccess(database, null)(account), model });
  return answer.ok ? null : answer.reason;
}

/**
 * Why an agent may not take work of a chat on the account `from` to the account `to`; null when it
 * may. A Home without a company reads nothing.
 */
export async function accountOwnerRefusal(
  database: Kysely<DatabaseSchema>,
  from: HarnessInstanceId,
  to: HarnessInstanceId,
): Promise<string | null> {
  const company = companyOf(database);
  if (!company.current || from === to) return null;
  const rows = await database
    .selectFrom("harnessInstances")
    .select(["id", "name", "providedBy"])
    .where("id", "in", [from, to])
    .execute();
  const [its, other] = [from, to].map((id) => rows.find((row) => row.id === id));
  return its && other && !sameAccountOwner(its, other)
    ? accountOwnerStays(other, company.policy)
    : null;
}
/**
 * The same, asked wherever an account is put on a chat for an agent, before it is written: only the
 * person takes a chat, or what an agent starts for it, to an account of the other owner.
 */
export async function assertAccountOwnerStays(
  transaction: Transaction<DatabaseSchema>,
  chat: { readonly harnessInstanceId: HarnessInstanceId },
  account: HarnessInstanceId,
): Promise<void> {
  const refusal = await accountOwnerRefusal(transaction, chat.harnessInstanceId, account);
  if (refusal)
    throw raisedBeforeEffect(new OpensteerError({ code: "forbidden", message: refusal }));
}

function projectedCatalog<
  T extends {
    catalog: HarnessInstanceCatalog;
    allowedModels: AllowedModels | null;
  } & Partial<LimitedAccount>,
>(database: Kysely<DatabaseSchema>, { allowedModels, providedBy = null, ...row }: T) {
  const access = modelAccess(database, allowedModels)({ providedBy });
  // Without models it says why itself, and not that its engine asks for a sign-in.
  const refusal = accountRefusal(access.account, access.policy);
  const catalog =
    refusal !== null && row.catalog.status !== "ready"
      ? { ...row.catalog, detail: refusal }
      : row.catalog;
  return { ...row, catalog: applyModelAccess(catalog, access) };
}

/** Whose account a catalog is of, read with it; without a company every one is the person's own. */
const catalogAccount = (database: Kysely<DatabaseSchema>, row: "harness_catalogs" | "p") =>
  companyOf(database).current &&
  sql<
    string | null
  >`(select provided_by from harness_instances where id = ${sql.raw(row)}.harness_instance_id)`;

/**
 * One `harness_catalogs` row as everyone reads it: what the engine listed, then the person's extra
 * models it did not. Joined on the way out, so a change needs no answer from the computer.
 */
const catalogWithExtraModels = (row: "c" | "harness_catalogs" | "raw") => {
  const catalog = sql.raw(`${row}.catalog`);
  const id = sql.raw(`${row}.harness_instance_id`);
  return sql<HarnessInstanceCatalog>`(
    select case when h.extra_models = '[]'::jsonb or ${catalog}->>'status' <> 'ready' then ${catalog}
      else jsonb_set(${catalog}, '{models}', ${catalog}->'models' || coalesce((
        select jsonb_agg(extra.model order by extra.position)
        from jsonb_array_elements(h.extra_models) with ordinality extra(model, position)
        where not exists (
          select from jsonb_array_elements(${catalog}->'models') listed
          where listed->'providerId' = extra.model->'providerId'
            and listed->'modelId' = extra.model->'modelId'
        )
      ), '[]'::jsonb)) end
    from harness_instances h where h.id = ${id}
  )`;
};

export async function listHarnessCatalogs(
  database: Kysely<DatabaseSchema>,
  environmentIds: readonly EnvironmentId[],
  harnessInstanceIds?: readonly HarnessInstanceId[],
): Promise<readonly HarnessCatalogRecord[]> {
  if (environmentIds.length === 0 || harnessInstanceIds?.length === 0) return [];
  const account = catalogAccount(database, "harness_catalogs");
  let query = database
    .selectFrom("harnessCatalogs")
    .select([
      "capturedAt",
      catalogWithExtraModels("harness_catalogs").as("catalog"),
      "environmentId",
      "harnessInstanceId",
      "lastReadyAt",
      "retained",
      modelLimits.as("allowedModels"),
      ...(account ? [account.as("providedBy")] : []),
    ])
    .where("environmentId", "in", environmentIds);
  if (harnessInstanceIds) query = query.where("harnessInstanceId", "in", harnessInstanceIds);
  return (await query.execute()).map((row) => projectedCatalog(database, row));
}

/**
 * Models use their source array order within the revision of each catalog. At most `limit` of them,
 * of `accounts` accounts and at least one more where more follow, for the caller to end before.
 */
export async function readHarnessCatalogModelPage(
  tx: Kysely<DatabaseSchema>,
  ownerId: UserId,
  input: {
    readonly environmentId?: EnvironmentId;
    readonly after?: readonly [string, string, number];
    readonly accounts: number;
    readonly limit: number;
  },
) {
  const [environment, harness, model] = input.after ?? ["", "", 0];
  const account = catalogAccount(tx, "p");
  const { rows } = await sql<{
    environmentId: EnvironmentId;
    harnessInstanceId: HarnessInstanceId;
    allowedModels: AllowedModels | null;
    providedBy?: string | null;
    ordinal: number;
    capturedAt: Date;
    lastReadyAt: Date | null;
    retained: boolean;
    header: object | null;
    catalog: HarnessInstanceCatalog;
  }>`
      with candidates as materialized (
        select c.environment_id, c.harness_instance_id,
          case when (c.environment_id, c.harness_instance_id) = (${environment}, ${harness})
            then ${model}::integer + 1 else 1 end as first,
          greatest(1, coalesce(jsonb_array_length(${catalogWithExtraModels("c")}->'models'), 0)) as last
        from harness_catalogs c
        where ${executionEnvironmentAdmitted(sql`c.environment_id`, ownerId)}
          and (c.environment_id, c.harness_instance_id) >= (${environment}, ${harness})
          ${input.environmentId ? sql`and c.environment_id = ${input.environmentId}` : sql``}
        order by c.environment_id, c.harness_instance_id
        -- The next account shows that more follow, and the cursor's may have no model left.
        limit ${input.accounts + 2}
      ), spans as (
        select *, coalesce(sum(greatest(0, last - first + 1)) over (
          order by environment_id, harness_instance_id rows between unbounded preceding and 1 preceding
        ), 0)::integer as skipped
        from candidates
      ), page as materialized (
        select environment_id, harness_instance_id, m.ordinal, m.ordinal = first as opens, skipped
        from spans
        cross join lateral generate_series(
          first, least(last, first + ${input.limit}::integer - skipped - 1)
        ) m(ordinal)
      ), split as materialized (
        -- Each catalog is read once per page; its rows take one model each from here rather than
        -- copying the whole catalog per model. The commands go with a catalog's first model, its
        -- header with its first row of the page, the person's model rules with the page's first row.
        select c.environment_id, c.harness_instance_id, c.captured_at, c.last_ready_at, c.retained,
          c.catalog ? 'models' as listed, c.catalog - 'models' - 'commands' as header,
          jsonb_strip_nulls(jsonb_build_object('commands', c.catalog->'commands')) as commands,
          c.catalog->'models' as models,
          case when c.catalog ? 'models' then null else c.catalog end as whole
        from (
          select environment_id, harness_instance_id, captured_at, last_ready_at, retained,
            ${catalogWithExtraModels("raw")} as catalog
          from harness_catalogs raw
        ) c
        where (c.environment_id, c.harness_instance_id) in
          (select environment_id, harness_instance_id from candidates)
      )
      select p.environment_id, p.harness_instance_id, p.ordinal, c.captured_at, c.last_ready_at, c.retained,${account ? sql` ${account} as provided_by,` : sql``}
        case when p.opens and p.skipped = 0 then ${modelLimits} end as allowed_models,
        case when p.opens then c.header end as header,
        case when c.listed then case when p.ordinal = 1 then c.commands else '{}'::jsonb end
          || jsonb_build_object('models',
          case when jsonb_array_length(c.models) = 0 then '[]'::jsonb
            else jsonb_build_array(c.models->(p.ordinal - 1)) end)
          else c.whole end as catalog
      from page p join split c using (environment_id, harness_instance_id)
      order by p.environment_id, p.harness_instance_id, p.ordinal
    `.execute(tx);
  const allowedModels = rows[0]?.allowedModels ?? null;
  let header: object | null = null;
  const page = rows.map(({ header: opening, ...row }) => {
    header = opening ?? header;
    const catalog = { ...header, ...row.catalog };
    return {
      ...projectedCatalog(tx, { ...row, allowedModels, catalog }),
      providedBy: row.providedBy,
    };
  });
  // A page holds a part of a catalog, and which model an account with a company's list starts on
  // is read from the whole.
  const listed = page.filter(
    ({ providedBy }) => wholeCompanyOf(tx).account(providedBy ?? null).models,
  );
  const whole = listed.length
    ? await listHarnessCatalogs(
        tx,
        [...new Set(listed.map(({ environmentId }) => environmentId))],
        [...new Set(listed.map(({ harnessInstanceId }) => harnessInstanceId))],
      )
    : [];
  const starts = new Map(
    whole.map(({ catalog, harnessInstanceId }) => [
      harnessInstanceId,
      catalog.models.find((candidate) => candidate.isDefault),
    ]),
  );
  return page.map(({ providedBy: _providedBy, ...row }) => {
    const { catalog } = row;
    if (catalog.status !== "ready" || !starts.has(row.harnessInstanceId)) return row;
    const start = starts.get(row.harnessInstanceId);
    return {
      ...row,
      catalog: {
        ...catalog,
        models: catalog.models.map((listed) => ({
          ...listed,
          isDefault: listed.modelId === start?.modelId && listed.providerId === start?.providerId,
        })),
      },
    };
  });
}

export async function getHarnessCatalog(
  database: Kysely<DatabaseSchema>,
  environmentId: EnvironmentId,
  harnessInstanceId: HarnessInstanceId,
): Promise<HarnessInstanceCatalog | null> {
  const account = catalogAccount(database, "harness_catalogs");
  const row = await database
    .selectFrom("harnessCatalogs")
    .select([
      catalogWithExtraModels("harness_catalogs").as("catalog"),
      modelLimits.as("allowedModels"),
      ...(account ? [account.as("providedBy")] : []),
    ])
    .where("environmentId", "=", environmentId)
    .where("harnessInstanceId", "=", harnessInstanceId)
    .executeTakeFirst();
  return row ? projectedCatalog(database, row).catalog : null;
}

/**
 * What this person chose last about how their work runs. A person who has
 * never chosen gets the empty record rather than nothing, so every caller
 * reads one shape and none of them has to invent a default of its own.
 *
 * The stored JSON is parsed on the way out: the column outlives the code that
 * wrote it, and a row from an older shape is a hint, not a licence to hand a
 * client something the schema does not describe.
 */
export async function getExecutionPreferences(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
): Promise<ExecutionPreferences> {
  const row = await database
    .selectFrom("personalSettings")
    .select("executionPreferences")
    .where("ownerId", "=", userId)
    .executeTakeFirst();
  return row
    ? choicesWithinLimits(database, ExecutionPreferencesSchema.parse(row.executionPreferences))
    : emptyExecutionPreferences;
}

/**
 * Folds one explicit choice into the person's record and returns what they
 * now have.
 *
 * The merge rule lives in `@opensteer/core` so the Host and every client
 * agree on what "most recent" means. Concurrent writers serialize on the row
 * lock rather than racing a read against a write, and the last accepted
 * choice wins — which is what a person who just picked something expects,
 * and why this carries no revision to reconcile.
 */
export async function rememberExecutionChoice(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  choice: ExecutionChoice & { readonly offeredModes?: readonly ThreadAccessMode[] | undefined },
  administration?: AdministrationCommandIdentity | undefined,
): Promise<ExecutionPreferences> {
  return commitPersonalMutation(database, async (transaction, mutation) => {
    await requirePersonalOwner(transaction, userId);
    if (administration)
      await lockCommandIdempotency(
        transaction,
        administration.requestedBy,
        administration.idempotencyKey,
      );
    const existing = await transaction
      .selectFrom("personalSettings")
      .select("executionPreferences")
      .where("ownerId", "=", userId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    return administrationCommand(transaction, administration, async () => {
      const current = ExecutionPreferencesSchema.parse(existing.executionPreferences);
      // A message carries the mode its task has; only a change of the setting itself is refused.
      if (administration && choice.accessMode !== undefined)
        assertRaisedWithinCeiling(transaction, current.accessMode, choice.accessMode);
      // Raising the mode new tasks start in lifts a gate the person set: the store says which.
      if (choice.accessMode !== undefined || choice.allowedModels !== undefined) {
        const widerMode =
          choice.accessMode !== undefined &&
          !threadAccessModeAtMost(choice.accessMode, current.accessMode);
        const moreModels =
          choice.allowedModels !== undefined &&
          !modelAccessCovers(current.allowedModels, choice.allowedModels);
        await administration?.face?.(transaction, {
          face: widerMode || moreModels ? "approve" : "preference",
        });
      }
      // A mode the engine forced for this task is not a choice for the next one.
      const forced =
        choice.offeredModes &&
        !choice.offeredModes.includes(current.accessMode) &&
        (current.history.length > 0 || current.accessMode !== emptyExecutionPreferences.accessMode);
      const merged = rememberExecutionChoiceInStore(
        current,
        forced ? { ...choice, accessMode: current.accessMode } : choice,
      );
      // Every new task names its model. The same choice again is no news; a rule change always is.
      if (
        !administration &&
        choice.allowedModels === undefined &&
        isDeepStrictEqual(existing.executionPreferences, merged)
      )
        return merged;
      await transaction
        .updateTable("personalSettings")
        .set({ executionPreferences: jsonValue(merged) })
        .where("ownerId", "=", userId)
        .execute();
      mutation.bumpResource("settings");
      if (choice.allowedModels !== undefined) {
        mutation.bumpResource("harness-catalog");
        mutation.bumpResource("environment");
      }
      return merged;
    });
  });
}

/** Whether its computer has work of an account. A Run not sent yet starts on what is there then. */
export async function hasWorkUnderWay(
  database: Kysely<DatabaseSchema>,
  id: HarnessInstanceId,
): Promise<boolean> {
  const run = await database
    .selectFrom("runs")
    .select("id")
    .where("harnessInstanceId", "=", id)
    .where("bindingGeneration", "is not", null)
    .where("status", "in", nonTerminalRunStatuses)
    .limit(1)
    .executeTakeFirst();
  return run !== undefined;
}

/**
 * Whether one AI engine profile still has a Run in flight.
 *
 * Disabling or signing a profile out closes the shared adapter on the Runner,
 * which takes every live session on that profile down with it. That is a
 * correct thing to do to an idle profile and a data-losing thing to do to a
 * busy one, so the routes that perform it ask this first and refuse with a
 * retryable conflict. Scoped by environment as well as profile so the query
 * uses the same index path — and the same "is this work location busy"
 * reasoning — as `hasOutstandingWork`.
 */
export async function hasActiveRunForHarness(
  database: Kysely<DatabaseSchema>,
  environmentId: EnvironmentId,
  harnessInstanceId: HarnessInstanceId,
): Promise<boolean> {
  const activeRun = await database
    .selectFrom("runs")
    .innerJoin("threads", "threads.id", "runs.threadId")
    .select("runs.id")
    .where("runs.environmentId", "=", environmentId)
    .where(runAccount, "=", harnessInstanceId)
    .where("runs.status", "in", nonTerminalRunStatuses)
    .limit(1)
    .executeTakeFirst();
  return activeRun !== undefined;
}
