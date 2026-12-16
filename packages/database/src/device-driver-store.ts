import { accessAskAbout } from "./command-request-store.js";
import { lockDeviceAccess, lockDeviceSettlement } from "./device-access-lock.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { initialDevicePolicy, compileDeviceAccess } from "./device-access-compiler.js";
import { outsideName } from "@opensteer/shared/outsideName";
import {
  createId,
  deviceApprovalWidened,
  DeviceIdSchema,
  OpensteerError,
  type AgentGrant,
  type AgentGrantResource,
  type AuthSessionId,
  type DeviceId,
  type ResourceAccessLevel,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { newDeviceAccessPolicy } from "@opensteer/protocol";
import { sql, type Kysely, type Transaction } from "kysely";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import { deviceOwnershipIn, machineOwnershipIn } from "./machine-ownership.js";
import { getSelfDeviceId } from "./device-inventory-store.js";
import { withPersonalTransaction } from "./personal-transaction.js";
import { jsonValue } from "./store-primitives.js";
import { requestSettlementActor } from "./request-settlement.js";
import { cancelPending } from "./request-cancellation.js";
import { computerConnectionDeviceId } from "./integration-connections.js";
import { revokeComputerConnectionsInTransaction } from "./integration-platform-stores.js";
import { deviceSwitchAdmits } from "./resource-access.js";
import {
  clearRemovedDeviceStopsInTransaction,
  revokeDeviceBrowserSourcesInTransaction,
} from "./device-removal-store.js";
import type { DatabaseSchema } from "./schema.js";

export interface IphoneScreenActor {
  readonly userId: UserId;
  /**
   * The person's signed-in session, or none for an agent the door admitted, acting as the owner:
   * a detach, or an attach the person approved (the command rule asks for every agent's attach).
   */
  readonly sessionId: AuthSessionId | null;
  readonly idempotencyKey: string;
}
export interface AttachIphoneScreenInput extends IphoneScreenActor {
  readonly driverRunnerId: RunnerId;
  readonly driverConnectionGeneration: number;
  /** Supplied by the Host only after the authenticated integrations welcome negotiated version 1. */
  readonly negotiatedScreenDrivers: 1;
  /** Deployment-scoped one-way hash of the physical iPhone UDID, never exposed on client APIs. */
  readonly identityHash?: string | undefined;
  readonly target:
    | { readonly kind: "new"; readonly name: string }
    | { readonly kind: "phone"; readonly deviceId: DeviceId }
    | {
        readonly kind: "existing";
        readonly deviceId: DeviceId;
        readonly expectedGeneration: number;
      };
}
export interface DetachIphoneScreenInput extends IphoneScreenActor {
  readonly deviceId: DeviceId;
  readonly expectedGeneration: number;
  readonly driverRunnerId?: RunnerId | undefined;
}
export interface IphoneScreenBindingResult {
  readonly deviceId: DeviceId;
  readonly generation: number;
  /** Screen-only rows of this same iPhone folded into it (removed). */
  readonly mergedDeviceIds?: readonly DeviceId[];
}
export interface IphoneScreenDetachResult extends IphoneScreenBindingResult {
  readonly remainingDrivers: number;
}
export interface BackfillDeviceScreenIdentityHashInput {
  readonly deviceId: DeviceId;
  readonly runnerId: RunnerId;
  readonly generation: number;
  readonly identityHash: string;
}
const refused = () =>
  new OpensteerError({ code: "forbidden", message: "iPhone screen driver operation refused" });
const conflict = () =>
  new OpensteerError({
    code: "conflict",
    message: "The screen driver changed. Refresh this device.",
  });
const differentPhone = (name: string) =>
  new OpensteerError({
    code: "conflict",
    reason: "different-phone",
    message: `A different iPhone is connected. Plug in ${name} to set up its screen.`,
  });
async function requirePerson(transaction: Transaction<DatabaseSchema>, input: IphoneScreenActor) {
  const deployment = await transaction
    .selectFrom("deployments")
    .select(["id", "deploymentShape"])
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  if (input.sessionId === null) {
    const user = await transaction
      .selectFrom("users")
      .select("disabledAt")
      .where("id", "=", input.userId)
      .executeTakeFirst();
    if (!user || user.disabledAt !== null) throw refused();
    return deployment.id;
  }
  const session = await transaction
    .selectFrom("authSessions")
    .innerJoin("users", "users.id", "authSessions.userId")
    .select(["authSessions.userId", "expiresAt", "absoluteExpiresAt", "users.disabledAt"])
    .where("authSessions.id", "=", input.sessionId)
    .executeTakeFirst();
  if (
    !session ||
    session.userId !== input.userId ||
    session.disabledAt !== null ||
    session.expiresAt <= new Date() ||
    session.absoluteExpiresAt <= new Date()
  )
    throw refused();
  return deployment.id;
}
function command(
  input: IphoneScreenActor,
  type: string,
  request: Readonly<Record<string, unknown>>,
): AdministrationCommandIdentity {
  return {
    requestedBy: input.userId,
    idempotencyKey: input.idempotencyKey,
    type,
    request,
    authoritySource: { kind: "user-session", userId: input.userId },
  };
}
/** Eligibility for Add this Mac. The actual write rechecks ownership and the live connection. */
export async function iphoneScreenMacForSetup(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  phoneId: DeviceId,
  runnerId: RunnerId,
): Promise<string | null> {
  const mac = await database
    .selectFrom("deviceDrivers as self")
    .innerJoin("devices as mac", "mac.id", "self.deviceId")
    .innerJoin("runners as runner", "runner.id", "self.runnerId")
    .innerJoin("devices as phone", "phone.deploymentId", "mac.deploymentId")
    .select([
      "mac.id",
      "mac.name",
      "runner.device",
      "runner.allowedModules",
      "runner.moduleDescriptors",
    ])
    .where("self.role", "=", "self")
    .where("self.runnerId", "=", runnerId)
    .where("self.detachedAt", "is", null)
    .where("mac.removedAt", "is", null)
    .where("runner.revokedAt", "is", null)
    .where("phone.id", "=", phoneId)
    .where("phone.kind", "=", "phone")
    .where("phone.platform", "=", "ios")
    .where("phone.removedAt", "is", null)
    .where("phone.screenIdentityHash", "is not", null)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom("deviceDrivers")
          .select("runnerId")
          .where("deviceId", "=", phoneId)
          .where("role", "=", "screen")
          .where("detachedAt", "is", null),
      ),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom("deviceDrivers")
            .select("runnerId")
            .where("deviceId", "=", phoneId)
            .where("role", "=", "screen")
            .where("runnerId", "=", runnerId)
            .where("detachedAt", "is", null),
        ),
      ),
    )
    .executeTakeFirst();
  if (!mac || !canDriveIphoneScreen(mac)) return null;
  const owners = await Promise.all([
    deviceOwnershipIn(database, phoneId),
    deviceOwnershipIn(database, mac.id),
    machineOwnershipIn(database, runnerId),
  ]);
  return owners.every((row) => row?.effectiveOwner === owner) ? mac.name : null;
}

function canDriveIphoneScreen(
  runner: Pick<
    import("kysely").Selectable<DatabaseSchema["runners"]>,
    "device" | "allowedModules" | "moduleDescriptors"
  >,
) {
  return (
    runner.device?.platform === "macos" &&
    runner.allowedModules.includes("integrations") &&
    runner.moduleDescriptors.integrations?.platform === "darwin" &&
    runner.moduleDescriptors.integrations.screenDrivers === 1
  );
}

async function requireScreenPhone(
  transaction: Transaction<DatabaseSchema>,
  deviceId: DeviceId,
  userId: UserId,
  deploymentId: import("@opensteer/core").DeploymentId,
  options: { readonly selfSlot: "none" | "required" | "any" } = { selfSlot: "none" },
) {
  const device = await transaction
    .selectFrom("devices")
    .selectAll()
    .where("id", "=", deviceId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (
    !device ||
    device.deploymentId !== deploymentId ||
    device.removedAt ||
    device.kind !== "phone" ||
    device.platform !== "ios" ||
    (await deviceOwnershipIn(transaction, deviceId))?.effectiveOwner !== userId
  )
    throw refused();
  // Even a detached self slot identifies an app-enrolled phone: never a screen-only row, and the
  // iPhone's own row only while its app is signed in.
  const self = await transaction
    .selectFrom("deviceDrivers")
    .select(["deviceId", "detachedAt"])
    .where("deviceId", "=", deviceId)
    .where("role", "=", "self")
    .executeTakeFirst();
  if (
    (options.selfSlot === "none" && self) ||
    (options.selfSlot === "required" && (!self || self.detachedAt !== null))
  )
    throw refused();
  return device;
}

/**
 * Which iPhone a screen attach is for, read before any lock (the attach locks and checks it
 * again). The iPhone's own row (the app signed in on it) when the attach names it (the person
 * chose it: "Add its screen" on that iPhone), or when this screen's identity was stored on it.
 * Nothing else joins them: a new screen whose identity no iPhone carries is its own row, never
 * guessed onto the person's only signed-in iPhone, which may be another phone. `fold` are
 * screen-only rows of the same iPhone: the row being set up again, and any carrying this screen's
 * identity.
 */
async function iphoneScreenJoin(
  transaction: Transaction<DatabaseSchema>,
  userId: UserId,
  target: AttachIphoneScreenInput["target"],
  identityHash: string | undefined,
): Promise<{ readonly phoneId: DeviceId | null; readonly fold: readonly DeviceId[] }> {
  const rows = await transaction
    .selectFrom("devices")
    .leftJoin("deviceDrivers as self", (join) =>
      join.onRef("self.deviceId", "=", "devices.id").on("self.role", "=", "self"),
    )
    .select(["devices.id", "devices.screenIdentityHash", "self.detachedAt as selfDetachedAt"])
    .select(sql<boolean>`self.device_id is not null`.as("hasSelf"))
    .where("devices.ownerUserId", "=", userId)
    .where("devices.removedAt", "is", null)
    .where("devices.kind", "=", "phone")
    .where("devices.platform", "=", "ios")
    .orderBy("devices.id")
    .execute();
  const apps = rows.filter((row) => row.hasSelf && row.selfDetachedAt === null);
  const byIdentity = identityHash
    ? apps.filter((row) => row.screenIdentityHash === identityHash)
    : [];
  const phoneId =
    target.kind === "phone"
      ? target.deviceId
      : target.kind === "existing" && apps.some((row) => row.id === target.deviceId)
        ? target.deviceId
        : byIdentity.length === 1
          ? byIdentity[0]!.id
          : null;
  if (!phoneId) return { phoneId: null, fold: [] };
  const fold = rows
    .filter(
      (row) =>
        !row.hasSelf &&
        row.id !== phoneId &&
        ((target.kind === "existing" && row.id === target.deviceId) ||
          (identityHash !== undefined && row.screenIdentityHash === identityHash)),
    )
    .map((row) => row.id);
  return { phoneId, fold };
}

/**
 * Folds a screen-only row into the iPhone's own row, in the attach that learned they are one
 * phone: its screen approval moves to the phone (unless the phone has its own); its driver slots are fenced where they are, and the row is removed as
 * removal would, so nothing of it is left under Devices. Its id reads as not found from now on.
 * The caller holds the Runner, Device and driver-slot locks of both rows.
 */
async function foldScreenPhoneInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: { readonly from: DeviceId; readonly into: DeviceId; readonly ownerId: UserId },
) {
  const now = new Date();
  const policies = new Map(
    (
      await transaction
        .selectFrom("devices")
        .select(["id", "accessPolicy"])
        .where("id", "in", [input.from, input.into])
        .execute()
    ).map((row) => [row.id, row.accessPolicy as unknown]),
  );
  const slots = await transaction
    .selectFrom("deviceDrivers")
    .select(["role", "runnerId", "generation", "detachedAt"])
    .where("deviceId", "=", input.from)
    .orderBy("role")
    .orderBy("runnerId")
    .execute();
  let generation = slots.reduce((max, slot) => Math.max(max, Number(slot.generation)), 0);
  for (const slot of slots.filter((slot) => slot.detachedAt === null))
    await transaction
      .updateTable("deviceDrivers")
      .set({ generation: ++generation, detachedAt: now, updatedAt: now })
      .where("deviceId", "=", input.from)
      .where("role", "=", slot.role)
      .where("runnerId", "=", slot.runnerId)
      .execute();
  await transaction
    .updateTable("devices")
    .set({ removedAt: now, updatedAt: now })
    .where("id", "=", input.from)
    .where("removedAt", "is", null)
    .execute();
  const screens = await transaction
    .selectFrom("integrationConnections")
    .select(["id", "deviceId", "status", "computerRule", "computerAccess"])
    .where("connectionKind", "=", "computer")
    .where("status", "!=", "revoked")
    .where("integrationDefinitionId", "=", "iphone-screen")
    .where(computerConnectionDeviceId, "in", [input.from, input.into])
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const moved = screens.find((row) => row.deviceId === input.from);
  const kept = screens.find((row) => row.deviceId === input.into);
  const saved = (row: typeof moved) => (row?.computerRule === "allow" ? row.computerAccess : null);
  const active = (row: typeof moved, on: DeviceId) =>
    deviceSwitchAdmits(policies.get(on), "apps") ? saved(row) : null;
  const rises = (before: ResourceAccessLevel | null, after: ResourceAccessLevel | null) =>
    after !== null && deviceApprovalWidened(before, after);
  // Authority only narrows by itself. The approval is read by every agent the phone's row admits
  // (a Run, an agent granted everything or the whole phone), so it moves onto the phone only when
  // it gives no more under the phone's switch than it gave under its own row's: an approval whose
  // row had "Let agents use" off gave nothing, and must not start working because the phone's
  // switch is on. Left where it is, it is revoked with its row below, and an agent asks again.
  const carried =
    moved !== undefined && !kept && !rises(active(moved, input.from), active(moved, input.into));
  if (moved && carried)
    await transaction
      .updateTable("integrationConnections")
      .set({ deviceId: input.into, updatedAt: now })
      .where("id", "=", moved.id)
      .execute();
  // A connected agent's grant of that screen follows it, as the screen it named, nothing more. A
  // `computer-app` grant carries no level of its own: what it reaches is the approval it names,
  // within its device's switch and Allowed list. So it moves onto the
  // phone's row only when that lets it do no more than it could on the folded row (a blocked or
  // paused approval, or a switch turned off, gave nothing); otherwise it is dropped and the agent
  // asks again. Both rows are locked by the caller; their policies were read before the fold.
  // Two things must not rise: what the approval gives by its own terms (a blocked approval folded
  // onto an active one would start working when the phone's switch is next turned on), and what
  // it gives now under each row's switch.
  if (moved) {
    const target = kept ?? (carried ? moved : null);
    const wider =
      target === null ||
      rises(saved(moved), saved(target)) ||
      rises(active(moved, input.from), active(target, input.into));
    await moveScreenGrantsInTransaction(transaction, input, moved.id, wider ? null : target.id);
  }
  if (moved && kept) {
    const rank = { refuse: 0, ask: 1, allow: 2 };
    const rule =
      rank[moved.computerRule ?? "ask"] < rank[kept.computerRule ?? "ask"]
        ? moved.computerRule
        : kept.computerRule;
    await compileDeviceAccess(transaction, input.into, {
      edits: [
        {
          definitionId: "iphone-screen",
          app: null,
          rule,
          access:
            moved.computerAccess === "read" || kept.computerAccess === "read"
              ? "read"
              : "read-write",
          names: null,
        },
      ],
    });
  } else if (carried) await compileDeviceAccess(transaction, input.into, { forceRevision: true });
  const revoked = await revokeComputerConnectionsInTransaction(transaction, {
    deviceId: input.from,
  });
  await revokeDeviceBrowserSourcesInTransaction(transaction, [input.from], now);
  await clearRemovedDeviceStopsInTransaction(transaction, [input.from]);
  const pending = await transaction
    .selectFrom("requests")
    .select("id")
    .where("status", "=", "pending")
    .where((eb) =>
      eb.or([
        eb.and([
          eb("kind", "=", "device.access"),
          eb(sql<string>`payload->>'machineId'`, "=", input.from),
        ]),
        accessAskAbout([input.from]),
      ]),
    )
    .execute();
  await cancelPending(transaction, {
    requestIds: pending.map((r) => r.id),
    reason: "resource-deleted",
    resolvedAt: now,
  });
  return revoked;
}

/**
 * The connected agents of this person whose grant names a screen-only row being folded, locked
 * before the attach locks tabs, Runners or Devices (lock order). Read again where the fold moves
 * what they name.
 */
async function lockScreenGrantHoldersInTransaction(
  transaction: Transaction<DatabaseSchema>,
  ownerId: UserId,
  fold: readonly DeviceId[],
): Promise<void> {
  if (!fold.length) return;
  await transaction
    .selectFrom("agentConnections")
    .select("id")
    .where("userId", "=", ownerId)
    .where("revokedAt", "is", null)
    .where(
      sql<boolean>`exists (select 1
        from jsonb_array_elements(coalesce(agent_connections."grant"->'resources', '[]'::jsonb)) as named(entry)
        where named.entry->>'kind' in ('computer-app', 'device')
          and named.entry->>'deviceId' in (${sql.join(fold)}))`,
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
}

/**
 * Each grant of the folded row's screen approval (`approval` on `from`) now names the same screen
 * on the iPhone's row (`intoApprovalId` on `into`): the same app, the same scope, so the person
 * does not grant it again. A grant of the whole folded row held that screen and nothing else (a
 * screen-only row has no more), so it becomes a grant of that screen too, never of the whole
 * iPhone. With `intoApprovalId` null the entry is dropped instead (the phone's approval would
 * give more, or the phone has none). A grant of anything else is left as it was.
 */
async function moveScreenGrantsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: { readonly from: DeviceId; readonly into: DeviceId; readonly ownerId: UserId },
  approvalId: string,
  intoApprovalId: string | null,
): Promise<void> {
  const holders = await transaction
    .selectFrom("agentConnections")
    .select(["id", "grant", "grantRevision"])
    .where("userId", "=", input.ownerId)
    .where("revokedAt", "is", null)
    .orderBy("id")
    .execute();
  for (const holder of holders) {
    if (holder.grant.scope !== "selected") continue;
    let changed = false;
    const resources = holder.grant.resources.flatMap((resource): AgentGrantResource[] => {
      const screen =
        resource.kind === "computer-app" &&
        resource.deviceId === input.from &&
        resource.approvalId === approvalId;
      const wholeRow = resource.kind === "device" && resource.deviceId === input.from;
      if (!screen && !wholeRow) return [resource];
      changed = true;
      return intoApprovalId === null
        ? []
        : [
            {
              kind: "computer-app",
              approvalId: intoApprovalId,
              deviceId: input.into,
              app: { kind: "phone-screen", definitionId: "iphone-screen" },
            },
          ];
    });
    if (!changed) continue;
    const grant = {
      ...holder.grant,
      resources: resources.filter(
        (resource, index) =>
          resources.findIndex((other) => JSON.stringify(other) === JSON.stringify(resource)) ===
          index,
      ),
    } as AgentGrant;
    await transaction
      .updateTable("agentConnections")
      .set({ grant: jsonValue(grant), grantRevision: holder.grantRevision + 1 })
      .where("id", "=", holder.id)
      .execute();
  }
}

/**
 * A person has one screen tab per phone: their tab of a folded row becomes the phone's. Tabs rank
 * before Runners, so this runs before the attach locks any.
 */
async function moveScreenTabsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: { readonly from: readonly DeviceId[]; readonly into: DeviceId; readonly ownerId: UserId },
) {
  if (!input.from.length) return;
  const tabs = await transaction
    .selectFrom("personalTabs")
    .select(["id", "computerId", "closedAt"])
    .where("ownerId", "=", input.ownerId)
    .where("kind", "=", "phone")
    .where("computerId", "in", [input.into, ...input.from])
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const now = new Date();
  const openInto = tabs.some((row) => row.computerId === input.into && row.closedAt === null);
  const move = !openInto
    ? tabs.find((row) => row.computerId !== input.into && row.closedAt === null)
    : undefined;
  if (move)
    await transaction
      .updateTable("personalTabs")
      .set({ computerId: input.into, updatedAt: now })
      .where("id", "=", move.id)
      .execute();
  const redundant = tabs
    .filter((row) => row.computerId !== input.into && row.closedAt === null && row.id !== move?.id)
    .map((row) => row.id);
  if (redundant.length)
    await transaction
      .updateTable("personalTabs")
      .set({ closedAt: now, updatedAt: now })
      .where("id", "in", redundant)
      .execute();
}

export async function iphoneDeviceIds(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
): Promise<readonly DeviceId[]> {
  const rows = await database
    .selectFrom("devices")
    .select("id")
    .where("ownerUserId", "=", userId)
    .where("removedAt", "is", null)
    .where("kind", "=", "phone")
    .where("platform", "=", "ios")
    .orderBy("id")
    .execute();
  return rows.map(({ id }) => id);
}

export async function attachIphoneScreen(
  database: Kysely<DatabaseSchema>,
  input: AttachIphoneScreenInput,
): Promise<IphoneScreenBindingResult> {
  const target =
    input.target.kind === "new"
      ? { ...input.target, name: input.target.name.trim() }
      : input.target;
  if (target.kind === "new" && (!target.name || target.name.length > 120))
    throw new OpensteerError({ code: "bad_request", message: "Device name is invalid" });
  // Folding two records of one phone may answer or close what waits on them.
  return commitPersonalMutation(database, async (transaction) => {
    const deploymentId = await requirePerson(transaction, input);
    const result = await administrationCommand(
      transaction,
      // Keep the idempotency fingerprint free of optional v2 fields so a pending
      // attach saved by an older Desktop replays cleanly after an update.
      command(input, "iphone.screen.attach", {
        driverRunnerId: input.driverRunnerId,
        target,
      }),
      async () => {
        const join = await iphoneScreenJoin(transaction, input.userId, target, input.identityHash);
        const setUpAgain = target.kind === "existing" ? target.deviceId : null;
        const deviceId = join.phoneId ?? setUpAgain ?? DeviceIdSchema.parse(createId("device"));
        if (join.phoneId)
          await lockScreenGrantHoldersInTransaction(transaction, input.userId, join.fold);
        if (join.phoneId)
          await moveScreenTabsInTransaction(transaction, {
            from: join.fold,
            into: join.phoneId,
            ownerId: input.userId,
          });
        const involved = [
          ...new Set([deviceId, ...(setUpAgain ? [setUpAgain] : []), ...join.fold]),
        ].sort();
        const existingDrivers = await transaction
          .selectFrom("deviceDrivers")
          .select("runnerId")
          .where("deviceId", "in", involved)
          .where("role", "=", "screen")
          .execute();
        const runners = await transaction
          .selectFrom("runners")
          .selectAll()
          .where(
            "id",
            "in",
            [
              ...new Set([
                input.driverRunnerId,
                ...existingDrivers.map(({ runnerId }) => runnerId),
              ]),
            ].sort(),
          )
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        const runner = runners.find((r) => r.id === input.driverRunnerId);
        const selfId = await getSelfDeviceId(transaction, input.driverRunnerId);
        if (
          !runner ||
          runner.revokedAt ||
          !selfId ||
          !canDriveIphoneScreen(runner) ||
          input.negotiatedScreenDrivers !== 1 ||
          Number(runner.connectionGeneration) !== input.driverConnectionGeneration
        )
          throw refused();
        // Lock the driver's self Device and every row of this iPhone together, before any slot.
        const devices = await transaction
          .selectFrom("devices")
          .selectAll()
          .where("id", "in", [...new Set([selfId, ...involved])].sort())
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        const self = devices.find((device) => device.id === selfId);
        if (
          !self ||
          self.removedAt ||
          self.deploymentId !== deploymentId ||
          (await deviceOwnershipIn(transaction, selfId))?.effectiveOwner !== input.userId ||
          (await machineOwnershipIn(transaction, input.driverRunnerId))?.effectiveOwner !==
            input.userId
        )
          throw refused();
        if (target.kind === "new" && !join.phoneId)
          await transaction
            .insertInto("devices")
            .values({
              id: deviceId,
              deploymentId,
              ownerKind: "user",
              ownerUserId: input.userId,
              name: outsideName(target.name, 120) || "Device",
              kind: "phone",
              platform: "ios",
              form: "phone",
              accessPolicy: jsonValue(
                initialDevicePolicy({
                  ...newDeviceAccessPolicy,
                  browser: false,
                  apps: false,
                  reach: "nobody",
                }),
              ),
              accessPolicyRevision: 1,
              screenIdentityHash: input.identityHash ?? null,
              removedAt: null,
            })
            .execute();
        const phone = join.phoneId
          ? await requireScreenPhone(transaction, join.phoneId, input.userId, deploymentId, {
              selfSlot: "required",
            })
          : undefined;
        const setUpAgainDevice = setUpAgain
          ? setUpAgain === join.phoneId
            ? phone
            : await requireScreenPhone(transaction, setUpAgain, input.userId, deploymentId, {
                selfSlot: "any",
              })
          : undefined;
        // A screen-only row of this iPhone is folded only while it still is one, and only when it
        // is this iPhone: a row whose stored identity is another phone's (the person chose "Set up
        // again" on it with a different iPhone plugged in) is never removed or its approvals moved.
        const fold: DeviceId[] = [];
        for (const id of join.fold) {
          const row = await requireScreenPhone(transaction, id, input.userId, deploymentId);
          if (row.screenIdentityHash !== null && row.screenIdentityHash !== input.identityHash)
            throw differentPhone(row.name);
          fold.push(row.id);
        }
        const slots = await transaction
          .selectFrom("deviceDrivers")
          .selectAll()
          .where("deviceId", "in", [...new Set([selfId, ...involved])].sort())
          .orderBy("deviceId")
          .orderBy("role")
          .orderBy("runnerId")
          .forNoKeyUpdate()
          .execute();
        const selfSlot = slots.find((slot) => slot.deviceId === selfId && slot.role === "self");
        if (!selfSlot || selfSlot.detachedAt || selfSlot.runnerId !== input.driverRunnerId)
          throw refused();
        const screenSlotsOf = (id: DeviceId) =>
          slots.filter((slot) => slot.deviceId === id && slot.role === "screen");
        if (target.kind === "existing") {
          const screenSlots = screenSlotsOf(target.deviceId);
          const maxGeneration = screenSlots.reduce(
            (max, slot) => Math.max(max, Number(slot.generation)),
            0,
          );
          const ownSlot = screenSlots.find((slot) => slot.runnerId === input.driverRunnerId);
          // When another Mac is still attached, detached rows are hidden from `machines.list`, so
          // clients only observe currently attached generations (e.g. Mac A at gen 1 after Mac B
          // detached at gen 3). Accept either the overall max generation, this Mac's own row, or
          // any currently attached driver's generation while still rejecting stale detached ones.
          const expectedMatchesVisible =
            maxGeneration === target.expectedGeneration ||
            Number(ownSlot?.generation ?? 0) === target.expectedGeneration ||
            screenSlots.some(
              (slot) =>
                slot.detachedAt === null && Number(slot.generation) === target.expectedGeneration,
            );
          if (screenSlots.length === 0 || !expectedMatchesVisible) throw conflict();
        }
        // The row the screen binds to must be this same iPhone. A row that knows its iPhone keeps
        // it: "Set up again" with another iPhone plugged in is refused, whether or not any row
        // folds and whether or not a driver is attached, so the row's approval and the agents'
        // grants of it never come to name another phone's screen. A row with no identity yet
        // takes the first one.
        const bound = phone ?? setUpAgainDevice;
        if (bound) {
          const otherAttached = screenSlotsOf(bound.id).some(
            (slot) => slot.runnerId !== input.driverRunnerId && slot.detachedAt === null,
          );
          if (bound.screenIdentityHash !== null && input.identityHash !== undefined) {
            if (bound.screenIdentityHash !== input.identityHash) throw differentPhone(bound.name);
          } else if (otherAttached) {
            if (input.identityHash === undefined)
              throw new OpensteerError({
                code: "conflict",
                message:
                  "Update Opensteer on this Mac before adding it to an iPhone that another Mac already uses.",
              });
            throw new OpensteerError({
              code: "conflict",
              message:
                "Update and open Opensteer on the Mac this iPhone already works with, so it can confirm this iPhone before another Mac is added.",
            });
          } else {
            // If an older Desktop re-attaches as the sole driver without supplying an identity
            // hash, clear any previously stored hash to NULL so a different physical phone
            // cannot inherit the old hash and pass later multi-Mac fencing.
            const nextHash = input.identityHash ?? null;
            if (bound.screenIdentityHash !== nextHash) {
              await transaction
                .updateTable("devices")
                .set({ screenIdentityHash: nextHash, updatedAt: new Date() })
                .where("id", "=", bound.id)
                .execute();
            }
          }
        }
        if (fold.length) {
          await lockDeviceAccess(transaction, [deviceId, ...fold]);
          await lockDeviceSettlement(transaction, [deviceId, ...fold]);
        }
        for (const from of fold) {
          await foldScreenPhoneInTransaction(transaction, {
            from,
            into: deviceId,
            ownerId: input.userId,
          });
          await audit(transaction, input, "device.screen.merged", from, null, { into: deviceId });
        }
        const generation =
          screenSlotsOf(deviceId).reduce((max, slot) => Math.max(max, Number(slot.generation)), 0) +
          1;
        await transaction
          .insertInto("deviceDrivers")
          .values({
            deviceId,
            role: "screen",
            runnerId: input.driverRunnerId,
            generation,
            detachedAt: null,
          })
          .onConflict((c) =>
            c.columns(["deviceId", "role", "runnerId"]).doUpdateSet({
              generation,
              detachedAt: null,
              updatedAt: new Date(),
            }),
          )
          .execute();
        await compileDeviceAccess(transaction, deviceId);
        await audit(transaction, input, "device.screen.attached", deviceId, generation);
        return { deviceId, generation, ...(fold.length ? { mergedDeviceIds: fold } : {}) };
      },
    );
    await requestSettlementActor(transaction, input.userId, input.sessionId ?? undefined);
    return result;
  });
}
export async function detachIphoneScreen(
  database: Kysely<DatabaseSchema>,
  input: DetachIphoneScreenInput,
): Promise<IphoneScreenDetachResult> {
  return withPersonalTransaction(database, async (transaction) => {
    const deploymentId = await requirePerson(transaction, input);
    const result = await administrationCommand(
      transaction,
      // `(deviceId, role='screen', generation)` is unique across all Macs, so
      // omitting optional `driverRunnerId` preserves idempotent replay across
      // Desktop updates without weakening slot identity.
      command(input, "iphone.screen.detach", {
        deviceId: input.deviceId,
        expectedGeneration: input.expectedGeneration,
      }),
      async () => {
        await requireScreenPhone(transaction, input.deviceId, input.userId, deploymentId, {
          selfSlot: "any",
        });
        const bindings = await transaction
          .selectFrom("deviceDrivers")
          .selectAll()
          .where("deviceId", "=", input.deviceId)
          .where("role", "=", "screen")
          .orderBy("runnerId")
          .forNoKeyUpdate()
          .execute();
        const binding = bindings.find(
          (slot) =>
            Number(slot.generation) === input.expectedGeneration &&
            (input.driverRunnerId === undefined || slot.runnerId === input.driverRunnerId),
        );
        if (!binding) throw conflict();
        const maxGeneration = bindings.reduce(
          (max, slot) => Math.max(max, Number(slot.generation)),
          0,
        );
        const generation = maxGeneration + 1;
        const remainingDrivers = bindings.filter(
          (slot) => slot.runnerId !== binding.runnerId && slot.detachedAt === null,
        ).length;
        await transaction
          .updateTable("deviceDrivers")
          .set({ generation, detachedAt: new Date(), updatedAt: new Date() })
          .where("deviceId", "=", input.deviceId)
          .where("role", "=", "screen")
          .where("runnerId", "=", binding.runnerId)
          .execute();
        await audit(transaction, input, "device.screen.detached", input.deviceId, generation);
        return { deviceId: input.deviceId, generation, remainingDrivers };
      },
    );
    await requestSettlementActor(transaction, input.userId, input.sessionId ?? undefined);
    return result;
  });
}
export type BackfillDeviceScreenIdentityHashOutcome = "updated" | "already-set" | "skipped";
export async function backfillDeviceScreenIdentityHash(
  database: Kysely<DatabaseSchema>,
  input: BackfillDeviceScreenIdentityHashInput,
): Promise<BackfillDeviceScreenIdentityHashOutcome> {
  if (!/^[0-9a-f]{64}$/u.test(input.identityHash)) return "skipped";
  return withPersonalTransaction(database, async (transaction) => {
    const device = await transaction
      .selectFrom("devices")
      .select(["id", "kind", "platform", "removedAt", "screenIdentityHash"])
      .where("id", "=", input.deviceId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (
      !device ||
      device.removedAt !== null ||
      device.kind !== "phone" ||
      device.platform !== "ios"
    )
      return "skipped";
    if (device.screenIdentityHash !== null) return "already-set";
    const slots = await transaction
      .selectFrom("deviceDrivers")
      .select(["runnerId", "generation", "detachedAt"])
      .where("deviceId", "=", input.deviceId)
      .where("role", "=", "screen")
      .orderBy("runnerId")
      .forNoKeyUpdate()
      .execute();
    const attached = slots.filter((slot) => slot.detachedAt === null);
    if (
      attached.length !== 1 ||
      attached[0]?.runnerId !== input.runnerId ||
      Number(attached[0].generation) !== input.generation
    )
      return "skipped";
    await transaction
      .updateTable("devices")
      .set({ screenIdentityHash: input.identityHash, updatedAt: new Date() })
      .where("id", "=", input.deviceId)
      .where("screenIdentityHash", "is", null)
      .execute();
    return "updated";
  });
}
async function audit(
  transaction: Transaction<DatabaseSchema>,
  input: IphoneScreenActor,
  action: string,
  deviceId: DeviceId,
  generation: number | null,
  extra: Readonly<Record<string, string>> = {},
) {
  await transaction
    .insertInto("securityAudit")
    .values({
      id: createId("securityAudit"),
      action,
      actorSessionId: input.sessionId,
      actorUserId: input.userId,
      metadata: jsonValue({ generation, ...extra }),
      requestId: input.idempotencyKey,
      targetId: deviceId,
      targetType: "device",
    })
    .execute();
}
