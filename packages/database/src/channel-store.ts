import { messagesSourceOn, messagesHeld } from "./connection-liveness.js";
import { assertPluginAllowed, chatRefusals, refusedChatAccounts } from "./plugin-company.js";
import { outsideName } from "@opensteer/shared/outsideName";
import { commitPersonalMutation } from "./personal-mutation.js";
import {
  administrationCommand,
  type AdministrationCommandIdentity,
} from "./administration-command.js";
import { jsonValue } from "./store-primitives.js";
import { storableJson } from "./storable-json.js";
import { deliveryLeaseDeadline, openDeliveryProbe } from "./delivery-claim-reads.js";
import {
  agentsHeld,
  chatAccountState,
  connectionState,
  liveConnection,
} from "./connection-liveness.js";
import { noticeDeadChatMessage } from "./bridge-ingress.js";
import { createHash, randomBytes } from "node:crypto";
import {
  ChannelAccountSchema,
  ChannelDashboardSchema,
  ChannelDeliverySchema,
  ChannelProviderManifestSchema,
  ChannelProviderSchema,
  ChannelTransportKindSchema,
  IntegrationConnectionSchema,
  NormalizedChannelEventSchema,
  channelProviderCatalog,
  createChannelId,
  type ChannelAccount,
  type ChannelAccountId,
  type ChannelComputer,
  type ChannelDelivery,
  type ChannelDeliveryId,
  type ChannelIngressId,
  type ChannelProvider,
  type ChannelProviderManifest,
  type ChannelRuntimeCapability,
  type ChannelTransportKind,
  type IntegrationConnectionId,
  type NormalizedChannelEvent,
} from "@opensteer/channel-core";
import type { MacAppLaunch } from "@opensteer/integration-core/local-mcp";
import type { IntegrationConnectionMethod } from "@opensteer/integration-core/models";
import {
  chatAddRefusals,
  OpensteerError,
  type CredentialId,
  type RunnerId,
  type UserId,
} from "@opensteer/core";
import { type Kysely, type Selectable, sql, type Transaction } from "kysely";
import type { PluginServerDescriptor } from "./plugin-server-store.js";
import type { ChannelAccountTable, DatabaseSchema, ChannelConnectionTable } from "./schema.js";
import { assertPersonalOwner } from "./private-resource-owner.js";
import { defaultPluginRules, installationRule } from "./plugin-rule-store.js";

import { channelSource, revokeChannelConnectionsInTransaction } from "./channel-deliveries.js";
import type {} from "./run-grants.js";
import {
  assertHomeMayStartWork,
  assertHomeTakesChanges,
  homeWorkHeldAtClaim,
} from "./resource-access.js";

export interface CreateChannelConnectionInput {
  readonly account: {
    readonly displayName: string;
    readonly externalAccountId: string;
    readonly handle?: string | null;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly routingMode: "dedicated" | "shared";
  };
  readonly connection: {
    readonly capabilities?: readonly string[];
    readonly connectionMethod: IntegrationConnectionMethod;
    readonly displayName: string;
    readonly externalIdentityId?: string | null;
    readonly externalTenantId?: string | null;
    readonly provider: ChannelProvider;
    readonly runnerId: RunnerId;
    /** For a computer transport, the app connection it is a use of. */
    readonly pluginInstallationId?: string;
    readonly transportKind: ChannelTransportKind;
  };
  readonly createdBy: UserId;
  /** Null for a computer transport, which is reached through its computer. */
  readonly credential: {
    readonly encryptedPayload: Buffer;
    readonly encryptionKeyVersion: number;
    readonly id: CredentialId;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly name: string;
    readonly ownerId: UserId;
    readonly provider: string;
  } | null;
}

export interface ClaimedIngress {
  readonly accountId: ChannelAccountId;
  readonly claimToken: string;
  /** Null for one this Home cannot read, as another version may have kept it: deciding it ignores it. */
  readonly event: NormalizedChannelEvent | null;
  readonly id: ChannelIngressId;
  readonly receivedAt: Date;
}

interface ClaimedDeliveryRecord {
  readonly claimToken: string;
  readonly connection: {
    readonly connectionId: IntegrationConnectionId;
    /** Null for a computer transport, which holds no secret. */
    readonly credentialId: CredentialId | null;
    readonly ownerUserId: UserId;
    readonly provider: ChannelProvider;
    readonly runnerId: RunnerId;
  };
  readonly delivery: ChannelDelivery;
  readonly destination: {
    readonly externalConversationId: string;
    readonly externalScopeId: string | null;
    readonly externalThreadId: string | null;
    readonly externalUserId: string | null;
  };
  readonly externalAccountId: string;
  /** The previous attempt lost its outcome, so the provider may already hold this message. */
}

const atIngressLaneHead = sql<boolean>`not exists (
  select 1 from public.channel_ingress_events ahead
  where ahead.lane_key = claimable.lane_key
    and (
      ahead.status = 'leased'
      or (ahead.status = 'pending' and ahead.received_at < claimable.received_at)
    )
)`;
/**
 * The message waits, unclaimed, and is decided once its chat is back: asked of the one state
 * function. It waits while a chat on its account is waiting, or, on an account that is itself
 * waiting, while a code to link "me" there is live (a code is redeemed only on a connected
 * account). When every chat on the account has ended and no code waits, it is decided now, and
 * ignored with the rest. So does one on an account whose plugin the company keeps from running.
 */
function ingressWaiting(
  database: Kysely<DatabaseSchema>,
  refused: Awaited<ReturnType<typeof refusedChatAccounts>>,
) {
  const kept = refused.length ? sql` or claimable.account_id = any(${refused}::text[])` : sql``;
  return sql<boolean>`(exists (
      select 1 from agent_connections
      where agent_connections.bridge_account_id = claimable.account_id
        and agent_connections.revoked_at is null
        and ${connectionState(database)} = 'waiting')
    or (${chatAccountState(sql.ref("claimable.account_id"))} = 'waiting' and exists (
      select 1 from bridge_link_codes held_code
      where held_code.account_id = claimable.account_id
        and held_code.consumed_at is null and held_code.expires_at > now()))${kept})`;
}
const retentionMs = 7 * 24 * 60 * 60 * 1_000;
const deliveryAttemptCeiling = 20;
const ingressAttemptCeiling = 20;
/**
 * How soon a deferred event is looked at again; the wait is for a computer,
 * not a fix. A message somebody just sent is polled quickly because they are
 * still watching for the answer; one that has been waiting a while is polled
 * gently, because nobody is helped by a tight loop for the rest of the hour.
 */
const ingressDeferralRetryMs = 5_000;
const ingressDeferralSlowRetryMs = 30_000;
/** How long a message stays "just sent" for the purpose of that cadence. */
const ingressDeferralFreshMs = 60_000;

/**
 * Exponential with full respect for a provider's own `Retry-After`, jittered
 * so a burst of failures from one outage does not return as a synchronized
 * burst of retries.
 */
export function channelRetryDelayMs(attempts: number, retryAfterMs: number | null): number {
  const exponential = Math.min(5_000 * 2 ** Math.max(0, attempts - 1), 600_000);
  const base = Math.max(retryAfterMs ?? 0, exponential);
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

const appLaunch = (server: PluginServerDescriptor | null | undefined) =>
  server?.kind === "app" ? server.launch : undefined;

export class ChannelStore {
  readonly #database: Kysely<DatabaseSchema>;

  constructor(database: Kysely<DatabaseSchema>) {
    this.#database = database;
  }

  async dashboard(
    ownerUserId: UserId,
    providers: readonly ChannelProviderManifest[],
    connectedRunnerIds: readonly RunnerId[],
    computers: readonly ChannelComputer[] = [],
  ): Promise<ReturnType<typeof ChannelDashboardSchema.parse>> {
    const [connections, accounts, attention] = await Promise.all([
      this.#database
        .selectFrom("channelConnections")
        .selectAll()
        .where("ownerUserId", "=", ownerUserId)
        .where("status", "!=", "revoked")
        .orderBy("updatedAt", "desc")
        .limit(500)
        .execute(),
      this.#database
        .selectFrom("channelAccounts")
        .innerJoin("channelConnections", "channelConnections.id", "channelAccounts.connectionId")
        .selectAll("channelAccounts")
        .where("channelConnections.ownerUserId", "=", ownerUserId)
        .where("channelAccounts.status", "!=", "revoked")
        .orderBy("channelAccounts.updatedAt", "desc")
        .limit(500)
        .execute(),
      this.#database
        .selectFrom("bridgeDeliveries")
        .innerJoin("channelAccounts", "channelAccounts.id", "bridgeDeliveries.accountId")
        .innerJoin("channelConnections", "channelConnections.id", "channelAccounts.connectionId")
        .select(({ fn }) => fn.countAll<string>().as("count"))
        .where("channelConnections.ownerUserId", "=", ownerUserId)
        .where("bridgeDeliveries.status", "in", ["unknown", "dead"])
        .executeTakeFirstOrThrow(),
    ]);
    // Who "me" is on each of the person's accounts: the one identity linked to them.
    const me = accounts.length
      ? await this.#database
          .selectFrom("channelIdentities")
          .select(["accountId", "displayName", "externalUserId"])
          .where(
            "accountId",
            "in",
            accounts.map(({ id }) => id),
          )
          .where("status", "=", "linked")
          .where("linkedUserId", "=", ownerUserId)
          .orderBy("accountId")
          .execute()
      : [];
    const refusals = await chatRefusals(this.#database, connections);
    return ChannelDashboardSchema.parse({
      // Routes and approvals are gone: what a chat may do is its connection, listed with the
      // connected agents. The rows the previous image wrote are never read again.
      accounts: accounts.map(channelAccountFromRow),
      computers,
      me,
      connections: connections.map((connection) =>
        integrationConnectionFromRow(
          connection,
          connection.runnerId !== null && connectedRunnerIds.includes(connection.runnerId),
          refusals.get(connection.pluginInstallationId),
        ),
      ),
      deliveriesNeedingAttention: safeCount(attention.count),
      providers: providers.map((provider) => ChannelProviderManifestSchema.parse(provider)),
    });
  }

  /**
   * A provider account, and nothing that decides who may use it: that is a bridge's, chosen on
   * its consent. "Me" on the account is linked by the person sending a code from it.
   */
  async createConnection(input: CreateChannelConnectionInput): Promise<{
    readonly account: ChannelAccount;
    readonly connection: ReturnType<typeof IntegrationConnectionSchema.parse>;
  }> {
    return commitPersonalMutation(this.#database, async (transaction) => {
      const externalIdentityId = input.connection.externalIdentityId ?? null;
      if (externalIdentityId) {
        const identityKey = JSON.stringify([
          input.connection.provider,
          input.connection.externalTenantId ?? null,
          externalIdentityId,
        ]);
        await sql`select pg_advisory_xact_lock(hashtextextended(${identityKey}, 0))`.execute(
          transaction,
        );
      }
      await assertPersonalOwner(transaction, input.createdBy);
      if (input.connection.transportKind === "computer") {
        if (input.credential !== null) {
          throw new OpensteerError({
            code: "bad_request",
            message: "A channel reached through a computer takes no credentials",
          });
        }
        await requireComputerChannelSource(transaction, {
          createdBy: input.createdBy,
          provider: input.connection.provider,
          runnerId: input.connection.runnerId,
          pluginInstallationId: input.connection.pluginInstallationId ?? null,
        });
      } else if (
        input.credential === null ||
        input.credential.ownerId !== input.createdBy ||
        input.credential.provider !== `channel:${input.connection.provider}`
      ) {
        throw new OpensteerError({
          code: "forbidden",
          message: "Channel credential is unavailable",
        });
      }
      if (externalIdentityId) {
        const claimed = await transaction
          .selectFrom("channelConnections")
          .select("id")
          .where("provider", "=", input.connection.provider)
          .where(
            sql<boolean>`external_tenant_id is not distinct from ${input.connection.externalTenantId ?? null}`,
          )
          .where("externalIdentityId", "=", externalIdentityId)
          .where("status", "!=", "revoked")
          .executeTakeFirst();
        if (claimed) {
          throw new OpensteerError({
            code: "conflict",
            message: "This provider bot identity is already connected to Opensteer",
          });
        }
      }
      const now = new Date();
      if (input.credential) {
        await transaction
          .insertInto("credentials")
          .values({
            encryptedPayload: input.credential.encryptedPayload,
            encryptionKeyVersion: input.credential.encryptionKeyVersion,
            id: input.credential.id,
            metadata: jsonValue(input.credential.metadata ?? {}),
            name: input.credential.name,
            ownerId: input.credential.ownerId,
            provider: input.credential.provider,
            updatedAt: now,
          })
          .executeTakeFirstOrThrow();
      }
      const connectionRow = await transaction
        .insertInto("channelConnections")
        .values({
          accountIdentifier: null,
          capabilities: jsonValue(input.connection.capabilities ?? []),
          runnerId: input.connection.runnerId,
          connectionMethod: input.connection.connectionMethod,
          credentialId: input.credential?.id ?? null,
          displayName:
            outsideName(input.connection.displayName, 160) ||
            outsideName(input.connection.provider, 160) ||
            "Channel",
          externalIdentityId,
          externalTenantId: input.connection.externalTenantId ?? null,
          id: createChannelId("connection"),
          ownerUserId: input.createdBy,
          provider: input.connection.provider,
          pluginInstallationId: input.connection.pluginInstallationId ?? null,
          status: "pending",
          statusDetail: "Checking messaging provider setup",
          transportKind: input.connection.transportKind,
          updatedAt: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      const accountRow = await transaction
        .insertInto("channelAccounts")
        .values({
          connectionId: connectionRow.id,
          displayName:
            outsideName(input.account.displayName, 160) ||
            outsideName(input.account.externalAccountId, 160) ||
            "Account",
          externalAccountId: input.account.externalAccountId,
          handle: input.account.handle ? outsideName(input.account.handle, 160) || null : null,
          id: createChannelId("account"),
          metadata: jsonValue(input.account.metadata ?? {}),
          provider: input.connection.provider,
          routingMode: input.account.routingMode,
          status: "connected",
          updatedAt: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      return {
        account: channelAccountFromRow(accountRow),
        connection: integrationConnectionFromRow(connectionRow),
      };
    });
  }

  async setConnectionStatus(
    connectionId: IntegrationConnectionId,
    ownerUserId: UserId,
    status: "connected" | "paused" | "revoked",
    administration?: AdministrationCommandIdentity | undefined,
  ): Promise<void> {
    await commitPersonalMutation(this.#database, (transaction) =>
      administrationCommand(transaction, administration, async () => {
        const connection = await transaction
          .selectFrom("channelConnections")
          .select("id")
          .where("id", "=", connectionId)
          .where("ownerUserId", "=", ownerUserId)
          .where("status", "!=", "revoked")
          .forNoKeyUpdate()
          .executeTakeFirst();
        if (!connection) {
          throw new OpensteerError({ code: "not_found", message: chatAddRefusals.accountGone });
        }
        if (status === "revoked") {
          await revokeChannelConnectionsInTransaction(transaction, [connectionId]);
          return;
        }
        const updatedAt = new Date();
        await transaction
          .updateTable("channelConnections")
          .set({
            status: status === "connected" ? "pending" : status,
            statusDetail: status === "connected" ? "Reconnecting to messaging provider" : null,
            statusReason: null,
            updatedAt,
          })
          .where("id", "=", connectionId)
          .executeTakeFirstOrThrow();
        // A connection may hold several accounts (a shared bot): they are taken in id order.
        await transaction
          .selectFrom("channelAccounts")
          .select("id")
          .where("connectionId", "=", connectionId)
          .orderBy("id")
          .forNoKeyUpdate()
          .execute();
        await transaction
          .updateTable("channelAccounts")
          .set({ status: status === "paused" ? "paused" : "connected", updatedAt })
          .where("connectionId", "=", connectionId)
          .execute();
      }),
    );
    // What its chats held while it waited is woken by the service (`ChannelService`), with the
    // messages that waited: one wake for all three ways a chat comes back.
  }

  /**
   * Terminal ingress and delivery rows are an operational log, not a record
   * anyone reads back, so they age out. Deliveries go first because the
   * ingress they answer is theirs by a RESTRICT foreign key.
   */
  async pruneHistory(now: Date): Promise<{
    readonly deliveries: number;
    readonly ingressEvents: number;
  }> {
    const horizon = new Date(now.getTime() - retentionMs);
    // A message that may have arrived (`unknown`) is kept: it is a Disconnect's evidence.
    const deliveries = await this.#database
      .deleteFrom("bridgeDeliveries")
      .where("status", "in", ["sent", "dead", "cancelled"])
      .where("updatedAt", "<", horizon)
      .executeTakeFirst();
    const ingressEvents = await this.#database
      .deleteFrom("channelIngressEvents")
      .where("status", "in", ["adopted", "ignored", "dead"])
      .where("processedAt", "<", horizon)
      .executeTakeFirst();
    return {
      deliveries: Number(deliveries.numDeletedRows),
      ingressEvents: Number(ingressEvents.numDeletedRows),
    };
  }

  /**
   * One of the owner's channel connections as a check of it needs it: null when the owner has no
   * such account (removed, revoked or never theirs), "unplaced" while it has no computer yet.
   */
  async connectionForCheck(
    connectionId: IntegrationConnectionId,
    ownerUserId: UserId,
  ): Promise<
    | {
        /** Null for a computer transport, which holds no secret. */
        readonly credentialId: CredentialId | null;
        readonly externalTenantId: string | null;
        readonly pluginInstallationId: string | null;
        readonly provider: ChannelProvider;
        readonly runnerId: RunnerId;
        readonly transportKind: ChannelTransportKind;
      }
    | "unplaced"
    | null
  > {
    const row = await this.#database
      .selectFrom("channelConnections")
      .select([
        "credentialId",
        "externalTenantId",
        "pluginInstallationId",
        "provider",
        "runnerId",
        "transportKind",
      ])
      .where("id", "=", connectionId)
      .where("ownerUserId", "=", ownerUserId)
      .where("status", "!=", "revoked")
      .executeTakeFirst();
    if (!row) return null;
    if (!row.runnerId || !row.transportKind) return "unplaced";
    return {
      credentialId: row.credentialId,
      externalTenantId: row.externalTenantId,
      pluginInstallationId: row.pluginInstallationId,
      provider: ChannelProviderSchema.parse(row.provider),
      runnerId: row.runnerId,
      transportKind: ChannelTransportKindSchema.parse(row.transportKind),
    };
  }

  /**
   * Each computer this person's Messages plugin is on: whether a channel may run through it there,
   * by `messagesSourceOn` alone, or else how the plugin's own page says it is, and what the Mac
   * last said macOS allows it.
   */
  async messagesComputers(ownerUserId: UserId) {
    const rows = await this.#database
      .selectFrom("pluginServers")
      .innerJoin("plugins", "plugins.id", "pluginServers.pluginId")
      .innerJoin("deviceDrivers as driver", (join) =>
        join
          .onRef("driver.runnerId", "=", "pluginServers.computerId")
          .on("driver.role", "=", "self")
          .on("driver.detachedAt", "is", null),
      )
      .innerJoin("devices as device", "device.id", "driver.deviceId")
      .leftJoin("pluginVersions as placed", (join) =>
        join
          .onRef("placed.pluginId", "=", "pluginServers.pluginId")
          .onRef("placed.version", "=", "pluginServers.version"),
      )
      .leftJoin("pluginAgentSettings as settings", (join) =>
        join
          .onRef("settings.pluginId", "=", "plugins.id")
          .onRef("settings.ownerUserId", "=", "plugins.ownerId"),
      )
      .select([
        "pluginServers.installationId",
        "pluginServers.pluginId",
        "pluginServers.computerId as runnerId",
        "pluginServers.version",
        "pluginServers.accessRule",
        "pluginServers.accessLevel",
        "pluginServers.accessTools",
        "device.name",
        "device.accessPolicy",
        "settings.decision",
        "settings.tools",
      ])
      .select([
        messagesSourceOn().as("on"),
        sql<readonly string[]>`coalesce(placed.server->'permissions', '[]'::jsonb)`.as("asks"),
        sql<Readonly<
          Record<string, string>
        > | null>`device.facts->'plugins'->(placed.server#>>'{launch,bundleId}')`.as("permissions"),
      ])
      .where("plugins.ownerId", "=", ownerUserId)
      .where(messagesSourceOn("plugin_servers", false))
      .orderBy("device.name")
      .orderBy("pluginServers.installationId")
      .execute();
    return rows.map(({ on, decision, tools, ...row }) => {
      const parent = decision && tools ? { decision, tools } : defaultPluginRules;
      return {
        ...row,
        standing: on
          ? ("on" as const)
          : installationRule(parent, row).decision === "refuse"
            ? ("off" as const)
            : ("read-only" as const),
      };
    });
  }

  async runtimeConnection(input: {
    readonly connectionId: IntegrationConnectionId;
    readonly provider: ChannelProvider;
    readonly runnerId: RunnerId;
  }): Promise<{
    readonly accountId: ChannelAccountId;
    /** Null only for a computer transport, which holds no secret. */
    readonly credentialId: CredentialId | null;
    readonly externalAccountId: string;
    readonly ownerUserId: UserId;
    readonly transportKind: ChannelTransportKind;
  } | null> {
    const channel = await this.#database
      .selectFrom("channelConnections")
      .innerJoin("channelAccounts", "channelAccounts.connectionId", "channelConnections.id")
      .select([
        "channelAccounts.externalAccountId",
        "channelAccounts.id as accountId",
        "channelConnections.credentialId",
        "channelConnections.ownerUserId",
        "channelConnections.pluginInstallationId",
        "channelConnections.transportKind",
      ])
      .where("channelConnections.id", "=", input.connectionId)
      .where("channelConnections.provider", "=", input.provider)
      .where(
        sql<boolean>`(channel_connections.transport_kind <> 'computer' or ${messagesHeld("channel_connections")})`,
      )
      .where("channelConnections.runnerId", "=", input.runnerId)
      .where("channelConnections.status", "in", ["pending", "connected", "needs-attention"])
      // One that needs attention is tried again, so it is found as `assignedRuntimeConnections` does.
      .where("channelAccounts.status", "not in", ["paused", "revoked"])
      .executeTakeFirst();
    if (!channel || (await chatRefusals(this.#database, [channel])).size) return null;
    const { pluginInstallationId: _plugin, ...row } = channel;
    const transportKind = ChannelTransportKindSchema.parse(row.transportKind);
    if (row.credentialId === null && transportKind !== "computer") return null;
    return { ...row, transportKind };
  }

  /** The app of a Messages installation, at the version that Mac is on. */
  async messagesApp(installationId: string): Promise<MacAppLaunch | undefined> {
    const row = await this.#database
      .selectFrom("pluginServers")
      .innerJoin("pluginVersions", (join) =>
        join
          .onRef("pluginVersions.pluginId", "=", "pluginServers.pluginId")
          .onRef("pluginVersions.version", "=", "pluginServers.version"),
      )
      .select("pluginVersions.server")
      .where("pluginServers.installationId", "=", installationId)
      .executeTakeFirst();
    return appLaunch(row?.server);
  }

  async assignedRuntimeConnections(runnerId: RunnerId): Promise<
    readonly {
      readonly accountId: ChannelAccountId;
      readonly app?: MacAppLaunch;
      readonly connectionId: IntegrationConnectionId;
      readonly credentialGeneration: number;
      readonly externalAccountId: string;
      readonly initialCursor: string | null;
      readonly provider: ChannelProvider;
      readonly transportKind: ChannelTransportKind;
    }[]
  > {
    const rows = await this.#database
      .selectFrom("channelConnections")
      .innerJoin("channelAccounts", "channelAccounts.connectionId", "channelConnections.id")
      .leftJoin(
        "pluginServers",
        "pluginServers.installationId",
        "channelConnections.pluginInstallationId",
      )
      .leftJoin("pluginVersions", (join) =>
        join
          .onRef("pluginVersions.pluginId", "=", "pluginServers.pluginId")
          .onRef("pluginVersions.version", "=", "pluginServers.version"),
      )
      .select([
        "channelAccounts.externalAccountId",
        "channelAccounts.id as accountId",
        "channelAccounts.metadata",
        "channelConnections.id as connectionId",
        "channelConnections.credentialGeneration",
        "channelConnections.provider",
        "channelConnections.transportKind",
        "pluginVersions.server",
      ])
      .where("channelConnections.runnerId", "=", runnerId)
      .where("channelConnections.status", "in", ["pending", "connected", "needs-attention"])
      .where("channelAccounts.status", "not in", ["paused", "revoked"])
      .orderBy("channelConnections.createdAt", "asc")
      .execute();
    return rows.map(({ metadata, server, ...row }) => {
      const app = appLaunch(server);
      return {
        ...row,
        ...(app ? { app } : {}),
        initialCursor: accountInitialCursor(metadata),
        provider: ChannelProviderSchema.parse(row.provider),
        transportKind: ChannelTransportKindSchema.parse(row.transportKind),
      };
    });
  }

  async reassignDisconnectedRuntimeConnections(input: {
    readonly capabilities: readonly ChannelRuntimeCapability[];
    readonly connectedRunnerIds: readonly RunnerId[];
    readonly runnerId: RunnerId;
  }): Promise<void> {
    if (!input.connectedRunnerIds.includes(input.runnerId)) {
      throw new OpensteerError({
        code: "conflict",
        message: "Messaging Runner must be connected before assignment",
      });
    }
    await commitPersonalMutation(this.#database, async (transaction) => {
      if (!input.capabilities.length) return;
      const candidates = transaction
        .selectFrom("channelConnections")
        .select("id")
        .where("transportKind", "!=", "computer")
        .where("status", "in", ["pending", "connected", "needs-attention"])
        .where((eb) =>
          eb.or([eb("runnerId", "is", null), eb("runnerId", "not in", input.connectedRunnerIds)]),
        )
        .where((eb) =>
          eb.or(
            input.capabilities.map((capability) =>
              eb.and([
                eb("provider", "=", capability.provider),
                eb("transportKind", "in", capability.transportKinds),
              ]),
            ),
          ),
        );
      const rows = await candidates.orderBy("id", "asc").forNoKeyUpdate().execute();
      if (rows.length)
        await transaction
          .updateTable("channelConnections")
          .set({ runnerId: input.runnerId, updatedAt: new Date() })
          .where(
            "id",
            "in",
            rows.map(({ id }) => id),
          )
          .execute();
    });
  }

  async setRuntimeConnectionHealth(input: {
    readonly connectionId: IntegrationConnectionId;
    readonly detail: string | null;
    readonly runnerId: RunnerId;
    readonly reason: import("@opensteer/channel-core").ChannelConnectionIssueKind | null;
    readonly status: "connecting" | "connected" | "needs-attention";
  }): Promise<{
    /** The account was not connected (it needed attention) and is now: its chats are back. */
    readonly back: boolean;
  }> {
    const status = input.status === "connecting" ? "pending" : input.status;
    // Both rows in one transaction, the channel first then its account: two reports in flight
    // never leave the channel and its account saying different things.
    return this.#database.transaction().execute(async (transaction) => {
      // Both dashboard lists order by update time. Use the Home clock for
      // the whole report, as we do when creating or pausing a connection.
      const updatedAt = new Date();
      const result = await transaction
        .updateTable("channelConnections")
        .set({
          status,
          statusDetail: input.detail,
          statusReason: input.reason,
          updatedAt,
        })
        .where("id", "=", input.connectionId)
        .where("runnerId", "=", input.runnerId)
        .where("status", "not in", ["paused", "revoked"])
        .executeTakeFirst();
      if (result.numUpdatedRows !== 1n) {
        throw new OpensteerError({ code: "not_found", message: "Channel connection not found" });
      }
      // A connection may hold several accounts (a shared bot): they are taken in id order.
      await transaction
        .selectFrom("channelAccounts")
        .select("id")
        .where("connectionId", "=", input.connectionId)
        .orderBy("id")
        .forNoKeyUpdate()
        .execute();
      const accountStatus = status === "needs-attention" ? "needs-attention" : "connected";
      // Once connected, the transport keeps its own position: where setup said to start no longer
      // applies (`accountInitialCursor`). The row as it was before is read in the same statement.
      const { rows } = await sql<{ was: string }>`
      update channel_accounts as account set
        metadata = ${
          status === "connected" ? sql`account.metadata - 'initialCursor'` : sql`account.metadata`
        },
        status = ${accountStatus},
        updated_at = ${updatedAt}
      from channel_accounts as before
      where before.id = account.id
        and account.connection_id = ${input.connectionId}
        and account.status not in ('paused', 'revoked')
      returning before.status as was`.execute(transaction);
      return {
        back: accountStatus === "connected" && rows.some(({ was }) => was !== "connected"),
      };
    });
  }

  async commitIngress(
    connectionId: IntegrationConnectionId,
    eventInput: unknown,
    onCommitted?: () => void,
  ): Promise<{
    readonly accountId: ChannelAccountId;
    readonly duplicate: boolean;
    readonly ingressId: ChannelIngressId;
  }> {
    const event = storableJson(NormalizedChannelEventSchema.parse(eventInput));
    return commitPersonalMutation(this.#database, async (transaction, mutation) => {
      // Sealed for a move, or moved: refused before it is kept, so the provider, never told it
      // arrived, gives it to the computer Opensteer runs on next. Held shared so a seal waits.
      await assertHomeTakesChanges(transaction);
      const account = await transaction
        .selectFrom("channelAccounts")
        .innerJoin("channelConnections", "channelConnections.id", "channelAccounts.connectionId")
        .select("channelAccounts.id")
        .where("channelConnections.id", "=", connectionId)
        .where("channelAccounts.provider", "=", event.provider)
        .where("channelAccounts.externalAccountId", "=", event.accountExternalId)
        .where("channelAccounts.status", "=", "connected")
        .where("channelConnections.status", "=", "connected")
        .executeTakeFirst();
      if (!account) {
        throw new OpensteerError({ code: "not_found", message: "Channel account not found" });
      }
      const id = createChannelId("ingress");
      const laneKey = JSON.stringify([
        event.provider,
        event.accountExternalId,
        event.conversation.externalScopeId,
        event.conversation.externalConversationId,
        event.conversation.externalThreadId,
      ]);
      const inserted = await transaction
        .insertInto("channelIngressEvents")
        .values({
          accountId: account.id,
          claimExpiresAt: null,
          claimOwner: null,
          claimTokenHash: null,
          // The names a message brings enter clean (`outsideName`), as every name from outside.
          event: jsonValue({
            ...event,
            actor: {
              ...event.actor,
              displayName:
                outsideName(event.actor.displayName, 160) ||
                outsideName(event.actor.externalUserId, 160) ||
                "Someone",
            },
            conversation: {
              ...event.conversation,
              displayName:
                event.conversation.displayName === null
                  ? null
                  : outsideName(event.conversation.displayName, 240) || null,
            },
          }),
          id,
          laneKey,
          lastError: null,
          messageId: null,
          nextAttemptAt: new Date(),
          processedAt: null,
          providerEventId: event.eventId,
          receivedAt: new Date(),
          runId: null,
          status: "pending",
          updatedAt: new Date(),
        })
        .onConflict((conflict) => conflict.columns(["accountId", "providerEventId"]).doNothing())
        .returning("id")
        .executeTakeFirst();
      if (inserted) {
        if (onCommitted) mutation.reaction(onCommitted);
        return { accountId: account.id, duplicate: false, ingressId: inserted.id };
      }
      const duplicate = await transaction
        .selectFrom("channelIngressEvents")
        .select("id")
        .where("accountId", "=", account.id)
        .where("providerEventId", "=", event.eventId)
        .executeTakeFirstOrThrow();
      return { accountId: account.id, duplicate: true, ingressId: duplicate.id };
    });
  }

  /**
   * The company lets no chat work here now. Messages to and from one wait, as they do while its
   * account is paused, and go on when the limit goes.
   */
  #notAllowed(): boolean {
    return agentsHeld(this.#database) !== null;
  }

  // Ingress times are the Host's: stamped and claimed with it, so "due now" is the Host's now.
  // A drain pass gives the one time it claimed at, so "due" means the same thing
  // to the claim and to this answer: an exhausted row nobody could take is due
  // exactly at that time, never a moment later because this read ran later.
  async nextIngressDeadline(asOf: Date): Promise<Date | null> {
    if (this.#notAllowed()) return null;
    const now = asOf;
    const refused = await refusedChatAccounts(this.#database);
    const row = await this.#database
      .selectFrom("channelIngressEvents as claimable")
      .select(
        sql<Date | null>`min(case
        when status = 'leased' then claim_expires_at
        when attempts >= ${ingressAttemptCeiling} then least(next_attempt_at, ${now})
        else next_attempt_at
      end)`.as("deadline"),
      )
      .where((eb) =>
        eb.or([
          eb("status", "=", "leased"),
          eb.and([
            eb("status", "=", "pending"),
            eb.or([
              eb("attempts", ">=", ingressAttemptCeiling),
              eb.and([atIngressLaneHead, eb.not(ingressWaiting(this.#database, refused))]),
            ]),
          ]),
        ]),
      )
      .executeTakeFirstOrThrow();
    return row.deadline;
  }

  async claimIngress(
    workerId: string,
    asOf: Date = new Date(),
    leaseMs = 30_000,
  ): Promise<ClaimedIngress | null> {
    if (this.#notAllowed()) return null;
    // Eligibility is judged at the caller's time; a lease starts when it is taken.
    const now = asOf;
    const refused = await refusedChatAccounts(this.#database);
    const candidate = await this.#database
      .selectFrom("channelIngressEvents as claimable")
      .select("id")
      .where((eb) =>
        eb.or([
          eb.and([eb("status", "=", "leased"), eb("claimExpiresAt", "<=", now)]),
          eb.and([
            eb("status", "=", "pending"),
            eb.or([
              eb.and([
                eb("nextAttemptAt", "<=", now),
                atIngressLaneHead,
                eb.not(ingressWaiting(this.#database, refused)),
              ]),
              eb("attempts", ">=", ingressAttemptCeiling),
            ]),
          ]),
        ]),
      )
      .limit(1)
      .executeTakeFirst();
    if (!candidate) return null;
    const exhausted = await commitPersonalMutation(this.#database, async (transaction) => {
      const maintenance = await transaction
        .selectFrom("channelIngressEvents")
        .select("id")
        .where((eb) =>
          eb.or([
            eb.and([eb("status", "=", "leased"), eb("claimExpiresAt", "<=", now)]),
            eb.and([eb("status", "=", "pending"), eb("attempts", ">=", ingressAttemptCeiling)]),
          ]),
        )
        .orderBy("id", "asc")
        .forNoKeyUpdate()
        .skipLocked()
        .execute();
      if (!maintenance.length) return [];
      const maintenanceIds = maintenance.map(({ id }) => id);
      await transaction
        .updateTable("channelIngressEvents")
        .set({
          claimExpiresAt: null,
          claimOwner: null,
          claimTokenHash: null,
          status: "pending",
          updatedAt: now,
        })
        .where("id", "in", maintenanceIds)
        .where("status", "=", "leased")
        .where("claimExpiresAt", "<=", now)
        .execute();
      return (
        await transaction
          .selectFrom("channelIngressEvents")
          .select("id")
          .where("id", "in", maintenanceIds)
          .where("status", "=", "pending")
          .where("attempts", ">=", ingressAttemptCeiling)
          .orderBy("id", "asc")
          .execute()
      ).map(({ id }) => id);
    });
    // An event that ran out of attempts is the one failure nobody would ever hear about
    // otherwise: it never adopted, so no Run can report it, and its last error is an operator's
    // detail rather than an answer. Killing it and saying so are one write, for the same reason
    // every other decline is: one event per transaction, so each takes its bridge's rows in the
    // stable order.
    for (const id of exhausted)
      await commitPersonalMutation(this.#database, async (transaction) => {
        const dead = await transaction
          .updateTable("channelIngressEvents")
          .set({
            lastError: "Channel ingress retry limit reached",
            processedAt: now,
            status: "dead",
            updatedAt: now,
          })
          .where("id", "=", id)
          .where("status", "=", "pending")
          .where("attempts", ">=", ingressAttemptCeiling)
          .returning(["accountId", "event"])
          .executeTakeFirst();
        // Only a sender who may speak to the bridge covering it hears that it could not start.
        if (dead) await noticeDeadChatMessage(transaction, dead);
      });
    return commitPersonalMutation(this.#database, async (transaction) => {
      const leasedAt = new Date();
      // One conversation is one lane: the oldest pending event in it, and only
      // while nothing else in that lane is in flight. Two messages a person
      // sent in order must reach their Thread in that order, and a global
      // queue cannot promise that.
      const row = await transaction
        .selectFrom("channelIngressEvents as claimable")
        .selectAll("claimable")
        .where("claimable.status", "=", "pending")
        .where("claimable.nextAttemptAt", "<=", now)
        .where(atIngressLaneHead)
        .where((eb) => eb.not(ingressWaiting(transaction, refused)))
        .orderBy("claimable.receivedAt", "asc")
        .orderBy("claimable.id", "asc")
        .limit(1)
        .forNoKeyUpdate()
        .skipLocked()
        .executeTakeFirst();
      if (!row) return null;
      const claimToken = randomBytes(32).toString("base64url");
      await transaction
        .updateTable("channelIngressEvents")
        .set({
          attempts: sql<number>`attempts + 1`,
          claimExpiresAt: new Date(leasedAt.getTime() + leaseMs),
          claimOwner: workerId,
          claimTokenHash: digest(claimToken),
          status: "leased",
          updatedAt: leasedAt,
        })
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow();
      return {
        accountId: row.accountId,
        claimToken,
        event: NormalizedChannelEventSchema.safeParse(row.event).data ?? null,
        id: row.id,
        receivedAt: row.receivedAt,
      };
    });
  }

  /**
   * Put a leased event back. A failure backs off and counts toward the retry
   * ceiling; a deferral — nothing is wrong, the Deployment just has nowhere
   * to run it yet — comes back soon and costs no attempt, because a computer
   * that is asleep is not the message's fault.
   */
  async releaseIngress(
    id: ChannelIngressId,
    claimToken: string,
    error: string,
    options: {
      readonly deferred?: boolean;
      /**
       * Its chat is paused: it goes back with its attempt given back and is decided as soon as
       * the chat is back (it is not claimed while it waits), never dropped for the pause.
       */
      readonly waiting?: boolean;
    } = {},
  ): Promise<void> {
    const observed = await this.#database
      .selectFrom("channelIngressEvents")
      .select(["attempts", "receivedAt"])
      .where("id", "=", id)
      .executeTakeFirst();
    const result = await this.#database
      .updateTable("channelIngressEvents")
      .set({
        ...(options.deferred || options.waiting
          ? { attempts: sql<number>`greatest(attempts - 1, 0)` }
          : {}),
        claimExpiresAt: null,
        claimOwner: null,
        claimTokenHash: null,
        lastError: error.slice(0, 2_000),
        ...(options.waiting
          ? {}
          : {
              nextAttemptAt: new Date(
                Date.now() +
                  (options.deferred
                    ? ingressDeferralDelayMs(observed?.receivedAt ?? null)
                    : channelRetryDelayMs(observed?.attempts ?? 1, null)),
              ),
            }),
        status: "pending",
        updatedAt: new Date(),
      })
      .where("id", "=", id)
      .where("status", "=", "leased")
      .where("claimTokenHash", "=", digest(claimToken))
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n) throw staleClaim("ingress");
  }

  /**
   * Give up on a leased event. Nothing is said in the chat: a message that starts no work gets
   * no answer.
   */
  async markIngressIgnored(
    id: ChannelIngressId,
    claimToken: string,
    reason: string,
  ): Promise<void> {
    await commitPersonalMutation(this.#database, async (transaction) => {
      const result = await transaction
        .updateTable("channelIngressEvents")
        .set({
          claimExpiresAt: null,
          claimOwner: null,
          claimTokenHash: null,
          lastError: reason.slice(0, 2_000),
          processedAt: new Date(),
          status: "ignored",
          updatedAt: new Date(),
        })
        .where("id", "=", id)
        .where("status", "=", "leased")
        .where("claimTokenHash", "=", digest(claimToken))
        .executeTakeFirst();
      if (result.numUpdatedRows !== 1n) throw staleClaim("ingress");
    });
  }

  /**
   * Settles what a claim would settle once a lease has run out, for when no runtime is asking for
   * work, and says when to look again: just after the next lease runs out, or now while one is
   * past the retry limit. Nothing is settled while this Home may not start work, as at a claim.
   */
  async settleDeliveryLeases(asOf: Date): Promise<Date | null> {
    const deadline = async (now: Date) =>
      (
        await deliveryLeaseDeadline(
          this.#database,
          now,
          deliveryAttemptCeiling,
        ).executeTakeFirstOrThrow()
      ).deadline;
    const due = await deadline(asOf);
    if (!due || due.getTime() > asOf.getTime()) return due;
    await commitPersonalMutation(this.#database, async (transaction) => {
      if (await homeWorkHeldAtClaim(transaction)) return;
      await settleExpiredDeliveryClaims(transaction, asOf);
    });
    return deadline(asOf);
  }

  /** Whether anything is still to be sent, is being sent, or waits for its lease: one cheap probe. */
  async hasOpenDeliveries(): Promise<boolean> {
    return (await openDeliveryProbe(this.#database).executeTakeFirst()) !== undefined;
  }

  /**
   * The computers a claim would hand a delivery to now, and when the next delivery falls due:
   * one that waits for its retry, at the head of its conversation. Read with the same conditions
   * as a claim, on the database's clock, which is the one that stamps a retry.
   */
  async claimableDeliveryRunners(): Promise<{
    readonly nextDue: Date | null;
    readonly runnerIds: readonly RunnerId[];
  }> {
    const rows = await claimableDeliveries(
      this.#database,
      await refusedChatAccounts(this.#database),
    )
      .select([
        "channelConnections.runnerId",
        sql<boolean>`bool_or(bridge_deliveries.next_attempt_at <= statement_timestamp())`.as("due"),
        sql<number | null>`extract(epoch from
          min(bridge_deliveries.next_attempt_at)
            filter (where bridge_deliveries.next_attempt_at > statement_timestamp())
          - statement_timestamp())::float8 * 1000`.as("waitMs"),
      ])
      .where("channelConnections.runnerId", "is not", null)
      .groupBy("channelConnections.runnerId")
      .execute();
    const waits = rows.flatMap(({ waitMs }) => (waitMs === null ? [] : [waitMs]));
    return {
      nextDue: waits.length ? new Date(Date.now() + Math.ceil(Math.min(...waits))) : null,
      runnerIds: rows.flatMap(({ due, runnerId }) => (due && runnerId ? [runnerId] : [])),
    };
  }

  /**
   * The next message a messaging runtime may send: a bridge's reply or notice, in order within
   * its conversation, while the bridge is live and its account connected. A send whose lease ran
   * out may have happened: it becomes `unknown` and is never handed out again.
   */
  async claimDelivery(workerId: string, leaseMs = 30_000): Promise<ClaimedDeliveryRecord | null> {
    if (this.#notAllowed()) return null;
    // Skip the global personal mutation lock and write transaction when no non-terminal
    // deliveries exist, avoiding contention on `client_sync_state` during idle or empty polls.
    const candidate = await openDeliveryProbe(this.#database).executeTakeFirst();
    if (!candidate) return null;
    return commitPersonalMutation(this.#database, async (transaction) => {
      // While this Home may not start work (sealed for a move, or waiting for its lease) nothing
      // leaves it: every reply waits, unclaimed, for when it may.
      if (await homeWorkHeldAtClaim(transaction)) return null;
      const now = new Date();
      await settleExpiredDeliveryClaims(transaction, now);
      const refused = await refusedChatAccounts(transaction);
      const row = await claimableDeliveries(transaction, refused)
        .select([
          "bridgeDeliveries.accountId",
          "bridgeDeliveries.attempts",
          "bridgeDeliveries.content",
          "bridgeDeliveries.conversationId",
          "bridgeDeliveries.createdAt",
          "bridgeDeliveries.id",
          "bridgeDeliveries.kind",
          "bridgeDeliveries.lastError",
          "bridgeDeliveries.messageId",
          "bridgeDeliveries.part",
          "bridgeDeliveries.partCount",
          "bridgeDeliveries.receipt",
          "bridgeDeliveries.status",
          "bridgeDeliveries.updatedAt",
          "bridgeConversations.externalConversationId",
          "bridgeConversations.externalScopeId",
          "bridgeConversations.externalThreadId",
          "channelAccounts.externalAccountId",
          "channelConnections.credentialId",
          "channelConnections.runnerId",
          "channelConnections.id as connectionId",
          "channelConnections.ownerUserId",
          "channelConnections.provider",
        ])
        .where("bridgeDeliveries.nextAttemptAt", "<=", sql<Date>`statement_timestamp()`)
        .where("channelConnections.runnerId", "=", workerId as RunnerId)
        .orderBy("bridgeDeliveries.createdAt", "asc")
        .orderBy("bridgeDeliveries.part", "asc")
        .forNoKeyUpdate("bridgeDeliveries")
        .skipLocked()
        .executeTakeFirst();
      if (!row?.runnerId) return null;
      const claimToken = randomBytes(32).toString("base64url");
      await transaction
        .updateTable("bridgeDeliveries")
        .set({
          claimExpiresAt: new Date(now.getTime() + leaseMs),
          claimOwner: workerId,
          claimTokenHash: digest(claimToken),
          status: "leased",
          updatedAt: now,
        })
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow();
      return {
        claimToken,
        connection: {
          connectionId: row.connectionId,
          credentialId: row.credentialId,
          ownerUserId: row.ownerUserId,
          provider: ChannelProviderSchema.parse(row.provider),
          runnerId: row.runnerId,
        },
        delivery: ChannelDeliverySchema.parse({
          accountId: row.accountId,
          attempts: row.attempts,
          audience: "conversation",
          content: row.content,
          conversationId: row.conversationId,
          createdAt: row.createdAt.toISOString(),
          id: row.id,
          kind: row.kind,
          lastError: row.lastError,
          messageId: row.messageId,
          receipt: row.receipt,
          status: "leased",
          updatedAt: row.updatedAt.toISOString(),
        }),
        destination: {
          externalConversationId: row.externalConversationId,
          externalScopeId: row.externalScopeId,
          externalThreadId: row.externalThreadId,
          externalUserId: null,
        },
        externalAccountId: row.externalAccountId,
      };
    });
  }

  /**
   * The send is about to leave the Home. Under the bridge's own row: a bridge that ended, or
   * whose transport lost the use it was set up on, never sends it, and it is known unsent. A
   * bridge that is only paused keeps it: it goes back to waiting and leaves when it resumes.
   */
  async startDeliveryAttempt(deliveryId: ChannelDeliveryId, claimToken: string): Promise<void> {
    const withdrawn = await commitPersonalMutation(this.#database, async (transaction) => {
      // Sealed or waiting for the lease since it was claimed: it goes back to wait, unsent.
      const held = await homeWorkHeldAtClaim(transaction);
      const delivery = await transaction
        .selectFrom("bridgeDeliveries")
        .select(["accountId", "bridgeId"])
        .where("id", "=", deliveryId)
        .executeTakeFirst();
      if (!delivery) throw staleClaim("delivery");
      if (held) {
        const back = await transaction
          .updateTable("bridgeDeliveries")
          .set({
            claimExpiresAt: null,
            claimOwner: null,
            claimTokenHash: null,
            status: "pending",
            updatedAt: new Date(),
          })
          .where("id", "=", deliveryId)
          .where("status", "=", "leased")
          .where("claimTokenHash", "=", digest(claimToken))
          .executeTakeFirst();
        if (back.numUpdatedRows !== 1n) throw staleClaim("delivery");
        return "held" as const;
      }
      // Disconnect holds this row for update: once it commits, nothing more starts.
      const bridge = await transaction
        .selectFrom("agentConnections")
        .select(connectionState(transaction).as("state"))
        .where("id", "=", delivery.bridgeId)
        .forShare("agentConnections")
        .executeTakeFirst();
      const source =
        bridge?.state === "live"
          ? await channelSource(transaction, delivery.accountId)
          : (bridge?.state ?? "ended");
      if (source !== "allowed") {
        // Waiting keeps it for when the chat is back; only an end cancels it, known unsent.
        const ended = source === "ended";
        const withdrawn = await transaction
          .updateTable("bridgeDeliveries")
          .set({
            claimExpiresAt: null,
            claimOwner: null,
            claimTokenHash: null,
            lastError: ended
              ? "The bridge ended before this was sent"
              : "The chat was paused before this was sent",
            status: ended ? "cancelled" : "pending",
            updatedAt: new Date(),
          })
          .where("id", "=", deliveryId)
          .where("status", "=", "leased")
          .where("claimTokenHash", "=", digest(claimToken))
          .executeTakeFirst();
        if (withdrawn.numUpdatedRows !== 1n) throw staleClaim("delivery");
        return true;
      }
      const result = await transaction
        .updateTable("bridgeDeliveries")
        .set({
          attempts: sql<number>`attempts + 1`,
          status: "attempt-started",
          updatedAt: new Date(),
        })
        .where("id", "=", deliveryId)
        .where("status", "=", "leased")
        .where("claimTokenHash", "=", digest(claimToken))
        .executeTakeFirst();
      if (result.numUpdatedRows !== 1n) throw staleClaim("delivery");
      return false;
    });
    if (withdrawn === "held") await assertHomeMayStartWork(this.#database);
    if (withdrawn) {
      throw new OpensteerError({
        code: "conflict",
        message: "Messaging authority changed before delivery",
      });
    }
  }

  /**
   * What the runtime saw. A failure the provider proves happened before sending is tried
   * again; `unknown` (it may have arrived) and `dead` are final, never retried by the Home.
   */
  async finishDelivery(input: {
    readonly claimToken: string;
    readonly deliveryId: ChannelDeliveryId;
    readonly error?: string;
    readonly outcome: "sent" | "retryable-failed" | "unknown" | "dead";
    readonly receipt?: Readonly<Record<string, unknown>>;
    readonly retryAfterMs?: number;
  }): Promise<void> {
    const now = new Date();
    const observed = await this.#database
      .selectFrom("bridgeDeliveries")
      .select("attempts")
      .where("id", "=", input.deliveryId)
      .executeTakeFirst();
    const retry =
      input.outcome === "retryable-failed"
        ? channelRetryDelayMs(observed?.attempts ?? 1, input.retryAfterMs ?? null)
        : 0;
    const result = await this.#database
      .updateTable("bridgeDeliveries")
      .set({
        claimExpiresAt: null,
        claimOwner: null,
        claimTokenHash: null,
        lastError: input.error?.slice(0, 2_000) ?? null,
        nextAttemptAt: sql<Date>`statement_timestamp() + ${retry} * interval '1 millisecond'`,
        receipt: input.receipt ? jsonValue(input.receipt) : null,
        sentAt: input.outcome === "sent" ? now : null,
        status: input.outcome,
        updatedAt: now,
      })
      .where("id", "=", input.deliveryId)
      .where("status", "=", "attempt-started")
      .where("claimTokenHash", "=", digest(input.claimToken))
      .executeTakeFirst();
    if (result.numUpdatedRows !== 1n) throw staleClaim("delivery");
  }
}

/**
 * Every delivery that a claim may hand out once its time comes: the earliest unsent part of its
 * conversation, while the bridge is live and its account connected.
 */
function claimableDeliveries(
  database: Kysely<DatabaseSchema>,
  refused: Awaited<ReturnType<typeof refusedChatAccounts>>,
) {
  return (
    database
      .selectFrom("bridgeDeliveries")
      .innerJoin("bridgeConversations", "bridgeConversations.id", "bridgeDeliveries.conversationId")
      .innerJoin("agentConnections", "agentConnections.id", "bridgeDeliveries.bridgeId")
      .innerJoin("channelAccounts", "channelAccounts.id", "bridgeDeliveries.accountId")
      .innerJoin("channelConnections", "channelConnections.id", "channelAccounts.connectionId")
      .where("bridgeDeliveries.status", "in", ["pending", "retryable-failed"])
      .$if(refused.length > 0, (query) =>
        query.where("bridgeDeliveries.accountId", "not in", refused),
      )
      // One conversation is one lane: its earliest unsent part, only while nothing in it is
      // in flight, so a reply split into parts arrives whole and in order.
      .where(
        sql<boolean>`not exists (
          select 1 from public.bridge_deliveries ahead
          where ahead.conversation_id = bridge_deliveries.conversation_id
            and (
              ahead.status in ('leased', 'attempt-started')
              or (
                ahead.status in ('pending', 'retryable-failed')
                and (ahead.created_at, ahead.part)
                    < (bridge_deliveries.created_at, bridge_deliveries.part)
              )
            )
        )`,
      )
      .where(liveConnection(database))
      .where("channelAccounts.status", "=", "connected")
      .where("channelConnections.status", "=", "connected")
  );
}

/**
 * What a claim settles first: a send whose lease ran out after it started may have happened and
 * becomes `unknown`; one past the retry limit is dead; a lease that ran out before its send
 * started goes back to wait.
 */
async function settleExpiredDeliveryClaims(
  transaction: Transaction<DatabaseSchema>,
  now: Date,
): Promise<void> {
  await transaction
    .updateTable("bridgeDeliveries")
    .set({
      claimExpiresAt: null,
      claimOwner: null,
      claimTokenHash: null,
      lastError: "The send's outcome is unknown: its runtime stopped answering",
      status: "unknown",
      updatedAt: now,
    })
    .where("status", "=", "attempt-started")
    .where("claimExpiresAt", "<", now)
    .execute();
  await transaction
    .updateTable("bridgeDeliveries")
    .set({ lastError: "Channel delivery retry limit reached", status: "dead", updatedAt: now })
    .where("status", "in", ["pending", "retryable-failed"])
    .where("attempts", ">=", deliveryAttemptCeiling)
    .execute();
  await transaction
    .updateTable("bridgeDeliveries")
    .set({
      claimExpiresAt: null,
      claimOwner: null,
      claimTokenHash: null,
      status: "pending",
      updatedAt: now,
    })
    .where("status", "=", "leased")
    .where("claimExpiresAt", "<", now)
    .execute();
}

/**
 * The app connection a computer transport is a use of, checked under its own
 * row lock: the provider's `computerApp` on that computer, the creator's, live,
 * and allowed to read and send. A channel created now shares that lock with
 * anything revoking or narrowing the app.
 */
async function requireComputerChannelSource(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly createdBy: UserId;
    readonly provider: ChannelProvider;
    readonly runnerId: RunnerId;
    readonly pluginInstallationId: string | null;
  },
): Promise<void> {
  const manifest: ChannelProviderManifest | undefined = channelProviderCatalog.find(
    ({ provider }) => provider === input.provider,
  );
  const source = input.pluginInstallationId
    ? await transaction
        .selectFrom("pluginServers")
        .innerJoin("plugins", "plugins.id", "pluginServers.pluginId")
        .select(["installationId", "pluginId"])
        .where("plugins.ownerId", "=", input.createdBy)
        .where("computerId", "=", input.runnerId)
        .where("installationId", "=", input.pluginInstallationId)
        .where(messagesSourceOn())
        .forShare("pluginServers")
        .executeTakeFirst()
    : undefined;
  if (manifest?.computerApp !== "apple-messages" || !source) {
    throw new OpensteerError({
      code: "forbidden",
      message: `${manifest?.label ?? "This channel"} needs its app on this computer, allowed to read and send.`,
    });
  }
  await assertPluginAllowed(transaction, source.pluginId);
}

export async function upsertChannelIdentity(
  transaction: Transaction<DatabaseSchema>,
  input: {
    readonly accountId: ChannelAccountId;
    readonly displayName: string;
    readonly externalUserId: string;
  },
) {
  input = {
    ...input,
    displayName:
      outsideName(input.displayName, 160) || outsideName(input.externalUserId, 160) || "Someone",
  };
  const existing = await transaction
    .selectFrom("channelIdentities")
    .selectAll()
    .where("accountId", "=", input.accountId)
    .where("externalUserId", "=", input.externalUserId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (existing) {
    if (existing.displayName !== input.displayName) {
      await transaction
        .updateTable("channelIdentities")
        .set({ displayName: input.displayName, updatedAt: new Date() })
        .where("id", "=", existing.id)
        .executeTakeFirstOrThrow();
      await transaction
        .updateTable("principals")
        .set({ displayName: input.displayName, updatedAt: new Date() })
        .where("id", "=", existing.principalId)
        .executeTakeFirstOrThrow();
    }
    return { ...existing, displayName: input.displayName };
  }
  const principalId = createChannelId("principal");
  const identityId = createChannelId("identity");
  await transaction
    .insertInto("principals")
    .values({
      displayName: input.displayName,
      id: principalId,
      kind: "channel-identity",
      updatedAt: new Date(),
      userId: null,
    })
    .executeTakeFirstOrThrow();
  return transaction
    .insertInto("channelIdentities")
    .values({
      accountId: input.accountId,
      displayName: input.displayName,
      externalUserId: input.externalUserId,
      id: identityId,
      linkedUserId: null,
      principalId,
      status: "unlinked",
      updatedAt: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

function channelAccountFromRow(row: Selectable<ChannelAccountTable>): ChannelAccount {
  return ChannelAccountSchema.parse({
    ...row,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function integrationConnectionFromRow(
  row: Selectable<ChannelConnectionTable>,
  runtimeConnected = true,
  /** Why the plugin it goes through may run nothing now, in words. */
  refused?: string,
) {
  const runtimeOffline =
    !runtimeConnected && (row.status === "connected" || row.status === "pending");
  // One the person paused stays paused. Of every other one this is what keeps it from working.
  const stopped = refused !== undefined && row.status !== "paused" && row.status !== "revoked";
  return IntegrationConnectionSchema.parse({
    capabilities: row.capabilities,
    connectionMethod: row.connectionMethod,
    createdAt: row.createdAt.toISOString(),
    displayName: row.displayName,
    externalIdentityId: row.externalIdentityId,
    externalTenantId: row.externalTenantId,
    id: row.id,
    ownerUserId: row.ownerUserId,
    provider: row.provider,
    ...(stopped
      ? { status: "needs-attention", statusDetail: refused, statusReason: "permissions" }
      : runtimeOffline
        ? {
            status: "pending",
            statusDetail: "Messaging service is reconnecting",
            statusReason: "transport",
          }
        : { status: row.status, statusDetail: row.statusDetail, statusReason: row.statusReason }),
    transportKind: row.transportKind,
    updatedAt: row.updatedAt.toISOString(),
  });
}

/** See `ingressDeferralRetryMs`: quick while somebody is still watching. */
function ingressDeferralDelayMs(receivedAt: Date | null): number {
  return receivedAt && Date.now() - receivedAt.getTime() >= ingressDeferralFreshMs
    ? ingressDeferralSlowRetryMs
    : ingressDeferralRetryMs;
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("base64url");
}

function staleClaim(kind: "delivery" | "ingress"): OpensteerError {
  return new OpensteerError({
    code: "conflict",
    message: `Channel ${kind} claim is stale`,
  });
}

function safeCount(value: string | number | bigint): number {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new OpensteerError({ code: "internal", message: "Channel count is invalid" });
  }
  return count;
}

/**
 * Where a transport that reads a history starts, as its own inspection said
 * at setup. It is kept only until the connection is first connected: after
 * that, a Runner that lost its position has lost it, and starting over from
 * setup would replay what was already answered.
 */
function accountInitialCursor(metadata: unknown): string | null {
  const value = (metadata as { readonly initialCursor?: unknown } | null)?.initialCursor;
  return typeof value === "string" && value.length > 0 && value.length <= 512 ? value : null;
}
