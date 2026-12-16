import { compileComputerConnection } from "./device-access-compiler.js";
import { lockComputerApprovalRequestThreads } from "./computer-app-setup.js";
import { isPhoneDisplayDefinitionId, type DeviceId } from "@opensteer/core";
import { deviceOwnershipIn } from "./machine-ownership.js";
import { computerConnectionDeviceId } from "./integration-connections.js";
import { readRequestSettlementActor, requestSettlementActor } from "./request-settlement.js";

import { assertPersonalOwner } from "./private-resource-owner.js";
import { jsonValue } from "./store-primitives.js";
import {
  joinDesktopAppIdentity,
  parseStoredDesktopAppIdentity,
  type CanonicalDesktopAppIdentity,
  type DesktopAppIdentity,
  IntegrationConnectionRequirementSchema,
  IntegrationDefinitionSummarySchema,
  IntegrationServerSchema,
  type IntegrationToolMaterial,
  type IntegrationConnectionId,
  type DeviceIntegrationConnectionSummary as IntegrationConnectionSummary,
  type IntegrationAccess,
  type IntegrationGrant,
  type IntegrationDefinitionSummary,
  type IntegrationInstallationId,
  type IntegrationServerId,
  computerAppIdentitiesEqual,
} from "@opensteer/integration-core";
import { integrationAccessCovers } from "@opensteer/integration-core/access";
import { computerAppServesPlatform } from "@opensteer/integration-core/computer-app";
import { computerAppApprovalChangedReason } from "@opensteer/integration-core/computer-app-setup";
import { OpensteerError, createId, type RequestId, type UserId } from "@opensteer/core";
import { outsideName } from "@opensteer/shared/outsideName";
import { type Kysely, type Selectable, type Transaction, sql } from "kysely";
import type { DatabaseSchema, IntegrationConnectionTable } from "./schema.js";
import {
  fulfillPendingIntegrationAccessRequestsInTransaction,
  pendingIntegrationAccessRequests,
} from "./integration-request-fulfillment.js";
import { getDeviceSelfRunnerId } from "./device-inventory-store.js";
import { integrationConnectionFromRow } from "./integration-connections.js";
import {
  computerAppScopeOf,
  computerAppSetupRequestFromRow,
  type ComputerAppScope,
} from "./computer-app-setup.js";
import {
  lockComputerApprovalScopeInTransaction,
  settleComputerAppApprovalInTransaction,
} from "./computer-app-approvals.js";

export interface SetComputerConnectionInput {
  readonly settlementSessionId?: string | undefined;
  readonly setupRequestId?: string;
  readonly definitionDigest: string;
  readonly access: IntegrationAccess;
  readonly actorUserId: UserId;
  readonly app: DesktopAppIdentity | null;
  readonly createIfMissing: boolean;
  readonly definitionId: string;
  readonly requestId: string;
  readonly deviceId: DeviceId;
  readonly tools: (connectionId: IntegrationConnectionId) => readonly IntegrationToolMaterial[];
  /**
   * Called under the app's approval row lock when the change lets agents do more
   * (`deviceApprovalWidened`, or another app identity on the same approval): the person's door
   * asks them present there. Lowering access never calls it.
   */
  readonly widens?: (tx: Kysely<DatabaseSchema>) => Promise<void>;
}

export interface SetComputerConnectionResult {
  readonly pluginNarrowed?: boolean;
  readonly connection: IntegrationConnectionSummary;
  readonly created: boolean;
  readonly grants: readonly IntegrationGrant[];
  readonly fulfilledRequestIds: readonly RequestId[];
  /**
   * A wider approval this change left waiting under a new id, which the Mac
   * has to be asked about again.
   */
  readonly reissuedSetupRequestId: string | null;

  /**
   * The live session this change ended, if any: the one holding this app on a
   * Mac, or the one holding a phone's display. Null for a change that left
   * every session's authority as it was.
   */
  readonly sessionReset:
    | { readonly appKey: string; readonly kind: "app"; readonly deviceId: DeviceId }
    | { readonly definitionId: string; readonly kind: "display"; readonly deviceId: DeviceId }
    | null;
}

/** A valid owner tried to create an app connection the computer is not offering live. */
export class ComputerAppNotOfferedError extends Error {
  readonly runnerName: string;

  constructor(runnerName: string) {
    super("Computer app is not offered by this Runner");
    this.name = "ComputerAppNotOfferedError";
    this.runnerName = runnerName;
  }
}

export type AutomaticComputerAppApprovalInput = Omit<
  SetComputerConnectionInput,
  "setupRequestId" | "createIfMissing"
> & {};

export interface LockedComputer {
  readonly id: DeviceId;
  readonly name: string;
}

/** The computer's fence, taken after deployment events, and the owner check under it. */
export async function lockComputerOwnerInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly actorUserId: UserId;
    readonly deviceId: DeviceId;
  },
): Promise<LockedComputer> {
  const runner = await lockComputerApprovalScopeInTransaction(transaction, {
    deviceId: input.deviceId,
  });
  if (runner.removedAt !== null) {
    throw new OpensteerError({ code: "not_found", message: "Computer not found" });
  }
  const ownership = await deviceOwnershipIn(transaction, runner.id);
  if (ownership?.effectiveOwner !== input.actorUserId) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Only the person who added this computer can turn its apps on.",
    });
  }
  return runner;
}

/** Where a computer app's connection lives, and the row it has now, locked. */
export interface ComputerConnectionTarget {
  readonly current: Selectable<IntegrationConnectionTable> | undefined;
  readonly definition: IntegrationDefinitionSummary;
  readonly installed: {
    readonly installationId: IntegrationInstallationId;
    readonly serverId: IntegrationServerId;
    readonly toolGeneration: number;
  };
  readonly scope: ComputerAppScope;
}

export async function computerConnectionTargetInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly app: DesktopAppIdentity | null;
    readonly definitionId: string;
    readonly deviceId: DeviceId;
  },
): Promise<ComputerConnectionTarget> {
  const installedRows = await transaction
    .selectFrom("integrationInstallations")
    .innerJoin(
      "integrationServers",
      "integrationServers.installationId",
      "integrationInstallations.id",
    )
    .select([
      "integrationInstallations.id as installationId",
      "integrationInstallations.manifest",
      "integrationInstallations.title",
      "integrationServers.connectionRequirement",
      "integrationServers.id as serverId",
      "integrationServers.toolGeneration",
      "integrationServers.transport",
    ])
    .where("integrationInstallations.status", "=", "active")
    .where("integrationServers.status", "=", "active")
    .where(
      sql<boolean>`integration_installations.manifest -> 'definition' ->> 'id' = ${input.definitionId}`,
    )
    .orderBy("integrationServers.id", "asc")
    .forNoKeyUpdate("integrationServers")
    .execute();
  const installed = installedRows.find((row) => {
    const transport = IntegrationServerSchema.shape.transport.safeParse(row.transport);
    const requirement = IntegrationConnectionRequirementSchema.safeParse(row.connectionRequirement);
    return (
      transport.success &&
      transport.data.type === "computer" &&
      transport.data.definitionId === input.definitionId &&
      requirement.success &&
      requirement.data.kind === "computer" &&
      requirement.data.definitionId === input.definitionId
    );
  });
  if (!installed) {
    const known = await transaction
      .selectFrom("integrationInstallations")
      .select("title")
      .where(
        sql<boolean>`integration_installations.manifest -> 'definition' ->> 'id' = ${input.definitionId}`,
      )
      .orderBy("createdAt", "asc")
      .executeTakeFirst();
    throw new OpensteerError({
      code: "not_found",
      message: `${known?.title ?? input.definitionId} is not installed`,
    });
  }
  const parsed = IntegrationDefinitionSummarySchema.safeParse(installed.manifest.definition);
  if (!parsed.success)
    throw new OpensteerError({
      cause: parsed.error,
      code: "bad_request",
      reason: "computer-app-installation-invalid",
      message:
        "The Host couldn't read this app's installation. Check for an Opensteer update on the Host.",
    });
  const definition = parsed.data;
  if (definition.adapter !== "computer") {
    throw new OpensteerError({ code: "not_found", message: `${definition.name} is not installed` });
  }
  assertComputerAppPresence({
    app: input.app,
    requiresApp: definition.computerApp?.kind === "gui",
  });
  const device = await transaction
    .selectFrom("devices")
    .select("platform")
    .where("id", "=", input.deviceId)
    .executeTakeFirstOrThrow();
  const selfRunnerId = await getDeviceSelfRunnerId(transaction, input.deviceId);
  const runner = selfRunnerId
    ? await transaction
        .selectFrom("runners")
        .select("moduleDescriptors")
        .where("id", "=", selfRunnerId)
        .executeTakeFirst()
    : undefined;
  const platform =
    runner?.moduleDescriptors.integrations?.platform ??
    (device.platform === "macos" ? "darwin" : device.platform);
  // The stored presentation lists the catalog's platforms; `macos-app` also serves Windows and
  // Linux computers through a digest-excluded addition, so an existing Mac installation (whose
  // digest, and so whose stored summary, never changes) admits them too.
  if (
    platform &&
    !computerAppServesPlatform(
      { id: definition.id, platforms: definition.computerApp?.platforms ?? [] },
      platform === "windows" ? "win32" : platform,
    )
  )
    throw new OpensteerError({
      code: "forbidden",
      message: "This app is not supported on this device.",
    });
  const scope = computerAppScopeOf(input);
  const current = await transaction
    .selectFrom("integrationConnections")
    .selectAll()
    .where("connectionKind", "=", "computer")
    .where("integrationDefinitionId", "=", input.definitionId)
    .where(computerConnectionDeviceId, "=", input.deviceId)
    .where("computerAppKey", scope.appKey === null ? "is" : "=", scope.appKey)
    .where("status", "!=", "revoked")
    .forNoKeyUpdate()
    .executeTakeFirst();
  return {
    current,
    definition,
    installed: {
      installationId: installed.installationId,
      serverId: installed.serverId,
      toolGeneration: installed.toolGeneration,
    },
    scope,
  };
}

async function pendingComputerConnectionRequestThreads(
  tx: Transaction<DatabaseSchema>,
  target: ComputerConnectionTarget,
  ownerId: UserId,
) {
  const rows = await tx
    .selectFrom("requests")
    .innerJoin("integrationRequestDetails", "integrationRequestDetails.requestId", "requests.id")
    .select("requests.originatingThreadId")
    .distinct()
    .where("requests.kind", "=", "integration.access")
    .where("requests.status", "=", "pending")
    .where("requests.requestedBy", "=", ownerId)
    .where("integrationRequestDetails.installationId", "=", target.installed.installationId)
    .where((eb) =>
      eb.or([
        eb("integrationRequestDetails.requestedConnectionId", "is", null),
        ...(target.current
          ? [eb("integrationRequestDetails.requestedConnectionId", "=", target.current.id)]
          : []),
      ]),
    )
    .execute();
  return rows.map(({ originatingThreadId }) => originatingThreadId);
}

export function storedComputerApp(
  row: Selectable<IntegrationConnectionTable> | undefined,
): CanonicalDesktopAppIdentity | null {
  if (row?.computerApp === null || row?.computerApp === undefined) return null;
  // The stored column is the legacy Mac identity or a tagged Windows or Linux one; anything
  // else is a row this build cannot read, which is refused rather than read as no app.
  const app = parseStoredDesktopAppIdentity(row.computerApp);
  if (app === null) throw new Error("A computer connection names an app this Host cannot read.");
  return app;
}

/**
 * Consumes one owner-approved request: the only way a Mac connection is created, widened
 * or unblocked. The approval is one row, so consuming it invalidates every
 * other answer for this app — and only for this app: consuming Notes leaves
 * Calendar's approval, and the Thread waiting on it, where it was.
 */
export async function consumeComputerAppApprovalInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: SetComputerConnectionInput & {
    readonly setupRequestId: string;
    readonly runner: LockedComputer;
    readonly target: ComputerConnectionTarget;
  },
): Promise<SetComputerConnectionResult> {
  const { current, scope } = input.target;
  if (current?.status !== "connected" && !input.createIfMissing)
    throw new ComputerAppNotOfferedError(input.runner.name);
  const widened = current?.computerAccess === "read" && input.access === "read-write";
  if (widened && !input.createIfMissing) throw new ComputerAppNotOfferedError(input.runner.name);
  const now = new Date();
  await lockComputerApprovalRequestThreads(
    transaction,
    [input.setupRequestId],
    await pendingComputerConnectionRequestThreads(transaction, input.target, input.actorUserId),
  );
  const pending = await transaction
    .selectFrom("computerAppSetupRequests")
    .selectAll()
    .where("id", "=", input.setupRequestId)
    .where("runnerId", "=", input.deviceId)
    .where("ownerUserId", "=", input.actorUserId)
    .where("definitionId", "=", input.definitionId)
    .where("kind", "=", "app")
    .where("access", "=", input.access)
    .where("definitionDigest", "=", input.definitionDigest)
    // One pending decision cannot authorize another app on the same computer.
    .where("appKey", scope.appKey === null ? "is" : "=", scope.appKey)
    .where("expiresAt", ">", now)
    // FOR UPDATE: Consuming the app approval deletes this setup request.
    .forUpdate()
    .executeTakeFirst();
  const candidate = pending ? computerAppSetupRequestFromRow(pending) : null;
  // The transcript splits a Windows or Linux app into `desktopApp`; the approval is compared,
  // written and reset with the one canonical app it names, on any OS.
  const approvedApp = candidate ? joinDesktopAppIdentity(candidate) : null;
  if (!candidate || !computerAppIdentitiesEqual(approvedApp, input.app)) {
    throw new OpensteerError({
      code: "forbidden",
      reason: computerAppApprovalChangedReason,
      message: "This approval changed or is no longer waiting.",
    });
  }
  const pendingRequest = candidate;
  const row = await compileComputerConnection(transaction, {
    access: input.access,
    app: approvedApp,
    now,
    ownerUserId: input.actorUserId,
    runner: input.runner,
    tools: input.tools,
    target: input.target,
  });
  const changed = await finishComputerConnectionChangeInTransaction(transaction, {
    ...input,
    actorSessionId: input.settlementSessionId,
    recordProvenance: true,
    connectionAccess: input.access,
    consumedSetupRequestId: pendingRequest.id,
    created: current === undefined,
    now,
    reissueWaiting: false,
    row,
    widened: widened || current?.status !== "connected",
  });
  return {
    ...changed,
    sessionReset: sessionResetFor(current, approvedApp, input.access, input.target),
  };
}

/**
 * The owner setting a phone's access, or keeping or lowering a Mac app's access.
 * A lower access leaves a wider waiting approval under a new id, so an answer
 * to the request before the reduction cannot widen the app back behind the owner's back.
 */
export async function reviseComputerConnectionInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: SetComputerConnectionInput & {
    readonly runner: LockedComputer;
    readonly target: ComputerConnectionTarget;
  },
): Promise<SetComputerConnectionResult> {
  const { current } = input.target;
  if (current?.status !== "connected" && !input.createIfMissing)
    throw new ComputerAppNotOfferedError(input.runner.name);
  const widened = current?.computerAccess === "read" && input.access === "read-write";
  if (widened && !input.createIfMissing) throw new ComputerAppNotOfferedError(input.runner.name);
  if (
    !isPhoneDisplayDefinitionId(input.definitionId) &&
    (!current || widened || current.status !== "connected")
  ) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Approve this access in Opensteer on the computer that provides the app.",
    });
  }
  const now = new Date();
  const app = storedComputerApp(current);
  const row = await compileComputerConnection(transaction, {
    access: input.access,
    app,
    now,
    ownerUserId: input.actorUserId,
    runner: input.runner,
    tools: input.tools,
    target: input.target,
  });
  const changed = await finishComputerConnectionChangeInTransaction(transaction, {
    ...input,
    connectionAccess: input.access,
    consumedSetupRequestId: null,
    actorSessionId: input.settlementSessionId,
    recordProvenance: !(current?.computerAccess === "read-write" && input.access === "read"),
    created: current === undefined,
    now,
    reissueWaiting: current?.computerAccess === "read-write" && input.access === "read",
    row,
    widened: widened || current?.status !== "connected",
  });
  return { ...changed, sessionReset: sessionResetFor(current, app, input.access, input.target) };
}

/**
 * Approves an app under the owner's automatic policy: a new connection with
 * the asked access, or a grant on an existing one that already covers the
 * ask. It never widens or re-identifies an existing connection; that is
 * always a prompt on the Mac.
 *
 * The caller holds the Mac's row and has read the policy under that lock, so
 * the decision and this write are one.
 */
export async function approveComputerAppAutomaticallyInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: AutomaticComputerAppApprovalInput & { readonly runner: LockedComputer },
): Promise<SetComputerConnectionResult> {
  const target = await computerConnectionTargetInTransaction(transaction, input);
  const { current } = target;
  const app = input.app;
  if (app === null || target.definition.computerApp?.kind !== "gui") {
    throw new OpensteerError({
      code: "forbidden",
      message: "Automatic app approval is not enabled on this Mac.",
    });
  }
  if (current && current.status !== "connected") {
    throw new OpensteerError({
      code: "forbidden",
      message: `${app.displayName} is blocked on ${input.runner.name}. The owner can unblock it from any Opensteer app.`,
    });
  }
  const connectionAccess = current?.computerAccess ?? input.access;
  if (
    current &&
    (!computerAppIdentitiesEqual(current.computerApp, app) ||
      !integrationAccessCovers(connectionAccess, input.access))
  ) {
    throw new OpensteerError({
      code: "forbidden",
      message: "Approve this access in Opensteer on the computer that provides the app.",
    });
  }
  await assertPersonalOwner(transaction, input.actorUserId);
  const now = new Date();
  const row = await compileComputerConnection(transaction, {
    access: connectionAccess,
    app,
    now,
    ownerUserId: input.actorUserId,
    preservePolicyRevision: true,
    tools: current ? null : input.tools,
    runner: input.runner,
    target,
  });
  const changed = await finishComputerConnectionChangeInTransaction(transaction, {
    ...input,
    actorSessionId: undefined,
    recordProvenance: false,
    alsoGrant: { access: input.access },
    connectionAccess,
    consumedSetupRequestId: null,
    created: current === undefined,
    now,
    reissueWaiting: false,
    row,
    target,
    widened: false,
  });
  return { ...changed, sessionReset: null };
}

/** Settle the requests this approval covers and record who changed it. */
export async function finishComputerConnectionChangeInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly actorSessionId: string | undefined;
    readonly recordProvenance: boolean;
    readonly access: IntegrationAccess;
    readonly actorUserId: UserId;
    readonly alsoGrant?: { readonly access: IntegrationAccess };
    readonly connectionAccess: IntegrationAccess;
    readonly consumedSetupRequestId: string | null;
    readonly created: boolean;
    readonly definitionDigest: string;
    readonly definitionId: string;
    readonly now: Date;
    readonly reissueWaiting: boolean;
    readonly requestId: string;
    readonly row: Selectable<IntegrationConnectionTable>;
    readonly target: ComputerConnectionTarget;
    readonly widened: boolean;
  },
): Promise<Omit<SetComputerConnectionResult, "sessionReset">> {
  const actor = await readRequestSettlementActor(
    transaction,
    input.actorUserId,
    input.actorSessionId,
  );
  const settlementActor = input.recordProvenance ? actor : null;
  const { installed, scope } = input.target;
  const connectionId = input.row.id;
  const app = storedComputerApp(input.row);
  const pendingRequests =
    input.row.status === "connected" && (input.created || input.widened)
      ? await pendingIntegrationAccessRequests(transaction, {
          access: input.connectionAccess,
          connectionId,
          installationId: installed.installationId,
          ownerUserId: input.actorUserId,
          serverId: installed.serverId,
        }).execute()
      : [];
  // Both Request kinds settle after the widest personal grant is written.
  const pendingAccess = pendingRequests.some(
    ({ requestedAccess }) => requestedAccess === "read-write",
  )
    ? "read-write"
    : pendingRequests.length > 0
      ? "read"
      : null;
  const grantAccess =
    input.alsoGrant?.access === "read-write" || pendingAccess === "read-write"
      ? "read-write"
      : (input.alsoGrant?.access ?? pendingAccess);
  const requestThreads = pendingRequests.map(({ originatingThreadId }) => originatingThreadId);
  await lockComputerApprovalRequestThreads(
    transaction,
    transaction
      .selectFrom("computerAppSetupRequests")
      .select("id")
      .where("kind", "=", scope.kind)
      .where("runnerId", "=", scope.deviceId)
      .where("definitionId", "=", scope.definitionId)
      .where("appKey", scope.appKey === null ? "is" : "=", scope.appKey),
    requestThreads,
  );
  const settlement =
    input.row.status !== "connected"
      ? { grants: [], requestIds: [], reissuedSetupRequestId: null }
      : await settleComputerAppApprovalInTransaction(transaction, {
          settlementActor,
          additionalRequestIds: pendingRequests.map(({ id }) => id),
          ...(grantAccess ? { alsoGrant: { access: grantAccess } } : {}),
          connection: {
            access: input.connectionAccess,
            alias: app ? outsideName(app.displayName, 80) || "App" : input.row.displayName,
            app,
            definitionDigest: input.definitionDigest,
            connectionId,
            installationId: installed.installationId,
            ownerUserId: input.actorUserId,
          },
          consumedSetupRequestId: input.consumedSetupRequestId,
          reissueWaiting: input.reissueWaiting,
          scope,
        });
  if (input.row.status === "connected" && (input.created || input.widened)) {
    await fulfillPendingIntegrationAccessRequestsInTransaction(transaction, {
      settlementActor,
      access: input.connectionAccess,
      connectionId,
      displayName: input.row.displayName,
      installationId: installed.installationId,
      ownerUserId: input.actorUserId,
      serverId: installed.serverId,
    });
  }
  await transaction
    .insertInto("securityAudit")
    .values({
      action: input.created
        ? "integration.computer-connection.created"
        : "integration.computer-connection.updated",
      actorSessionId: null,
      actorUserId: input.actorUserId,
      id: createId("securityAudit"),
      metadata: jsonValue({
        access: input.access,
        ...(scope.appKey === null ? {} : { appKey: scope.appKey }),
        definitionId: input.definitionId,
      }),
      requestId: input.requestId,
      targetId: connectionId,
      targetType: "integration-connection",
    })
    .executeTakeFirstOrThrow();
  await requestSettlementActor(transaction, input.actorUserId, input.actorSessionId);
  return {
    ...(input.target.current?.status === "connected" &&
    input.target.current.computerAccess === "read-write" &&
    input.row.computerAccess === "read" &&
    !input.target.definition.computerApp?.kind
      ? { pluginNarrowed: true }
      : {}),
    connection: integrationConnectionFromRow(input.row),
    created: input.created,
    fulfilledRequestIds: settlement.requestIds,
    grants: settlement.grants,
    reissuedSetupRequestId: settlement.reissuedSetupRequestId,
  };
}

/**
 * A session keeps the access and identity it opened with, so a lower access —
 * or, for an app, a different app on the same key — ends it. A phone's
 * session holds its whole display, which a lower access ends the same way.
 * Every other computer app has no session at all.
 */
export function sessionResetFor(
  current: Selectable<IntegrationConnectionTable> | undefined,
  app: DesktopAppIdentity | null,
  access: IntegrationAccess,
  target: ComputerConnectionTarget,
): SetComputerConnectionResult["sessionReset"] {
  const { scope } = target;
  if (!current) return null;
  const lowered = current.computerAccess === "read-write" && access === "read";
  if (scope.appKey === null) {
    return lowered && target.definition.computerApp?.kind === "display"
      ? { definitionId: scope.definitionId, kind: "display", deviceId: scope.deviceId }
      : null;
  }
  return lowered || !computerAppIdentitiesEqual(storedComputerApp(current), app)
    ? { appKey: scope.appKey, kind: "app", deviceId: scope.deviceId }
    : null;
}

/**
 * A `gui` definition's connection is one app; every other computer app's
 * connection is the definition on the Runner. Getting this wrong either way
 * would put a row in the wrong slot of the live unique index, so it is an
 * error rather than a default.
 */
export function assertComputerAppPresence(input: {
  readonly app: DesktopAppIdentity | null;
  readonly requiresApp: boolean;
}): void {
  if (input.requiresApp === (input.app !== null)) return;
  throw new OpensteerError({
    code: "bad_request",
    message: input.requiresApp
      ? "This computer app names one app on the computer, and none was given."
      : "This computer app is the whole app, not one app on the computer.",
  });
}
