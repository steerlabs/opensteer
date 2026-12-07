import { createHash } from "node:crypto";
import { lockRequestThreads } from "./request-persistence.js";
import { outsideName } from "@opensteer/shared/outsideName";
import { cleanPluginDeviceName, packagePluginId, packagePlugins } from "./plugin-store.js";
import { findPersonalSettings } from "./personal-settings-store.js";
import { liveConnection } from "./connection-liveness.js";
import { computerConnectionDeviceId } from "./integration-connections.js";
import {
  getDeviceSelfRunnerId,
  requireSelfDeviceId,
  requireDeviceSelfRunnerId,
} from "./device-inventory-store.js";
import {
  DeviceIdSchema,
  agentGrantAccess,
  intersectResourceAccess,
  type DeviceId,
} from "@opensteer/core";
import { commitPersonalMutation } from "./personal-mutation.js";
import { integrationAccountLabel } from "@opensteer/integration-core";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import {
  placedRunnerPlugins,
  replaceRunnerSecrets,
  type LocalMcpSecretsUpdate,
} from "./local-mcp-server-store.js";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  connectionStandsAsAdmitted,
  grantedDeviceApprovals,
  type GrantedDeviceApproval,
  resolveResourceAccess,
  type AgentConnectionAuthority,
  type ResourceAccessInput,
} from "./resource-access.js";
import {
  integrationConnectionGrantAccess,
  integrationConnectionGrantTargets,
  runnerTransportGrantAccess,
} from "./agent-grant-targets.js";
import { requestSettlementActor } from "./request-settlement.js";

import { assertPersonalOwner } from "./private-resource-owner.js";
import { revokeChannelConnectionsInTransaction } from "./channel-deliveries.js";
import { jsonValue } from "./store-primitives.js";
import { canonicalJson } from "@opensteer/shared/canonicalJson";
import {
  type ComputerAppIdentity,
  IntegrationConnectionRequirementSchema,
  IntegrationDefinitionIdSchema,
  IntegrationDefinitionSummarySchema,
  IntegrationInstallationSchema,
  IntegrationServerSchema,
  IntegrationToolSchema,
  IntegrationToolMaterialSchema,
  type IntegrationToolMaterial,
  type IntegrationToolCatalog,
  resolveIntegrationReadiness,
  isIntegrationConnectionEligible,
  type IntegrationConnectionAuthority,
  type IntegrationConnectionId,
  type IntegrationAccess,
  type IntegrationGrant,
  IntegrationGrantIdSchema,
  type IntegrationGrantId,
  type IntegrationInstallation,
  type IntegrationInstallationId,
  type IntegrationServer,
  type IntegrationServerId,
  type IntegrationTool,
  type IntegrationToolId,
  type IntegrationReadiness,
} from "@opensteer/integration-core";
import { integrationAccessCovers } from "@opensteer/integration-core/access";
import { integrationToolEffect } from "@opensteer/integration-core/effect";
import {
  materializeToolCatalog,
  storedToolSchemaDigest,
} from "@opensteer/integration-core/tool-schemas";
import {
  effectiveIntegrationAccess,
  resolveEffectiveGrants,
  type EffectiveIntegrationGrant,
} from "@opensteer/integration-core/effective-grants";
import {
  OpensteerError,
  createId,
  type RequestId,
  type ThreadId,
  type UserId,
  type RunnerId,
  type AgentGrant,
} from "@opensteer/core";
import { type Kysely, type Selectable, type Transaction, sql } from "kysely";
import type {
  DatabaseSchema,
  IntegrationConnectionTable,
  IntegrationInstallationTable,
  IntegrationServerTable,
  IntegrationToolTable,
} from "./schema.js";
import { cancelPending, preparePendingCancellation } from "./request-cancellation.js";
import { IntegrationAuthorityCache } from "./integration-authority-cache.js";
import { deleteComputerAppSetupRequestsInTransaction } from "./computer-app-setup.js";
import { declineComputerAppAccessRequestsInTransaction } from "./computer-app-approvals.js";
import {
  integrationGrantFromRow,
  writeIntegrationGrantInTransaction,
  type CreateIntegrationGrantInput,
} from "./integration-grant-write.js";

const integrationToolListingColumns = [
  "integrationTools.annotations",
  "integrationTools.connectionId",
  "integrationTools.description",
  "integrationTools.id",
  "integrationTools.name",
  "integrationTools.schemaDigest",
  "integrationTools.serverId",
  "integrationTools.status",
  "integrationTools.title",
] as const;

type IntegrationToolListingRow = Pick<
  Selectable<IntegrationToolTable>,
  | "annotations"
  | "connectionId"
  | "description"
  | "id"
  | "name"
  | "schemaDigest"
  | "serverId"
  | "status"
  | "title"
>;

export interface IntegrationToolSchemas {
  readonly definitions: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly outputSchema: Readonly<Record<string, unknown>> | null;
  readonly schemaDigest: string;
  readonly status: "active" | "disabled";
}

/**
 * Integration authority names an execution, a live approved connection or the person.
 */
export type IntegrationRequester = {
  readonly ownerUserId: UserId;
  /**
   * What the one rule lends this requester's connection lineage now, read once for the call by
   * its caller (`grantedDeviceApprovals`, with the grant it read it for). Absent: read here.
   */
  readonly lent?: IntegrationRequesterLent;
} & (
  | { readonly threadId: ThreadId; readonly connectionId?: never; readonly agentBindingId?: never }
  /** The exact execution: a Run, trigger or Watch binding, never another Run on its task. */
  | { readonly agentBindingId: string; readonly threadId?: never; readonly connectionId?: never }
  | {
      readonly connectionId: string;
      readonly threadId?: undefined;
      readonly agentBindingId?: never;
    }
  | {
      readonly kind: "person";
      readonly threadId?: never;
      readonly connectionId?: never;
      readonly agentBindingId?: never;
    }
);

/** What a connection's lineage is lent of the person's device approvals, with its grant. */
export interface IntegrationRequesterLent {
  readonly grant: AgentGrant;
  readonly approvals: readonly GrantedDeviceApproval[];
}

/** The requester as the resolver names it; `connectionId` here is the external agent's. */
function requesterSubject(input: IntegrationRequester): ResourceAccessInput {
  const { ownerUserId } = input;
  if (input.agentBindingId !== undefined)
    return { ownerUserId, agentBindingId: input.agentBindingId };
  if (input.connectionId !== undefined)
    return { ownerUserId, agentConnectionId: input.connectionId };
  if (input.threadId !== undefined) return { ownerUserId, threadId: input.threadId };
  if ("kind" in input && input.kind === "person") return { ownerUserId, kind: "person" };
  throw new OpensteerError({ code: "forbidden", message: "Task authority is no longer available" });
}

type IntegrationReadinessTarget = {
  readonly access: IntegrationAccess;
  readonly connectionId: IntegrationConnectionId | null;
};

/** Scope readiness to the account and access a resolved Request actually granted. */
export type IntegrationDiscoveryRequester = IntegrationRequester & {
  readonly target?: IntegrationReadinessTarget;
  readonly includeTargetReadiness?: true;
  readonly provider?:
    { readonly serverId: IntegrationServerId } | { readonly connectionId: IntegrationConnectionId };
};

/** Installations one read of every installation takes at a time. */
const discoveryInventoryPage = 1_000;

export interface DiscoveredIntegrationServer {
  readonly connectionRequirement: IntegrationServer["connectionRequirement"];
  readonly id: IntegrationServerId;
  readonly name: string;
  readonly status: "active" | "disabled" | "needs-attention";
  readonly statusDetail: string | null;
  /**
   * Its tools, or null when they are not known yet: a server waiting for its launch's approval.
   * An existing server keeps the tools its last approved launch listed, still not callable, so a
   * path an agent holds says why it waits rather than that it is gone.
   */
  readonly catalog: IntegrationToolCatalog | null;
  readonly transport: IntegrationServer["transport"];
}

export interface CallableIntegrationTool {
  readonly grant: EffectiveIntegrationGrant;
  readonly installation: IntegrationInstallation;
  readonly server: IntegrationServer;
  readonly tool: IntegrationTool;
}

interface StoredIntegrationConnectionAuthority extends IntegrationConnectionAuthority {
  readonly accountIdentifier: string | null;
  readonly computerAccess: IntegrationAccess | null;
  readonly displayName: string;
  readonly id: IntegrationConnectionId;
  readonly ownerUserId: UserId;
}

export abstract class IntegrationPlatformStoreBase {
  protected readonly database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.database = database;
  }

  async getDeviceSelfRunnerId(deviceId: DeviceId) {
    return getDeviceSelfRunnerId(this.database, deviceId);
  }
  async requireSelfDeviceId(runnerId: RunnerId) {
    return requireSelfDeviceId(this.database, runnerId);
  }
  async requireDeviceSelfRunnerId(deviceId: DeviceId) {
    return requireDeviceSelfRunnerId(this.database, deviceId);
  }
  async assertOwner(ownerId: UserId): Promise<void> {
    await assertPersonalOwner(this.database, ownerId);
  }

  protected async authoritySnapshot(ownerUserId: UserId): Promise<{
    readonly connections: readonly StoredIntegrationConnectionAuthority[];
  }> {
    const connectionRows = await this.database
      .selectFrom("integrationConnections")
      .select([
        "accountIdentifier",
        "connectionKind",
        "computerAccess",
        "displayName",
        "id",
        "integrationDefinitionId",
        "integrationServerId",
        "ownerUserId",
        "status",
      ])
      .where("ownerUserId", "=", ownerUserId)
      .where("status", "!=", "revoked")
      .orderBy("displayName", "asc")
      .orderBy("id", "asc")
      .execute();
    return {
      connections: connectionRows.map((connection) => ({
        connectionKind: connection.connectionKind,
        computerAccess: connection.computerAccess,
        definitionId: connection.integrationDefinitionId,
        accountIdentifier: connection.accountIdentifier,
        displayName: connection.displayName,
        id: connection.id,
        integrationServerId: connection.integrationServerId,
        ownerUserId: connection.ownerUserId,
        status: connection.status,
      })),
    };
  }

  protected async activeGrants(input: {
    readonly ownerUserId: UserId;
  }): Promise<readonly IntegrationGrant[]> {
    const rows = await this.database
      .selectFrom("integrationGrants")
      .selectAll()
      .where("ownerUserId", "=", input.ownerUserId)
      .where("revokedAt", "is", null)
      .orderBy("installationId", "asc")
      .orderBy("isDefault", "desc")
      .orderBy("alias", "asc")
      .execute();
    return rows.map(integrationGrantFromRow);
  }

  async connectionDiscoveryScope(userId: UserId, connectionId: string) {
    const connection = await this.database
      .selectFrom("agentConnections")
      .select("id")
      .where("id", "=", connectionId)
      .where("userId", "=", userId)
      .where(liveConnection())
      .executeTakeFirst();
    if (!connection)
      throw new OpensteerError({ code: "forbidden", message: "Connection is unavailable" });
    await assertPersonalOwner(this.database, userId);
    return { connectionId, requestedBy: userId };
  }

  protected async installationInventory(): Promise<readonly IntegrationInstallation[]> {
    const rows = await this.database
      .selectFrom("integrationInstallations")
      .selectAll()
      .orderBy("title", "asc")
      .limit(1_000)
      .execute();
    return rows.map(installationFromRow);
  }
}

export interface InstallIntegrationInput {
  readonly administration?: AdministrationCommandIdentity | undefined;
  readonly startRunnerServers?: true;
  readonly runnerStart?: {
    readonly attemptId: () => string | null;
    readonly record: (
      transaction: Transaction<DatabaseSchema>,
      serverId: IntegrationServerId,
      generation: number,
    ) => Promise<unknown>;
  };
  /**
   * For each server an install keeps on a computer: the secrets it keeps for
   * the new launch. Approval never carries: it names one launch, by digest.
   */
  readonly retainedServer?: (
    existing: {
      id: IntegrationServerId;
      status: string;
      approvedLaunchDigest: string | null;
      transport: IntegrationServer["transport"];
    },
    discovered: DiscoveredIntegrationServer,
  ) => { secrets: LocalMcpSecretsUpdate } | null;
  readonly beforeInstall?: (transaction: Transaction<DatabaseSchema>) => Promise<void>;
  readonly settlementSessionId?: string | undefined;
  readonly actorUserId: UserId | null;
  readonly installation: Omit<IntegrationInstallation, "createdAt" | "revision" | "updatedAt">;
  readonly requestId: string;
  readonly servers: readonly DiscoveredIntegrationServer[];
  /** Rebuilds every live computer connection atomically with rematerialization. */
  readonly computerConnectionTools?: (
    connectionId: IntegrationConnectionId,
    access: IntegrationAccess,
  ) => readonly IntegrationToolMaterial[];
}

export interface InstallIntegrationMutation {
  readonly installation: IntegrationInstallation;
  readonly retiredSessions: readonly RetiredRunnerSession[];
}

interface RetiredRunnerSession {
  readonly id: IntegrationServerId;
  readonly runnerId: RunnerId;
  readonly toolGeneration: number;
}

function retiredRunnerSessions(
  servers: readonly {
    id: IntegrationServerId;
    transport: unknown;
    toolGeneration: number;
  }[],
): RetiredRunnerSession[] {
  return servers.flatMap((server) => {
    const runnerId = runnerOf(server.transport);
    return runnerId
      ? [
          {
            id: server.id,
            runnerId: runnerId as RunnerId,
            toolGeneration: server.toolGeneration,
          },
        ]
      : [];
  });
}

export interface UninstallIntegrationInput {
  readonly administration?: AdministrationCommandIdentity | undefined;
  readonly actorUserId: UserId;
  readonly installationId: IntegrationInstallationId;
  readonly requestId: string;
}

export interface UninstallIntegrationMutation {
  readonly cancelledRequestIds: readonly RequestId[];
  readonly installation: IntegrationInstallation;
  readonly removedConnectionIds: readonly IntegrationConnectionId[];
  readonly removedApps: readonly RemovedComputerApp[];
  readonly removedServerIds: readonly IntegrationServerId[];
  readonly retiredSessions: readonly RetiredRunnerSession[];
}

export type RevokeComputerConnectionSelector =
  | { readonly connectionId: IntegrationConnectionId; readonly ownerUserId: UserId }
  | { readonly installationId: IntegrationInstallationId }
  | { readonly deviceId: DeviceId }
  | { readonly runnerId: RunnerId };

/** What a removal took back, so a caller can end the sessions that were using it. */
export interface RemovedComputerApp {
  readonly app: ComputerAppIdentity | null;
  readonly appKey: string | null;
  readonly connectionId: IntegrationConnectionId;
  readonly definitionId: string | null;
  readonly deviceId: DeviceId;
}

export interface RevokeComputerConnectionsMutation {
  readonly cancelledRequestIds: readonly RequestId[];
  readonly connectionIds: readonly IntegrationConnectionId[];
  /** The apps whose approval this removal took back, `(deviceId, appKey)` and all. */
  readonly removedApps: readonly RemovedComputerApp[];
}

export type { ComputerAppAccessSettlement } from "./computer-app-approvals.js";

/** The one credential-free removal path for computer connections. */
export async function revokeComputerConnectionsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  selector: RevokeComputerConnectionSelector,
  requestThreadIds: readonly import("@opensteer/core").ThreadId[] = [],
): Promise<RevokeComputerConnectionsMutation> {
  let query = transaction
    .selectFrom("integrationConnections")
    .innerJoin(
      "integrationServers",
      "integrationServers.id",
      "integrationConnections.integrationServerId",
    )
    .select([
      "integrationConnections.computerApp",
      "integrationConnections.computerAppKey",
      "integrationConnections.id",
      "integrationConnections.integrationDefinitionId",
      "integrationConnections.ownerUserId",
      "integrationConnections.integrationServerId",
      computerConnectionDeviceId.as("deviceId"),
      "integrationServers.installationId",
    ])
    .where("integrationConnections.connectionKind", "=", "computer")
    .where("integrationConnections.status", "!=", "revoked");
  if ("connectionId" in selector) {
    query = query
      .where("integrationConnections.id", "=", selector.connectionId)
      .where("integrationConnections.ownerUserId", "=", selector.ownerUserId);
  } else if ("deviceId" in selector) {
    query = query.where(computerConnectionDeviceId, "=", selector.deviceId);
  } else if ("runnerId" in selector) {
    query = query.where("integrationConnections.runnerId", "=", selector.runnerId);
  } else {
    query = query.where("integrationServers.installationId", "=", selector.installationId);
  }
  const discoveredConnections = await query.execute();
  const discoveredIds = discoveredConnections.map(({ id }) => id);
  if (discoveredIds.length)
    await transaction
      .selectFrom("integrationConnections")
      .select("id")
      .where((eb) =>
        eb.or([eb("id", "in", discoveredIds), eb("sourceConnectionId", "in", discoveredIds)]),
      )
      .orderBy("id", "asc")
      .$call((fence) =>
        "installationId" in selector
          ? // FOR UPDATE: uninstall deletes the computer and dependent channel rows.
            fence.forUpdate()
          : fence.forNoKeyUpdate(),
      )
      .execute();
  const connections = await query
    .orderBy("integrationConnections.id", "asc")
    .$call((query) =>
      "installationId" in selector
        ? // FOR UPDATE: Uninstall deletes the installation's computer connections.
          query.forUpdate("integrationConnections")
        : query.forNoKeyUpdate("integrationConnections"),
    )
    .execute();
  // Removing an app takes its approval back, and no more than its own: only
  // the whole-computer and whole-installation selectors are wider than one
  // `(deviceId, definitionId, appKey)`.
  const revokedSetupRequestIds = await (async (): Promise<readonly string[]> => {
    if ("deviceId" in selector || "runnerId" in selector) {
      return deleteComputerAppSetupRequestsInTransaction(transaction, {
        deviceId:
          "deviceId" in selector ? selector.deviceId : DeviceIdSchema.parse(selector.runnerId),
      });
    }
    if ("installationId" in selector) {
      const installation = await transaction
        .selectFrom("integrationInstallations")
        .select("manifest")
        .where("id", "=", selector.installationId)
        .executeTakeFirst();
      const definition = IntegrationDefinitionSummarySchema.safeParse(
        installation?.manifest.definition,
      );
      return definition.success
        ? deleteComputerAppSetupRequestsInTransaction(transaction, {
            definitionId: definition.data.id,
          })
        : [];
    }
    const connection = connections.find(({ id }) => id === selector.connectionId);
    if (!connection?.deviceId) return [];
    return deleteComputerAppSetupRequestsInTransaction(transaction, {
      appKey: connection.computerAppKey,
      deviceId: connection.deviceId,
      ...(connection.integrationDefinitionId === null
        ? {}
        : { definitionId: connection.integrationDefinitionId }),
    });
  })();
  const connectionIds = connections.map(({ id }) => id);
  const now = new Date();
  if (connectionIds.length > 0) {
    await transaction
      .selectFrom("integrationGrants")
      .select("id")
      .where("connectionId", "in", connectionIds)
      .where("revokedAt", "is", null)
      .orderBy("id", "asc")
      // Uninstall deletes these grants after it has locked the tools below, so
      // the strongest lock it will need on them is taken here, before the tools'.
      .$call((fence) =>
        "installationId" in selector
          ? // FOR UPDATE: uninstall deletes these grants.
            fence.forUpdate()
          : fence.forNoKeyUpdate(),
      )
      .execute();
    await transaction
      .updateTable("integrationGrants")
      .set({ isDefault: false, revokedAt: now, status: "revoked", updatedAt: now })
      .where("connectionId", "in", connectionIds)
      .where("revokedAt", "is", null)
      .execute();
  }
  await declineComputerAppAccessRequestsInTransaction(transaction, {
    setupRequestIds: revokedSetupRequestIds,
  });
  const removedApps = connections.flatMap((connection): readonly RemovedComputerApp[] =>
    connection.deviceId === null
      ? []
      : [
          {
            app: connection.computerApp ?? null,
            appKey: connection.computerAppKey,
            connectionId: connection.id,
            definitionId: connection.integrationDefinitionId,
            deviceId: connection.deviceId,
          },
        ],
  );
  if (connections.length === 0) {
    return {
      cancelledRequestIds: [],
      connectionIds: [],
      removedApps: [],
    };
  }
  await transaction
    .updateTable("integrationConnections")
    .set({ status: "revoked", statusDetail: null, updatedAt: now })
    .where("id", "in", connectionIds)
    .where("connectionKind", "=", "computer")
    .where("status", "!=", "revoked")
    .execute();
  // A channel that is a use of one of these apps — iMessage of the Mac's
  // Messages — never outlives it.
  const dependentChannels = await transaction
    .selectFrom("integrationConnections")
    .select("id")
    .where("sourceConnectionId", "in", connectionIds)
    .where("connectionKind", "=", "channel")
    .where("status", "!=", "revoked")
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  await revokeChannelConnectionsInTransaction(
    transaction,
    dependentChannels.map(({ id }) => id),
  );
  await lockRequestThreads(transaction, requestThreadIds);
  const requestIds = new Set<RequestId>();
  for (const connection of connections) {
    const pending = await transaction
      .selectFrom("requests")
      .innerJoin("integrationRequestDetails", "integrationRequestDetails.requestId", "requests.id")
      .select("requests.id")
      .where("requests.kind", "=", "integration.access")
      .where("requests.status", "=", "pending")
      .where("requests.requestedBy", "=", connection.ownerUserId)
      .where("integrationRequestDetails.installationId", "=", connection.installationId)
      // Removing one computer invalidates only Requests that chose that exact
      // connection. An unpinned Request remains actionable through another
      // computer, or after the owner enables the app again. Installation
      // removal separately cancels every remaining Request below.
      .where("integrationRequestDetails.requestedConnectionId", "=", connection.id)
      .where((expression) =>
        expression.or([
          expression("integrationRequestDetails.requestedServerId", "is", null),
          expression(
            "integrationRequestDetails.requestedServerId",
            "=",
            connection.integrationServerId,
          ),
        ]),
      )
      .execute();
    for (const request of pending) requestIds.add(request.id);
  }
  const cancelledRequestIds = [...requestIds];
  await cancelPending(transaction, {
    reason: "resource-deleted",
    requestIds: cancelledRequestIds,
    resolvedAt: now,
  });
  await transaction
    .selectFrom("integrationTools")
    .select("id")
    .where("connectionId", "in", connectionIds)
    .orderBy("id", "asc")
    // FOR UPDATE: computer revocation deletes the selected tools.
    .forUpdate()
    .execute();
  await transaction
    .deleteFrom("integrationTools")
    .where("connectionId", "in", connectionIds)
    .execute();
  await transaction
    .selectFrom("integrationToolDefinitions")
    .select("serverId")
    .where("connectionId", "in", connectionIds)
    .orderBy(sql`ctid`)
    // FOR UPDATE: computer revocation deletes these definition documents.
    .forUpdate()
    .execute();
  await transaction
    .deleteFrom("integrationToolDefinitions")
    .where("connectionId", "in", connectionIds)
    .execute();

  return {
    cancelledRequestIds,
    connectionIds,
    removedApps,
  };
}

/**
 * Disabled rows retain their unique name, so uninstall deletes them to permit reinstalling.
 * Resolved Request details detach to preserve their history; pending Requests are cancelled.
 */
export async function uninstallIntegrationInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: UninstallIntegrationInput,
): Promise<UninstallIntegrationMutation> {
  const existing = await transaction
    .selectFrom("integrationInstallations")
    .selectAll()
    .where("id", "=", input.installationId)
    .executeTakeFirst();
  if (!existing) return uninstallRunnerIntegration(transaction, input);
  // The shared prefix in ./lock-order.ts serializes competing operations on
  // this installation identity before either materializes its resources.
  await lockIntegrationInstallationIdentityInTransaction(transaction, {
    name: existing.name,
    provenance: existing.provenance,
    sourceKind: existing.sourceKind,
  });
  const row = await transaction
    .selectFrom("integrationInstallations")
    .selectAll()
    .where("id", "=", input.installationId)
    // FOR UPDATE: Uninstall deletes this integration installation.
    .forUpdate()
    .executeTakeFirst();
  if (!row) {
    throw new OpensteerError({ code: "not_found", message: "Integration installation not found" });
  }
  const installation = installationFromRow(row);
  const now = new Date();
  const removedServers = await transaction
    .selectFrom("integrationServers")
    .select(["id", "transport", "toolGeneration"])
    .where("installationId", "=", installation.id)
    .orderBy("id", "asc")
    // FOR UPDATE: Uninstall deletes these integration servers.
    .forUpdate()
    .execute();
  const serverIds = removedServers.map(({ id }) => id);
  const pluginId = installation.pluginId;
  if (pluginId && serverIds.length > 0) {
    const runnerIds = [
      ...new Set(
        removedServers.flatMap(({ transport }) =>
          typeof transport.runnerId === "string" ? [transport.runnerId as RunnerId] : [],
        ),
      ),
    ];
    if (runnerIds.length > 0)
      await transaction
        .insertInto("runnerPluginDataRemovals")
        .values(runnerIds.map((runnerId) => ({ runnerId, pluginId })))
        .onConflict((oc) => oc.columns(["runnerId", "pluginId"]).doNothing())
        .execute();
  }
  const requestThreads = await transaction
    .selectFrom("requests")
    .innerJoin("integrationRequestDetails", "integrationRequestDetails.requestId", "requests.id")
    .select("requests.originatingThreadId")
    .distinct()
    .where("requests.kind", "=", "integration.access")
    .where("requests.status", "=", "pending")
    .where("integrationRequestDetails.installationId", "=", installation.id)
    .execute();
  const requestThreadIds = requestThreads.map(({ originatingThreadId }) => originatingThreadId);
  const uninstallIds = await uninstallConnectionIds(transaction, serverIds);
  const revokedComputerConnections = await revokeComputerConnectionsInTransaction(
    transaction,
    {
      installationId: installation.id,
    },
    requestThreadIds,
  );
  // A server a computer runs goes with its plugin, and so does the approval
  // it waits on there.
  if (serverIds.length > 0) {
    await transaction
      .deleteFrom("computerAppSetupRequests")
      .where("kind", "=", "server")
      .where("definitionId", "in", serverIds)
      .execute();
  }
  const pendingAccessRequests = await transaction
    .selectFrom("requests")
    .innerJoin("integrationRequestDetails", "integrationRequestDetails.requestId", "requests.id")
    .select("requests.id")
    .where("requests.kind", "=", "integration.access")
    .where("requests.status", "=", "pending")
    .where("integrationRequestDetails.installationId", "=", installation.id)
    .execute();
  await lockRequestThreads(transaction, requestThreadIds);
  const remainingCancelledRequestIds = pendingAccessRequests.map(({ id }) => id);
  await cancelPending(transaction, {
    reason: "resource-deleted",
    requestIds: remainingCancelledRequestIds,
    resolvedAt: now,
  });
  const cancelledRequestIds = [
    ...new Set([
      ...revokedComputerConnections.cancelledRequestIds,
      ...remainingCancelledRequestIds,
    ]),
  ];
  const removedConnectionIds = [
    ...new Set([...revokedComputerConnections.connectionIds, ...uninstallIds]),
  ];
  await transaction
    .selectFrom("integrationRequestDetails")
    .select("requestId")
    .where("installationId", "=", installation.id)
    .orderBy("requestId", "asc")
    .forNoKeyUpdate()
    .execute();
  await transaction
    .updateTable("integrationRequestDetails")
    .set({ installationId: null })
    .where("installationId", "=", installation.id)
    .execute();
  if (serverIds.length > 0) {
    await transaction
      .updateTable("integrationRequestDetails")
      .set({ requestedServerId: null })
      .where("requestedServerId", "in", serverIds)
      .execute();
  }
  await transaction
    .deleteFrom("integrationGrants")
    .where((expression) =>
      expression.or([
        expression("installationId", "=", installation.id),
        ...(removedConnectionIds.length > 0
          ? [expression("connectionId", "in", [...removedConnectionIds])]
          : []),
      ]),
    )
    .execute();
  if (serverIds.length > 0) {
    await transaction
      .selectFrom("integrationTools")
      .select("id")
      .where("serverId", "in", serverIds)
      .orderBy("id", "asc")
      // FOR UPDATE: uninstall deletes every tool of these servers.
      .forUpdate()
      .execute();
    await transaction.deleteFrom("integrationTools").where("serverId", "in", serverIds).execute();
    await transaction
      .selectFrom("integrationToolDefinitions")
      .select("serverId")
      .where("serverId", "in", serverIds)
      .orderBy(sql`ctid`)
      // FOR UPDATE: uninstall deletes these definition documents before their parents.
      .forUpdate()
      .execute();
    await transaction
      .deleteFrom("integrationToolDefinitions")
      .where("serverId", "in", serverIds)
      .execute();
  }
  // Connections go before their server: an MCP account names the server it was
  // authorized against, and that reference is RESTRICT.
  if (removedConnectionIds.length > 0) {
    const credentialIds = (
      await transaction
        .selectFrom("integrationConnections")
        .select("credentialId")
        .where("id", "in", [...removedConnectionIds])
        .execute()
    ).flatMap(({ credentialId }) => (credentialId === null ? [] : [credentialId]));
    await transaction
      .deleteFrom("integrationConnections")
      .where("id", "in", [...removedConnectionIds])
      .execute();
    if (credentialIds.length > 0) {
      await transaction.deleteFrom("credentials").where("id", "in", credentialIds).execute();
    }
  }
  await transaction
    .deleteFrom("integrationServers")
    .where("installationId", "=", installation.id)
    .execute();
  await transaction
    .deleteFrom("integrationInstallations")
    .where("id", "=", installation.id)
    // RETURNING is what makes the revision predicate a fence: a delete result
    // alone always exists, so a concurrent revision bump would pass silently.
    .where("revision", "=", installation.revision)
    .returning("id")
    .executeTakeFirstOrThrow();
  await transaction
    .insertInto("securityAudit")
    .values({
      action: "integration.installation.removed",
      actorSessionId: null,
      actorUserId: input.actorUserId,
      id: createId("securityAudit"),
      metadata: jsonValue({
        cancelledRequests: cancelledRequestIds.length,
        name: installation.name,
        removedConnections: removedConnectionIds.length,
        sourceKind: installation.sourceKind,
      }),
      requestId: input.requestId,
      targetId: installation.id,
      targetType: "integration-installation",
    })
    .executeTakeFirstOrThrow();
  return {
    cancelledRequestIds,
    installation,
    removedConnectionIds,
    removedApps: revokedComputerConnections.removedApps,
    removedServerIds: serverIds,
    retiredSessions: retiredRunnerSessions(removedServers),
  };
}

async function uninstallConnectionIds(
  transaction: Transaction<DatabaseSchema>,
  serverIds: readonly IntegrationServerId[],
): Promise<readonly IntegrationConnectionId[]> {
  if (!serverIds.length) return [];
  return (
    (
      await transaction
        .selectFrom("integrationConnections")
        .select("id")
        .where("connectionKind", "=", "computer")
        .where("integrationServerId", "in", [...serverIds])
        .orderBy("id", "asc")
        // FOR UPDATE: Uninstall deletes these servers' computer connections.
        .forUpdate()
        .execute()
    ).map(({ id }) => id)
  );
}

export async function lockIntegrationCatalogDefinitionInTransaction(
  transaction: Transaction<DatabaseSchema>,
  definitionId: string,
): Promise<void> {
  const exactDefinitionId = IntegrationDefinitionIdSchema.parse(definitionId);
  await sql`select pg_advisory_xact_lock(hashtextextended(${`integration-catalog-definition:${exactDefinitionId}`}, 0))`.execute(
    transaction,
  );
}

export async function lockIntegrationInstallationIdentityInTransaction(
  transaction: Transaction<DatabaseSchema>,
  installation: Pick<IntegrationInstallation, "name" | "provenance" | "sourceKind">,
): Promise<void> {
  const definitionId = exactCatalogDefinitionId(installation);
  if (definitionId) {
    await lockIntegrationCatalogDefinitionInTransaction(transaction, definitionId);
  }
  await sql`select pg_advisory_xact_lock(hashtextextended(${`integration-installation:${installation.name}`}, 0))`.execute(
    transaction,
  );
  await transaction
    .selectFrom("integrationInstallations")
    .select("id")
    .where("name", "=", installation.name)
    .forNoKeyUpdate()
    .executeTakeFirst();
}

export async function installIntegrationInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: InstallIntegrationInput,
): Promise<InstallIntegrationMutation> {
  validateInstallation(input);
  if (
    input.servers.some((server) => server.transport.type === "runner") ||
    (input.installation.sourceKind === "plugin" &&
      input.servers.length === 0 &&
      input.installation.pluginId &&
      (await packagePlugins(transaction, input.installation.pluginId)
        .select("plugin.id")
        .limit(1)
        .executeTakeFirst()))
  ) {
    return installRunnerIntegration(transaction, input);
  }
  await lockIntegrationInstallationIdentityInTransaction(transaction, input.installation);
  const current = await transaction
    .selectFrom("integrationInstallations")
    .selectAll()
    .$if(input.installation.sourceKind === "plugin", (q) =>
      q.where("id", "=", input.installation.id),
    )
    .$if(input.installation.sourceKind !== "plugin", (q) =>
      q.where("name", "=", input.installation.name),
    )
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (current && current.sourceKind !== input.installation.sourceKind) {
    throw new OpensteerError({
      code: "conflict",
      message: `Integration name ${input.installation.name} belongs to a different installation source`,
    });
  }
  const existingServers = await transaction
    .selectFrom("integrationServers")
    .selectAll()
    .where("installationId", "=", current?.id ?? input.installation.id)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  const now = new Date();
  const pendingAccessRequests =
    current &&
    (input.installation.status !== "active" || current.trust !== input.installation.trust)
      ? await transaction
          .selectFrom("requests")
          .innerJoin(
            "integrationRequestDetails",
            "integrationRequestDetails.requestId",
            "requests.id",
          )
          .select("requests.id")
          .where("requests.kind", "=", "integration.access")
          .where("requests.status", "=", "pending")
          .where("integrationRequestDetails.installationId", "=", current.id)
          .execute()
      : [];
  const cancellation = pendingAccessRequests.length
    ? await preparePendingCancellation(transaction, {
        reason: "authority-revoked",
        requestIds: pendingAccessRequests.map(({ id }) => id),
        resolvedAt: now,
      })
    : undefined;
  // Lock resource parents before replaceServerToolsInTransaction acquires tool rows.
  if (existingServers.length > 0)
    await transaction
      .selectFrom("integrationConnections")
      .select("id")
      .where(
        "integrationServerId",
        "in",
        existingServers.map(({ id }) => id),
      )
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .execute();

  const plugin = input.installation.sourceKind === "plugin";
  const title = plugin
    ? outsideName(input.installation.title, 160) || "Plugin"
    : input.installation.title;
  const manifest = plugin
    ? cleanPluginDeviceName(input.installation.manifest)
    : input.installation.manifest;
  const installation = current
    ? await transaction
        .updateTable("integrationInstallations")
        .set({
          description: input.installation.description,
          manifest: jsonValue(manifest),
          provenance: jsonValue(input.installation.provenance),
          revision: current.revision + 1,
          pluginId: input.installation.pluginId ?? null,
          sourceKind: input.installation.sourceKind,
          status: input.installation.status,
          title,
          trust: input.installation.trust,
          updatedAt: now,
          updatedBy: input.actorUserId,
          version: input.installation.version,
        })
        .where("id", "=", current.id)
        .where("revision", "=", current.revision)
        .returningAll()
        .executeTakeFirstOrThrow()
    : await transaction
        .insertInto("integrationInstallations")
        .values({
          createdBy: input.actorUserId,
          description: input.installation.description,
          id: input.installation.id,
          manifest: jsonValue(manifest),
          name: input.installation.name,
          provenance: jsonValue(input.installation.provenance),
          revision: 1,
          pluginId: input.installation.pluginId ?? null,
          sourceKind: input.installation.sourceKind,
          status: input.installation.status,
          title,
          trust: input.installation.trust,
          updatedAt: now,
          updatedBy: input.actorUserId,
          version: input.installation.version,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

  await cancellation?.lockThreads();
  await cancellation?.apply();
  if (existingServers.length > 0) {
    const serverIds = existingServers.map(({ id }) => id);
    await transaction
      .selectFrom("integrationTools")
      .select("id")
      .where("serverId", "in", serverIds)
      .orderBy("id", "asc")
      .forNoKeyUpdate()
      .execute();
    await lockToolDefinitionsInTransaction(transaction, serverIds);
  }
  const serverByName = new Map(existingServers.map((server) => [server.name, server]));
  const retainedServerIds: IntegrationServerId[] = [];
  for (const discovered of input.servers) {
    const existing = serverByName.get(discovered.name);
    const generation = (existing?.toolGeneration ?? 0) + 1;
    const server = existing
      ? await transaction
          .updateTable("integrationServers")
          .set({
            connectionRequirement: jsonValue(discovered.connectionRequirement),
            status: discovered.status,
            statusDetail: discovered.statusDetail,
            toolGeneration: generation,
            transport: jsonValue(discovered.transport),
            updatedAt: now,
          })
          .where("id", "=", existing.id)
          .returningAll()
          .executeTakeFirstOrThrow()
      : await transaction
          .insertInto("integrationServers")
          .values({
            connectionRequirement: jsonValue(discovered.connectionRequirement),
            id: discovered.id,
            installationId: installation.id,
            name: discovered.name,
            status: discovered.status,
            statusDetail: discovered.statusDetail,
            toolGeneration: generation,
            transport: jsonValue(discovered.transport),
            updatedAt: now,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
    retainedServerIds.push(server.id);
    if (discovered.catalog)
      await replaceServerToolsInTransaction(transaction, {
        now,
        serverId: server.id,
        catalog: discovered.catalog,
      });
  }
  if (retainedServerIds.length === 0) {
    await transaction
      .updateTable("integrationServers")
      .set({
        status: "disabled",
        statusDetail: null,
        updatedAt: now,
      })
      .where("installationId", "=", installation.id)
      .execute();
  } else {
    await transaction
      .updateTable("integrationServers")
      .set({
        status: "disabled",
        statusDetail: null,
        updatedAt: now,
      })
      .where("installationId", "=", installation.id)
      .where("id", "not in", retainedServerIds)
      .execute();
  }
  if (input.computerConnectionTools) {
    const definition = IntegrationDefinitionSummarySchema.parse(
      input.installation.manifest.definition,
    );
    // Rematerializing the server above already advanced its generation. The
    // connection rows join that same authority change without advancing it a
    // second time.
    await reconcileComputerConnectionToolsInTransaction(transaction, {
      definitionId: definition.id,
      tools: input.computerConnectionTools,
    });
  }
  await transaction
    .insertInto("securityAudit")
    .values({
      action: current ? "integration.installation.updated" : "integration.installation.created",
      actorSessionId: null,
      actorUserId: input.actorUserId,
      id: createId("securityAudit"),
      metadata: jsonValue({
        name: installation.name,
        revision: installation.revision,
        sourceKind: installation.sourceKind,
      }),
      requestId: input.requestId,
      targetId: installation.id,
      targetType: "integration-installation",
    })
    .executeTakeFirstOrThrow();
  return {
    installation: installationFromRow(installation),
    retiredSessions: retiredRunnerSessions(existingServers),
  };
}

async function uninstallRunnerIntegration(
  tx: Transaction<DatabaseSchema>,
  input: UninstallIntegrationInput,
): Promise<UninstallIntegrationMutation> {
  const plugins = await runnerInstallationQuery(tx)
    .select("plugin.id")
    .where(sql<boolean>`plugin.source->'installation'->>'id' = ${input.installationId}`)
    .where("plugin.ownerId", "=", input.actorUserId)
    .orderBy("plugin.id")
    // FOR UPDATE: Package removal may delete these plugins in the same transaction.
    .forUpdate("plugin")
    .execute();
  if (!plugins[0])
    throw new OpensteerError({ code: "not_found", message: "Integration installation not found" });
  const installation = IntegrationInstallationSchema.parse(plugins[0].installation);
  const ids = plugins.map(({ id }) => id);
  const placements = await tx
    .selectFrom("pluginServers")
    .select(["pluginId", "desiredState"])
    .where("pluginId", "in", ids)
    .orderBy("pluginId")
    // FOR UPDATE: Uninstall deletes the locked placements and their secrets.
    .forUpdate()
    .execute();
  if (placements.some(({ desiredState }) => desiredState === "running"))
    throw new OpensteerError({ code: "conflict", message: "The server must stop before removal." });
  const servers = await tx
    .selectFrom(placedRunnerPlugins(tx).as("server"))
    .select(["runnerId", "id", "toolGeneration"])
    .where("pluginId", "in", ids)
    .orderBy("pluginId")
    .execute();
  if (installation.pluginId && servers.length)
    await tx
      .insertInto("runnerPluginDataRemovals")
      .values(
        [...new Set(servers.map(({ runnerId }) => runnerId))].map((runnerId) => ({
          runnerId,
          pluginId: installation.pluginId!,
        })),
      )
      .onConflict((conflict) => conflict.columns(["runnerId", "pluginId"]).doNothing())
      .execute();
  await tx
    .updateTable("pluginRegistryPlugins")
    .set(({ ref }) => ({
      source: sql`${ref("source")} - 'installation'`,
    }))
    .where("id", "in", ids)
    .execute();
  await tx.deleteFrom("pluginServers").where("pluginId", "in", ids).execute();
  await tx
    .selectFrom("pluginServerSecrets")
    .select(["pluginId", "computerId"])
    .where("pluginId", "in", ids)
    .orderBy("pluginId")
    .orderBy("computerId")
    // FOR UPDATE: Uninstall deletes the secrets attached to these plugins.
    .forUpdate()
    .execute();
  await tx.deleteFrom("pluginServerSecrets").where("pluginId", "in", ids).execute();
  await tx
    .insertInto("securityAudit")
    .values({
      action: "integration.installation.removed",
      actorSessionId: null,
      actorUserId: input.actorUserId,
      id: createId("securityAudit"),
      requestId: input.requestId,
      targetId: installation.id,
      targetType: "integration-installation",
      metadata: jsonValue({ name: installation.name, sourceKind: installation.sourceKind }),
    })
    .execute();
  return {
    installation,
    cancelledRequestIds: [],
    removedConnectionIds: [],
    removedApps: [],
    removedServerIds: servers.map(({ id }) => id),
    retiredSessions: servers.map(({ id, runnerId, toolGeneration }) => ({
      id,
      runnerId,
      toolGeneration,
    })),
  };
}

function runnerInstallationQuery(database: Kysely<DatabaseSchema>) {
  return database
    .selectFrom("pluginRegistryPlugins as plugin")
    .select(sql<unknown>`plugin.source->'installation'`.as("installation"))
    .where(sql<boolean>`plugin.source ? 'installation'`)
    .where("plugin.deleting", "=", false);
}

async function installRunnerIntegration(
  tx: Transaction<DatabaseSchema>,
  input: InstallIntegrationInput,
): Promise<InstallIntegrationMutation> {
  const owner = input.actorUserId ?? (await findPersonalSettings(tx))?.ownerId;
  if (!owner) throw forbidden("The Home owner is unavailable.");
  const previous = await tx
    .selectFrom(placedRunnerPlugins(tx).as("server"))
    .selectAll()
    .where("server.installationId", "=", input.installation.id)
    .orderBy("server.pluginId")
    .execute();
  const packageId = input.installation.pluginId;
  const packageRows = packageId
    ? await packagePlugins(tx, packageId)
        .selectAll("plugin")
        .where("plugin.ownerId", "=", owner)
        .orderBy("plugin.id")
        .forNoKeyUpdate("plugin")
        .execute()
    : [];
  const primary = packageRows[0];
  const previousInstallation = IntegrationInstallationSchema.safeParse(
    primary?.source.installation ?? previous[0]?.source.installation,
  ).data;
  const now = new Date();
  const installation = IntegrationInstallationSchema.parse({
    ...input.installation,
    title: outsideName(input.installation.title, 160) || "Plugin",
    manifest: cleanPluginDeviceName(input.installation.manifest),
    createdAt: previousInstallation?.createdAt ?? now.toISOString(),
    updatedAt: now.toISOString(),
    revision: (previousInstallation?.revision ?? 0) + 1,
  });
  const retainedIds = new Set<string>();
  for (const [index, discovered] of input.servers.entries()) {
    if (discovered.transport.type !== "runner")
      throw new OpensteerError({
        code: "bad_request",
        message: "Use a separate installation for servers on different transports.",
      });
    const { runnerId, launch } = discovered.transport;
    if (!runnerId)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const existing = previous.find((server) => server.name === discovered.name);
    const id = existing?.id ?? discovered.id;
    const pluginId =
      existing?.pluginId ??
      (index === 0 ? primary?.id : undefined) ??
      packagePluginId(id, "server");
    const plugin = await tx
      .selectFrom("pluginRegistryPlugins")
      .selectAll()
      .where("id", "=", pluginId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    const reuse =
      plugin?.activeVersion !== null &&
      plugin?.activeVersion !== undefined &&
      (!existing || plugin.activeVersion !== existing.version);
    const version = reuse ? plugin.activeVersion! : (plugin?.latestVersion ?? 0) + 1;
    const intent = input.startRunnerServers === true && discovered.status !== "disabled";
    const generation = (existing?.toolGeneration ?? 0) + 1;
    const ownerAttempt = intent ? (input.runnerStart?.attemptId() ?? null) : null;
    const source = {
      kind: "package",
      ...plugin?.source,
      installation,
      ...(packageId ? { packageId } : {}),
    };
    const server = {
      kind: launch.type === "stdio" ? "stdio" : "attach",
      source: "package",
      page: false,
      launch,
      dataKey: (launch.type === "stdio" ? launch.pluginId : null) ?? packageId ?? null,
      computerId: runnerId,
      backendServerId: id,
      serverName: discovered.name,
      installationId: installation.id,
      snapshotDigest:
        typeof installation.provenance.snapshotDigest === "string"
          ? installation.provenance.snapshotDigest
          : null,
      connectionRequirement: discovered.connectionRequirement,
    } as const;
    if (plugin) {
      await tx
        .updateTable("pluginRegistryPlugins")
        .set({
          name: installation.title,
          description: installation.description,
          activeVersion: version,
          latestVersion: version,
          source: jsonValue(source),
          updatedAt: now,
        })
        .where("id", "=", pluginId)
        .execute();
    } else {
      await tx
        .insertInto("pluginRegistryPlugins")
        .values({
          id: pluginId,
          ownerId: owner,
          name: installation.title,
          namespace: null,
          description: installation.description,
          source: jsonValue(source),
          threadId: primary?.threadId ?? null,
          runId: null,
          creationKey: null,
          originConnectionId: primary?.originConnectionId ?? null,
          activeVersion: version,
          activeVersionBase: null,
          latestVersion: version,
          createdAt: now,
          updatedAt: now,
        })
        .execute();
    }
    if (reuse) {
      await tx
        .updateTable("pluginRegistryVersions")
        .set({ server: jsonValue(server) })
        .where("pluginId", "=", pluginId)
        .where("version", "=", version)
        .execute();
    } else {
      const retained = await tx
        .selectFrom("pluginRegistryVersions")
        .selectAll()
        .where("pluginId", "=", primary?.id ?? pluginId)
        .where("version", "=", primary?.activeVersion ?? existing?.version ?? 0)
        .executeTakeFirst();
      await tx
        .insertInto("pluginRegistryVersions")
        .values({
          pluginId,
          version,
          sandbox: null,
          pages: retained?.pages ? jsonValue(retained.pages) : null,
          server: jsonValue(server),
          pageSource: retained?.pageSource ?? null,
          packageDigest: retained?.packageDigest ?? server.snapshotDigest,
          packageFormat: retained?.packageFormat ?? null,
          packageManifest: jsonValue(retained?.packageManifest ?? installation.manifest),
          createdByRun: retained?.createdByRun ?? null,
          publishKey: null,
          publishCallerKey: null,
          createdAt: now,
          prunedAt: null,
        })
        .execute();
    }
    const placed = {
      version,
      computerId: runnerId,
      generation,
      desiredState: intent ? ("running" as const) : ("stopped" as const),
      retired: false,
      runtimeRequested: intent,
      runtimeFailed: false,
      runtimeStartKey: null,
      runtimeOwnerAttemptId: ownerAttempt,
      status: discovered.status,
      lastError: discovered.statusDetail,
      approvedLaunchDigest:
        existing?.runnerId === runnerId && existing.status !== "disabled"
          ? existing.approvedLaunchDigest
          : null,
      updatedAt: now,
    };
    await tx
      .insertInto("pluginServers")
      .values({ ...placed, pluginId, port: null })
      .onConflict((conflict) => conflict.column("pluginId").doUpdateSet(placed))
      .execute();
    if (existing && packageId && existing.runnerId !== runnerId)
      await tx
        .insertInto("runnerPluginDataRemovals")
        .values({ runnerId: existing.runnerId, pluginId: packageId })
        .onConflict((conflict) => conflict.columns(["runnerId", "pluginId"]).doNothing())
        .execute();
    const retention =
      existing &&
      input.retainedServer?.(
        {
          ...existing,
          transport: { type: "runner", runnerId: existing.runnerId, launch: existing.launch },
        },
        discovered,
      );
    if (retention) await replaceRunnerSecrets(tx, pluginId, id, runnerId, retention.secrets, now);
    if (discovered.catalog)
      await replaceRunnerPluginTools(tx, {
        pluginId,
        version,
        generation,
        serverId: id,
        catalog: discovered.catalog,
        now,
      });
    if (intent) await input.runnerStart?.record(tx, id, generation);
    retainedIds.add(pluginId);
  }
  for (const server of previous) {
    if (retainedIds.has(server.pluginId)) continue;
    await tx
      .updateTable("pluginServers")
      .set({
        desiredState: "stopped",
        status: "disabled",
        runtimeRequested: false,
        runtimeFailed: false,
        runtimeStartKey: null,
        runtimeOwnerAttemptId: null,
        updatedAt: now,
      })
      .where("pluginId", "=", server.pluginId)
      .execute();
  }
  if (!input.servers.length && primary)
    await tx
      .updateTable("pluginRegistryPlugins")
      .set({ source: jsonValue({ ...primary.source, installation }) })
      .where("id", "=", primary.id)
      .execute();
  await tx
    .insertInto("securityAudit")
    .values({
      action: previousInstallation
        ? "integration.installation.updated"
        : "integration.installation.created",
      actorSessionId: null,
      actorUserId: input.actorUserId,
      id: createId("securityAudit"),
      requestId: input.requestId,
      targetId: installation.id,
      targetType: "integration-installation",
      metadata: jsonValue({
        name: installation.name,
        revision: installation.revision,
        sourceKind: installation.sourceKind,
      }),
    })
    .execute();
  return {
    installation,
    retiredSessions: previous.map(({ id, runnerId, toolGeneration }) => ({
      id,
      runnerId,
      toolGeneration,
    })),
  };
}

function exactCatalogDefinitionId(
  installation: Pick<IntegrationInstallation, "provenance" | "sourceKind">,
): string | null {
  if (installation.sourceKind !== "built-in") return null;
  const parsed = IntegrationDefinitionIdSchema.safeParse(installation.provenance.definitionId);
  return parsed.success ? parsed.data : null;
}

export class IntegrationInstallStore extends IntegrationPlatformStoreBase {
  async install(input: InstallIntegrationInput): Promise<InstallIntegrationMutation> {
    return commitPersonalMutation(this.database, async (transaction) =>
      administrationCommand(transaction, input.administration, async () => {
        await input.beforeInstall?.(transaction);
        const mutation = await installIntegrationInTransaction(transaction, input);
        if (input.actorUserId !== null)
          await requestSettlementActor(transaction, input.actorUserId, input.settlementSessionId);
        return mutation;
      }),
    );
  }

  async uninstall(input: UninstallIntegrationInput): Promise<UninstallIntegrationMutation> {
    return commitPersonalMutation(this.database, (transaction) =>
      administrationCommand(transaction, input.administration, () =>
        uninstallIntegrationInTransaction(transaction, input),
      ),
    );
  }

  async markNeedsAttention(
    installationId: IntegrationInstallationId,
    reason: string,
  ): Promise<void> {
    await commitPersonalMutation(this.database, (transaction) =>
      markNeedsAttentionInTransaction(transaction, installationId, reason),
    );
  }

  /** Every installation, read a page at a time by id, in title order. */
  async listInstallations(): Promise<readonly IntegrationInstallation[]> {
    const rows: Selectable<IntegrationInstallationTable>[] = [];
    for (;;) {
      const after = rows.at(-1)?.id;
      const page = await this.database
        .selectFrom("integrationInstallations")
        .selectAll()
        .$if(after !== undefined, (query) => query.where("id", ">", after!))
        .orderBy("id", "asc")
        .limit(discoveryInventoryPage)
        .execute();
      rows.push(...page);
      if (page.length < discoveryInventoryPage) break;
    }
    const runner = await runnerInstallationQuery(this.database).execute();
    const installed = new Map(rows.map((row) => [row.id, installationFromRow(row)]));
    for (const { installation } of runner) {
      const parsed = IntegrationInstallationSchema.parse(installation);
      if (!installed.has(parsed.id)) installed.set(parsed.id, parsed);
    }
    return [...installed.values()].sort((left, right) =>
      left.title < right.title ? -1 : left.title > right.title ? 1 : 0,
    );
  }

  /** The installations of one plugin, however many installations there are. */
  async installationsForPlugin(pluginId: string): Promise<readonly IntegrationInstallation[]> {
    const rows = await this.database
      .selectFrom("integrationInstallations")
      .selectAll()
      .where("pluginId", "=", pluginId)
      .orderBy("id", "asc")
      .execute();
    const runner = await runnerInstallationQuery(this.database)
      .where(sql<boolean>`plugin.source->'installation'->>'pluginId' = ${pluginId}`)
      .execute();
    return [
      ...new Map(
        [
          ...rows.map(installationFromRow),
          ...runner.map(({ installation }) => IntegrationInstallationSchema.parse(installation)),
        ].map((installation) => [installation.id, installation]),
      ).values(),
    ];
  }

  async listComputerDeviceIdsForInstallation(
    installationId: IntegrationInstallationId,
  ): Promise<readonly DeviceId[]> {
    const rows = await this.database
      .selectFrom("integrationConnections")
      .innerJoin(
        "integrationServers",
        "integrationServers.id",
        "integrationConnections.integrationServerId",
      )
      .select(computerConnectionDeviceId.as("deviceId"))
      .where("integrationServers.installationId", "=", installationId)
      .where("integrationConnections.connectionKind", "=", "computer")
      .where("integrationConnections.status", "!=", "revoked")
      .where(computerConnectionDeviceId, "is not", null)
      .distinct()
      .orderBy(computerConnectionDeviceId)
      .execute();
    return rows.flatMap(({ deviceId }) => (deviceId ? [deviceId] : []));
  }

  async listComputerRunnerIdsForInstallation(
    installationId: IntegrationInstallationId,
  ): Promise<readonly RunnerId[]> {
    const rows = await this.database
      .selectFrom("integrationConnections")
      .innerJoin(
        "integrationServers",
        "integrationServers.id",
        "integrationConnections.integrationServerId",
      )
      .innerJoin("deviceDrivers", (join) =>
        join.on("deviceDrivers.deviceId", "=", computerConnectionDeviceId),
      )
      .select("deviceDrivers.runnerId")
      .where("deviceDrivers.role", "=", "self")
      .where("deviceDrivers.detachedAt", "is", null)
      .distinct()
      .where("integrationServers.installationId", "=", installationId)
      .where("integrationConnections.connectionKind", "=", "computer")
      .where("integrationConnections.status", "!=", "revoked")
      .where("deviceDrivers.runnerId", "is not", null)
      .orderBy("deviceDrivers.runnerId", "asc")
      .execute();
    const servers = await this.database
      .selectFrom(placedRunnerPlugins(this.database).as("server"))
      .select("server.runnerId")
      .where("server.installationId", "=", installationId)
      .execute();
    return [
      ...new Set([...rows, ...servers].flatMap(({ runnerId }) => (runnerId ? [runnerId] : []))),
    ].sort();
  }

  async listDiscoveryInventory(input: IntegrationDiscoveryRequester): Promise<
    readonly {
      readonly accounts: readonly {
        readonly access: IntegrationAccess | null;
        readonly account: string;
        readonly connectionId: IntegrationConnectionId;
        readonly isDefault: boolean;
      }[];
      readonly installation: IntegrationInstallation;
      readonly readiness: {
        readonly forTarget?: (
          serverId: IntegrationServerId,
          target: IntegrationReadinessTarget,
        ) => IntegrationReadiness | undefined;
        readonly servers: readonly IntegrationReadiness[];
        readonly tools: readonly {
          readonly readiness: IntegrationReadiness;
          readonly toolId: IntegrationToolId;
        }[];
      };
      readonly servers: readonly IntegrationServer[];
      readonly tools: readonly IntegrationTool[];
    }[]
  > {
    const provider = input.provider;
    const page = (after: IntegrationInstallationId | null) =>
      this.database
        .selectFrom("integrationInstallations")
        .selectAll()
        .$if(after !== null, (query) => query.where("id", ">", after!))
        .$if(provider !== undefined, (query) =>
          query.where(({ exists, selectFrom }) => {
            let server = selectFrom("integrationServers")
              .select("integrationServers.id")
              .whereRef("integrationServers.installationId", "=", "integrationInstallations.id");
            if (provider && "serverId" in provider)
              server = server.where("integrationServers.id", "=", provider.serverId);
            else if (provider)
              server = server.where("integrationServers.id", "=", (eb) =>
                eb
                  .selectFrom("integrationConnections")
                  .select("integrationServerId")
                  .where("id", "=", provider.connectionId)
                  .where("ownerUserId", "=", input.ownerUserId),
              );
            return exists(server);
          }),
        )
        .orderBy("id", "asc")
        .limit(discoveryInventoryPage)
        .execute();
    // Every installation, a page at a time by its id, so none is left out however many there are.
    const allInstallations = async () => {
      const rows: Awaited<ReturnType<typeof page>> = [];
      for (;;) {
        const next = await page(rows.at(-1)?.id ?? null);
        rows.push(...next);
        if (next.length < discoveryInventoryPage) return rows;
      }
    };
    const [shared, local, authority, grants] = await Promise.all([
      allInstallations(),
      provider && !("serverId" in provider)
        ? []
        : this.database
            .selectFrom(placedRunnerPlugins(this.database).as("server"))
            .select(sql<unknown>`server.source->'installation'`.as("installation"))
            .where("server.ownerId", "=", input.ownerUserId)
            .$if(provider !== undefined && "serverId" in provider, (query) =>
              query.where(
                "server.id",
                "=",
                (provider as { serverId: IntegrationServerId }).serverId,
              ),
            )
            .execute(),
      this.authoritySnapshot(input.ownerUserId),
      this.activeGrants({ ownerUserId: input.ownerUserId }),
    ]);
    const installations = new Map(shared.map((item) => [item.id, installationFromRow(item)]));
    const runnerInstallations = new Set<IntegrationInstallationId>();
    for (const { installation } of local) {
      const parsed = IntegrationInstallationSchema.safeParse(installation).data;
      if (!parsed) continue;
      runnerInstallations.add(parsed.id);
      if (!installations.has(parsed.id)) installations.set(parsed.id, parsed);
    }
    const { connections } = authority;
    const requesterAccess = await resolveResourceAccess(this.database, requesterSubject(input));
    const lineageGrant = requesterAccess.execution.agentConnection?.grant;
    // A connected agent's readiness for what the person approved on their devices is what the
    // rule lends it, as at listing and execution; your own agents read their grants as before.
    const requesterConnection = requesterAccess.execution.agentConnection;
    const computerConnectionIds = new Set(
      connections.flatMap(({ connectionKind, id }) => (connectionKind === "computer" ? [id] : [])),
    );
    const lent = requesterConnection
      ? await lentApprovalGrants(
          this.database,
          input.ownerUserId,
          requesterConnection,
          input.lent?.approvals,
        )
      : null;
    const activeGrants = lent
      ? [
          ...grants.filter(
            ({ connectionId, status }) =>
              status === "active" &&
              (connectionId === null || !computerConnectionIds.has(connectionId)),
          ),
          ...lent,
        ]
      : grants.filter(({ status }) => status === "active");
    // Under a connection's grant, a device approval exists only as the one rule lends it now
    // (`grantedDeviceApprovals`): one it does not (outside the grant, on a removed device) is not
    // listed at all, whatever its server's state, so nothing of it can be said (rule 5).
    const lentIds = lent && new Set(lent.map(({ connectionId }) => connectionId));
    const visible = (connectionId: IntegrationConnectionId | null) =>
      !lentIds ||
      connectionId === null ||
      !computerConnectionIds.has(connectionId) ||
      lentIds.has(connectionId);
    // Its readiness too is worked out from those alone: none is said of an approval it is not lent.
    const shownConnections = lentIds ? connections.filter(({ id }) => visible(id)) : connections;
    const grantedConnections =
      lineageGrant?.scope === "selected"
        ? await integrationConnectionGrantAccess(
            this.database,
            lineageGrant,
            connections.map(({ id }) => id),
          )
        : null;
    const entries = await Promise.all(
      [...installations.values()].map(async (installation) => {
        const [servers, allTools] = await Promise.all([
          this.listServers(installation.id),
          this.listTools(installation.id, input.ownerUserId),
        ]);
        const tools = allTools.filter(({ connectionId }) => visible(connectionId ?? null));
        const serverById = new Map(servers.map((server) => [server.id, server]));
        const installationConnections = connections.filter(
          (connection) =>
            visible(connection.id) &&
            servers.some((server) => {
              const requirement = server.connectionRequirement;
              return (
                requirement.kind === "computer" &&
                connection.connectionKind === "computer" &&
                connection.definitionId === requirement.definitionId &&
                connection.integrationServerId === server.id
              );
            }),
        );
        const hasInstallationAccess = (
          connectionId: IntegrationConnectionId | null,
          requiredAccess: IntegrationAccess,
        ) => {
          if (!integrationAccessCovers(requesterAccess.runAccess, requiredAccess)) return false;
          if (connectionId === null && runnerInstallations.has(installation.id)) return true;
          const connection =
            connectionId === null
              ? null
              : (installationConnections.find(({ id }) => id === connectionId) ?? null);
          return activeGrants.some((grant) => {
            const access = effectiveIntegrationAccess(grant.access, connection);
            return (
              grant.installationId === installation.id &&
              grant.connectionId === connectionId &&
              access !== null &&
              integrationAccessCovers(access, requiredAccess)
            );
          });
        };
        const readinessFor = (
          server: IntegrationServer,
          requiredAccess: IntegrationAccess,
          requiredConnectionId: IntegrationConnectionId | null,
        ): IntegrationReadiness =>
          resolveIntegrationReadiness({
            connectionRequirement: server.connectionRequirement,
            connections: shownConnections,
            hasAccess: hasInstallationAccess,
            runAccess: requesterAccess.runAccess,
            installationStatus: installation.status,
            requiredAccess,
            requiredConnectionId,
            serverId: server.id,
            serverStatus: server.status,
            statusDetail: server.statusDetail,
          });
        return {
          accounts: installationConnections.map((connection) => {
            const grant = activeGrants.find(
              (candidate) =>
                candidate.installationId === installation.id &&
                candidate.connectionId === connection.id,
            );
            return {
              access: grant ? effectiveIntegrationAccess(grant.access, connection) : null,
              account: integrationAccountLabel(connection),
              connectionId: connection.id,
              isDefault: grant?.isDefault ?? false,
            };
          }),
          installation,
          readiness: {
            ...(input.includeTargetReadiness
              ? {
                  forTarget: (
                    serverId: IntegrationServerId,
                    target: IntegrationReadinessTarget,
                  ) => {
                    const server = serverById.get(serverId);
                    return server && readinessFor(server, target.access, target.connectionId);
                  },
                }
              : {}),
            servers: servers.map((server) =>
              readinessFor(
                server,
                input.target?.access ?? "read",
                input.target?.connectionId ?? null,
              ),
            ),
            tools: tools.flatMap((tool) => {
              const server = serverById.get(tool.serverId);
              return server
                ? [
                    {
                      readiness: readinessFor(
                        server,
                        input.target?.access ??
                          (integrationToolEffect(tool.annotations) === "read"
                            ? "read"
                            : "read-write"),
                        tool.connectionId ?? input.target?.connectionId ?? null,
                      ),
                      toolId: tool.id,
                    },
                  ]
                : [];
            }),
          },
          servers,
          tools,
        };
      }),
    );
    if (!lineageGrant || !grantedConnections) return entries;
    // A selected grant sees only its granted local servers and device accounts.
    return entries.flatMap((entry) => {
      const accounts = entry.accounts.filter(
        ({ connectionId }) => (grantedConnections.get(connectionId) ?? null) !== null,
      );
      const servers = entry.servers.filter((server) =>
        server.transport.type === "runner"
          ? runnerTransportGrantAccess(lineageGrant, server.id) !== null
          : accounts.length > 0,
      );
      if (!servers.length) return [];
      const serverIds = new Set(servers.map(({ id }) => id));
      const tools = entry.tools.filter(
        (tool) =>
          serverIds.has(tool.serverId) &&
          (tool.connectionId === null ||
            (grantedConnections.get(tool.connectionId) ?? null) !== null),
      );
      return [
        {
          ...entry,
          accounts,
          servers,
          tools,
          readiness: {
            ...entry.readiness,
            servers: entry.readiness.servers.filter(({ serverId }) => serverIds.has(serverId)),
            tools: entry.readiness.tools.filter(({ toolId }) =>
              tools.some((tool) => tool.id === toolId),
            ),
          },
        },
      ];
    });
  }

  async listServers(
    installationId: IntegrationInstallationId,
  ): Promise<readonly IntegrationServer[]> {
    const rows = await this.database
      .selectFrom("integrationServers")
      .selectAll()
      .where("installationId", "=", installationId)
      .where("status", "!=", "disabled")
      .orderBy("name", "asc")
      .limit(100)
      .execute();
    const runner = await this.database
      .selectFrom(placedRunnerPlugins(this.database).as("server"))
      .selectAll()
      .where("server.installationId", "=", installationId)
      .where("server.status", "!=", "disabled")
      .orderBy("server.name")
      .limit(100)
      .execute();
    return [
      ...rows.map(serverFromRow),
      ...runner.map((row) =>
        IntegrationServerSchema.parse({
          id: row.id,
          installationId: row.installationId,
          name: row.name,
          status: row.status,
          statusDetail: row.statusDetail,
          connectionRequirement: row.connectionRequirement,
          toolGeneration: row.toolGeneration,
          updatedAt: row.updatedAt.toISOString(),
          transport: { type: "runner", runnerId: row.runnerId, launch: row.launch },
        }),
      ),
    ]
      .sort((left, right) => left.name.localeCompare(right.name))
      .slice(0, 100);
  }

  async listTools(
    installationId: IntegrationInstallationId,
    ownerUserId?: UserId,
  ): Promise<readonly IntegrationTool[]> {
    const rows = await this.database
      .selectFrom("integrationTools")
      .innerJoin("integrationServers", "integrationServers.id", "integrationTools.serverId")
      .select(integrationToolListingColumns)
      .where("integrationServers.installationId", "=", installationId)
      // A server that cannot be called now still lists its tools; readiness says why.
      .where("integrationServers.status", "!=", "disabled")
      .where("integrationTools.status", "=", "active")
      .$if(ownerUserId !== undefined, (builder) =>
        builder.where(
          sql<boolean>`(
            integration_tools.connection_id is null or exists (
              select 1 from integration_connections c
              where c.id = integration_tools.connection_id
                and c.owner_user_id = ${ownerUserId!}
                and c.status = 'connected'
            )
          )`,
        ),
      )
      .orderBy("integrationServers.name", "asc")
      .orderBy("integrationTools.name", "asc")
      .limit(5_000)
      .execute();
    const runner = await this.database
      .selectFrom(placedRunnerPlugins(this.database).as("server"))
      .innerJoin("pluginServerTools as tool", (join) =>
        join
          .onRef("tool.pluginId", "=", "server.pluginId")
          .onRef("tool.version", "=", "server.version")
          .onRef("tool.generation", "=", "server.toolGeneration"),
      )
      .select([
        "tool.annotations",
        "tool.description",
        "tool.id",
        "tool.name",
        "tool.schemaDigest",
        "tool.status",
        "tool.title",
        "server.id as serverId",
      ])
      .where("server.installationId", "=", installationId)
      .where("server.status", "!=", "disabled")
      .where("tool.status", "=", "active")
      .orderBy("server.name")
      .orderBy("tool.name")
      .limit(5_000)
      .execute();
    return [
      ...rows.map(toolFromRow),
      ...runner.map((tool) =>
        IntegrationToolSchema.parse({
          ...tool,
          connectionId: null,
        }),
      ),
    ].slice(0, 5_000);
  }
}

export class IntegrationConnectionAuthStore extends IntegrationPlatformStoreBase {
  async getConnectionAccount(input: {
    readonly connectionId: IntegrationConnectionId;
    readonly ownerUserId: UserId;
  }) {
    return (
      (await this.database
        .selectFrom("integrationConnections")
        .select(["displayName", "accountIdentifier"])
        .where("id", "=", input.connectionId)
        .where("ownerUserId", "=", input.ownerUserId)
        .executeTakeFirst()) ?? null
    );
  }

  async getConnectionKind(input: {
    readonly connectionId: IntegrationConnectionId;
    readonly ownerUserId: UserId;
  }): Promise<IntegrationConnectionTable["connectionKind"] | null> {
    const row = await this.database
      .selectFrom("integrationConnections")
      .select("connectionKind")
      .where("id", "=", input.connectionId)
      .where("ownerUserId", "=", input.ownerUserId)
      .executeTakeFirst();
    return row?.connectionKind ?? null;
  }
}

export type { CreateIntegrationGrantInput } from "./integration-grant-write.js";

export class IntegrationGrantStore extends IntegrationPlatformStoreBase {
  readonly #callableToolsCache = new IntegrationAuthorityCache<
    readonly CallableIntegrationTool[]
  >();

  async createGrant(input: CreateIntegrationGrantInput): Promise<IntegrationGrant> {
    return commitPersonalMutation(this.database, async (transaction) => {
      // Standalone grants have no Request/approval transaction to fence their
      // parents. Hold those fences before the grant scope, then validate current
      // membership and resource state in createGrantInTransaction.
      await transaction
        .selectFrom("integrationInstallations")
        .select("id")
        .where("id", "=", input.installationId)
        .forShare()
        .execute();
      await transaction
        .selectFrom("integrationServers")
        .select("id")
        .where("installationId", "=", input.installationId)
        .orderBy("id", "asc")
        .forShare()
        .execute();
      if (input.connectionId)
        await transaction
          .selectFrom("integrationConnections")
          .select("id")
          .where("id", "=", input.connectionId)
          .forShare()
          .executeTakeFirst();
      return this.createGrantInTransaction(transaction, input);
    });
  }

  async createGrantInTransaction(
    transaction: Transaction<DatabaseSchema>,
    input: CreateIntegrationGrantInput,
  ): Promise<IntegrationGrant> {
    return writeIntegrationGrantInTransaction(transaction, input);
  }

  async listGrants(input: { readonly ownerUserId: UserId }): Promise<readonly IntegrationGrant[]> {
    const rows = await this.database
      .selectFrom("integrationGrants")
      .selectAll()
      .where("ownerUserId", "=", input.ownerUserId)
      .where("revokedAt", "is", null)
      .orderBy("installationId", "asc")
      .orderBy("isDefault", "desc")
      .orderBy("alias", "asc")
      .execute();
    return rows.map(integrationGrantFromRow);
  }

  async isConnectionUsableForAccessRequest(input: {
    readonly connectionId: IntegrationConnectionId;
    readonly installationId: IntegrationInstallationId;
    readonly ownerUserId: UserId;
    readonly requestedServerId: IntegrationServerId | null;
  }): Promise<boolean> {
    const requestedServerId = input.requestedServerId;
    const [{ connections }, servers] = await Promise.all([
      this.authoritySnapshot(input.ownerUserId),
      this.database
        .selectFrom("integrationServers")
        .innerJoin(
          "integrationInstallations",
          "integrationInstallations.id",
          "integrationServers.installationId",
        )
        .select(["integrationServers.connectionRequirement", "integrationServers.id"])
        .where("integrationServers.installationId", "=", input.installationId)
        .where("integrationServers.status", "=", "active")
        .where("integrationInstallations.status", "=", "active")
        .$if(requestedServerId !== null, (query) =>
          query.where("integrationServers.id", "=", requestedServerId),
        )
        .execute(),
    ]);
    const connection = connections.find(({ id }) => id === input.connectionId);
    if (!connection) return false;
    return servers.some((server) =>
      isIntegrationConnectionEligible({
        connection,
        connectionRequirement: IntegrationConnectionRequirementSchema.parse(
          server.connectionRequirement,
        ),
      }),
    );
  }

  async revokeGrant(input: {
    readonly administration?: AdministrationCommandIdentity | undefined;
    readonly grantId: IntegrationGrant["id"];
    readonly ownerUserId: UserId;
    readonly requestId: string;
  }): Promise<void> {
    await commitPersonalMutation(this.database, async (transaction) =>
      administrationCommand(transaction, input.administration, async () => {
        const row = await transaction
          .updateTable("integrationGrants")
          .set({
            isDefault: false,
            revokedAt: new Date(),
            status: "revoked",
            updatedAt: new Date(),
          })
          .where("id", "=", input.grantId)
          .where("ownerUserId", "=", input.ownerUserId)
          .where("revokedAt", "is", null)
          .returning(["id", "installationId"])
          .executeTakeFirst();
        if (!row)
          throw new OpensteerError({ code: "not_found", message: "Integration grant not found" });
        await transaction
          .insertInto("securityAudit")
          .values({
            action: "integration.grant.revoked",
            actorSessionId: null,
            actorUserId: input.ownerUserId,
            id: createId("securityAudit"),
            metadata: jsonValue({ installationId: row.installationId }),
            requestId: input.requestId,
            targetId: row.id,
            targetType: "integration-grant",
          })
          .executeTakeFirstOrThrow();
      }),
    );
  }

  /**
   * What a requester under a connection's grant is shown of the person's device approvals: the
   * grant, and what the one rule lends it now (`grantedDeviceApprovals`). Null for the person's
   * own work and their own agents, which read nothing more.
   */
  /** What the one rule lends a connection's grant of the person's device approvals now. */
  grantedDeviceApprovals(ownerUserId: UserId, grant: AgentGrant) {
    return grantedDeviceApprovals(this.database, ownerUserId, grant);
  }

  async requesterShown(input: IntegrationRequester): Promise<IntegrationRequesterLent | null> {
    if (input.lent) return input.lent;
    const grant = await this.requesterGrant(input);
    return grant
      ? { grant, approvals: await grantedDeviceApprovals(this.database, input.ownerUserId, grant) }
      : null;
  }

  /** The external agent grant a requester works under; null for the person's own work. */
  async requesterGrant(input: IntegrationRequester) {
    if (!input.agentBindingId && !input.connectionId && !input.threadId) return null;
    return (
      (await resolveResourceAccess(this.database, requesterSubject(input))).execution
        .agentConnection?.grant ?? null
    );
  }

  async listCallableTools(
    input: IntegrationRequester,
  ): Promise<readonly CallableIntegrationTool[]> {
    // The caller's authority is read when the answer is returned, not when the read began: a
    // grant narrowed while the cache was being filled applies to this answer.
    const permitted = async (personal: readonly CallableIntegrationTool[]) => {
      const subject = requesterSubject(input);
      const lending = await resolveResourceAccess(this.database, subject);
      const connection = lending.execution.agentConnection;
      // A connected agent's access to what the person approved on their devices is the rule's
      // answer alone (`grantedDeviceApprovals`): the grants the person's own tasks hold on those
      // rows neither widen nor narrow it. Your own agents keep their grants and add no query.
      const tools = connection
        ? [
            ...personal.filter(({ server }) => server.connectionRequirement.kind !== "computer"),
            ...(await this.grantedApprovalTools(input, connection)),
          ]
        : personal;
      const targetIds = tools.flatMap(({ grant, server }) =>
        grant.connectionId && server.transport.type !== "runner" ? [grant.connectionId] : [],
      );
      const targets =
        connection && targetIds.length
          ? await integrationConnectionGrantTargets(this.database, [...new Set(targetIds)])
          : null;
      // Where the connection stands is read again after everything it judges was read, and only
      // that reading decides: a grant narrowed while the lending was read applies to this answer.
      // In one statement when nothing moved; admitted again in full when something did.
      const authority =
        !connection || (await connectionStandsAsAdmitted(this.database, lending.execution))
          ? lending
          : await resolveResourceAccess(this.database, subject);
      const grant = authority.execution.agentConnection?.grant;
      return tools.flatMap((tool) => {
        const write = integrationToolEffect(tool.tool.annotations) !== "read";
        if (authority.runAccess !== "read-write" && write) return [];
        if (grant?.scope !== "selected") return [tool];
        // Each tool's own effect is intersected with what the grant allows of its target.
        const target = tool.grant.connectionId ? targets?.get(tool.grant.connectionId) : undefined;
        const allowed =
          tool.server.transport.type === "runner"
            ? runnerTransportGrantAccess(grant, tool.server.id)
            : target
              ? agentGrantAccess(grant, target)
              : null;
        const access = intersectResourceAccess(tool.grant.access, allowed);
        if (access === null || (write && access !== "read-write")) return [];
        // The tool carries the access this reading gives it, never one read before it.
        return [
          access === tool.grant.access ? tool : { ...tool, grant: { ...tool.grant, access } },
        ];
      });
    };
    const scope = { ownerUserId: input.ownerUserId };
    for (;;) {
      const generation = await this.authorityGeneration(input.ownerUserId);
      const cached = this.#callableToolsCache.get({ ...scope, generation });
      if (cached) return permitted(cached);
      const [shared, runner] = await Promise.all([
        this.resolveCallableTools(input),
        this.resolveRunnerTools(input.ownerUserId),
      ]);
      const resolved = [...shared, ...runner];
      const verifiedGeneration = await this.authorityGeneration(input.ownerUserId);
      if (verifiedGeneration !== generation) continue;
      this.#callableToolsCache.set({ ...scope, generation }, resolved);
      return permitted(resolved);
    }
  }

  async getToolSchemas(toolId: IntegrationToolId): Promise<IntegrationToolSchemas | null> {
    const row = await this.database
      .selectFrom("integrationTools")
      .leftJoin("integrationToolDefinitions", (join) =>
        join
          .onRef("integrationToolDefinitions.serverId", "=", "integrationTools.serverId")
          .on(
            sql<boolean>`integration_tool_definitions.connection_id is not distinct from integration_tools.connection_id`,
          ),
      )
      .select([
        "integrationTools.inputSchema",
        "integrationTools.outputSchema",
        "integrationTools.schemaDigest",
        "integrationTools.status",
      ])
      .select(
        sql<IntegrationToolSchemas["definitions"]>`coalesce((
        select jsonb_object_agg(name, integration_tool_definitions.definitions -> name)
        from unnest(integration_tools.definition_names) as name
        where integration_tool_definitions.definitions ? name
      ), '{}'::jsonb)`.as("definitions"),
      )
      .where("integrationTools.id", "=", toolId)
      .executeTakeFirst();
    const stored =
      row ??
      (await this.database
        .selectFrom("pluginServerTools as tool")
        .leftJoin("pluginServerToolDefinitions as catalogue", (join) =>
          join
            .onRef("catalogue.pluginId", "=", "tool.pluginId")
            .onRef("catalogue.version", "=", "tool.version")
            .onRef("catalogue.generation", "=", "tool.generation"),
        )
        .select(["tool.inputSchema", "tool.outputSchema", "tool.schemaDigest", "tool.status"])
        .select(
          sql<IntegrationToolSchemas["definitions"]>`coalesce((
        select jsonb_object_agg(name, catalogue.definitions->name) from unnest(tool.definition_names) as name
        where catalogue.definitions ? name
      ), '{}'::jsonb)`.as("definitions"),
        )
        .where("tool.id", "=", toolId)
        .executeTakeFirst());
    if (!stored) return null;
    if (storedToolSchemaDigest(stored) !== stored.schemaDigest) {
      throw new OpensteerError({
        code: "conflict",
        message: "Integration operation changed; search again",
      });
    }
    return stored;
  }

  private async authorityGeneration(ownerUserId: UserId): Promise<number> {
    const row = await this.database
      .selectFrom("integrationAuthorityGenerations")
      .select("generation")
      .where("ownerUserId", "=", ownerUserId)
      .executeTakeFirst();
    return row?.generation ?? 0;
  }

  /**
   * The tools of what the person approved on their devices that a connected agent's grant covers
   * (`grantedDeviceApprovals`, the one rule for it), each lent by the connection's grant itself at
   * the access the rule gives it. They resolve through the same ceilings, the same eligibility and
   * the same filter as any other, under a grant id of this connection and approval that is never
   * stored and is the same on every read.
   */
  private async grantedApprovalTools(
    input: IntegrationRequester,
    connection: AgentConnectionAuthority,
  ): Promise<readonly CallableIntegrationTool[]> {
    const grants = await lentApprovalGrants(
      this.database,
      input.ownerUserId,
      connection,
      input.lent?.approvals,
    );
    return grants.length ? this.resolveCallableTools(input, grants) : [];
  }

  private async resolveRunnerTools(ownerId: UserId): Promise<readonly CallableIntegrationTool[]> {
    const rows = await this.database
      .selectFrom(placedRunnerPlugins(this.database).as("server"))
      .innerJoin("pluginServerTools as tool", (join) =>
        join
          .onRef("tool.pluginId", "=", "server.pluginId")
          .onRef("tool.version", "=", "server.version")
          .onRef("tool.generation", "=", "server.toolGeneration"),
      )
      .leftJoin("pluginAgentSettings as settings", (join) =>
        join
          .onRef("settings.pluginId", "=", "server.pluginId")
          .onRef("settings.ownerUserId", "=", "server.ownerId"),
      )
      .selectAll("server")
      .select([
        "tool.id as toolId",
        "tool.name as toolName",
        "tool.title",
        "tool.description",
        "tool.annotations",
        "tool.schemaDigest",
        "settings.access as pluginAccess",
      ])
      .where("server.ownerId", "=", ownerId)
      .where("server.status", "=", "active")
      .where("server.desiredState", "=", "running")
      .where("tool.status", "=", "active")
      .where("settings.access", "is distinct from", "off")
      .orderBy("server.name")
      .orderBy("tool.name")
      .execute();
    return rows.flatMap((row) => {
      const installation = IntegrationInstallationSchema.safeParse(row.source.installation).data;
      if (!installation || installation.status !== "active") return [];
      const access = row.pluginAccess === "read-only" ? ("read" as const) : ("read-write" as const);
      if (access === "read" && integrationToolEffect(row.annotations) !== "read") return [];
      return [
        {
          installation,
          grant: {
            access,
            alias: installation.title.slice(0, 80),
            connectionId: null,
            createdAt: installation.createdAt,
            id: sharedApprovalGrantId(ownerId, row.id),
            installationId: installation.id,
            isDefault: true,
            ownerUserId: ownerId,
            revokedAt: null,
            status: "active" as const,
          },
          server: IntegrationServerSchema.parse({
            id: row.id,
            installationId: row.installationId,
            name: row.name,
            status: row.status,
            statusDetail: row.statusDetail,
            connectionRequirement: row.connectionRequirement,
            toolGeneration: row.toolGeneration,
            updatedAt: row.updatedAt.toISOString(),
            transport: { type: "runner", runnerId: row.runnerId, launch: row.launch },
          }),
          tool: IntegrationToolSchema.parse({
            id: row.toolId,
            serverId: row.id,
            connectionId: null,
            name: row.toolName,
            title: row.title,
            description: row.description,
            annotations: row.annotations,
            schemaDigest: row.schemaDigest,
            status: "active",
          }),
        },
      ];
    });
  }

  private async resolveCallableTools(
    input: {
      readonly ownerUserId: UserId;
    },
    storedGrants?: readonly IntegrationGrant[],
  ): Promise<readonly CallableIntegrationTool[]> {
    const grants = storedGrants ?? (await this.listGrants(input));
    const activeGrants = grants.filter(({ status }) => status === "active");
    if (activeGrants.length === 0) return [];
    const rows = await this.database
      .selectFrom("integrationTools")
      .innerJoin("integrationServers", "integrationServers.id", "integrationTools.serverId")
      .innerJoin(
        "integrationInstallations",
        "integrationInstallations.id",
        "integrationServers.installationId",
      )
      .select(integrationToolListingColumns)
      .select([
        "integrationServers.id as joinedServerId",
        "integrationServers.connectionRequirement as joinedServerConnectionRequirement",
        "integrationServers.installationId as joinedInstallationId",
        "integrationServers.name as joinedServerName",
        "integrationServers.transport as joinedTransport",
        "integrationServers.status as joinedServerStatus",
        "integrationServers.statusDetail as joinedServerStatusDetail",
        "integrationServers.toolGeneration as joinedToolGeneration",
        "integrationServers.updatedAt as joinedServerUpdatedAt",
      ])
      .select([
        "integrationInstallations.id as joinedInstallationRecordId",
        "integrationInstallations.name as joinedInstallationName",
        "integrationInstallations.title as joinedInstallationTitle",
        "integrationInstallations.description as joinedInstallationDescription",
        "integrationInstallations.version as joinedInstallationVersion",
        "integrationInstallations.sourceKind as joinedInstallationSourceKind",
        "integrationInstallations.trust as joinedInstallationTrust",
        "integrationInstallations.manifest as joinedInstallationManifest",
        "integrationInstallations.provenance as joinedInstallationProvenance",
        "integrationInstallations.status as joinedInstallationStatus",
        "integrationInstallations.revision as joinedInstallationRevision",
        "integrationInstallations.createdAt as joinedInstallationCreatedAt",
        "integrationInstallations.updatedAt as joinedInstallationUpdatedAt",
      ])
      .where("integrationTools.status", "=", "active")
      .where("integrationServers.status", "=", "active")
      .where("integrationInstallations.status", "=", "active")
      .orderBy("integrationInstallations.name", "asc")
      .orderBy("integrationServers.name", "asc")
      .orderBy("integrationTools.name", "asc")
      .execute();
    const { connections } = await this.authoritySnapshot(input.ownerUserId);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const installationById = new Map(
      rows.map((row) => [row.joinedInstallationId, installationFromCallableToolRow(row)]),
    );
    const resolved = resolveEffectiveGrants({
      connections,
      installations: [...installationById.values()],
      ownerUserId: input.ownerUserId,
      storedGrants: grants,
      tools: rows.map((row) => ({
        ...toolFromRow(row),
        connectionRequirement: IntegrationConnectionRequirementSchema.parse(
          row.joinedServerConnectionRequirement,
        ),
        installationId: row.joinedInstallationId,
        serverStatus: row.joinedServerStatus,
      })),
    });
    return resolved.tools.map(({ grant, tool }) => callableToolFromRow(byId.get(tool.id)!, grant));
  }
}

type CallableToolJoinedRow = IntegrationToolListingRow & {
  readonly joinedInstallationCreatedAt: Date;
  readonly joinedInstallationDescription: string;
  readonly joinedInstallationId: IntegrationInstallationId;
  readonly joinedInstallationManifest: unknown;
  readonly joinedInstallationName: string;
  readonly joinedInstallationProvenance: unknown;
  readonly joinedInstallationRecordId: IntegrationInstallationId;
  readonly joinedInstallationRevision: number;
  readonly joinedInstallationSourceKind: IntegrationInstallation["sourceKind"];
  readonly joinedInstallationStatus: IntegrationInstallation["status"];
  readonly joinedInstallationTitle: string;
  readonly joinedInstallationTrust: IntegrationInstallation["trust"];
  readonly joinedInstallationUpdatedAt: Date;
  readonly joinedInstallationVersion: string | null;
  readonly joinedServerConnectionRequirement: unknown;
  readonly joinedServerId: IntegrationServerId;
  readonly joinedServerName: string;
  readonly joinedServerStatus: IntegrationServer["status"];
  readonly joinedServerStatusDetail: string | null;
  readonly joinedServerUpdatedAt: Date;
  readonly joinedToolGeneration: number;
  readonly joinedTransport: unknown;
};

/** A computer app's installation names exactly one computer server for its own definition. */
function validateInstallation(input: {
  readonly installation: Omit<IntegrationInstallation, "createdAt" | "revision" | "updatedAt">;
  readonly servers: readonly DiscoveredIntegrationServer[];
}): void {
  const computerServers = input.servers.filter(({ transport }) => transport.type === "computer");
  const computerRequirementServers = input.servers.filter(({ connectionRequirement }) => {
    const parsed = IntegrationConnectionRequirementSchema.safeParse(connectionRequirement);
    return parsed.success && parsed.data.kind === "computer";
  });
  const parsedDefinition = IntegrationDefinitionSummarySchema.safeParse(
    input.installation.manifest.definition,
  );
  if (
    computerServers.length > 0 ||
    computerRequirementServers.length > 0 ||
    parsedDefinition.data?.adapter === "computer"
  ) {
    if (!parsedDefinition.success || parsedDefinition.data.adapter !== "computer") {
      throw invalidAdapterInstallation(
        "A computer server requires one verified computer app definition",
      );
    }
    if (input.servers.length !== 1 || computerServers.length !== 1) {
      throw invalidAdapterInstallation("A computer app requires exactly one computer server");
    }
    const server = computerServers[0]!;
    const requirement = IntegrationConnectionRequirementSchema.parse(server.connectionRequirement);
    if (
      server.transport.type !== "computer" ||
      server.transport.definitionId !== parsedDefinition.data.id ||
      requirement.kind !== "computer" ||
      requirement.definitionId !== parsedDefinition.data.id
    ) {
      throw invalidAdapterInstallation("A computer server must match its installation definition");
    }
    if (server.catalog?.tools.length) {
      throw invalidAdapterInstallation("A computer server cannot carry server-level tools");
    }
  }
}

function invalidAdapterInstallation(message: string, cause?: unknown): OpensteerError {
  return new OpensteerError({ cause, code: "bad_request", message });
}

function callableToolFromRow(
  row: CallableToolJoinedRow,
  grant: EffectiveIntegrationGrant,
): CallableIntegrationTool {
  return {
    grant,
    installation: installationFromCallableToolRow(row),
    server: IntegrationServerSchema.parse({
      connectionRequirement: row.joinedServerConnectionRequirement,
      id: row.joinedServerId,
      installationId: row.joinedInstallationId,
      name: row.joinedServerName,
      status: row.joinedServerStatus,
      statusDetail: row.joinedServerStatusDetail,
      toolGeneration: row.joinedToolGeneration,
      transport: row.joinedTransport,
      updatedAt: row.joinedServerUpdatedAt.toISOString(),
    }),
    tool: toolFromRow(row),
  };
}

function installationFromCallableToolRow(row: CallableToolJoinedRow): IntegrationInstallation {
  return IntegrationInstallationSchema.parse({
    createdAt: row.joinedInstallationCreatedAt.toISOString(),
    description: row.joinedInstallationDescription,
    id: row.joinedInstallationRecordId,
    manifest: row.joinedInstallationManifest,
    name: row.joinedInstallationName,
    provenance: row.joinedInstallationProvenance,
    revision: row.joinedInstallationRevision,
    sourceKind: row.joinedInstallationSourceKind,
    status: row.joinedInstallationStatus,
    title: row.joinedInstallationTitle,
    trust: row.joinedInstallationTrust,
    updatedAt: row.joinedInstallationUpdatedAt.toISOString(),
    version: row.joinedInstallationVersion,
  });
}

/**
 * Rebuilds the definition an installation was materialized from. The public manifest carries every
 * catalog fact except adapter configuration — the installations table forbids it there — so the
 * host-private snapshot supplies that half, and the two together are the same definition shape the
 * static catalog exposes.
 */
function installationFromRow(
  row: Selectable<IntegrationInstallationTable>,
): IntegrationInstallation {
  return IntegrationInstallationSchema.parse({
    createdAt: row.createdAt.toISOString(),
    description: row.description,
    id: row.id,
    pluginId: row.pluginId,
    manifest: row.manifest,
    name: row.name,
    provenance: row.provenance,
    revision: row.revision,
    sourceKind: row.sourceKind,
    status: row.status,
    title: row.title,
    trust: row.trust,
    updatedAt: row.updatedAt.toISOString(),
    version: row.version,
  });
}

function serverFromRow(row: Selectable<IntegrationServerTable>): IntegrationServer {
  return IntegrationServerSchema.parse({
    connectionRequirement: row.connectionRequirement,
    id: row.id,
    installationId: row.installationId,
    name: row.name,
    status: row.status,
    statusDetail: row.statusDetail,
    toolGeneration: row.toolGeneration,
    transport: row.transport,
    updatedAt: row.updatedAt.toISOString(),
  });
}

function toolFromRow(row: IntegrationToolListingRow): IntegrationTool {
  return IntegrationToolSchema.parse({
    annotations: row.annotations,
    connectionId: row.connectionId,
    description: row.description,
    id: row.id,
    name: row.name,
    schemaDigest: row.schemaDigest,
    serverId: row.serverId,
    status: row.status,
    title: row.title,
  });
}

async function reconcileComputerConnectionToolsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly definitionId: string;
    readonly tools: (
      connectionId: IntegrationConnectionId,
      access: IntegrationAccess,
    ) => readonly IntegrationToolMaterial[];
  },
): Promise<void> {
  const server = await transaction
    .selectFrom("integrationServers")
    .innerJoin(
      "integrationInstallations",
      "integrationInstallations.id",
      "integrationServers.installationId",
    )
    .selectAll("integrationServers")
    .where("integrationInstallations.status", "=", "active")
    .where("integrationServers.status", "=", "active")
    .where(
      sql<boolean>`integration_installations.manifest -> 'definition' ->> 'id' = ${input.definitionId}`,
    )
    .orderBy("integrationServers.id", "asc")
    .forNoKeyUpdate("integrationServers")
    .executeTakeFirst();
  if (!server) {
    throw new OpensteerError({ code: "not_found", message: "Computer app is not installed" });
  }
  const transport = IntegrationServerSchema.shape.transport.parse(server.transport);
  const requirement = IntegrationConnectionRequirementSchema.parse(server.connectionRequirement);
  if (
    transport.type !== "computer" ||
    transport.definitionId !== input.definitionId ||
    requirement.kind !== "computer" ||
    requirement.definitionId !== input.definitionId
  ) {
    throw new OpensteerError({
      code: "conflict",
      message: "Installed computer app server does not match its definition",
    });
  }
  const connections = await transaction
    .selectFrom("integrationConnections")
    .select(["computerAccess", "computerBlockedAt", "id"])
    .where("connectionKind", "=", "computer")
    .where("integrationDefinitionId", "=", input.definitionId)
    .where("integrationServerId", "=", server.id)
    .where("status", "!=", "revoked")
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  const now = new Date();
  if (connections.length > 0) {
    await transaction
      .selectFrom("integrationTools")
      .select("id")
      .where("serverId", "=", server.id)
      .where(
        "connectionId",
        "in",
        connections.map(({ id }) => id),
      )
      .orderBy("id", "asc")
      // FOR UPDATE: reconciliation deletes missing computer tools in every connection scope.
      .forUpdate()
      .execute();
    await lockToolDefinitionsInTransaction(transaction, [server.id]);
  }
  for (const connection of connections) {
    if (!connection.computerAccess) throw new Error("Computer connection has no access ceiling");
    await upsertConnectionTools(
      transaction,
      server.id,
      connection.id,
      {
        definitions: {},
        tools:
          connection.computerBlockedAt === null
            ? input.tools(connection.id, connection.computerAccess)
            : [],
      },
      now,
      "delete",
    );
  }
}

export async function upsertConnectionTools(
  transaction: Transaction<DatabaseSchema>,
  serverId: IntegrationServerId,
  connectionId: IntegrationConnectionId,
  catalog: IntegrationToolCatalog,
  now: Date,
  missing: "delete" | "disable" = "disable",
): Promise<void> {
  const material = await prepareToolCatalog(transaction, catalog, serverId, connectionId);
  const existing = await transaction
    .selectFrom("integrationTools")
    .select(["id", "name"])
    .where("serverId", "=", serverId)
    .where("connectionId", "=", connectionId)
    .orderBy("id", "asc")
    .$call((query) =>
      // FOR UPDATE: Tool reconciliation deletes missing tools when requested.
      missing === "delete" ? query.forUpdate() : query.forNoKeyUpdate(),
    )
    .execute();
  const byName = new Map(existing.map((tool) => [tool.name, tool]));
  const retained: IntegrationToolId[] = [];
  for (const tool of material.tools) {
    if (tool.connectionId !== connectionId) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Integration tool ${tool.name} is not scoped to its exact connection`,
      });
    }
    const current = byName.get(tool.name);
    const id = current?.id ?? tool.id;
    retained.push(id);
    const values = {
      annotations: jsonValue(tool.annotations),
      connectionId,
      definitionNames: [...tool.definitionNames],
      description: tool.description,
      inputSchema: jsonValue(tool.inputSchema),
      outputSchema: tool.outputSchema === null ? null : jsonValue(tool.outputSchema),
      schemaDigest: tool.schemaDigest,
      status: tool.status,
      title: tool.title,
      updatedAt: now,
    };
    if (current) {
      await transaction
        .updateTable("integrationTools")
        .set(values)
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    } else {
      await transaction
        .insertInto("integrationTools")
        .values({ ...values, id, name: tool.name, serverId })
        .executeTakeFirstOrThrow();
    }
  }
  if (missing === "delete") {
    await transaction
      .deleteFrom("integrationTools")
      .where("serverId", "=", serverId)
      .where("connectionId", "=", connectionId)
      .$if(retained.length > 0, (builder) => builder.where("id", "not in", retained))
      .execute();
  } else {
    await transaction
      .updateTable("integrationTools")
      .set({ status: "disabled", updatedAt: now })
      .where("serverId", "=", serverId)
      .where("connectionId", "=", connectionId)
      .$if(retained.length > 0, (builder) => builder.where("id", "not in", retained))
      .execute();
  }
  await lockToolDefinitionsInTransaction(transaction, [serverId], connectionId);
  await writeToolDefinitionsInTransaction(transaction, {
    connectionId,
    definitions: material.definitions,
    now,
    serverId,
  });
}

async function prepareToolCatalog(
  transaction: Transaction<DatabaseSchema>,
  catalog: IntegrationToolCatalog,
  serverId: IntegrationServerId,
  connectionId: IntegrationConnectionId | null,
): Promise<ReturnType<typeof materializeToolCatalog>> {
  const tools = catalog.tools.map((tool) => {
    const annotationTitle = tool.annotations?.title;
    const title =
      typeof tool.title === "string"
        ? outsideName(tool.title, 160) ||
          (typeof tool.name === "string" ? outsideName(tool.name, 160) : "") ||
          "Tool"
        : tool.title;
    const annotations =
      typeof annotationTitle === "string"
        ? { ...tool.annotations, title: outsideName(annotationTitle, 160) || title }
        : tool.annotations;
    const parsed = IntegrationToolMaterialSchema.safeParse({ ...tool, annotations, title });
    if (!parsed.success) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Integration tool ${tool.name} on server ${serverId} is invalid: ${parsed.error.message}`,
      });
    }
    if (Buffer.byteLength(parsed.data.name, "utf8") > 512) {
      throw new OpensteerError({
        code: "bad_request",
        message: `Integration tool ${tool.name} on server ${serverId} has a name exceeding 512 bytes`,
      });
    }
    return parsed.data;
  });
  try {
    const definitions = Object.fromEntries(
      Object.entries(
        IntegrationToolMaterialSchema.shape.inputSchema.parse(catalog.definitions),
      ).map(([name, definition]) => [
        name,
        IntegrationToolMaterialSchema.shape.inputSchema.parse(definition),
      ]),
    );
    if (
      Object.keys(definitions).length > 0 &&
      tools.some((tool) => tool.connectionId !== connectionId)
    ) {
      throw new TypeError("A shared catalog must contain only tools in its exact connection scope");
    }
    const material = materializeToolCatalog({ definitions, tools });
    // jsonb text adds spaces and expands numbers; measure its actual representation
    // before any write so a PostgreSQL CHECK is never the first size guard.
    const documents = [
      material.definitions,
      ...material.tools.flatMap((tool) => [tool.inputSchema, tool.outputSchema, tool.annotations]),
    ];
    const sizes = await sql<{ bytes: number; ordinal: number }>`
      select octet_length(value::text) as bytes, ordinality::integer as ordinal
      from jsonb_array_elements(${jsonValue(documents)}) with ordinality
    `.execute(transaction);
    for (const { bytes, ordinal } of sizes.rows) {
      const limit = ordinal === 1 ? 8_388_608 : (ordinal - 2) % 3 === 2 ? 65_536 : 1_048_576;
      if (bytes <= limit) continue;
      const tool = material.tools[Math.floor((ordinal - 2) / 3)];
      throw new OpensteerError({
        code: "bad_request",
        message:
          ordinal === 1
            ? `Integration server ${serverId} definitions exceed ${limit} bytes`
            : `Integration tool ${tool!.name} on server ${serverId} exceeds the ${limit} byte document limit`,
      });
    }
    return material;
  } catch (error) {
    if (error instanceof OpensteerError) throw error;
    throw new OpensteerError({
      code: "bad_request",
      message: `Integration server ${serverId} has invalid tool material: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

async function lockToolDefinitionsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  serverIds: readonly IntegrationServerId[],
  connectionId?: IntegrationConnectionId | null,
): Promise<void> {
  // Nullable scope identities have no primary key; ctid orders the existing rows.
  await transaction
    .selectFrom("integrationToolDefinitions")
    .select("serverId")
    .where("serverId", "in", [...serverIds])
    .$if(connectionId !== undefined, (query) =>
      query.where("connectionId", connectionId === null ? "is" : "=", connectionId!),
    )
    .orderBy(sql`ctid`)
    // FOR UPDATE: scope replacement deletes a document when no shared definitions remain.
    .forUpdate()
    .execute();
}

async function writeToolDefinitionsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly connectionId: IntegrationConnectionId | null;
    readonly definitions: IntegrationToolCatalog["definitions"];
    readonly now: Date;
    readonly serverId: IntegrationServerId;
  },
): Promise<void> {
  if (Object.keys(input.definitions).length === 0) {
    await transaction
      .deleteFrom("integrationToolDefinitions")
      .where("serverId", "=", input.serverId)
      .where("connectionId", input.connectionId === null ? "is" : "=", input.connectionId)
      .execute();
    return;
  }
  await transaction
    .insertInto("integrationToolDefinitions")
    .values({
      connectionId: input.connectionId,
      definitions: jsonValue(input.definitions),
      serverId: input.serverId,
      updatedAt: input.now,
    })
    .onConflict((conflict) =>
      conflict
        .columns(["serverId", "connectionId"])
        .doUpdateSet({ definitions: jsonValue(input.definitions), updatedAt: input.now }),
    )
    .execute();
}

async function markNeedsAttentionInTransaction(
  transaction: Transaction<DatabaseSchema>,
  installationId: IntegrationInstallationId,
  reason: string,
): Promise<void> {
  const now = new Date();
  await transaction
    .updateTable("integrationInstallations")
    .set({ status: "needs-attention", updatedAt: now })
    .where("id", "=", installationId)
    .where("status", "!=", "needs-attention")
    .execute();
  await transaction
    .updateTable("integrationServers")
    .set({ status: "needs-attention", statusDetail: reason, updatedAt: now })
    .where("installationId", "=", installationId)
    .where((eb) =>
      eb.or([
        eb("status", "!=", "needs-attention"),
        eb("statusDetail", "is distinct from", reason),
      ]),
    )
    .execute();
}

/** A tool that records its target is that operation, whatever it is named. */
function toolIdentity(tool: {
  readonly connectionId: IntegrationConnectionId | null;
  readonly name: string;
  readonly target?: Readonly<Record<string, unknown>> | null | undefined;
}): string {
  return `${tool.connectionId ?? "deployment"}\0${
    tool.target ? `target\0${canonicalJson(tool.target)}` : `name\0${tool.name}`
  }`;
}

/** The computer that runs a server, or null for one the Host reaches itself. */
function runnerOf(transport: unknown): string | null {
  return isRecord(transport) &&
    transport.type === "runner" &&
    typeof transport.runnerId === "string"
    ? transport.runnerId
    : null;
}

export function forbidden(message: string): OpensteerError {
  return new OpensteerError({ code: "forbidden", message });
}

/**
 * Replaces one server's tools with what it just listed. A tool keeps its row
 * across listings by the operation it runs when its adapter says which, and
 * otherwise by its name, so tool refs to it survive; one it no longer lists is
 * disabled rather than deleted.
 */
export async function replaceServerToolsInTransaction(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly now: Date;
    readonly serverId: IntegrationServerId;
    readonly catalog: IntegrationToolCatalog;
  },
): Promise<void> {
  const material = await prepareToolCatalog(transaction, input.catalog, input.serverId, null);
  const existingTools = await transaction
    .selectFrom("integrationTools")
    .select(["id", "connectionId", "name", "target"])
    .where("serverId", "=", input.serverId)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  const toolByIdentity = new Map(existingTools.map((tool) => [toolIdentity(tool), tool]));
  // A name belongs to one active tool, and a listing can move it to another
  // operation, so no tool stays active while the others take their names.
  await transaction
    .updateTable("integrationTools")
    .set({ status: "disabled", updatedAt: input.now })
    .where("serverId", "=", input.serverId)
    .where("status", "=", "active")
    .execute();
  for (const tool of material.tools) {
    const currentTool = toolByIdentity.get(toolIdentity(tool));
    const values = {
      annotations: jsonValue(tool.annotations),
      connectionId: tool.connectionId,
      definitionNames: [...tool.definitionNames],
      description: tool.description,
      inputSchema: jsonValue(tool.inputSchema),
      name: tool.name,
      outputSchema: tool.outputSchema === null ? null : jsonValue(tool.outputSchema),
      schemaDigest: tool.schemaDigest,
      status: tool.status,
      target: tool.target === undefined ? null : jsonValue(tool.target),
      title: tool.title,
      updatedAt: input.now,
    };
    if (currentTool) {
      await transaction
        .updateTable("integrationTools")
        .set(values)
        .where("id", "=", currentTool.id)
        .executeTakeFirstOrThrow();
    } else {
      await transaction
        .insertInto("integrationTools")
        .values({ ...values, id: tool.id, serverId: input.serverId })
        .executeTakeFirstOrThrow();
    }
  }
  await lockToolDefinitionsInTransaction(transaction, [input.serverId]);
  await transaction
    .deleteFrom("integrationToolDefinitions")
    .where("serverId", "=", input.serverId)
    .where("connectionId", "is not", null)
    .execute();
  await writeToolDefinitionsInTransaction(transaction, {
    connectionId: null,
    definitions: material.definitions,
    now: input.now,
    serverId: input.serverId,
  });
}

export async function replaceRunnerPluginTools(
  transaction: Transaction<DatabaseSchema>,
  input: {
    pluginId: string;
    version: number;
    generation: number;
    serverId: IntegrationServerId;
    catalog: IntegrationToolCatalog;
    now: Date;
  },
) {
  const material = await prepareToolCatalog(transaction, input.catalog, input.serverId, null);
  const existing = await transaction
    .selectFrom("pluginServerTools")
    .select(["id", "name", "target"])
    .where("pluginId", "=", input.pluginId)
    .orderBy("id", "asc")
    .forNoKeyUpdate()
    .execute();
  const byIdentity = new Map(
    existing.map((tool) => [toolIdentity({ ...tool, connectionId: null }), tool.id]),
  );
  await transaction
    .updateTable("pluginServerTools")
    .set({ status: "disabled", updatedAt: input.now })
    .where("pluginId", "=", input.pluginId)
    .where("status", "=", "active")
    .execute();
  for (const tool of material.tools) {
    const values = {
      pluginId: input.pluginId,
      version: input.version,
      generation: input.generation,
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: jsonValue(tool.inputSchema),
      outputSchema: tool.outputSchema && jsonValue(tool.outputSchema),
      annotations: jsonValue(tool.annotations),
      schemaDigest: tool.schemaDigest,
      definitionNames: [...tool.definitionNames],
      target: tool.target ? jsonValue(tool.target) : null,
      status: tool.status,
      updatedAt: input.now,
    };
    const id = byIdentity.get(toolIdentity(tool));
    if (id) {
      await transaction.updateTable("pluginServerTools").set(values).where("id", "=", id).execute();
    } else {
      await transaction
        .insertInto("pluginServerTools")
        .values({ ...values, id: tool.id, createdAt: input.now })
        .execute();
    }
  }
  await transaction
    .insertInto("pluginServerToolDefinitions")
    .values({
      pluginId: input.pluginId,
      version: input.version,
      generation: input.generation,
      definitions: jsonValue(material.definitions),
      updatedAt: input.now,
    })
    .onConflict((conflict) =>
      conflict
        .columns(["pluginId", "version", "generation"])
        .doUpdateSet({ definitions: jsonValue(material.definitions), updatedAt: input.now }),
    )
    .execute();
}

/** The grants a connection's grant lends of the person's device approvals; never stored. */
async function lentApprovalGrants(
  database: Kysely<DatabaseSchema>,
  ownerUserId: UserId,
  connection: AgentConnectionAuthority,
  /** What the caller already read of the rule for this call. */
  lent?: readonly GrantedDeviceApproval[],
): Promise<IntegrationGrant[]> {
  return (lent ?? (await grantedDeviceApprovals(database, ownerUserId, connection.grant))).map(
    (approval) => ({
      access: approval.access,
      alias: outsideName(approval.displayName, 80) || "App",
      connectionId: approval.id,
      createdAt: approval.createdAt.toISOString(),
      id: sharedApprovalGrantId(connection.agentConnectionId, approval.id),
      installationId: approval.installationId,
      isDefault: false,
      ownerUserId,
      revokedAt: null,
      status: "active",
    }),
  );
}

/**
 * The id a connected agent's grant lends one device approval (an app, a phone screen, a data app) under: a grant id, the
 * same for the same connection and approval on every read, and never a stored grant's.
 */
export function sharedApprovalGrantId(
  agentConnectionId: string,
  approvalId: string,
): IntegrationGrantId {
  const hex = createHash("sha256")
    .update(`agent-connection-approval:${agentConnectionId}:${approvalId.toLowerCase()}`)
    .digest("hex");
  const variant = ((Number.parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return IntegrationGrantIdSchema.parse(
    `igr_${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
  );
}
