import {
  deleteAgentAccessNotices,
  expireAgentAccessNotices,
  recordAgentAccess,
} from "./agent-access-notices.js";
import { lockBrowserHomeRunner } from "./browser-home-store.js";
import { insertBrowserProfileOnLockedHome } from "./browser-session-store.js";
import type { RunnerId } from "@opensteer/core";
import { renewConnectionWatches } from "./trigger-store.js";
import { assertRaisedWithinCeiling } from "./access-ceiling.js";
import {
  closeLostConnectionProposals,
  pendingConnectionProposals,
} from "./command-proposal-reach.js";
import { chatRefusals } from "./plugin-company.js";
import { personalOwner, requirePersonalOwner } from "./personal-settings-store.js";
import { withPersonalTransaction } from "./personal-transaction.js";
import { activePersonalMutation, commitPersonalMutation } from "./personal-mutation.js";
import {
  AgentConnectionIdSchema,
  AgentGrantSchema,
  BrowserProfileIdSchema,
  agentGrantMaxResources,
  AppIdSchema,
  agentGrantAllowsTasks,
  chatAddRefusals,
  chatConsentRefusal,
  connectionModeRefusal,
  chatGrantShape,
  signInCopyConsentVersion,
  OpensteerError,
  raisedBeforeEffect,
  agentConnectionWidened,
  agentGrantBeyond,
  agentGrantHolds,
  directWorkConsentVersion,
  everythingAgentGrant,
  agentGrantNarrowed,
  agentGrantResourceKey,
  DeviceIdSchema,
  isAgentGrantCoveringResource,
  minThreadAccessMode,
  threadAccessModeAtMost,
  type ThreadAccessMode,
  type AgentGrant,
  type AgentGrantCoveringResource,
  type UserId,
} from "@opensteer/core";
import {
  agentConnectionConsentRefusals,
  agentConnectionResource,
  agentConnectionVerificationChangedMessage,
  type AgentConnection,
  type AgentConnectionResource,
  type AgentConnectionRoute,
  type AgentConnectionState,
} from "@opensteer/protocol";
import {
  AgentConnectionIdentityAtConsentSchema,
  AgentDirectoryDocumentSchema,
  type AgentDirectoryDocument,
  type AgentConnectionIdentityAtConsent,
} from "@opensteer/control-plane-protocol";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { outsideName } from "@opensteer/shared/outsideName";
import {
  sql,
  type ExpressionBuilder,
  type Kysely,
  type Selectable,
  type Transaction,
} from "kysely";
import { AgentOperationEndingSchema, type RunId } from "@opensteer/core";
import type { AgentConnectionTable, DatabaseSchema } from "./schema.js";
import { isIdentityStillVerified } from "./agent-directory-verification.js";
import { withDatabaseTransaction } from "./connection.js";
import { databaseOperation } from "./operation-budget.js";
import {
  connectionAttempts,
  latestConnectionUncertainty,
  lockConnectionFamily,
  closeEndedConnectionProposals,
  markPluginChildrenRevoked,
  outstandingAttempts,
  publishEndedConnections,
  revokePluginChildren,
  standardCdpSilentMs,
} from "./connection-disconnect.js";
import { assertCompared, comparedDigest, jsonValue } from "./store-primitives.js";
import { administrationCommand, type CommandIdentity } from "./administration-command.js";
import {
  admitExecution,
  assertPluginDelegation,
  beginCloudOrder,
  connectionGrantsAsHeld,
  intersectHeldGrants,
  grantAsHeld,
  grantCoverage,
  type AuthoritySubject,
} from "./resource-access.js";
import { closeObsoleteAgentOperationRequests } from "./agent-work-store.js";
import {
  activePluginBinding,
  chatEndReason,
  chatEndedUnrevoked,
  connectionState,
  bridgeStoredExpiry,
  connectionActive,
  expiresByTime,
  liveConnection,
  liveMcpParent,
  pluginEndedUnrevoked,
} from "./connection-liveness.js";
import type { BridgeEndedBy, BridgeSenders } from "./schema.js";
import {
  agentConnectionIdleMilliseconds,
  agentConnectionRefreshRetryMilliseconds,
  agentConnectionSignInWindowMilliseconds,
  agentConnectionUseResolutionMilliseconds,
  dropConnectionTokens,
  insertConnectionTokens,
  pruneConnectionTokens,
  type AgentConnectionTokenHashes,
} from "./agent-connection-tokens.js";
import type { PersonalMutationTransaction } from "./personal-mutation.js";
import { channelProviderCatalog, type ChannelAccountId } from "@opensteer/channel-core";

const consentToAskAnew = (version: number) => Math.min(version, directWorkConsentVersion);

interface AgentConnectionEdit {
  readonly newBrowser?: {
    readonly homeRunnerId: RunnerId | null;
    readonly refresh?: (() => Promise<void>) | undefined;
    readonly erased?: ((id: string) => boolean) | undefined;
    readonly orderFor?: (label: string) => Promise<HostedConsentOrder | null>;
  };
  readonly connectionId: string;
  readonly expectedRevision: number;
  readonly label?: string;
  readonly accessMode?: AgentConnection["accessMode"];
  readonly grant?: AgentGrant;
  /** The person's app showed them `browserProfileAccessWarning` beside what they gave. */
  readonly sawSignInWarning?: boolean;
  /** What the person read and said yes to (`connectionCompared`). */
  readonly compared?: string | undefined;
}
/** A connected agent as a change of it is compared with it: its grants as the Home holds them. */
export const connectionCompared = (
  { accessMode, label }: Pick<AgentConnection, "accessMode" | "label">,
  held: AgentGrant,
  next: AgentGrant,
) => [label, accessMode, held, next];

/** What a new messaging bridge covers and who may speak to it, chosen on its consent. */
export interface BridgeConsent {
  readonly userId: UserId;
  readonly accountId: ChannelAccountId;
  /** One named channel or group; absent covers direct messages to the bot or account. */
  readonly conversation?: { readonly id: string; readonly name: string } | undefined;
  readonly senders: BridgeSenders;
  readonly accessMode: AgentConnection["accessMode"];
  readonly grant: AgentGrant;
  readonly label?: string | undefined;
}

/** What a refresh did with the refresh token it was given. */
export type AgentConnectionRefresh =
  | { readonly kind: "rotated" }
  /** The token just exchanged, again within the retry window: its successor is given again. */
  | { readonly kind: "retried" }
  /** A retired refresh token came back: the connection is revoked now, as a Disconnect does. */
  | { readonly kind: "reused"; readonly userId: UserId; readonly connectionId: string }
  | { readonly kind: "invalid" };

/**
 * Why creating or widening a plugin's connection may commit under the binding's row lock:
 * - `"person"`: the authenticated owner acted directly or approved a proposal.
 * - `"parent-delegation"`: a connected agent delegating within its own grant (valid only when the
 *   binding is parented to that live connection, so its grant is cut to the parent's and the
 *   parent's Disconnect ends it).
 * - `"none"`: narrowing, removing, inheriting, or an unchanged rebind only.
 */
export type PluginBindingWidening = "person" | "parent-delegation" | "none";

interface PluginConnectionEdit {
  readonly grant: AgentGrant;
  readonly accessMode: AgentConnection["accessMode"];
}

export interface PluginBindingRequest {
  readonly userId: UserId;
  readonly pluginId?: string | undefined;
  readonly originConnectionId: string | null;
  readonly subject: AuthoritySubject;
  readonly connection?: PluginConnectionEdit | null | undefined;
  /** What the person read and said yes to (`PluginConnectionChange`). */
  readonly compared?: string | undefined;
  /** Rechecked against the locked binding. Omission grants no widening authority. */
  readonly widening?: PluginBindingWidening | undefined;
}

interface ConnectionTerms {
  readonly grant: AgentGrant;
  readonly accessMode: AgentConnection["accessMode"];
}

interface PluginBindingSnapshot extends ConnectionTerms {
  readonly parentConnectionId: string | null;
  readonly parent?: ConnectionTerms | undefined;
}

/**
 * What setting a plugin's connection changes, by what it really holds: as the Home holds it, cut to
 * its agent's grant and at the lower of both modes.
 */
interface PluginConnectionChange {
  /** Undefined while it has none that acts. */
  readonly before: ConnectionTerms | undefined;
  /** The grant it was saved with, of which it may hold less now. */
  readonly stored: AgentGrant | undefined;
  readonly after: ConnectionTerms;
  /** The agent whose Disconnect ends it now, and would not any more; null where none is lost. */
  readonly freedFrom: string | null;
}
/** The same with what it was compared with, the plugin's version included (`comparedDigest`). */
export interface ComparedPluginConnection extends PluginConnectionChange {
  readonly compared: string;
}

/** The one comparison: the store decides by it, and an ask says it to the person. */
async function pluginConnectionChange(
  db: Kysely<DatabaseSchema>,
  userId: UserId,
  previous: PluginBindingSnapshot | undefined,
  next: PluginBindingSnapshot,
): Promise<PluginConnectionChange> {
  const sides = previous ? [next, previous] : [next];
  const grants = await connectionGrantsAsHeld(
    db,
    userId,
    sides.flatMap(({ grant, parent }) => [grant, parent?.grant ?? everythingAgentGrant]),
    sides.flatMap(({ parentConnectionId: id }) => [id ?? "", id ?? ""]),
  );
  const [after, before] = sides.map(({ accessMode, parent }, index) => ({
    grant: parent
      ? intersectHeldGrants(grants[index * 2]!, grants[index * 2 + 1]!)
      : grants[index * 2]!,
    accessMode: minThreadAccessMode(accessMode, parent?.accessMode),
  }));
  return {
    before,
    stored: previous?.grant,
    after: after!,
    freedFrom: next.parentConnectionId === null ? (previous?.parentConnectionId ?? null) : null,
  };
}

/**
 * Whether the person has to say yes to it. Losing its agent widens it even if it holds no more, as
 * that agent's Disconnect no longer ends it.
 */
function widensPluginConnection({ before, after, freedFrom }: PluginConnectionChange): boolean {
  return !before || freedFrom !== null || agentConnectionWidened(before, after);
}

function pluginBindingRecord(database: Kysely<DatabaseSchema>, owner: UserId, pluginId: string) {
  return database
    .selectFrom("plugins")
    .select(["id", "activeVersion", "activationGeneration", "originConnectionId", "name"])
    .where("ownerId", "=", owner)
    .where("id", "=", pluginId)
    .where("deleting", "=", false)
    .executeTakeFirst();
}

/** Main-computer files come with Tasks. A legacy file entry never granted them. */
export async function grantForStorage(
  database: Kysely<DatabaseSchema>,
  grant: AgentGrant,
): Promise<AgentGrant> {
  if (grant.scope !== "selected" || !grant.files?.length) return grant;
  const main = await database
    .selectFrom("devices")
    .select("id")
    .where("kind", "=", "home")
    .where("removedAt", "is", null)
    .executeTakeFirst();
  if (!main || !grant.files.includes(main.id)) return grant;
  const { files, ...rest } = grant;
  const kept = files.filter((id) => id !== main.id);
  return kept.length ? { ...rest, files: kept } : rest;
}

export class AgentConnectionStore {
  readonly database: Kysely<DatabaseSchema>;
  readonly now: () => Date;
  constructor(database: Kysely<DatabaseSchema>, now: () => Date = () => new Date()) {
    this.database = database;
    this.now = now;
  }
  /** Refuses anyone but the personal owner, who alone approves and manages agents. */
  requireOwner(userId: UserId): Promise<void> {
    return requirePersonalOwner(this.database, userId);
  }
  pluginBinding(userId: UserId, pluginId: string, version: number, generation?: number) {
    return this.database
      .selectFrom("agentConnections")
      .select("id")
      .where("userId", "=", userId)
      .where("pluginId", "=", pluginId)
      .where("pluginVersion", "=", version)
      .$if(generation !== undefined, (query) =>
        query.where("pluginActivationGeneration", "=", generation!),
      )
      .where("revokedAt", "is", null)
      .where(activePluginBinding())
      .executeTakeFirst();
  }

  async #readActiveBinding(
    userId: UserId,
    plugin:
      | Pick<
          NonNullable<Awaited<ReturnType<typeof pluginBindingRecord>>>,
          "id" | "activeVersion" | "activationGeneration"
        >
      | undefined,
  ): Promise<PluginBindingSnapshot | undefined> {
    if (plugin?.activeVersion == null) return undefined;
    const current = await this.database
      .selectFrom("agentConnections")
      .leftJoin("agentConnections as parent", (join) =>
        join
          .onRef("parent.id", "=", "agentConnections.parentConnectionId")
          .onRef("parent.userId", "=", "agentConnections.userId"),
      )
      .select([
        "agentConnections.grant",
        "agentConnections.accessMode",
        "agentConnections.parentConnectionId",
        "parent.grant as parentGrant",
        "parent.accessMode as parentAccessMode",
        sql<boolean>`(agent_connections.parent_connection_id is null or ${liveMcpParent(this.now())})`.as(
          "parentLive",
        ),
      ])
      .where("agentConnections.userId", "=", userId)
      .where("agentConnections.pluginId", "=", plugin.id)
      .where("agentConnections.pluginVersion", "=", plugin.activeVersion)
      .where("agentConnections.pluginActivationGeneration", "=", plugin.activationGeneration)
      .where("agentConnections.revokedAt", "is", null)
      .where(activePluginBinding())
      .executeTakeFirst();
    if (!current || !current.parentLive) return undefined;
    return {
      grant: current.grant,
      accessMode: current.accessMode,
      parentConnectionId: current.parentConnectionId,
      parent:
        current.parentConnectionId && current.parentGrant && current.parentAccessMode
          ? { grant: current.parentGrant, accessMode: current.parentAccessMode }
          : undefined,
    };
  }

  /**
   * Advisory read of what setting `connection` on `pluginId` would change, for the words of an ask.
   * `agentId` is the connected agent it would work under: the one that asked, or none.
   */
  async pluginConnectionChange(input: {
    readonly userId: UserId;
    readonly pluginId?: string | undefined;
    readonly connection: PluginConnectionEdit;
    readonly agentId?: string | undefined;
  }): Promise<ComparedPluginConnection> {
    const { userId, pluginId, agentId } = input;
    const plugin = pluginId
      ? await pluginBindingRecord(this.database, userId, pluginId)
      : undefined;
    const parent = agentId
      ? await this.database
          .selectFrom("agentConnections as parent")
          .select(["parent.grant", "parent.accessMode"])
          .where("parent.id", "=", agentId)
          .where("parent.userId", "=", userId)
          .where(liveMcpParent(this.now()))
          .executeTakeFirst()
      : undefined;
    const previous = await this.#readActiveBinding(userId, plugin);
    const change = await pluginConnectionChange(this.database, userId, previous, {
      grant: await grantForStorage(this.database, AgentGrantSchema.parse(input.connection.grant)),
      accessMode: input.connection.accessMode,
      parentConnectionId: agentId ?? null,
      parent,
    });
    // One that has no version yet, or no row at all, is the same: new.
    const active = plugin?.activeVersion == null ? null : [plugin.id, plugin.activationGeneration];
    return { ...change, compared: comparedDigest([active, previous ?? null, change]) };
  }

  /**
   * Advisory read for the door: whether setting `connection` on `pluginId` without a parent
   * connection would create or widen the active binding. `preparePluginBindingCommit` still
   * decides authoritatively under the binding's row lock.
   */
  async wouldPluginBindingWiden(input: {
    readonly userId: UserId;
    readonly pluginId?: string | undefined;
    readonly connection: PluginConnectionEdit;
  }): Promise<boolean> {
    return widensPluginConnection(await this.pluginConnectionChange(input));
  }

  async preparePluginBinding(input: {
    readonly userId: UserId;
    readonly pluginId?: string | undefined;
    readonly subject: AuthoritySubject;
    readonly connection?: PluginConnectionEdit | null | undefined;
  }) {
    const execution = await admitExecution(this.database, {
      ownerUserId: input.userId,
      subject: input.subject,
    });
    const originConnectionId = execution.agentConnection?.agentConnectionId ?? null;
    const plugin = input.pluginId
      ? await pluginBindingRecord(this.database, input.userId, input.pluginId)
      : undefined;
    if (
      input.connection &&
      plugin &&
      execution.agentConnection &&
      plugin.originConnectionId !== originConnectionId
    )
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    if (!input.connection) return { originConnectionId, connection: input.connection };
    const grant = await grantForStorage(
      this.database,
      AgentGrantSchema.parse(input.connection.grant),
    );
    assertConnectionMode("agent", input.connection.accessMode);
    assertPluginDelegation(execution, grant, input.connection.accessMode);
    await assertGrantable(this.database, input.userId, grant);
    return { originConnectionId, connection: { ...input.connection, grant } };
  }

  async bindPlugin(input: {
    readonly userId: UserId;
    readonly pluginId: string;
    readonly version?: number;
    readonly subject: AuthoritySubject;
    readonly connection: Exclude<PluginBindingRequest["connection"], undefined>;
    readonly identity?: CommandIdentity;
    readonly compared?: string | undefined;
    readonly widening?: PluginBindingRequest["widening"];
  }): Promise<void> {
    await commitPersonalMutation(this.database, (tx) =>
      administrationCommand(tx, input.identity, async () => {
        const plugin = await pluginBindingRecord(tx, input.userId, input.pluginId);
        if (!plugin?.activeVersion)
          throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
        const execution = await admitExecution(tx, {
          ownerUserId: input.userId,
          subject: input.subject,
        });
        const originConnectionId = execution.agentConnection?.agentConnectionId ?? null;
        const bind = await this.preparePluginBindingCommit(tx, { ...input, originConnectionId });
        await bind?.(input.pluginId, input.version ?? plugin.activeVersion);
      }),
    );
  }

  /** Lock the publisher and previous binding before the backend mutates its version. */
  async preparePluginBindingCommit(tx: PersonalMutationTransaction, input: PluginBindingRequest) {
    const discovered = input.pluginId
      ? await pluginBindingRecord(tx, input.userId, input.pluginId)
      : undefined;
    if (input.connection === undefined && !discovered?.activeVersion) return;
    const bindings = tx
      .selectFrom("agentConnections")
      .where("userId", "=", input.userId)
      .where("pluginId", "=", input.pluginId ?? "")
      .where("revokedAt", "is", null);
    const parents = await tx
      .selectFrom("agentConnections")
      .selectAll()
      .where("pluginId", "is", null)
      .where("revokedAt", "is", null)
      .where((eb) =>
        eb.or([
          ...(input.pluginId ? [eb("id", "in", bindings.select("parentConnectionId"))] : []),
          ...(input.originConnectionId ? [eb("id", "=", input.originConnectionId)] : []),
          ...(discovered?.originConnectionId &&
          discovered.originConnectionId !== input.originConnectionId
            ? [eb("id", "=", discovered.originConnectionId)]
            : []),
        ]),
      )
      .orderBy("id")
      .forNoKeyUpdate()
      .execute();
    // Use fresh snapshots after a parent lock wait. Locking the old child in that
    // same statement can retain its row lock even when the recheck drops the row.
    // The personal mutation fence serializes handovers without a parent.
    const before = input.pluginId
      ? await pluginBindingRecord(tx, input.userId, input.pluginId)
      : undefined;
    const existing = input.pluginId
      ? await bindings.selectAll().orderBy("id").forNoKeyUpdate().execute()
      : [];
    const previous = existing.find(
      (row) =>
        row.pluginVersion === before?.activeVersion &&
        row.pluginActivationGeneration === before?.activationGeneration,
    );
    if (input.connection === undefined && !previous) return;
    if (input.compared !== undefined && input.connection) {
      const { compared } = await new AgentConnectionStore(tx, this.now).pluginConnectionChange({
        userId: input.userId,
        pluginId: input.pluginId,
        connection: input.connection,
        agentId: input.originConnectionId ?? undefined,
      });
      if (compared !== input.compared)
        throw raisedBeforeEffect(
          new OpensteerError({
            code: "forbidden",
            reason: "authority-changed",
            message: "What this plugin may use changed since it was read. Look at it again.",
          }),
        );
    }
    return async (pluginId: string, version: number) => {
      const plugin = await pluginBindingRecord(tx, input.userId, pluginId);
      if (!plugin || plugin.activeVersion !== version)
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      const now = this.now();
      const inherit = input.connection === undefined;
      const parentConnectionId = inherit
        ? (previous?.parentConnectionId ?? null)
        : input.originConnectionId;
      const chosen = inherit ? previous : input.connection;
      if (inherit && previous?.pluginActivationGeneration === plugin.activationGeneration) return;
      const parent = parents.find(({ id }) => id === parentConnectionId);
      const publisher = inherit
        ? undefined
        : await admitExecution(tx, { ownerUserId: input.userId, subject: input.subject });
      if (
        publisher &&
        ((publisher.agentConnection?.agentConnectionId ?? null) !== parentConnectionId ||
          // A connected agent sets it only for what it made. The person's own agents may for any
          // plugin of theirs, and the person says yes to what that widens.
          (publisher.agentConnection && parentConnectionId !== plugin.originConnectionId))
      )
        throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
      if (
        !chosen ||
        (inherit && parentConnectionId && (!parent || !connectionActive(parent, now)))
      ) {
        await revokePluginChildren(tx, existing, now);
        if (existing.length) pluginBindingChanged(tx, input.userId);
        return;
      }
      let accessMode = chosen.accessMode;
      // Inherit the stored grant unchanged.
      let grant = AgentGrantSchema.parse(chosen.grant);
      if (!inherit) grant = await grantForStorage(tx, grant);
      const execution =
        publisher ??
        (parentConnectionId
          ? await admitExecution(tx, {
              ownerUserId: input.userId,
              subject: { kind: "connection", agentConnectionId: parentConnectionId },
            })
          : undefined);
      if (execution) {
        if (inherit && execution.agentConnection) {
          const root = parentConnectionId ?? "";
          const [held] = await connectionGrantsAsHeld(tx, input.userId, [grant], [root]);
          grant = agentGrantNarrowed(grant, execution.agentConnection.grant)
            ? intersectHeldGrants(held!, execution.agentConnection.grant)
            : grant;
          accessMode = minThreadAccessMode(accessMode, execution.mode);
        } else {
          await assertGrantable(tx, input.userId, grant);
        }
        assertConnectionMode("agent", accessMode);
        assertPluginDelegation(execution, grant, accessMode);
      }
      if (!inherit) {
        const previousParent = previous?.parentConnectionId
          ? parents.find(
              (row) => row.id === previous.parentConnectionId && connectionActive(row, now),
            )
          : undefined;
        const livePrevious =
          previous && (!previous.parentConnectionId || previousParent)
            ? {
                grant: previous.grant,
                accessMode: previous.accessMode,
                parentConnectionId: previous.parentConnectionId,
                parent: previousParent
                  ? { grant: previousParent.grant, accessMode: previousParent.accessMode }
                  : undefined,
              }
            : undefined;
        const nextParent =
          parentConnectionId && parent && connectionActive(parent, now)
            ? { grant: parent.grant, accessMode: parent.accessMode }
            : undefined;
        if (
          input.widening !== "person" &&
          !(input.widening === "parent-delegation" && nextParent) &&
          widensPluginConnection(
            await pluginConnectionChange(tx, input.userId, livePrevious, {
              grant,
              accessMode,
              parentConnectionId,
              parent: nextParent,
            }),
          )
        ) {
          throw new OpensteerError({
            code: "forbidden",
            reason: "authority-changed",
            message: "Creating or widening this plugin connection requires approval.",
          });
        }
      }
      const current = existing.find(
        (row) =>
          row.pluginVersion === version &&
          row.pluginActivationGeneration === plugin.activationGeneration &&
          row.parentConnectionId === parentConnectionId &&
          row.accessMode === accessMode &&
          isDeepStrictEqual(row.grant, grant),
      );
      // The old bindings end before the successor is written (one live binding per version),
      // and what they held moves to it: a handover is not a Disconnect.
      const ended = await markPluginChildrenRevoked(
        tx,
        existing.filter((row) => row.id !== current?.id),
        now,
      );
      const successor = current?.id ?? `mcn_${randomUUID()}`;
      if (!current)
        await tx
          .insertInto("agentConnections")
          .values({
            id: successor,
            userId: input.userId,
            label: outsideName(plugin.name, 120) || "Plugin",
            clientName: "Plugin",
            resource: "opensteer:plugin",
            createdAt: now,
            connectedAt: now,
            expiresAt: bridgeStoredExpiry,
            lastUsedAt: null,
            revokedAt: null,
            grant: jsonValue(grant),
            consentVersion: 2,
            pluginId: plugin.id,
            pluginVersion: version,
            pluginActivationGeneration: plugin.activationGeneration,
            parentConnectionId,
            accessMode,
          })
          .execute();
      await publishEndedConnections(tx, ended, successor);
      await closeEndedConnectionProposals(tx, ended);
      if (ended.length || !current) pluginBindingChanged(tx, input.userId);
    };
  }

  async #checkConsent(database: Kysely<DatabaseSchema>, input: ConsentCheck) {
    await requirePersonalOwner(database, input.userId);
    const evidence = input.identityAtConsent;
    if (input.directoryIssuer && evidence && evidence.kind !== "unverified") {
      const directory = await new AgentConnectionStore(database, this.now).loadDirectory(
        input.directoryIssuer,
      );
      if (directory && !isIdentityStillVerified(evidence, directory)) {
        throw new OpensteerError({
          code: "conflict",
          reason: agentConnectionConsentRefusals.verificationChanged,
          message: agentConnectionVerificationChangedMessage,
        });
      }
    }
    const grant = await grantForStorage(database, AgentGrantSchema.parse(input.grant));
    const { accessMode } = input;
    assertConnectionMode("agent", accessMode);
    await assertGrantable(database, input.userId, grant);
    return grant;
  }

  /** Check before asking the Account, then check again inside the commit. Never hold
   * the personal mutation transaction across an Account call or a catalog refresh. */
  async #orderBrowser(input: ConsentCheck & { connectionId?: string }, scope: DisposableStack) {
    if (!input.newBrowser?.order) return null;
    const grant = await this.#checkConsent(this.database, input);
    if (grant.scope !== "selected" || grant.resources.length >= agentGrantMaxResources)
      throw new OpensteerError({
        code: "bad_request",
        message: "Choose selected access with room for a browser.",
      });
    if (
      input.connectionId &&
      (await this.database
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", input.connectionId)
        .executeTakeFirst())
    )
      return "replay";
    beginCloudOrder(scope, input.userId);
    return input.newBrowser.order();
  }

  /**
   * `consentVersion` 2: the person chose what it gets on the grant screen; 3 where that screen
   * says it showed them `browserProfileAccessWarning` too.
   */
  async create(input: {
    readonly newBrowser?: NewBrowser | undefined;
    userId: UserId;
    label: string;
    clientName: string;
    accessMode: AgentConnection["accessMode"];
    resource: string;
    /** Until when it may finish signing in; `agentConnectionSignInWindowMilliseconds` by default. */
    expiresAt?: Date;
    grant: AgentGrant;
    sawSignInWarning?: boolean;
    clientFingerprint?: string;
    redirectUri?: string;
    /** Who the person was shown at consent. */
    identityAtConsent?: AgentConnectionIdentityAtConsent;
    directoryIssuer?: string;
  }): Promise<AgentConnection> {
    using scope = new DisposableStack();
    const ordered = await this.#orderBrowser(input, scope);
    if (ordered && ordered !== "replay")
      input = {
        ...input,
        grant: includingBrowser(input.grant, ordered.profileId),
        newBrowser: undefined,
      };
    return await commitPersonalMutation(this.database, async (tx, mutation) => {
      mutation.react({ type: "agentGrantChanged" });
      const grant = await this.#checkConsent(tx, input);
      const { accessMode } = input;
      const row = await tx
        .insertInto("agentConnections")
        .values({
          id: `mcn_${randomUUID()}`,
          userId: input.userId,
          // Names from outside enter clean (`outsideName`): never stored or served dirty.
          label: outsideName(input.label, 120) || outsideName(input.clientName, 100) || "Agent",
          clientName: outsideName(input.clientName, 100) || "Agent",
          accessMode,
          credential: "oauth",
          resource: normalizeConnectionResource(input.resource),
          createdAt: this.now(),
          expiresAt:
            input.expiresAt ??
            new Date(this.now().getTime() + agentConnectionSignInWindowMilliseconds),
          lastUsedAt: null,
          revokedAt: null,
          grant: jsonValue(grant),
          consentVersion: input.sawSignInWarning ? signInCopyConsentVersion : 2,
          clientFingerprint: input.clientFingerprint ?? null,
          redirectUri: input.redirectUri ?? null,
          identityAtConsent: input.identityAtConsent
            ? jsonValue(
                cleanIdentityNames(
                  AgentConnectionIdentityAtConsentSchema.parse(input.identityAtConsent),
                ),
              )
            : null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await expireAgentAccessNotices(tx, row.createdAt);
      if (ordered && ordered !== "replay") await recordHostedConsent(tx, row, ordered);
      // Told with the browser made for it.
      const connection = view(await giveNewBrowser(tx, row, input.newBrowser), "active");
      await recordAgentAccess(tx, mutation, connection, row.createdAt);
      return connection;
    });
  }
  /**
   * Creates a direct access-token connection for an agent or script that cannot sign in with
   * OAuth. Same row, grant, safety mode, 90-day idle expiry and Disconnect transaction as an
   * OAuth connection; an idempotent replay within the 10-minute window returns the same row.
   */
  async createToken(input: {
    readonly newBrowser?: NewBrowser | undefined;
    readonly userId: UserId;
    readonly connectionId: string;
    readonly label: string;
    readonly accessMode: AgentConnection["accessMode"];
    readonly grant: AgentGrant;
    readonly sawSignInWarning?: boolean;
    readonly tokenHash: string;
  }): Promise<{ readonly connection: AgentConnection; readonly created: boolean }> {
    using scope = new DisposableStack();
    const ordered = await this.#orderBrowser(input, scope);
    const hostedConsentProfileId =
      ordered && ordered !== "replay" ? BrowserProfileIdSchema.parse(ordered.profileId) : null;
    return await commitPersonalMutation(this.database, async (tx, mutation) => {
      mutation.react({ type: "agentGrantChanged" });
      await requirePersonalOwner(tx, input.userId);
      assertConnectionMode("agent", input.accessMode);
      const grant = await grantForStorage(tx, AgentGrantSchema.parse(input.grant));
      const granted = hostedConsentProfileId
        ? includingBrowser(grant, hostedConsentProfileId)
        : grant;
      await assertGrantable(tx, input.userId, granted);
      const now = this.now();
      const cleanLabel = outsideName(input.label, 120) || "Agent";
      const inserted =
        ordered === "replay"
          ? undefined
          : await tx
              .insertInto("agentConnections")
              .values({
                id: input.connectionId,
                userId: input.userId,
                label: cleanLabel,
                clientName: outsideName(input.label, 100) || "Agent",
                accessMode: input.accessMode,
                credential: "token",
                resource: agentConnectionResource.any,
                createdAt: now,
                connectedAt: now,
                expiresAt: new Date(now.getTime() + agentConnectionIdleMilliseconds),
                lastUsedAt: null,
                revokedAt: null,
                hostedConsentProfileId,
                grant: jsonValue(granted),
                consentVersion: input.sawSignInWarning ? signInCopyConsentVersion : 2,
                clientFingerprint: null,
                redirectUri: null,
                identityAtConsent: null,
              })
              .onConflict((conflict) => conflict.column("id").doNothing())
              .returningAll()
              .executeTakeFirst();
      if (inserted) {
        await expireAgentAccessNotices(tx, now);
        if (ordered && ordered !== "replay") await recordHostedConsent(tx, inserted, ordered);
        await tx
          .insertInto("agentConnectionTokens")
          .values({
            tokenHash: input.tokenHash,
            connectionId: inserted.id,
            kind: "direct",
            createdAt: now,
            expiresAt: null,
            retiredAt: null,
          })
          .execute();
        const connection = view(
          await giveNewBrowser(tx, inserted, hostedConsentProfileId ? undefined : input.newBrowser),
          "active",
        );
        await recordAgentAccess(tx, mutation, connection, now);
        return { connection, created: true };
      }
      const existing = await tx
        .selectFrom("agentConnections")
        .selectAll()
        .where("id", "=", input.connectionId)
        .executeTakeFirst();
      if (
        existing &&
        existing.userId === input.userId &&
        existing.credential === "token" &&
        existing.revokedAt === null &&
        existing.label === cleanLabel &&
        existing.accessMode === input.accessMode &&
        isDeepStrictEqual(
          AgentGrantSchema.parse(existing.grant),
          await replayGrant(tx, existing, grant, input.newBrowser),
        ) &&
        now.getTime() - existing.createdAt.getTime() <= agentConnectionSignInWindowMilliseconds
      ) {
        return { connection: view(existing, "active"), created: false };
      }
      throw new OpensteerError({
        code: "conflict",
        message: "That access token request can no longer be replayed.",
      });
    });
  }
  /**
   * A messaging bridge: the same row a connected agent has, reached through a chat. It has no
   * credential and no expiry, and holds `tasks` always.
   */
  async createBridge(input: BridgeConsent): Promise<AgentConnection> {
    return commitPersonalMutation(this.database, async (tx, mutation) => {
      mutation.react({ type: "agentGrantChanged" });
      await requirePersonalOwner(tx, input.userId);
      const grant = await grantForStorage(tx, AgentGrantSchema.parse(input.grant));
      assertBridgeGrant(input.senders, input.conversation !== undefined, grant);
      const account = await tx
        .selectFrom("channelAccounts")
        .innerJoin("channelConnections", "channelConnections.id", "channelAccounts.connectionId")
        .select(["channelAccounts.provider", "channelAccounts.status"])
        .where("channelAccounts.id", "=", input.accountId)
        .where("channelConnections.ownerUserId", "=", input.userId)
        .where("channelConnections.status", "!=", "revoked")
        .executeTakeFirst();
      if (!account || account.status === "revoked")
        throw new OpensteerError({
          code: "not_found",
          message: chatAddRefusals.accountGone,
        });
      const { accessMode } = input;
      assertConnectionMode("chat", accessMode);
      await assertGrantable(tx, input.userId, grant);
      const provider = bridgeProviderLabel(account.provider);
      const conversationName = input.conversation
        ? outsideName(input.conversation.name, 160) || null
        : null;
      const row = await tx
        .insertInto("agentConnections")
        .values({
          id: `mcn_${randomUUID()}`,
          userId: input.userId,
          label:
            outsideName(input.label ?? bridgeLabel(provider, conversationName ?? undefined), 120) ||
            provider,
          clientName: provider,
          accessMode,
          resource: bridgeResource,
          createdAt: this.now(),
          expiresAt: bridgeStoredExpiry,
          lastUsedAt: null,
          revokedAt: null,
          grant: jsonValue(grant),
          consentVersion: 2,
          bridgeAccountId: input.accountId,
          bridgeConversationId: input.conversation?.id ?? null,
          bridgeSenders: input.senders,
          bridgeConversationName: conversationName,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
        .catch((error: unknown) => {
          if (
            error instanceof Error &&
            "constraint" in error &&
            error.constraint === "agent_connections_bridge_cover"
          )
            throw new OpensteerError({
              code: "conflict",
              message: chatAddRefusals.conversationTaken,
            });
          throw error;
        });
      const connection = view(row, "active");
      await expireAgentAccessNotices(tx, row.createdAt);
      await recordAgentAccess(tx, mutation, connection, row.createdAt);
      return connection;
    });
  }
  async loadDirectory(issuer: string): Promise<AgentDirectoryDocument | null> {
    const row = await this.database
      .selectFrom("agentDirectoryCache")
      .select("document")
      .where("issuer", "=", issuer)
      .executeTakeFirst();
    return row ? AgentDirectoryDocumentSchema.parse(row.document) : null;
  }

  acceptDirectory(
    issuer: string,
    document: AgentDirectoryDocument,
  ): Promise<AgentDirectoryDocument> {
    return withPersonalTransaction(this.database, async (tx) => {
      const current = await new AgentConnectionStore(tx, this.now).loadDirectory(issuer);
      if (current && document.revision < current.revision) return current;
      if (
        document.revision === current?.revision &&
        (Date.parse(document.issuedAt) <= Date.parse(current.issuedAt) ||
          !isDeepStrictEqual(document.entries, current.entries))
      ) {
        return current;
      }
      const acceptedAt = this.now();
      const newRevision = current?.revision !== document.revision;
      const encoded = jsonValue(document);
      await tx
        .insertInto("agentDirectoryCache")
        .values({ issuer, document: encoded, acceptedAt })
        .onConflict((conflict) =>
          conflict.column("issuer").doUpdateSet({
            document: encoded,
            ...(newRevision ? { acceptedAt } : {}),
          }),
        )
        .execute();
      if (!newRevision) return document;
      const rows = await tx
        .selectFrom("agentConnections")
        .select(["id", "identityAtConsent"])
        .where("verificationWithdrawnAt", "is", null)
        .where("identityAtConsent", "is not", null)
        .execute();
      const withdrawn: string[] = [];
      for (const row of rows) {
        const evidence = identityAtConsent(row.identityAtConsent);
        if (
          evidence &&
          evidence.kind !== "unverified" &&
          evidence.directoryRevision < document.revision &&
          !isIdentityStillVerified(evidence, document)
        )
          withdrawn.push(row.id);
      }
      if (withdrawn.length > 0) {
        await tx
          .updateTable("agentConnections")
          .set({ verificationWithdrawnAt: acceptedAt })
          .where("id", "in", withdrawn)
          .where("verificationWithdrawnAt", "is", null)
          .execute();
      }
      return document;
    });
  }

  async #stopPending(id: string, stoppedAt: Date): Promise<boolean> {
    const attempts = await connectionAttempts(this.database, id, { stoppedAt });
    return outstandingAttempts(attempts).length > 0;
  }

  // Only subscriptions to a final notice. Neither admission nor the list reads this map.
  readonly #stopWatches = new Map<string, { userId: UserId; stoppedAt: Date }>();

  /** Called before announcing Stop and again for a Stop recovered at startup. */
  async watchStop(userId: UserId, id: string, stoppedAt: Date): Promise<void> {
    // A failed first read leaves the subscription for maintenance to check again.
    let pending = true;
    try {
      pending = await this.#stopPending(id, stoppedAt);
    } finally {
      if (pending) this.#stopWatches.set(id, { userId, stoppedAt });
      else this.#stopWatches.delete(id);
    }
  }

  /** Consume each subscription once. Resume, another Stop and Disconnect retire it silently. */
  async publishFinishedStops(publish: (userId: UserId) => void): Promise<void> {
    for (const [id, watch] of this.#stopWatches) {
      if (await this.#stopPending(id, watch.stoppedAt)) continue;
      const current = await this.database
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", id)
        .where("userId", "=", watch.userId)
        .where("stoppedAt", "=", watch.stoppedAt)
        .where("revokedAt", "is", null)
        .where("expiresAt", ">", this.now())
        .executeTakeFirst();
      if (this.#stopWatches.get(id) !== watch) continue;
      this.#stopWatches.delete(id);
      if (current) publish(watch.userId);
    }
  }

  async nextMaintenance(retryAt: Date): Promise<Date | null> {
    const { rows } = await sql<{ next: Date | null }>`
      select least(
        (select min(expires_at) from agent_connections
          where removed_at is null and revoked_at is null and ${expiresByTime}
            and (cleanup_reason is null or cleanup_reason = 'narrowed')),
        (select ${retryAt}::timestamptz where exists (
          select 1 from agent_connections
          where (cleanup_requested_at is not null and cleanup_completed_at is null)
            or (removed_at is null and ${chatEndedUnrevoked(this.now())})
            or ${pluginEndedUnrevoked(this.now())}
        )),
        (select min(cleanup_requested_at) + ${`${standardCdpSilentMs} milliseconds`}::interval
          from agent_connections
          where cleanup_requested_at is not null and cleanup_completed_at is null
            and cleanup_requested_at + ${`${standardCdpSilentMs} milliseconds`}::interval
              > ${this.now()}::timestamptz)
      ) as next
    `.execute(this.database);
    const next = rows[0]?.next ?? null;
    if (!this.#stopWatches.size) return next;
    // A device may stay away for days. The clock schedules reads, never a change of state.
    const now = this.now().getTime();
    const recent = [...this.#stopWatches.values()].some(
      ({ stoppedAt }) => now - stoppedAt.getTime() < 30_000,
    );
    const check = new Date(now + (recent ? 1000 : 30_000));
    return next && next < check ? next : check;
  }

  /**
   * Finishes an approved agent's sign-in, once: its first access and refresh tokens. From then on
   * it is connected, and its idle deadline runs from now.
   */
  async connect(connectionId: string, tokens: AgentConnectionTokenHashes): Promise<boolean> {
    return withPersonalTransaction(this.database, async (tx) => {
      const now = this.now();
      const row = await tx
        .selectFrom("agentConnections")
        .select("id")
        .where("id", "=", connectionId)
        .where("principalKind", "=", "mcp")
        .where("connectedAt", "is", null)
        .where("revokedAt", "is", null)
        .where("expiresAt", ">", now)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row) return false;
      await tx
        .updateTable("agentConnections")
        .set({
          connectedAt: now,
          expiresAt: new Date(now.getTime() + agentConnectionIdleMilliseconds),
        })
        .where("id", "=", row.id)
        .execute();
      await insertConnectionTokens(tx, row.id, tokens, now);
      return true;
    });
  }
  /**
   * Trades a refresh token for `successor`. The presented token retires; presented again, it is
   * reuse (someone else holds a copy), which revokes the connection as the person's Disconnect
   * does, in the same transaction. The one exception is a retry: the token exchanged last, within
   * `agentConnectionRefreshRetryMilliseconds`, while its successor (which the caller derives from
   * it, so it is the same one) was not exchanged yet.
   */
  async refresh(input: {
    readonly presentedHash: string;
    readonly clientFingerprint: string;
    readonly resource: string;
    readonly successor: Required<AgentConnectionTokenHashes>;
  }): Promise<AgentConnectionRefresh> {
    const found = await this.database
      .selectFrom("agentConnectionTokens")
      .select("connectionId")
      .where("tokenHash", "=", input.presentedHash)
      .where("kind", "=", "refresh")
      .executeTakeFirst();
    if (!found) return { kind: "invalid" };
    return commitPersonalMutation(this.database, async (tx) => {
      const now = this.now();
      const family = await lockConnectionFamily(tx, found.connectionId);
      // The connection first, then its tokens, as revoking and every refresh lock them.
      const connection = await tx
        .selectFrom("agentConnections")
        .select([
          "id",
          "userId",
          "grantRevision",
          "revokedAt",
          "connectedAt",
          "expiresAt",
          "clientFingerprint",
          "resource",
        ])
        .where("id", "=", found.connectionId)
        .where("credential", "=", "oauth")
        .forNoKeyUpdate()
        .executeTakeFirst();
      const tokens = await tx
        .selectFrom("agentConnectionTokens")
        .select(["tokenHash", "connectionId", "retiredAt"])
        .where("tokenHash", "in", [input.presentedHash, input.successor.refreshHash])
        .where("kind", "=", "refresh")
        .execute();
      const token = tokens.find(({ tokenHash }) => tokenHash === input.presentedHash);
      if (!connection || connection.revokedAt || token?.connectionId !== connection.id)
        return { kind: "invalid" } as const;
      await tx
        .selectFrom("agentConnectionTokens")
        .select("tokenHash")
        .where("connectionId", "=", connection.id)
        .orderBy("tokenHash")
        // FOR UPDATE: A refresh retires, deletes or revokes with these rows.
        .forUpdate()
        .execute();
      // What any trade needs, a retry's included: the client and resource it was issued to, a
      // connection still within its idle deadline, and an owner who may act.
      const expectedResource = normalizeConnectionResource(input.resource);
      const bound = async () =>
        connection.connectedAt !== null &&
        connection.clientFingerprint === input.clientFingerprint &&
        connection.resource === expectedResource &&
        connection.expiresAt.getTime() > now.getTime() &&
        (await tx
          .selectFrom("agentConnections")
          .select("id")
          .where("id", "=", connection.id)
          .where(ownerCanAct)
          .executeTakeFirst()) !== undefined;
      if (token.retiredAt !== null) {
        const successor = tokens.find(({ tokenHash }) => tokenHash === input.successor.refreshHash);
        if (
          token.retiredAt.getTime() > now.getTime() - agentConnectionRefreshRetryMilliseconds &&
          successor?.connectionId === connection.id &&
          successor.retiredAt === null
        )
          return (await bound()) ? ({ kind: "retried" } as const) : ({ kind: "invalid" } as const);
        // Reuse means the token was copied, whoever presents it: the connection ends either way.
        await revokeHeldConnection(
          tx,
          connection.userId,
          connection,
          now,
          {
            cause: "token-reuse",
          },
          family,
        );
        return { kind: "reused", userId: connection.userId, connectionId: connection.id } as const;
      }
      if (!(await bound())) return { kind: "invalid" } as const;
      await tx
        .updateTable("agentConnectionTokens")
        .set({ retiredAt: now })
        .where("tokenHash", "=", input.presentedHash)
        .execute();
      await pruneConnectionTokens(tx, connection.id, now);
      await insertConnectionTokens(tx, connection.id, input.successor, now);
      await tx
        .updateTable("agentConnections")
        .set({
          lastUsedAt: now,
          expiresAt: new Date(now.getTime() + agentConnectionIdleMilliseconds),
        })
        .where("id", "=", connection.id)
        .execute();
      return { kind: "rotated" } as const;
    });
  }
  /**
   * The live connection an unexpired access token acts for. Use is recorded once it is
   * `agentConnectionUseResolutionMilliseconds` stale, which also moves the idle deadline of a
   * connection that can refresh; one moved in from before refresh tokens keeps its fixed end.
   */
  /**
   * The connection a live access token signs in as, with its grant as the Home holds it now
   * (`heldGrant`, `grantAsHeld`), read in the same statement: what its tools are listed from.
   */
  async authenticate(
    tokenHash: string,
    resource?: AgentConnectionRoute | string,
  ): Promise<
    (AgentConnection & { readonly heldGrant: AgentGrant; readonly firstUse?: boolean }) | null
  > {
    if (databaseOperation() && !this.database.isTransaction)
      return withDatabaseTransaction(this.database, (tx) =>
        new AgentConnectionStore(tx, this.now).authenticate(tokenHash, resource),
      );
    const now = this.now();
    let query = this.database
      .selectFrom("agentConnections")
      .selectAll()
      .select(
        grantCoverage(
          sql`agent_connections."grant"`,
          sql`agent_connections.user_id`,
          sql`agent_connections.id`,
        ).as("coverage"),
      )
      .where((eb) =>
        eb(
          "id",
          "=",
          eb
            .selectFrom("agentConnectionTokens")
            .select("agentConnectionTokens.connectionId")
            .where("agentConnectionTokens.tokenHash", "=", tokenHash)
            .where((tokenEb) =>
              tokenEb.or([
                tokenEb("agentConnectionTokens.kind", "=", "direct"),
                tokenEb.and([
                  tokenEb("agentConnectionTokens.kind", "=", "access"),
                  tokenEb("agentConnectionTokens.expiresAt", ">", now),
                ]),
              ]),
            ),
        ),
      )
      .where("principalKind", "=", "mcp")
      .where("revokedAt", "is", null)
      .where("connectedAt", "is not", null)
      .where("expiresAt", ">", now)
      .where(ownerCanAct);
    if (resource !== undefined) {
      const normalized = normalizeConnectionResource(resource);
      query = query.where("resource", "in", [normalized, agentConnectionResource.any]);
    }
    const found = await query.executeTakeFirst();
    if (!found) return null;
    const { coverage, ...row } = found;
    const heldGrant = grantAsHeld(AgentGrantSchema.parse(row.grant), coverage);
    const stale = new Date(now.getTime() - agentConnectionUseResolutionMilliseconds);
    if (row.lastUsedAt !== null && row.lastUsedAt.getTime() > stale.getTime())
      return { ...view(row, "active"), heldGrant };
    const used = await this.database
      .updateTable("agentConnections")
      .set({
        lastUsedAt: now,
        expiresAt: sql<Date>`case when exists (
          select 1 from agent_connection_tokens refresh
          where refresh.connection_id = agent_connections.id and refresh.kind in ('refresh', 'direct')
            and refresh.retired_at is null)
          then ${new Date(now.getTime() + agentConnectionIdleMilliseconds)}::timestamptz
          else agent_connections.expires_at end`,
      })
      .where("id", "=", row.id)
      .where("revokedAt", "is", null)
      .where((eb) => eb.or([eb("lastUsedAt", "is", null), eb("lastUsedAt", "<=", stale)]))
      .returningAll()
      .executeTakeFirst();
    return {
      ...view(used ?? row, "active"),
      heldGrant,
      ...(row.lastUsedAt === null && used !== undefined ? { firstUse: true } : {}),
    };
  }
  async list(
    userId: UserId,
    options: {
      readonly includeRevoked?: boolean;
      /** Only these connections, when named: one row's standing without reading every row. */
      readonly ids?: readonly string[];
    } = {},
  ): Promise<AgentConnection[]> {
    await requirePersonalOwner(this.database, userId);
    if (options.ids?.length === 0) return [];
    const now = this.now();
    const rows = await this.database
      .selectFrom("agentConnections")
      .selectAll()
      .select(connectionState(this.database, now).as("connectionState"))
      .where("userId", "=", userId)
      .$if(options.ids !== undefined, (query) => query.where("id", "in", options.ids!))
      // An approval the agent never finished is not a connection: it is never listed.
      .where((eb) =>
        eb.or([eb("bridgeAccountId", "is not", null), eb("connectedAt", "is not", null)]),
      )
      .$if(!options.includeRevoked, (query) =>
        query
          .where("revokedAt", "is", null)
          .where((eb) => eb.or([eb("bridgeAccountId", "is not", null), eb("expiresAt", ">", now)])),
      )
      .$if(options.includeRevoked === true, (query) => query.where("removedAt", "is", null))
      .orderBy("createdAt", "desc")
      .execute();
    const facts = await chatFacts(
      this.database,
      rows.filter((row) => row.bridgeAccountId !== null).map((row) => row.id),
    );
    // Derived from the durable cleanup record and what its lineage still holds.
    return Promise.all(
      rows.map(async ({ connectionState: chatState, ...row }) => {
        const view = async (
          input: Selectable<AgentConnectionTable>,
          state: AgentConnectionState,
        ) => {
          const connection = connectionView(input, state, facts.get(row.id));
          if (state === "active" && row.stoppedAt && !row.bridgeAccountId)
            connection.stopPending = await this.#stopPending(row.id, row.stoppedAt);
          return connection;
        };
        const chat = row.bridgeAccountId !== null;
        // A chat reads as what it is: live is active, waiting is paused, ended is stopping until
        // nothing in its lineage is outstanding, then stopped. It never reads as active once it
        // is not live.
        const active =
          chat || row.principalKind === "plugin"
            ? chatState === "live" || (!chat && chatState === "waiting")
            : connectionActive(row, now);
        if (chat && (chatState === "waiting" || (active && facts.get(row.id)?.refused)))
          return view(row, "paused");
        if (active && row.cleanupRequestedAt === null) return view(row, "active");
        const attempts = await connectionAttempts(this.database, row.id);
        const outstanding = outstandingAttempts(attempts);
        const state = active
          ? "active"
          : chat
            ? outstanding.length === 0 && row.revokedAt !== null
              ? "stopped"
              : "stopping"
            : outstanding.some((attempt) => attempt.handedOff)
              ? "stopping"
              : outstanding.length === 0
                ? "stopped"
                : row.revokedAt === null
                  ? "expired"
                  : "revoked";
        return view(
          { ...row, ...(await latestConnectionUncertainty(this.database, row, attempts)) },
          state,
        );
      }),
    );
  }
  /** Clears "last action uncertain" once the person has checked. */
  async acknowledgeUncertain(userId: UserId, id: string): Promise<void> {
    await requirePersonalOwner(this.database, userId);
    await this.database
      .updateTable("agentConnections")
      .set({
        lastActionUncertainAt: null,
        lastActionUncertain: null,
        acknowledgedUncertaintyAt: this.now(),
      })
      .where("id", "=", id)
      .where("userId", "=", userId)
      .execute();
  }
  /** Revision-checked; returns whether the edit withdrew authority that live work may hold. */
  async update(
    userId: UserId,
    input: AgentConnectionEdit,
  ): Promise<{ readonly connection: AgentConnection; readonly narrowed: boolean }> {
    // Account calls cannot hold Home locks. Check first, then repeat under the family lock.
    using scope = new DisposableStack();
    let ordered: HostedConsentOrder | "existing" | null = null;
    if (input.newBrowser?.orderFor) {
      await requirePersonalOwner(this.database, userId);
      const current = await this.database
        .selectFrom("agentConnections")
        .selectAll()
        .where("userId", "=", userId)
        .where("id", "=", input.connectionId)
        .executeTakeFirst();
      if (!current || !connectionActive(current, this.now()))
        throw new OpensteerError({
          code: "not_found",
          message: "This agent is no longer connected.",
        });
      const grant = await grantForStorage(this.database, browserEditGrant(current, input));
      await assertGrantable(this.database, userId, grant, current.grant);
      assertConnectionMode("agent", input.accessMode ?? current.accessMode);
      assertRaisedWithinCeiling(
        this.database,
        current.accessMode,
        input.accessMode ?? current.accessMode,
      );
      let existing = await dedicatedBrowser(
        this.database,
        userId,
        current.id,
        input.newBrowser.erased,
      );
      if (existing?.hostedBrowserId && input.newBrowser.refresh) {
        await input.newBrowser.refresh();
        existing = await dedicatedBrowser(
          this.database,
          userId,
          current.id,
          input.newBrowser.erased,
        );
      }
      if (!existing) beginCloudOrder(scope, userId);
      ordered = existing ? "existing" : await input.newBrowser.orderFor(current.label);
    }
    return await commitPersonalMutation(this.database, async (tx, mutation) => {
      const family = await lockConnectionFamily(tx, input.connectionId);
      const { changed, asksAnew, before, after, row, localBrowser, hostedBrowser, ...result } =
        await this.#writeUpdate(tx, userId, input, ordered);
      if (input.newBrowser) mutation.bumpResource("browser-profile");
      if (changed) {
        mutation.react({ type: "agentGrantChanged" });
        if (input.grant) await expireAgentAccessNotices(tx, this.now());
        const children = family.filter(
          (row) => row.id !== input.connectionId && row.revokedAt === null,
        );
        const now = this.now();
        for (const child of children) {
          await tx
            .updateTable("agentConnections")
            .set({
              grantRevision: child.grantRevision + 1,
              ...(asksAnew ? { consentVersion: consentToAskAnew(child.consentVersion) } : {}),
              ...(result.narrowed
                ? narrowedTo(child.grantRevision + 1, result.connection.accessMode, now)
                : {}),
            })
            .where("id", "=", child.id)
            .execute();
        }
        const affected = [input.connectionId, ...children.map((child) => child.id)];
        // Operations precede the runner and hosted profile. Requests precede profile creation.
        let lockedHome: RunnerId | undefined;
        await closeObsoleteAgentOperationRequests(tx, affected, now, async () => {
          if (localBrowser)
            lockedHome = await lockBrowserHomeRunner(
              tx,
              userId,
              localBrowser.homeRunnerId ?? undefined,
            );
          if (hostedBrowser || localBrowser) await forgetReplacedBrowser(tx, row, hostedBrowser);
          if (hostedBrowser) await recordHostedConsent(tx, row, hostedBrowser);
        });
        // Its proposals it may no longer ask for close with the change (D5).
        for (const connectionId of affected)
          await closeLostConnectionProposals(tx, { ownerUserId: userId, connectionId, all: false });
        if (lockedHome)
          result.connection = view(await giveBrowserOnLockedHome(tx, row, lockedHome), "active");
        if (input.grant) {
          const { grant, id } = result.connection;
          await recordAgentAccess(tx, mutation, result.connection, now, {
            before,
            after: lockedHome
              ? (await connectionGrantsAsHeld(tx, userId, [grant], [id]))[0]!
              : after,
          });
        }
      }
      return result;
    });
  }

  async #writeUpdate(
    tx: Transaction<DatabaseSchema>,
    userId: UserId,
    input: AgentConnectionEdit,
    ordered: HostedConsentOrder | "existing" | null,
  ) {
    await requirePersonalOwner(tx, userId);
    const found = await tx
      .selectFrom("agentConnections")
      .selectAll()
      .select(connectionState(tx, this.now()).as("connectionState"))
      .where("id", "=", input.connectionId)
      .where("userId", "=", userId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    // A chat that ended is edited no more; a paused one may be.
    if (
      !found ||
      (found.principalKind !== "mcp"
        ? found.revokedAt !== null || found.connectionState === "ended"
        : !connectionActive(found, this.now()))
    )
      throw new OpensteerError({
        code: "not_found",
        message: "This connected agent is no longer connected.",
      });
    const { connectionState: chatState, ...current } = found;
    // Who may speak is chosen when a bridge is made and never changes on that row.
    if ("senders" in input || "bridgeSenders" in input)
      throw new OpensteerError({
        code: "bad_request",
        reason: "bridge-senders-fixed",
        message:
          "Who may message a chat connection is chosen when it is set up. Disconnect it and set it up again to change it.",
      });
    if (current.grantRevision !== input.expectedRevision)
      throw new OpensteerError({
        code: "conflict",
        reason: "revision-changed",
        message: "This connected agent changed since you opened it. Review it and try again.",
      });
    let localBrowser: NewBrowser | undefined;
    let hostedBrowser: HostedConsentOrder | undefined;
    let grant = input.grant ? AgentGrantSchema.parse(input.grant) : current.grant;
    if (input.newBrowser) {
      grant = browserEditGrant(current, input);
      const existing = await dedicatedBrowser(tx, userId, current.id, input.newBrowser.erased);
      if (existing) {
        if (
          !grant.resources.some((r) => r.kind === "browser-profile" && r.profileId === existing.id)
        )
          grant = includingBrowser(grant, existing.id);
      } else if (ordered === "existing") {
        throw new OpensteerError({
          code: "conflict",
          message: "This browser was removed. Try again.",
        });
      } else if (ordered) {
        grant = includingBrowser(grant, ordered.profileId);
        hostedBrowser = ordered;
      } else {
        localBrowser = input.newBrowser;
      }
    }
    if (input.grant) grant = await grantForStorage(tx, grant);
    if (input.grant) await assertGrantable(tx, userId, grant, current.grant);
    // The person chooses only what a bridge may hold.
    if (current.bridgeAccountId !== null && current.bridgeSenders !== null)
      assertBridgeGrant(current.bridgeSenders, current.bridgeConversationId !== null, grant);
    const accessMode = input.accessMode ?? current.accessMode;
    assertRaisedWithinCeiling(tx, current.accessMode, accessMode);
    assertConnectionMode(current.bridgeAccountId === null ? "agent" : "chat", accessMode);
    // What each grant covers now, read together: removing or replacing a covering resource
    // withdraws what it covered, and replacing named things with one that covers them does not.
    const root = current.parentConnectionId ?? current.id;
    const grants = [current.grant, grant];
    const [held, next] = await connectionGrantsAsHeld(tx, userId, grants, [root, root]);
    assertCompared(input.compared, connectionCompared(current, held!, next!));
    const narrowed =
      agentGrantNarrowed(held!, next!) || !threadAccessModeAtMost(current.accessMode, accessMode);
    if (
      current.principalKind === "plugin" &&
      (agentGrantNarrowed(grant, current.grant.scope === "everything" ? held! : current.grant) ||
        !threadAccessModeAtMost(accessMode, current.accessMode))
    )
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    const changed =
      !!localBrowser ||
      !isDeepStrictEqual(current.grant, grant) ||
      current.accessMode !== accessMode;
    // More browsers than the person's yes was about: without the sentence beside them, one that
    // copies sign-ins asks again. A whole computer counts by itself, as it adds later ones.
    const more = agentGrantBeyond(next!, held!);
    // A whole phone does not add browsers. A live computer includes its Guest browser.
    const computers = new Set(
      next?.scope === "selected"
        ? next.resources.flatMap((r) => (r.kind === "guest-browser" ? [r.deviceId] : []))
        : [],
    );
    const asksAnew =
      !input.sawSignInWarning &&
      (!!localBrowser ||
        more.everything ||
        more.resources.some(({ kind }) => kind === "browser-profile") ||
        (grant.scope === "selected" &&
          grant.resources.some(
            (r) =>
              r.kind === "device" &&
              computers.has(r.deviceId) &&
              !agentGrantHolds(current.grant, r),
          )));
    const row = await tx
      .updateTable("agentConnections")
      .set({
        ...(asksAnew ? { consentVersion: consentToAskAnew(current.consentVersion) } : {}),
        label:
          input.label === undefined
            ? current.label
            : outsideName(input.label, 120) || current.label,
        accessMode,
        grant: jsonValue(grant),
        grantRevision: current.grantRevision + Number(changed),
        ...(narrowed ? narrowedTo(current.grantRevision + 1, accessMode, this.now()) : {}),
      })
      .where("id", "=", current.id)
      .returningAll()
      .executeTakeFirstOrThrow();
    return {
      // As the list reads it: a chat that had ended, or that this edit left without tasks, is
      // ending; a paused one is paused.
      connection: view(
        row,
        row.bridgeAccountId === null
          ? "active"
          : chatState === "ended" || !agentGrantAllowsTasks(grant)
            ? "stopping"
            : chatState === "waiting"
              ? "paused"
              : "active",
      ),
      row,
      localBrowser,
      hostedBrowser,
      before: held!,
      after: next!,
      narrowed,
      changed,
      asksAnew,
    };
  }
  /**
   * Disconnect's durable decision. Inside the personal fence the owner-filtered row is locked
   * `FOR NO KEY UPDATE`, which every admission of lineaged work holds `FOR SHARE` (or re-reads
   * under a row this sweep later locks), so once this commits no new work in the lineage starts.
   * Idempotent and owner-filtered; a foreign ID discloses nothing. Returns whether it was live.
   */
  async revoke(
    userId: UserId,
    id: string,
    options: { readonly endedBy?: BridgeEndedBy; readonly dismissNotices?: boolean } = {},
  ): Promise<boolean> {
    return commitPersonalMutation(this.database, async (tx) => {
      await requirePersonalOwner(tx, userId);
      const family = await lockConnectionFamily(tx, id);
      const row = family.find((member) => member.id === id && member.userId === userId);
      if (!row) return false;
      return revokeHeldConnection(
        tx,
        userId,
        row,
        this.now(),
        {
          ...options,
          cause: "person",
        },
        family,
      );
    });
  }
  /**
   * What every other agent and chat has under way ends, as under a grant narrowed to nothing: the
   * company allows none of them now (`agentsHeld`). Their grants stay as the person gave them, and
   * what they queued waits. A watch starts anew once they may work again.
   */
  async endAllWork(): Promise<void> {
    const connections = await this.database
      .selectFrom("agentConnections")
      .select("id")
      .where("revokedAt", "is", null)
      .where("principalKind", "!=", "plugin")
      .orderBy("id")
      .execute();
    for (const { id } of connections)
      await commitPersonalMutation(this.database, async (tx, mutation) => {
        const family = (await lockConnectionFamily(tx, id)).filter((row) => row.revokedAt === null);
        for (const row of family)
          await tx
            .updateTable("agentConnections")
            .set({
              grantRevision: row.grantRevision + 1,
              ...narrowedTo(row.grantRevision + 1, row.accessMode, this.now()),
            })
            .where("id", "=", row.id)
            .execute();
        await renewConnectionWatches(
          tx,
          family.map((row) => row.id),
        );
        mutation.react({ type: "agentGrantChanged" });
      });
  }
  /** Takes an ended connection off the list; an active one must be disconnected first. */
  async remove(userId: UserId, id: string): Promise<void> {
    await commitPersonalMutation(this.database, async (tx) => {
      await requirePersonalOwner(tx, userId);
      const row = await tx
        .selectFrom("agentConnections")
        .select([
          "revokedAt",
          "connectedAt",
          "expiresAt",
          "bridgeAccountId",
          "cleanupRequestedAt",
          "cleanupCompletedAt",
          "acknowledgedUncertaintyAt",
          "lastActionUncertainAt",
        ])
        .forNoKeyUpdate()
        .where("id", "=", id)
        .where("userId", "=", userId)
        .executeTakeFirst();
      if (!row) return;
      if (connectionActive(row, this.now()))
        throw new OpensteerError({
          code: "conflict",
          message: "Disconnect this agent before removing it.",
        });
      // A connection whose work has not finished stopping stays visible until it has.
      const attempts = await connectionAttempts(tx, id);
      if (outstandingAttempts(attempts).length)
        throw new OpensteerError({
          code: "conflict",
          reason: "cleanup-outstanding",
          message: "This agent's work is still stopping. Remove it once it has stopped.",
        });
      const now = this.now();
      await tx
        .updateTable("agentConnections")
        .set({
          removedAt: now,
          ...(row.cleanupRequestedAt === null
            ? {
                cleanupRequestedAt: row.revokedAt ?? row.expiresAt,
                cleanupReason: row.revokedAt ? "revoked" : "expired",
              }
            : {}),
          ...(await latestConnectionUncertainty(tx, row, attempts)),
        })
        .where("id", "=", id)
        .where("userId", "=", userId)
        .where("removedAt", "is", null)
        .execute();
    });
  }
}
/** The cleanup that ends work admitted below this revision, or above this mode at it. */
const narrowedTo = (revision: number, accessMode: ThreadAccessMode, now: Date) => ({
  cleanupReason: "narrowed" as const,
  cleanupRequestedAt: now,
  cleanupMinimumGrantRevision: revision,
  cleanupMaximumMode: accessMode,
  cleanupCompletedAt: null,
});
/** What a person reads about a chat beside its row: where, who "me" is, why it is paused or ended. */
interface ChatFacts {
  readonly accountName: string;
  readonly accountHandle: string | null;
  readonly channelConnectionId: string;
  readonly me: { readonly displayName: string; readonly externalUserId: string } | null;
  readonly pausedBy: "you" | "needs-attention";
  /** The plugin it goes through may run nothing now, so it holds what it receives. */
  readonly refused: boolean;
  readonly pauseDetail: string | null;
  /** What becomes of a message sent while it is paused, from its transport; never promised. */
  readonly pausedMessages: "kept" | "lost";
  /** Null for a chat whose grant holds no tasks: it reads as ended. */
  readonly endedBy: BridgeEndedBy | null;
  readonly unknownReplies: number;
  readonly tasks: readonly {
    readonly id: string;
    readonly title: string;
    readonly running: boolean;
    readonly runId: RunId | null;
  }[];
}

/** The chat facts of the listed chats, in one statement; none is read for a connected agent. */
async function chatFacts(
  database: Kysely<DatabaseSchema>,
  chatIds: readonly string[],
): Promise<ReadonlyMap<string, ChatFacts>> {
  if (chatIds.length === 0) return new Map();
  const rows = await database
    .selectFrom("agentConnections")
    .innerJoin("channelAccounts", "channelAccounts.id", "agentConnections.bridgeAccountId")
    .innerJoin("channelConnections", "channelConnections.id", "channelAccounts.connectionId")
    .select([
      "agentConnections.id",
      "agentConnections.revokedAt",
      "agentConnections.bridgeEndedBy",
      "channelAccounts.displayName",
      "channelAccounts.handle",
      "channelAccounts.provider",
      "channelAccounts.status as accountStatus",
      "channelAccounts.connectionId",
      "channelConnections.statusDetail",
      "channelConnections.pluginInstallationId",
      chatEndReason().as("endReason"),
      sql<string | null>`(select me.display_name from channel_identities me
        where me.account_id = channel_accounts.id and me.status = 'linked'
          and me.linked_user_id = agent_connections.user_id limit 1)`.as("meName"),
      sql<string | null>`(select me.external_user_id from channel_identities me
        where me.account_id = channel_accounts.id and me.status = 'linked'
          and me.linked_user_id = agent_connections.user_id limit 1)`.as("meId"),
      sql<number>`(select count(*)::integer from bridge_deliveries unknown
        where unknown.bridge_id = agent_connections.id and unknown.status = 'unknown')`.as(
        "unknownReplies",
      ),
    ])
    .where("agentConnections.id", "in", chatIds)
    .execute();
  const refusals = await chatRefusals(database, rows);
  // What it needs, if that is why it is paused. One the person paused is theirs to resume.
  const attention = ({
    accountStatus,
    pluginInstallationId,
    statusDetail,
  }: (typeof rows)[number]) => {
    const refused = refusals.get(pluginInstallationId);
    return accountStatus === "needs-attention" || (refused && accountStatus !== "paused")
      ? ({ pausedBy: "needs-attention", pauseDetail: refused ?? statusDetail } as const)
      : ({ pausedBy: "you", pauseDetail: null } as const);
  };
  // Each chat's most recent tasks, newest first.
  const tasks = await database
    .selectFrom("threads")
    .select(["id", "title", "status", "originConnectionId"])
    // The Run it is doing, which Stop interrupts: its newest one not ended.
    .select(
      sql<RunId | null>`(select runs.id from runs where runs.thread_id = threads.id
        and runs.maintenance is null and runs.status in ('starting', 'running', 'waiting')
        order by runs.run_ordinal desc limit 1)`.as("runId"),
    )
    .where("originConnectionId", "in", chatIds)
    .where("removedAt", "is", null)
    .where("parentThreadId", "is", null)
    .orderBy("updatedAt", "desc")
    .limit(5 * chatIds.length)
    .execute();
  const tasksOf = (id: string) =>
    tasks
      .filter((task) => task.originConnectionId === id)
      .slice(0, 5)
      .map((task) => {
        const running = task.status === "running";
        return { id: task.id, title: task.title, running, runId: running ? task.runId : null };
      });
  return new Map(
    rows.map((row) => [
      row.id,
      {
        accountName: row.displayName.slice(0, 160),
        accountHandle: row.handle?.slice(0, 160) ?? null,
        channelConnectionId: row.connectionId,
        me:
          row.meName !== null && row.meId !== null
            ? { displayName: row.meName.slice(0, 160), externalUserId: row.meId }
            : null,
        ...attention(row),
        refused: refusals.has(row.pluginInstallationId),
        pausedMessages:
          channelProviderCatalog.find((entry) => entry.provider === row.provider)?.pausedMessages ??
          "lost",
        endedBy: row.revokedAt !== null ? row.bridgeEndedBy : (row.bridgeEndedBy ?? row.endReason),
        unknownReplies: row.unknownReplies,
        tasks: tasksOf(row.id),
      },
    ]),
  );
}

/** The connection's owner is enabled and is the personal owner. */
function ownerCanAct(eb: ExpressionBuilder<DatabaseSchema, "agentConnections">) {
  return eb.and([
    eb.exists(
      eb
        .selectFrom("users")
        .select("users.id")
        .whereRef("users.id", "=", "agentConnections.userId")
        .where("users.disabledAt", "is", null),
    ),
    eb("agentConnections.userId", "=", personalOwner),
  ]);
}

/**
 * Disconnect's durable decision, on a row the caller locked `FOR NO KEY UPDATE` inside the
 * personal fence: the person's Disconnect and a reused refresh token both end a connection here
 * and nowhere else. Authority ends, its tokens go, its revision moves, one cleanup record drives
 * its Disconnect set to completion, its tasks are published again and its proposals close.
 */
async function revokeHeldConnection(
  tx: PersonalMutationTransaction,
  userId: UserId,
  row: { readonly id: string; readonly grantRevision: number; readonly revokedAt: Date | null },
  now: Date,
  options: {
    readonly cause: "person" | "token-reuse";
    readonly endedBy?: BridgeEndedBy;
    readonly dismissNotices?: boolean;
  },
  family: Awaited<ReturnType<typeof lockConnectionFamily>>,
): Promise<boolean> {
  if (row.revokedAt === null) await dropConnectionTokens(tx, row.id);
  // A connection can disconnect itself. Only the person's action closes its notices, even later.
  if (options.dismissNotices) {
    const deleted = await deleteAgentAccessNotices(tx, (eb) =>
      eb("agentConnectionId", "=", AgentConnectionIdSchema.parse(row.id)),
    );
    if (deleted) activePersonalMutation(tx)?.bumpResource("machine");
  }
  if (row.revokedAt !== null) return false;
  await tx
    .updateTable("agentConnections")
    .set({
      revokedAt: now,
      // Why a connected agent ended; a chat says it in `bridge_ended_by`.
      revokedCause: sql<"person" | "token-reuse" | null>`case when bridge_account_id is null
        then ${options.cause} end`,
      grantRevision: row.grantRevision + 1,
      // One durable record: the Home drives cleanup to completion from here, even after a
      // restart, and its state is read from what is still outstanding.
      cleanupReason: "revoked",
      cleanupRequestedAt: now,
      cleanupCompletedAt: null,
      // A chat remembers why it ended; the person disconnecting it is the default.
      bridgeEndedBy: sql<BridgeEndedBy | null>`case when bridge_account_id is not null
        then ${options.endedBy ?? "you"} end`,
    })
    .where("id", "=", row.id)
    .execute();
  const liveFamilyIds = family.filter((member) => member.revokedAt === null).map(({ id }) => id);
  // Lock the tasks whose summaries or proposals change before removing schedule authority.
  await tx
    .selectFrom("threads")
    .select("id")
    .where((eb) =>
      eb.or([
        eb.and([eb("originConnectionId", "in", liveFamilyIds), eb("removedAt", "is", null)]),
        eb(
          "id",
          "in",
          pendingConnectionProposals(tx, userId, liveFamilyIds)
            .clearSelect()
            .select("originatingThreadId"),
        ),
      ]),
    )
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const children = await markPluginChildrenRevoked(
    tx,
    family.filter((child) => child.id !== row.id),
    now,
  );
  // Its tasks and its plugins' are published again, and an interface any of them put in front
  // of the person goes back to the stock one.
  await publishEndedConnections(tx, [row, ...children]);
  await tx
    .deleteFrom("pluginScheduleAuthority")
    .where("enablerConnectionId", "=", row.id)
    .execute();
  // Every proposal it made closes with the Disconnect (D5), and its plugins' with theirs.
  await closeEndedConnectionProposals(tx, [...children, { id: row.id, userId }]);
  return true;
}

function view(row: Selectable<AgentConnectionTable>, state: AgentConnectionState): AgentConnection {
  return connectionView(row, state, undefined);
}

function connectionView(
  row: Selectable<AgentConnectionTable>,
  state: AgentConnectionState,
  chat: ChatFacts | undefined,
): AgentConnection {
  let redirectOrigin: string | null = null;
  try {
    redirectOrigin = row.redirectUri ? new URL(row.redirectUri).origin : null;
  } catch {
    redirectOrigin = null;
  }
  return {
    id: AgentConnectionIdSchema.parse(row.id),
    userId: row.userId,
    label: row.label,
    clientName: row.clientName,
    accessMode: row.accessMode,
    grant: AgentGrantSchema.parse(row.grant),
    grantRevision: row.grantRevision,
    consentVersion: row.consentVersion,
    client: { fingerprint: row.clientFingerprint, redirectOrigin },
    state,
    lastActionUncertain: row.lastActionUncertainAt !== null,
    lastActionUncertainDetail: row.lastActionUncertainAt
      ? {
          at: row.lastActionUncertainAt.toISOString(),
          device: detailText(row.lastActionUncertain, "device"),
          task: detailText(row.lastActionUncertain, "task"),
          taskId: detailText(row.lastActionUncertain, "taskId"),
          tool: detailText(row.lastActionUncertain, "tool"),
          reason: detailText(row.lastActionUncertain, "reason"),
          ending:
            AgentOperationEndingSchema.safeParse(row.lastActionUncertain?.ending).data ?? null,
        }
      : null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    ...(row.revokedCause && row.revokedCause !== "restored"
      ? { revokedCause: row.revokedCause }
      : {}),
    stoppedAt: row.stoppedAt?.toISOString() ?? null,
    identityAtConsent: identityAtConsent(row.identityAtConsent),
    ...(row.verificationWithdrawnAt
      ? { verificationWithdrawnAt: row.verificationWithdrawnAt.toISOString() }
      : {}),
    ...(row.credential ? { credential: row.credential } : {}),
    createdAt: row.createdAt.toISOString(),
    ...(row.connectedAt ? { connectedAt: row.connectedAt.toISOString() } : {}),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    // A bridge does not expire; what its row stores there is never shown.
    expiresAt: row.bridgeAccountId === null && !row.pluginId ? row.expiresAt.toISOString() : null,
    ...(row.pluginId && row.pluginVersion !== null
      ? {
          plugin: {
            pluginId: AppIdSchema.parse(row.pluginId),
            version: row.pluginVersion,
            parentConnectionId:
              row.parentConnectionId === null
                ? null
                : AgentConnectionIdSchema.parse(row.parentConnectionId),
          },
        }
      : {}),
    ...(row.bridgeAccountId !== null && row.bridgeSenders !== null
      ? {
          bridge: {
            accountId: row.bridgeAccountId,
            provider: row.clientName,
            conversationId: row.bridgeConversationId,
            senders: row.bridgeSenders,
            grantShape: (({ resources, ...shape }) => ({ ...shape, resources: [...resources] }))(
              chatGrantShape(row.bridgeSenders),
            ),
            conversationName: row.bridgeConversationName,
            ...(chat
              ? {
                  accountName: chat.accountName,
                  ...(chat.accountHandle ? { accountHandle: chat.accountHandle } : {}),
                  channelConnectionId: chat.channelConnectionId,
                  me: chat.me,
                  unknownReplies: chat.unknownReplies,
                  tasks: [...chat.tasks],
                  ...(state === "paused"
                    ? {
                        pausedBy: chat.pausedBy,
                        pauseDetail: chat.pauseDetail,
                        pausedMessages: chat.pausedMessages,
                      }
                    : {}),
                  ...((state === "stopping" || state === "stopped") && chat.endedBy
                    ? { endedBy: chat.endedBy }
                    : {}),
                }
              : {}),
          },
        }
      : {}),
  };
}

/** The resource a bridge's row names where an MCP connection names its resource kind. */
export const bridgeResource = "opensteer:bridge";

/** Maps a route kind or legacy origin+path URL to its stored logical MCP resource identifier. */
export function normalizeConnectionResource(
  value: AgentConnectionRoute | string,
): AgentConnectionResource {
  if (value === "local") return agentConnectionResource.local;
  if (value === "remote") return agentConnectionResource.remote;
  if (
    value === agentConnectionResource.local ||
    value === agentConnectionResource.remote ||
    value === agentConnectionResource.any
  ) {
    return value;
  }
  try {
    const url = new URL(value);
    if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      return agentConnectionResource.local;
    }
  } catch {
    // Non-URL resource values map to remote.
  }
  return agentConnectionResource.remote;
}

function bridgeProviderLabel(provider: string): string {
  return channelProviderCatalog.find((entry) => entry.provider === provider)?.label ?? provider;
}

function bridgeLabel(provider: string, conversation: string | undefined): string {
  return conversation ? `${provider} · ${conversation}` : provider;
}

/**
 * The modes a connection may hold: the rule lives once, in core (`connectionModeRefusal`), and
 * the screens offer only what it allows.
 */
function assertConnectionMode(kind: "agent" | "chat", mode: AgentConnection["accessMode"]): void {
  const refusal = connectionModeRefusal(kind, mode);
  if (refusal) throw new OpensteerError({ code: "bad_request", ...refusal });
}

/**
 * What a bridge may hold: `tasks` always; with anyone in its one conversation speaking, only
 * `tasks` and selected plugins. Direct messages are always "only me".
 */
export function assertBridgeGrant(
  senders: BridgeSenders,
  coversOneConversation: boolean,
  grant: AgentGrant,
): void {
  // The rule lives once, in core (`chatConsentRefusal`); the screens offer what it allows
  // (`grantShape`) and the preview Home refuses with it too.
  const refusal = chatConsentRefusal(senders, coversOneConversation, grant);
  if (refusal) throw new OpensteerError({ code: "bad_request", ...refusal });
}

/**
 * What a selected grant may name:
 * - never the profile an AI engine signs in through: that sign-in is the person's own
 *   (`everything` is the person's whole authority and still reaches it);
 * - a device it covers (`device`, `device-apps`, `guest-browser`) only while that device is one
 *   of the person's (their own or the Home's) and not removed, and apps or a Guest browser only on
 *   a computer. One the grant already held as it is (`held`) is kept: a device removed since grants
 *   nothing (`grantCoverage`), and a person's other change does not have to drop it.
 */
async function assertGrantable(
  database: Kysely<DatabaseSchema>,
  userId: UserId,
  grant: AgentGrant,
  held?: AgentGrant,
): Promise<void> {
  if (grant.scope !== "selected") return;
  const kept = new Set(held?.scope === "selected" ? held.resources.map(agentGrantResourceKey) : []);
  const covering = grant.resources.filter(
    (resource): resource is AgentGrantCoveringResource =>
      isAgentGrantCoveringResource(resource) && !kept.has(agentGrantResourceKey(resource)),
  );
  const files =
    grant.files?.filter((id) => held?.scope !== "selected" || !held.files?.includes(id)) ?? [];
  if (covering.length || files.length) {
    const devices = await database
      .selectFrom("devices")
      .select(["id", "kind"])
      .where("id", "in", [
        ...covering.map(({ deviceId }) => deviceId),
        ...files.map((id) => DeviceIdSchema.parse(id)),
      ])
      .where("removedAt", "is", null)
      .where((eb) => eb.or([eb("ownerUserId", "=", userId), eb("ownerKind", "=", "deployment")]))
      .execute();
    for (const resource of [
      ...covering,
      ...files.map((deviceId) => ({ kind: "files", deviceId })),
    ]) {
      const device = devices.find(({ id }) => id === resource.deviceId);
      if (!device)
        throw new OpensteerError({
          code: "bad_request",
          reason: "grant-device-unavailable",
          message: "A device in this choice is no longer one of your devices.",
        });
      if (resource.kind !== "device" && (device.kind === "phone" || device.kind === "agent-phone"))
        throw new OpensteerError({
          code: "bad_request",
          reason: "grant-device-kind",
          message: "Choose a computer for files, all apps or the Guest browser.",
        });
    }
  }
  const profileIds = grant.resources.flatMap((resource) =>
    resource.kind === "browser-profile" ? [resource.profileId] : [],
  );
  if (!profileIds.length) return;
  const reserved = await database
    .selectFrom("browserProfiles")
    .select("id")
    .where("ownerId", "=", userId)
    .where("id", "in", profileIds)
    .where("purpose", "=", "engine-sign-in")
    .executeTakeFirst();
  if (reserved)
    throw new OpensteerError({
      code: "bad_request",
      reason: "engine-sign-in-profile",
      message: "The AI engine sign-in profile can't be given to a connected agent.",
    });
}

/** A stored identity that no longer parses is shown as unknown, never guessed. */
function identityAtConsent(
  value: Readonly<Record<string, unknown>> | null,
): AgentConnectionIdentityAtConsent | null {
  const parsed = AgentConnectionIdentityAtConsentSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function detailText(detail: Readonly<Record<string, unknown>> | null, key: string): string | null {
  const value = detail?.[key];
  return typeof value === "string" ? value : null;
}

/** The names in who an agent is (its own and its directory entry's) enter clean too. */
function cleanIdentityNames<Identity extends object>(identity: Identity): Identity {
  return Object.fromEntries(
    Object.entries(identity).map(([key, value]) => [
      key,
      typeof value === "string" && key.endsWith("Name")
        ? outsideName(value, 100) || "Agent"
        : value,
    ]),
  ) as Identity;
}

/**
 * A plugin's own connection was replaced or ended in `tx`, by a binding commit or by what the
 * plugin now is (removed): once it commits, the Host drives the old binding's Disconnect and
 * tells the owner's clients, wherever the commit ran (the Host's own transaction, or the plugin
 * engine's, whose notices reach the Host after it commits).
 */
export function pluginBindingChanged(tx: PersonalMutationTransaction, ownerUserId: UserId) {
  activePersonalMutation(tx)?.react({ type: "pluginBindingChanged", ownerUserId });
}

export type HostedConsentOrder = { readonly profileId: string } & (
  | { readonly made: false }
  | {
      readonly made: true;
      readonly browserId: string;
      readonly sessionId: import("@opensteer/protocol").BrowserSessionId;
    }
);

// Only an edit can replace an earlier browser. Lock the old and incoming rows together.
// An erased profile can stay in the catalog and be merely unlisted after a restart.
async function forgetReplacedBrowser(
  tx: Transaction<DatabaseSchema>,
  row: Selectable<AgentConnectionTable>,
  order: HostedConsentOrder | undefined,
) {
  const incoming = order?.made ? BrowserProfileIdSchema.parse(order.profileId) : null;
  const locked = await tx
    .selectFrom("browserProfiles")
    .select("id")
    .where("ownerId", "=", row.userId)
    .where("archivedAt", "is", null)
    .where((eb) => {
      const previous = eb("madeForConnectionId", "=", row.id);
      return incoming ? eb.or([previous, eb("id", "=", incoming)]) : previous;
    })
    .orderBy("id")
    .forNoKeyUpdate()
    .execute();
  const previous = locked.filter(({ id }) => id !== incoming);
  if (previous.length)
    await tx
      .updateTable("browserProfiles")
      .set({ madeForConnectionId: null })
      .where(
        "id",
        "in",
        previous.map(({ id }) => id),
      )
      .execute();
}

async function recordHostedConsent(
  tx: Transaction<DatabaseSchema>,
  row: Selectable<AgentConnectionTable>,
  order: HostedConsentOrder,
) {
  if (!order.made) return;
  const id = BrowserProfileIdSchema.parse(order.profileId);
  const profile = await tx
    .selectFrom("browserProfiles")
    .select("id")
    .where("id", "=", id)
    .where("ownerId", "=", row.userId)
    .where("hostedBrowserId", "=", order.browserId)
    .where("madeForConnectionId", "is", null)
    .where("purpose", "=", "person")
    .where("archivedAt", "is", null)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!profile) return;
  // The hosted catalog installs one session even before the browser opens.
  const sessions = await tx
    .selectFrom("browserSessions")
    .select("id")
    .where("profileId", "=", id)
    .limit(2)
    .execute();
  if (sessions.length !== 1 || sessions[0]?.id !== order.sessionId) return;
  if (
    await tx.selectFrom("personalTabs").select("id").where("profileId", "=", id).executeTakeFirst()
  )
    return;
  const named = JSON.stringify([{ kind: "browser-profile", profileId: id }]);
  await tx
    .updateTable("browserProfiles")
    .set({ madeForConnectionId: row.id, keptFromAgents: false })
    .where("id", "=", id)
    .where(
      sql<boolean>`not exists (select from agent_connections
      where user_id = ${row.userId} and id <> ${row.id} and ${liveConnection(tx)}
        and "grant"->'resources' @> ${named}::jsonb)`,
    )
    .execute();
}

type NewBrowser = {
  readonly homeRunnerId: RunnerId | null;
  readonly order?: () => Promise<HostedConsentOrder | null>;
};
interface ConsentCheck {
  readonly userId: UserId;
  readonly accessMode: AgentConnection["accessMode"];
  readonly grant: AgentGrant;
  readonly identityAtConsent?: AgentConnectionIdentityAtConsent;
  readonly directoryIssuer?: string;
  readonly newBrowser?: NewBrowser | undefined;
}
function includingBrowser(grant: AgentGrant, profileId: string) {
  if (grant.scope !== "selected")
    throw new OpensteerError({
      code: "bad_request",
      message: "Choose selected access to create a browser.",
    });
  return AgentGrantSchema.parse({
    ...grant,
    resources: [...grant.resources, { kind: "browser-profile", profileId }],
  });
}
function browserEditGrant(row: Selectable<AgentConnectionTable>, input: AgentConnectionEdit) {
  if (
    row.principalKind !== "mcp" ||
    row.bridgeAccountId !== null ||
    row.parentConnectionId !== null ||
    input.compared !== undefined ||
    row.grantRevision !== input.expectedRevision ||
    input.grant?.scope !== "selected" ||
    input.grant.resources.length >= agentGrantMaxResources
  )
    throw new OpensteerError({
      code: "conflict",
      message: "Choose a connected agent with room for a browser.",
    });
  return input.grant;
}
async function dedicatedBrowser(
  db: Kysely<DatabaseSchema>,
  owner: UserId,
  id: string,
  erased?: (browserId: string) => boolean,
) {
  const profile = await db
    .selectFrom("browserProfiles")
    .select(["id", "hostedBrowserId"])
    .where("ownerId", "=", owner)
    .where("madeForConnectionId", "=", id)
    .where("archivedAt", "is", null)
    .where("purpose", "=", "person")
    .executeTakeFirst();
  return profile?.hostedBrowserId && erased?.(profile.hostedBrowserId) ? undefined : profile;
}
async function giveNewBrowser(
  tx: Transaction<DatabaseSchema>,
  row: Selectable<AgentConnectionTable>,
  browser: NewBrowser | undefined,
) {
  if (!browser) return row;
  const homeRunnerId = await lockBrowserHomeRunner(
    tx,
    row.userId,
    browser.homeRunnerId ?? undefined,
  );
  return giveBrowserOnLockedHome(tx, row, homeRunnerId);
}
async function giveBrowserOnLockedHome(
  tx: Transaction<DatabaseSchema>,
  row: Selectable<AgentConnectionTable>,
  homeRunnerId: RunnerId,
) {
  const profile = await insertBrowserProfileOnLockedHome(tx, {
    name: { agent: row.label },
    ownerId: row.userId,
    homeRunnerId,
  });
  await tx
    .updateTable("browserProfiles")
    .set({ madeForConnectionId: row.id })
    .where("id", "=", profile.id)
    .execute();
  const grant = includingBrowser(AgentGrantSchema.parse(row.grant), profile.id);
  return tx
    .updateTable("agentConnections")
    .set({ grant: jsonValue(grant) })
    .where("id", "=", row.id)
    .returningAll()
    .executeTakeFirstOrThrow();
}
async function replayGrant(
  tx: Transaction<DatabaseSchema>,
  existing: Selectable<AgentConnectionTable>,
  grant: AgentGrant,
  browser: NewBrowser | undefined,
) {
  const profiles = tx
    .selectFrom("browserProfiles")
    .select(["id", "homeRunnerId"])
    .where("ownerId", "=", existing.userId);
  const profile = await (
    existing.hostedConsentProfileId
      ? profiles.where("id", "=", existing.hostedConsentProfileId)
      : profiles.where("madeForConnectionId", "=", existing.id).orderBy("archivedAt", "desc")
  ).executeTakeFirst();
  if (!browser) return profile ? null : grant;
  return profile && (!browser.homeRunnerId || browser.homeRunnerId === profile.homeRunnerId)
    ? includingBrowser(grant, profile.id)
    : null;
}
