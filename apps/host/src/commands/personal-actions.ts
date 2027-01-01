import {
  HarnessInstanceIdSchema,
  OpensteerError,
  type EnvironmentId,
  type HarnessInstanceId,
  type UserId,
} from "@opensteer/core";
import {
  personalDeploymentOwner,
  storedProposal,
  type CommandRequestStore,
  type DatabaseSchema,
  type HarnessCatalogView,
} from "@opensteer/database";
import {
  interfaceChoice,
  type UiState,
  type PluginWebhookView,
  type HarnessInstanceCatalog,
  type HostApiCommand,
} from "@opensteer/protocol";
import type { Kysely } from "kysely";

interface EngineTarget {
  readonly environmentId: EnvironmentId;
  readonly harnessInstanceId: HarnessInstanceId;
  readonly connectionSlot?: string | undefined;
}

function signedIn(catalog: HarnessInstanceCatalog, slot?: string) {
  return slot === undefined
    ? catalog.status === "ready"
    : catalog.connections.some(
        (item) => item.connectionSlot === slot && item.status === "connected",
      );
}

export interface ActionReaders {
  readonly onObservationError?: (error: unknown) => void;
  readonly chromeConnected?: (
    owner: UserId,
    id: import("@opensteer/core").BrowserSourceId,
  ) => boolean;
  readonly interfaces?: (owner: UserId) => Promise<UiState>;
  /** What an account's recorded catalog is worth now. */
  readonly catalogs?: HarnessCatalogView | undefined;
  readonly pluginWebhooks?: (
    owner: UserId,
    pluginId: string,
  ) => Promise<readonly Pick<PluginWebhookView, "id" | "status">[]>;
  /** Only the reviewed scope, requirement and time cross this boundary. */
  readonly pluginLinks?: (
    owner: UserId,
    pluginId: string,
  ) => Promise<
    readonly {
      requirement: string;
      scope: "app" | "user";
      linkedAt: number | null;
    }[]
  >;
}

/** A Request is the subscription. Read the fact from its owner at admission,
 * after the Request commits, on a change and on recovery. No shadow progress. */
export class PersonalActions {
  readonly #database: Kysely<DatabaseSchema>;
  readonly #store: CommandRequestStore;
  readonly #read: ActionReaders;
  constructor(
    options: ActionReaders & { database: Kysely<DatabaseSchema>; store: CommandRequestStore },
  ) {
    this.#database = options.database;
    this.#store = options.store;
    this.#read = options;
  }

  async preflight(owner: UserId, command: HostApiCommand) {
    if (command.type === "ui.activate") {
      const state = await this.#read.interfaces?.(owner);
      const { platform, buildId, expectedActiveBuildId } = command;
      const active = state?.platforms[platform].active;
      if (state && (active?.buildId ?? null) === buildId && active?.compatible !== false) {
        return { type: command.type, platform, buildId, compatible: true };
      }
      if (
        !state ||
        expectedActiveBuildId === undefined ||
        !interfaceChoice(state, { platform, buildId, expectedActiveBuildId })
      )
        throw new OpensteerError({
          code: "conflict",
          reason: "interface-review-unavailable",
          message:
            "This build cannot replace the current selection. Read opensteer_state ui to find the active and compatible builds.",
        });
    }
    if (command.type === "harness.authentication.begin") {
      const ready = await this.#signInReady(command);
      if (ready) return { type: command.type, status: "ready", observedAt: ready };
    }
    if (command.type === "plugins.webhook.setup.complete") {
      const hooks = await this.#read.pluginWebhooks?.(owner, command.pluginId);
      const hook = hooks?.find((item) => item.id === command.webhookId);
      if (hook?.status === "active")
        return { type: command.type, webhookId: hook.id, status: hook.status };
      if (hook?.status !== "setup-required")
        throw new OpensteerError({
          code: "not_found",
          message:
            "This webhook is unavailable for setup. Read plugin_resources for the current subscriptions.",
        });
    }
    if (command.type === "plugins.account.link") {
      const links = await this.#read.pluginLinks?.(owner, command.pluginId);
      if (
        !links?.some(
          (link) => link.requirement === command.requirement && link.scope === command.scope,
        )
      )
        throw new OpensteerError({
          code: "conflict",
          reason: "plugin-account-unavailable",
          message:
            "This plugin account requirement is unavailable. Check the installed plugin and its account requirements.",
        });
    }
    if (command.type === "browser.source.pair" && command.replaceSourceId) {
      if (this.#read.chromeConnected?.(owner, command.replaceSourceId))
        return { type: command.type, sourceId: command.replaceSourceId, connected: true };
      const current = await this.#chrome(owner);
      if (!current.some((s) => s.id === command.replaceSourceId))
        throw new OpensteerError({
          code: "not_found",
          message: "That Chrome profile is no longer paired.",
        });
    }
    if (command.type === "channel.me.link") {
      const current = (await this.#chats(owner)).find((a) => a.id === command.accountId);
      if (!current)
        throw new OpensteerError({
          code: "not_found",
          message: "That chat account is unavailable.",
        });
      if (current.linked) return { type: command.type, linked: true };
    }
    return null;
  }

  async observe(command: HostApiCommand) {
    switch (command.type) {
      case "ui.activate":
        return this.observeInterfaces();
      case "harness.authentication.begin":
        return this.observeAccounts(command.harnessInstanceId);
      case "plugins.account.link":
        return this.observePlugin(command.pluginId);
      case "plugins.webhook.setup.complete":
        return this.#observeWebhooks(command.pluginId);
      case "browser.source.pair":
        return this.observeChrome();
      case "channel.me.link":
        return this.observeChats();
    }
  }

  /** Reconcile the gap between a durable change and its Request receipt after a restart. */
  async recoverActions() {
    await Promise.all([
      this.observeInterfaces(),
      this.observeChrome(),
      this.observeChats(),
      this.observeAccounts(),
      this.observePlugins(),
    ]);
  }

  /** The account and its latest committed catalog are one observation. A
   * missing catalog can be a refresh in progress. A removed account is final. */
  async observeAccounts(accountId?: HarnessInstanceId) {
    const ids = this.#store.pendingActions("harness.authentication.begin", accountId);
    if (!ids.length) return;
    const accounts = accountId
      ? [accountId]
      : this.#store
          .actionTargets("harness.authentication.begin")
          .map((id) => HarnessInstanceIdSchema.parse(id));
    const [owner, rows] = await Promise.all([
      personalDeploymentOwner(this.#database),
      this.#catalogs(accounts),
    ]);
    if (!owner) return;
    const current = new Map<string, (typeof rows)[number]>(rows.map((row) => [row.id, row]));
    await this.#store.settleDoneByPerson({
      ownerUserId: owner,
      match: {
        ids,
        check(part) {
          const { harnessInstanceId, environmentId, connectionSlot } = part.command;
          const account =
            typeof harnessInstanceId === "string" ? current.get(harnessInstanceId) : undefined;
          if (!account || account.removedAt || account.environmentId !== environmentId)
            return "obsolete";
          if (
            !account.enabled ||
            account.authRefusedAt ||
            account.driverKind !== account.catalog?.driverKind
          )
            return "pending";
          return signedIn(
            account.catalog,
            typeof connectionSlot === "string" ? connectionSlot : undefined,
          )
            ? "done"
            : "pending";
        },
      },
    });
  }

  /** Any route can change the selection, including Settings, pruning and Disconnect. */
  async observeInterfaces() {
    const ids = this.#store.pendingActions("ui.activate");
    if (!ids.length || !this.#read.interfaces) return;
    const owner = await personalDeploymentOwner(this.#database);
    if (!owner) return;
    const state = await this.#read.interfaces(owner);
    await this.#store.settleDoneByPerson({
      ownerUserId: owner,
      match: {
        ids,
        check(part) {
          const goal = storedProposal(part);
          if (goal?.type !== "ui.activate" || goal.expectedActiveBuildId === undefined)
            return "obsolete";
          const { platform, buildId, expectedActiveBuildId } = goal;
          const active = state.platforms[platform].active;
          if ((active?.buildId ?? null) === buildId && active?.compatible !== false) return "done";
          return interfaceChoice(state, { platform, buildId, expectedActiveBuildId })
            ? "pending"
            : "obsolete";
        },
      },
    });
  }

  async observePlugins() {
    await Promise.all([
      ...this.#store.actionTargets("plugins.account.link").map((id) => this.observePlugin(id)),
      ...this.#store
        .actionTargets("plugins.webhook.setup.complete")
        .map((id) => this.#observeWebhooks(id)),
    ]);
  }

  async #observeWebhooks(pluginId: string) {
    const ids = this.#store.pendingActions("plugins.webhook.setup.complete", pluginId);
    if (!ids.length || !this.#read.pluginWebhooks) return;
    const owner = await personalDeploymentOwner(this.#database);
    if (!owner) return;
    const hooks = await this.#read.pluginWebhooks(owner, pluginId);
    await this.#store.settleDoneByPerson({
      ownerUserId: owner,
      match: {
        ids,
        check(part) {
          const hook = hooks.find((item) => item.id === part.command.webhookId);
          if (hook?.status === "active") return "done";
          return hook?.status === "setup-required" ? "pending" : "obsolete";
        },
      },
    });
  }

  async observePlugin(pluginId: string) {
    const ids = this.#store.pendingActions("plugins.account.link", pluginId);
    if (!ids.length || !this.#read.pluginLinks) return;
    const owner = await personalDeploymentOwner(this.#database);
    if (!owner) return;
    const links = await this.#read.pluginLinks(owner, pluginId);
    await this.#store.settleDoneByPerson({
      ownerUserId: owner,
      match: {
        ids,
        check(part, createdAt) {
          const goal = storedProposal(part);
          if (goal?.type !== "plugins.account.link" || goal.pluginId !== pluginId)
            return "obsolete";
          const link = links.find(
            (item) => item.requirement === goal.requirement && item.scope === goal.scope,
          );
          if (!link) return "obsolete";
          return link.linkedAt !== null &&
            link.linkedAt > (part.observeSince ?? createdAt.getTime())
            ? "done"
            : "pending";
        },
      },
    });
  }

  #chrome(owner: UserId) {
    return this.#database
      .selectFrom("browserSources as source")
      .leftJoin("browserSourcePairings as pairing", (join) =>
        join
          .onRef("pairing.pairingId", "=", "source.pairingId")
          .onRef("pairing.ownerId", "=", "source.ownerId"),
      )
      .select(["source.id", "source.createdAt", "source.lastSeenAt", "pairing.replaceSourceId"])
      .where("source.ownerId", "=", owner)
      .where("source.revokedAt", "is", null)
      .execute();
  }

  async observeChrome() {
    const ids = this.#store.pendingActions("browser.source.pair");
    if (!ids.length) return;
    const owner = await personalDeploymentOwner(this.#database);
    if (!owner) return;
    const sources = await this.#chrome(owner);
    await this.#store.settleDoneByPerson({
      ownerUserId: owner,
      match: {
        ids,
        check(part, createdAt) {
          const goal = storedProposal(part);
          if (goal?.type !== "browser.source.pair") return "obsolete";
          const since = part.observeSince ?? createdAt.getTime();
          // A repair is either the same profile authenticating again or a
          // pairing which the source store verified replaces this exact profile.
          if (
            sources.some(
              (source) =>
                source.createdAt.getTime() > since &&
                (!goal.replaceSourceId || source.replaceSourceId === goal.replaceSourceId),
            )
          )
            return "done";
          if (!goal.replaceSourceId) return "pending";
          const current = sources.find((source) => source.id === goal.replaceSourceId);
          if (!current) return "obsolete";
          return current.lastSeenAt && current.lastSeenAt.getTime() > since ? "done" : "pending";
        },
      },
    });
  }

  #chats(owner: UserId) {
    return this.#database
      .selectFrom("channelAccounts as account")
      .innerJoin("channelConnections as connection", "connection.id", "account.connectionId")
      .leftJoin("channelIdentities as identity", (join) =>
        join
          .onRef("identity.accountId", "=", "account.id")
          .on("identity.linkedUserId", "=", owner)
          .on("identity.status", "=", "linked"),
      )
      .select(["account.id", "identity.linkedUserId as linked"])
      .where("connection.ownerUserId", "=", owner)
      .where("account.status", "!=", "revoked")
      .execute();
  }

  async observeChats() {
    const ids = this.#store.pendingActions("channel.me.link");
    if (!ids.length) return;
    const owner = await personalDeploymentOwner(this.#database);
    if (!owner) return;
    const accounts = await this.#chats(owner);
    await this.#store.settleDoneByPerson({
      ownerUserId: owner,
      match: {
        ids,
        check(part) {
          const account = accounts.find((a) => a.id === part.command.accountId);
          return !account ? "obsolete" : account.linked ? "done" : "pending";
        },
      },
    });
  }

  async #catalogs(ids: readonly HarnessInstanceId[]) {
    const rows = await this.#database
      .selectFrom("harnessInstances")
      .leftJoin("harnessCatalogs", (join) =>
        join
          .onRef("harnessCatalogs.harnessInstanceId", "=", "harnessInstances.id")
          .onRef("harnessCatalogs.environmentId", "=", "harnessInstances.environmentId"),
      )
      .select([
        "harnessInstances.id",
        "harnessInstances.environmentId",
        "harnessInstances.enabled",
        "harnessInstances.removedAt",
        "harnessInstances.authRefusedAt",
        "harnessInstances.driverKind",
        "harnessCatalogs.catalog",
        "harnessCatalogs.capturedAt",
      ])
      .where("harnessInstances.id", "in", ids)
      .execute();
    const recorded = rows.flatMap(({ id, environmentId, catalog }) =>
      catalog ? [{ harnessInstanceId: id, environmentId, catalog }] : [],
    );
    const now = new Map(
      ((await this.#read.catalogs?.read(recorded)) ?? recorded).map((row) => [
        row.harnessInstanceId,
        row.catalog,
      ]),
    );
    return rows.map((row) => ({ ...row, catalog: now.get(row.id) ?? null }));
  }

  async #signInReady(target: EngineTarget) {
    const [record] = await this.#catalogs([target.harnessInstanceId]);
    if (
      record?.enabled &&
      !record.removedAt &&
      record.environmentId === target.environmentId &&
      record.capturedAt &&
      record.catalog &&
      record.driverKind === record.catalog.driverKind
    ) {
      const { catalog } = record;
      if (!record.authRefusedAt && signedIn(catalog, target.connectionSlot))
        return record.capturedAt.toISOString();
      if (
        (catalog.status === "authentication-required" || catalog.status === "ready") &&
        catalog.setupMethods.length &&
        (target.connectionSlot
          ? catalog.setupMethods.some((method) => method.connectionSlot === target.connectionSlot)
          : new Set(catalog.setupMethods.map((method) => method.connectionSlot)).size === 1)
      )
        return false;
    }
    throw new OpensteerError({
      code: "conflict",
      reason: "sign-in-unavailable",
      message:
        "Read opensteer_state engines and select an enabled account with a current sign-in method and its connectionSlot, if present.",
    });
  }
}
