import { accessAskAbout } from "./command-request-store.js";
import { lockDeviceAccess, lockDeviceSettlement } from "./device-access-lock.js";
import { activePersonalMutation, commitPersonalMutation } from "./personal-mutation.js";
import {
  compileDeviceAccess,
  editedDevicePolicy,
  initialDevicePolicy,
  phoneScreenAllowed,
  phoneScreenLockstep,
  selfLessDevicePolicy,
} from "./device-access-compiler.js";
import { outsideName } from "@opensteer/shared/outsideName";
import {
  createId,
  deviceApprovalWidened,
  deviceDriverRouting,
  DeviceIdSchema,
  OpensteerError,
  type AgentGrant,
  type AgentGrantResource,
  type AuthSessionId,
  type DeploymentId,
  type DeviceDriverIdentity,
  type DeviceId,
  type ResourceAccessLevel,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import {
  deviceAllowed,
  newDeviceAccessPolicy,
  type MachineAccessPolicy,
  type PhoneScreenAccess,
  type PhoneScreenProof,
  type PhoneScreenTarget,
} from "@opensteer/protocol";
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
  mergeRemovalEffects,
  revokeDeviceBrowserSourcesInTransaction,
  type DeviceRemovalEffects,
} from "./device-removal-store.js";
import { revokeScreenHelperInTransaction } from "./runner-store.js";
import type { DatabaseSchema, RunnerEnrollmentScreenSetup } from "./schema.js";
import type { ChannelLinks } from "./store-primitives.js";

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
  /** Agents' access to the screen, set with the attach (a new phone, or the iPhone's own row). */
  readonly screen?: { readonly access: PhoneScreenAccess } | undefined;
  /** Asked before the attach gives agents more (turns the screen on). */
  readonly widens?: ((tx: Transaction<DatabaseSchema>) => Promise<void>) | undefined;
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
type ScreenPlatform = "ios" | "android";
type PhoneScreenDefinitionId = "iphone-screen" | "android-phone";
const screenDefinitionId = (platform: ScreenPlatform): PhoneScreenDefinitionId =>
  platform === "ios" ? "iphone-screen" : "android-phone";
const refused = () =>
  new OpensteerError({ code: "forbidden", message: "Phone screen driver operation refused" });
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
  options: {
    readonly selfSlot: "none" | "required" | "any";
    readonly platform?: ScreenPlatform | "any";
  } = { selfSlot: "none" },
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
    !(options.platform === "any" ? ["ios", "android"] : [options.platform ?? "ios"]).includes(
      device.platform ?? "",
    ) ||
    (await deviceOwnershipIn(transaction, deviceId))?.effectiveOwner !== userId
  )
    throw refused();
  // A phone whose app signed out keeps its detached app slot and is a screen-only phone; the
  // phone's own row is one only while its app is signed in.
  const self = await transaction
    .selectFrom("deviceDrivers")
    .select(["deviceId", "detachedAt"])
    .where("deviceId", "=", deviceId)
    .where("role", "=", "self")
    .where("detachedAt", "is", null)
    .executeTakeFirst();
  if ((options.selfSlot === "none" && self) || (options.selfSlot === "required" && !self))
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
        !(row.hasSelf && row.selfDetachedAt === null) &&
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
  input: {
    readonly from: DeviceId;
    readonly into: DeviceId;
    readonly ownerId: UserId;
    readonly definitionId: PhoneScreenDefinitionId;
  },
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
    .where("integrationDefinitionId", "=", input.definitionId)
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
          definitionId: input.definitionId,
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
  input: {
    readonly from: DeviceId;
    readonly into: DeviceId;
    readonly ownerId: UserId;
    readonly definitionId: PhoneScreenDefinitionId;
  },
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
              app: { kind: "phone-screen", definitionId: input.definitionId },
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

/** The person's phones of one platform: those a screen setup could join or fold. */
export async function phoneDeviceIds(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  platform: ScreenPlatform,
): Promise<readonly DeviceId[]> {
  const rows = await database
    .selectFrom("devices")
    .select("id")
    .where("ownerUserId", "=", userId)
    .where("removedAt", "is", null)
    .where("kind", "=", "phone")
    .where("platform", "=", platform)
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
        ...(input.screen ? { screen: input.screen } : {}),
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
          await insertScreenPhoneInTransaction(transaction, {
            deviceId,
            deploymentId,
            ownerId: input.userId,
            name: target.name,
            platform: "ios",
            identityHash: input.identityHash ?? null,
          });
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
            definitionId: "iphone-screen",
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
        // Setting up a screen turns it on in the same step; "Set up again" leaves it as it was.
        const turnedOn =
          input.screen !== undefined &&
          target.kind !== "existing" &&
          (await turnOnPhoneScreenInTransaction(transaction, {
            deviceId,
            access: input.screen.access,
            widens: input.widens,
          }));
        if (!turnedOn) await compileDeviceAccess(transaction, deviceId);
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

/**
 * A phone that joins by its screen: a row of its own, holding what a phone without its app can,
 * and the person hears that it joined, as with a phone that joins by its app.
 */
async function insertScreenPhoneInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly deviceId: DeviceId;
    readonly deploymentId: DeploymentId;
    readonly ownerId: UserId;
    readonly name: string;
    readonly platform: ScreenPlatform;
    readonly identityHash: string | null;
    readonly policy?: MachineAccessPolicy;
  },
) {
  const name = outsideName(input.name, 120) || "Device";
  await transaction
    .insertInto("devices")
    .values({
      id: input.deviceId,
      deploymentId: input.deploymentId,
      ownerKind: "user",
      ownerUserId: input.ownerId,
      name,
      kind: "phone",
      platform: input.platform,
      form: "phone",
      accessPolicy: jsonValue(
        selfLessDevicePolicy(initialDevicePolicy(input.policy ?? newDeviceAccessPolicy)),
      ),
      accessPolicyRevision: 1,
      screenIdentityHash: input.identityHash,
      removedAt: null,
    })
    .execute();
  await transaction
    .insertInto("deviceConnectedNotices")
    .values({
      deviceId: input.deviceId,
      ownerUserId: input.ownerId,
      deviceName: name,
      connectedAt: new Date(),
      dismissedAt: null,
    })
    .execute();
  activePersonalMutation(transaction)?.react({
    type: "deviceConnected",
    deviceId: input.deviceId,
    ownerUserId: input.ownerId,
  });
}

/**
 * Turns a phone's screen on as setup does: "Let agents use" on, and the screen allowed at `access`,
 * with its apps when that raises it. A screen allowed already is never lowered, and null leaves it
 * as it is. Every change here gives agents more, so `widens` is asked before any; with nothing to
 * change, nothing is asked. The caller holds the phone's row.
 */
async function turnOnPhoneScreenInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly deviceId: DeviceId;
    readonly access: PhoneScreenAccess;
    readonly widens?: ((tx: Transaction<DatabaseSchema>) => Promise<void>) | undefined;
  },
): Promise<boolean> {
  const device = await transaction
    .selectFrom("devices")
    .select(["accessPolicy", "platform"])
    .where("id", "=", input.deviceId)
    .executeTakeFirstOrThrow();
  const definitionId = screenDefinitionId(device.platform === "ios" ? "ios" : "android");
  const approval = await transaction
    .selectFrom("integrationConnections")
    .select(["computerRule", "computerAccess"])
    .where("connectionKind", "=", "computer")
    .where("status", "!=", "revoked")
    .where("integrationDefinitionId", "=", definitionId)
    .where(computerConnectionDeviceId, "=", input.deviceId)
    .executeTakeFirst();
  const allowed = phoneScreenAllowed(approval);
  const access = input.access === null || allowed === "read-write" ? allowed : input.access;
  const raises = access !== null && access !== allowed;
  if (deviceAllowed(device.accessPolicy).use && !raises) return false;
  await input.widens?.(transaction);
  const lockstep = phoneScreenLockstep(device.accessPolicy, allowed, access);
  await compileDeviceAccess(transaction, input.deviceId, {
    policy: editedDevicePolicy(lockstep ?? device.accessPolicy, { use: true }),
    edits: raises ? [{ definitionId, app: null, rule: "allow", access, names: null }] : [],
  });
  return true;
}

export interface AndroidScreenPhoneInput {
  readonly ownerId: UserId;
  readonly target: PhoneScreenTarget;
  readonly identityHash?: string | null | undefined;
  /** The phone the Opensteer app on the plugged-in phone proved it is, as the Host checked it. */
  readonly proofDeviceId?: DeviceId | undefined;
  /**
   * The phone the helper being set up is already the screen of, beside another driver. The helper
   * runs on the phone plugged in, so without a proof that phone is the plugged-in one.
   */
  readonly screenOf?: DeviceId | undefined;
}
const differentAndroidPhone = (name: string, cable: string | null) =>
  new OpensteerError({
    code: "conflict",
    reason: "different-phone",
    message: cable
      ? `The phone plugged in is ${cable}. Plug in ${name} to set up its screen.`
      : `A different Android phone is plugged in. Plug in ${name} to set up its screen.`,
  });

/**
 * Which of the person's Android phones a screen belongs to, or null for a new one. The plugged-in
 * phone is the one its app proved, else the one its helper already drives beside another driver,
 * else the one already holding its identity; nothing else names it, so a screen with none of
 * these is never guessed onto a phone. A phone chosen that is not the
 * plugged-in one, or that holds another phone's identity, is refused as a different phone.
 */
export async function resolveAndroidScreenPhone(
  database: Kysely<DatabaseSchema>,
  input: AndroidScreenPhoneInput,
): Promise<DeviceId | null> {
  const phones = await database
    .selectFrom("devices")
    .select(["id", "name", "screenIdentityHash"])
    .where("ownerUserId", "=", input.ownerId)
    .where("removedAt", "is", null)
    .where("kind", "=", "phone")
    .where("platform", "=", "android")
    .orderBy("id")
    .execute();
  const named = (id: DeviceId) => phones.find((phone) => phone.id === id);
  const holder = input.identityHash
    ? phones.find((phone) => phone.screenIdentityHash === input.identityHash)
    : undefined;
  const chosen = input.target.kind === "phone" ? named(input.target.deviceId) : undefined;
  if (input.target.kind === "phone" && !chosen)
    throw new OpensteerError({ code: "not_found", message: "Phone not found" });
  // A phone proved that is no longer one of the person's is no proof.
  const proved = input.proofDeviceId ? named(input.proofDeviceId) : undefined;
  const cable = proved ?? (input.screenOf ? named(input.screenOf) : undefined) ?? holder;
  const phone = chosen ?? cable;
  if (!phone) return null;
  if (cable && cable.id !== phone.id) throw differentAndroidPhone(phone.name, cable.name);
  if (
    input.identityHash &&
    phone.screenIdentityHash !== null &&
    phone.screenIdentityHash !== input.identityHash
  )
    throw differentAndroidPhone(phone.name, holder?.name ?? null);
  return phone.id;
}

/**
 * The key a Runner signs a screen proof with, and the phone it names: the one it is the signed-in
 * app of, when that is one of this person's Android phones (null otherwise). Null for a Runner
 * this Host does not know, whose signature cannot be checked.
 */
export async function phoneScreenProofSigner(
  database: Kysely<DatabaseSchema>,
  input: { readonly runnerId: RunnerId; readonly ownerId: UserId },
): Promise<{ readonly deviceId: DeviceId | null; readonly publicKeyPem: string } | null> {
  const runner = await database
    .selectFrom("runners")
    .select(["publicKeyPem", "revokedAt"])
    .where("id", "=", input.runnerId)
    .executeTakeFirst();
  if (!runner) return null;
  const phone = runner.revokedAt
    ? undefined
    : await database
        .selectFrom("deviceDrivers")
        .innerJoin("devices", "devices.id", "deviceDrivers.deviceId")
        .select("devices.id")
        .where("deviceDrivers.runnerId", "=", input.runnerId)
        .where("deviceDrivers.role", "=", "self")
        .where("deviceDrivers.detachedAt", "is", null)
        .where("devices.removedAt", "is", null)
        .where("devices.kind", "=", "phone")
        .where("devices.platform", "=", "android")
        .where("devices.ownerUserId", "=", input.ownerId)
        .executeTakeFirst();
  return { deviceId: phone?.id ?? null, publicKeyPem: runner.publicKeyPem };
}

/** Locks the Runners, then the rows, then the driver slots of these phones, in lock order. */
async function lockPhoneScreensInTransaction(
  transaction: Transaction<DatabaseSchema>,
  deviceIds: readonly DeviceId[],
  runnerIds: readonly RunnerId[],
) {
  const ids = [...new Set(deviceIds)].sort();
  const drivers = ids.length
    ? await transaction
        .selectFrom("deviceDrivers")
        .select("runnerId")
        .where("deviceId", "in", ids)
        .execute()
    : [];
  await transaction
    .selectFrom("runners")
    .select("id")
    .where(
      "id",
      "in",
      [...new Set([...runnerIds, ...drivers.map(({ runnerId }) => runnerId)])].sort(),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  if (!ids.length) return [];
  await transaction
    .selectFrom("devices")
    .select("id")
    .where("id", "in", ids)
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  return transaction
    .selectFrom("deviceDrivers")
    .innerJoin("runners", "runners.id", "deviceDrivers.runnerId")
    .select([
      "deviceDrivers.deviceId",
      "deviceDrivers.role",
      "deviceDrivers.runnerId",
      "deviceDrivers.generation",
      "deviceDrivers.detachedAt",
      "runners.deviceProfile",
    ])
    .where("deviceDrivers.deviceId", "in", ids)
    .orderBy("deviceDrivers.deviceId")
    .orderBy("deviceDrivers.role")
    .orderBy("deviceDrivers.runnerId")
    .forNoKeyUpdate("deviceDrivers")
    .execute();
}
type LockedSlot = Awaited<ReturnType<typeof lockPhoneScreensInTransaction>>[number];

/** Takes a helper off a phone's screen, fencing its slot with the next generation. */
async function detachScreenSlotInTransaction(
  transaction: Transaction<DatabaseSchema>,
  slots: LockedSlot[],
  slot: Pick<LockedSlot, "deviceId" | "runnerId">,
): Promise<DeviceDriverIdentity> {
  const generation = nextScreenGeneration(slots, slot.deviceId);
  const now = new Date();
  await transaction
    .updateTable("deviceDrivers")
    .set({ generation, detachedAt: now, updatedAt: now })
    .where("deviceId", "=", slot.deviceId)
    .where("role", "=", "screen")
    .where("runnerId", "=", slot.runnerId)
    .execute();
  for (const held of slots)
    if (
      held.deviceId === slot.deviceId &&
      held.role === "screen" &&
      held.runnerId === slot.runnerId
    )
      Object.assign(held, { generation: String(generation), detachedAt: now });
  return { deviceId: slot.deviceId, role: "screen", runnerId: slot.runnerId, generation };
}
function nextScreenGeneration(slots: readonly LockedSlot[], deviceId: DeviceId) {
  return (
    slots
      .filter((slot) => slot.deviceId === deviceId && slot.role === "screen")
      .reduce((max, slot) => Math.max(max, Number(slot.generation)), 0) + 1
  );
}
/** Makes a helper a phone's screen: a slot of the next generation, or its old slot attached again. */
async function attachScreenSlotInTransaction(
  transaction: Transaction<DatabaseSchema>,
  slots: LockedSlot[],
  deviceId: DeviceId,
  runnerId: RunnerId,
) {
  const generation = nextScreenGeneration(slots, deviceId);
  await transaction
    .insertInto("deviceDrivers")
    .values({ deviceId, role: "screen", runnerId, generation, detachedAt: null })
    .onConflict((c) =>
      c
        .columns(["deviceId", "role", "runnerId"])
        .doUpdateSet({ generation, detachedAt: null, updatedAt: new Date() }),
    )
    .execute();
  return generation;
}

/**
 * The Android screen helper redeeming its enrollment becomes a phone's screen, in the
 * redemption's transaction: the phone the enrollment was made for (`setup.deviceId`, checked
 * again under the locks), or a new phone named as the enrollment was. Setup turns the screen on
 * (`access`) and stores the phone's identity. Without `setup` (an older client) the helper is a new
 * phone of its own, and its access is set afterwards as it always was. A screen-only row carrying
 * the same identity is not folded here, where its tabs and grants can no longer be locked in order:
 * `phone.screen.attach`, which setup sends next, folds it.
 */
export async function attachRedeemedAndroidScreenInTransaction(
  transaction: Transaction<DatabaseSchema>,
  links: ChannelLinks,
  input: {
    readonly runnerId: RunnerId;
    readonly ownerId: UserId;
    readonly name: string;
    readonly setup: RunnerEnrollmentScreenSetup | null;
    readonly policy: MachineAccessPolicy;
  },
): Promise<DeviceId> {
  const deployment = await transaction
    .selectFrom("deployments")
    .select("id")
    .where("singletonKey", "=", "primary")
    .executeTakeFirstOrThrow();
  const { deviceId } = await attachAndroidScreenInTransaction(transaction, links, {
    runnerId: input.runnerId,
    ownerId: input.ownerId,
    deploymentId: deployment.id,
    phoneId: input.setup?.deviceId ?? null,
    name: input.name,
    identityHash: input.setup?.identityHash ?? null,
    fold: [],
    ...(input.setup ? { access: input.setup.access } : { policy: input.policy }),
  });
  return deviceId;
}

/**
 * Makes an Android screen helper the screen of `phoneId`, or of a new phone named `name`, under
 * the locks it takes: the phone must still be one of the owner's Android phones holding no other
 * phone's identity, and each of `fold` a screen-only row of it. The rows fold into it, the helper
 * leaves `current`, every other helper on the phone is replaced and signed out, the phone keeps
 * the helper's identity and `access` turns it on. A phone whose screen is set up already keeps its
 * access and "Let agents use" as they are, as an iPhone set up again does: setup never changes
 * what the person chose for it. The caller has locked what ranks before the phones' Runners: the
 * grants and tabs of the rows folding.
 */
async function attachAndroidScreenInTransaction(
  transaction: Transaction<DatabaseSchema>,
  links: ChannelLinks,
  input: {
    readonly runnerId: RunnerId;
    readonly ownerId: UserId;
    readonly deploymentId: DeploymentId;
    readonly phoneId: DeviceId | null;
    readonly name: string;
    readonly identityHash: string | null;
    /** The phone the helper is the screen of now, if any. */
    readonly current?: DeviceId | undefined;
    readonly fold: readonly DeviceId[];
    /** Agents' access to the screen; left as it is when absent. */
    readonly access?: PhoneScreenAccess | undefined;
    /** A new phone's policy, when no `access` sets it. */
    readonly policy?: MachineAccessPolicy | undefined;
    readonly widens?: ((tx: Transaction<DatabaseSchema>) => Promise<void>) | undefined;
    /** The person acting, recorded in the audit; a redemption is the helper's own act. */
    readonly actor?: IphoneScreenActor | undefined;
  },
): Promise<PhoneScreenChange> {
  const { current, fold, identityHash, phoneId } = input;
  const deviceId = phoneId ?? DeviceIdSchema.parse(createId("device"));
  const slots = await lockPhoneScreensInTransaction(
    transaction,
    [...(phoneId ? [phoneId] : []), ...(current ? [current] : []), ...fold],
    [input.runnerId],
  );
  const setUpAlready =
    phoneId !== null &&
    slots.some(
      (slot) => slot.deviceId === phoneId && slot.role === "screen" && slot.detachedAt === null,
    );
  const screenPhone = (id: DeviceId, selfSlot: "none" | "any") =>
    requireScreenPhone(transaction, id, input.ownerId, input.deploymentId, {
      selfSlot,
      platform: "android",
    });
  if (phoneId) {
    const phone = await screenPhone(phoneId, "any");
    if (
      identityHash &&
      phone.screenIdentityHash !== null &&
      phone.screenIdentityHash !== identityHash
    )
      throw differentAndroidPhone(phone.name, null);
  }
  // A row folding in is removed, so it must carry this helper's identity or none.
  for (const id of fold) {
    const row = await screenPhone(id, "none");
    if (row.screenIdentityHash !== null && row.screenIdentityHash !== identityHash)
      throw differentAndroidPhone(row.name, null);
  }
  if (!phoneId)
    await insertScreenPhoneInTransaction(transaction, {
      deviceId,
      deploymentId: input.deploymentId,
      ownerId: input.ownerId,
      name: input.name,
      platform: "android",
      identityHash,
      ...(input.policy ? { policy: input.policy } : {}),
    });
  // One helper drives a phone's screen: every other on this phone, or on a row folding into it, is
  // replaced.
  const replaced = slots.filter(
    (slot) =>
      slot.role === "screen" &&
      slot.detachedAt === null &&
      slot.deviceProfile === "android-screen" &&
      slot.runnerId !== input.runnerId &&
      (slot.deviceId === deviceId || fold.includes(slot.deviceId)),
  );
  for (const slot of replaced.filter(({ deviceId: id }) => id === deviceId))
    await detachScreenSlotInTransaction(transaction, slots, slot);
  if (fold.length) {
    await lockDeviceAccess(transaction, [deviceId, ...fold]);
    await lockDeviceSettlement(transaction, [deviceId, ...fold]);
  }
  for (const from of fold) {
    await foldScreenPhoneInTransaction(transaction, {
      from,
      into: deviceId,
      ownerId: input.ownerId,
      definitionId: "android-phone",
    });
    if (input.actor)
      await audit(transaction, input.actor, "device.screen.merged", from, null, { into: deviceId });
  }
  if (current && current !== deviceId && !fold.includes(current))
    await detachScreenSlotInTransaction(transaction, slots, {
      deviceId: current,
      runnerId: input.runnerId,
    });
  if (current !== deviceId) {
    const generation = await attachScreenSlotInTransaction(
      transaction,
      slots,
      deviceId,
      input.runnerId,
    );
    if (input.actor)
      await audit(transaction, input.actor, "device.screen.attached", deviceId, generation);
  }
  if (phoneId && identityHash)
    await transaction
      .updateTable("devices")
      .set({ screenIdentityHash: identityHash, updatedAt: new Date() })
      .where("id", "=", phoneId)
      .where("screenIdentityHash", "is", null)
      .execute();
  let removal: DeviceRemovalEffects | null = null;
  for (const runnerId of [...new Set(replaced.map((slot) => slot.runnerId))].sort()) {
    const revoked = await revokeScreenHelperInTransaction(
      transaction,
      links,
      runnerId,
      input.ownerId,
      { allowDeployment: true, allowOtherOwners: true },
    );
    removal = removal ? mergeRemovalEffects(removal, revoked) : revoked;
  }
  if (input.access !== undefined && !setUpAlready)
    await turnOnPhoneScreenInTransaction(transaction, {
      deviceId,
      access: input.access,
      widens: input.widens,
    });
  return { deviceId, mergedDeviceIds: [...fold], removal };
}

export interface AttachPhoneScreenInput extends IphoneScreenActor {
  /** The Android screen helper, already enrolled here. */
  readonly runnerId: RunnerId;
  readonly target: PhoneScreenTarget;
  readonly access: PhoneScreenAccess;
  readonly identityHash?: string | undefined;
  /** The proof as the command carried it, which a retry repeats even once it is stale. */
  readonly proof?: PhoneScreenProof | undefined;
  /** The phone that proof names now, as the Host checked it. */
  readonly proofDeviceId?: DeviceId | undefined;
  readonly widens?: ((tx: Transaction<DatabaseSchema>) => Promise<void>) | undefined;
}
export interface PhoneScreenChange {
  readonly deviceId: DeviceId;
  /** Screen-only rows of this same phone folded into it (removed). */
  readonly mergedDeviceIds: readonly DeviceId[];
  /** What signing out the helpers this replaced or removed took with them. */
  readonly removal: DeviceRemovalEffects | null;
}

/**
 * An Android screen helper becomes the screen of the phone it is, with `access` when that sets its
 * screen up: setup run again on a paired helper, which keeps the access the phone has, or a helper
 * first paired as its own phone joining the phone its app is.
 * The row it leaves, when nothing else drives it, is the same phone and folds into this one (its
 * screen approval, the agents' grants of it and its tab move); rows carrying its identity fold
 * too. Two rules keep the phone a helper is on: a new phone, for a helper that is a phone of its
 * own already, is that phone; and a helper that drives a phone beside another driver stays that
 * phone's screen unless the app proves it is another. With nothing to change it writes nothing
 * and asks no presence.
 */
export async function attachPhoneScreen(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: AttachPhoneScreenInput,
): Promise<PhoneScreenChange> {
  return commitPersonalMutation(database, async (transaction) => {
    const deploymentId = await requirePerson(transaction, input);
    const result = await administrationCommand(
      transaction,
      command(input, "phone.screen.attach", {
        runnerId: input.runnerId,
        target: input.target,
        access: input.access,
        ...(input.identityHash ? { identityHash: input.identityHash } : {}),
        ...(input.proof ? { proof: input.proof } : {}),
      }),
      async (): Promise<PhoneScreenChange> => {
        const helper = await transaction
          .selectFrom("runners")
          .select(["name", "deviceProfile", "revokedAt"])
          .where("id", "=", input.runnerId)
          .executeTakeFirst();
        if (
          !helper ||
          helper.revokedAt ||
          helper.deviceProfile !== "android-screen" ||
          (await machineOwnershipIn(transaction, input.runnerId))?.effectiveOwner !== input.userId
        )
          throw refused();
        const current = (
          await transaction
            .selectFrom("deviceDrivers")
            .select("deviceId")
            .where("runnerId", "=", input.runnerId)
            .where("role", "=", "screen")
            .where("detachedAt", "is", null)
            .executeTakeFirst()
        )?.deviceId;
        const currentAlone =
          current !== undefined &&
          !(await transaction
            .selectFrom("deviceDrivers")
            .select("runnerId")
            .where("deviceId", "=", current)
            .where("detachedAt", "is", null)
            .where("runnerId", "!=", input.runnerId)
            .executeTakeFirst());
        const resolved = await resolveAndroidScreenPhone(transaction, {
          ownerId: input.userId,
          target: input.target,
          identityHash: input.identityHash,
          proofDeviceId: input.proofDeviceId,
          ...(current && !currentAlone ? { screenOf: current } : {}),
        });
        const phoneId = resolved ?? (currentAlone ? current : null);
        // With no phone resolved, no row carries the identity: one would have been resolved.
        const carrying =
          input.identityHash && phoneId
            ? await transaction
                .selectFrom("devices")
                .select("id")
                .where("ownerUserId", "=", input.userId)
                .where("removedAt", "is", null)
                .where("kind", "=", "phone")
                .where("platform", "=", "android")
                .where("screenIdentityHash", "=", input.identityHash)
                .where("id", "!=", phoneId)
                .execute()
            : [];
        const fold = [
          ...new Set([
            ...(currentAlone && current !== phoneId ? [current] : []),
            ...carrying.map(({ id }) => id),
          ]),
        ].sort();
        if (phoneId) {
          await lockScreenGrantHoldersInTransaction(transaction, input.userId, fold);
          await moveScreenTabsInTransaction(transaction, {
            from: fold,
            into: phoneId,
            ownerId: input.userId,
          });
        }
        return attachAndroidScreenInTransaction(transaction, links, {
          runnerId: input.runnerId,
          ownerId: input.userId,
          deploymentId,
          phoneId,
          name: helper.name,
          identityHash: input.identityHash ?? null,
          current,
          fold,
          access: input.access,
          widens: input.widens,
          actor: input,
        });
      },
    );
    await requestSettlementActor(transaction, input.userId, input.sessionId ?? undefined);
    return result;
  });
}

/**
 * "Turn off screen control" on a phone whose app stays: what drives its screen lets go of it and
 * the screen's approval is removed. On an Android phone its helper is signed out; on an iPhone each
 * Mac's slot is detached, as `iphone.screen.detach` detaches one. The phone, its app, its apps
 * switch and the agents' grants of the phone stay. A phone that is only its screen is removed
 * instead.
 */
export async function detachPhoneScreen(
  database: Kysely<DatabaseSchema>,
  links: ChannelLinks,
  input: IphoneScreenActor & { readonly deviceId: DeviceId },
): Promise<PhoneScreenChange> {
  return commitPersonalMutation(database, async (transaction) => {
    const deploymentId = await requirePerson(transaction, input);
    const result = await administrationCommand(
      transaction,
      command(input, "phone.screen.detach", { deviceId: input.deviceId }),
      async (): Promise<PhoneScreenChange> => {
        const slots = await lockPhoneScreensInTransaction(transaction, [input.deviceId], []);
        const phone = await requireScreenPhone(
          transaction,
          input.deviceId,
          input.userId,
          deploymentId,
          { selfSlot: "any", platform: "any" },
        );
        if (!slots.some((slot) => slot.role === "self" && slot.detachedAt === null))
          throw new OpensteerError({
            code: "conflict",
            message: "This phone is only its screen. Remove the phone instead.",
          });
        const platform = phone.platform === "ios" ? "ios" : "android";
        let removal: DeviceRemovalEffects | null = null;
        for (const slot of slots.filter(
          (slot) => slot.role === "screen" && slot.detachedAt === null,
        )) {
          if (deviceDriverRouting("screen", platform) === "direct") {
            const revoked = await revokeScreenHelperInTransaction(
              transaction,
              links,
              slot.runnerId,
              input.userId,
              { allowDeployment: true, allowOtherOwners: true },
            );
            removal = removal ? mergeRemovalEffects(removal, revoked) : revoked;
            await audit(transaction, input, "device.screen.detached", input.deviceId, null);
          } else {
            const { generation } = await detachScreenSlotInTransaction(transaction, slots, slot);
            await audit(transaction, input, "device.screen.detached", input.deviceId, generation);
          }
        }
        const screen = await revokeComputerConnectionsInTransaction(transaction, {
          deviceId: input.deviceId,
          definitionId: screenDefinitionId(platform),
        });
        if (screen.connectionIds.length)
          removal = mergeRemovalEffects(removal ?? noRemoval, {
            ...noRemoval,
            cancelledRequestIds: screen.cancelledRequestIds,
            revokedComputerConnectionIds: screen.connectionIds,
          });
        return { deviceId: input.deviceId, mergedDeviceIds: [], removal };
      },
    );
    await requestSettlementActor(transaction, input.userId, input.sessionId ?? undefined);
    return result;
  });
}
const noRemoval: DeviceRemovalEffects = {
  removedDeviceIds: [],
  keptDeviceIds: [],
  detachedDeviceBindings: [],
  revokedRunnerIds: [],
  endedSessionIds: [],
  deletedBrowserProfiles: [],
  cancelledRequestIds: [],
  closedBrowserSessions: [],
  revokedBrowserSources: [],
  revokedComputerConnectionIds: [],
};
