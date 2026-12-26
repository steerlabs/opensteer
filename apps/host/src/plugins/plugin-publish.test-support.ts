import { ofNoCompany } from "@opensteer/database/test-support/company";
import { CatalogFeed } from "@opensteer/plugin-engine-catalog/feed";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AccessDecision, RunId, RunnerId, ThreadId, UserId } from "@opensteer/core";
import {
  createDatabase,
  PluginAgentStore,
  PluginServerStore,
  PluginStore,
  setPluginRule,
  type DatabaseSchema,
  type OpensteerStore,
  type PluginBindingRequest,
  type PluginRuleEffect,
  type PluginServerDescriptor,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import type { Kysely } from "kysely";
import { pluginAccessView } from "../access/plugin-access-view.js";
import { pluginOwnerId, type SandboxPublication } from "./engine-protocol.js";
import { pluginAccountRecords } from "./engine-storage.js";
import { SandboxPart, type SandboxPartOptions } from "./parts/sandbox-part.js";
import { PluginCatalogue } from "./plugin-catalogue.js";
import type { PluginOwnerApi, PluginOwnerApiOptions } from "./plugin-owner-api.js";
import { PluginCatalog } from "./plugin-catalog.js";
import { PluginPublisher, type PluginPublisherOptions } from "./plugin-publisher.js";
import type { PluginService } from "./plugin-service.js";
import { testRpcData } from "../server/test-host-api-request.js";

export interface PublishingHost {
  readonly origin: string | URL;
  readonly ownerId: UserId;
  readonly ownerHeaders: Readonly<Record<string, string>>;
  readonly agentHome: { readonly path: string };
  readonly store: Pick<OpensteerStore, "database">;
}

/**
 * Publishes a sandbox as the person does: its source written to a folder in Agent home, then one
 * `plugins.publish` through the Home's command route. `pluginId` publishes the next version of a
 * plugin. The Host must serve Agent home's files (`createInProcessHomeFilesTransport`).
 */
export async function publishSandbox(
  host: PublishingHost,
  input: {
    readonly name: string;
    readonly folder: string;
    readonly files: readonly { readonly path: string; readonly content: string }[];
    readonly pluginId?: string;
  },
): Promise<{ pluginId: string; version: number; deploymentId: string }> {
  for (const { path, content } of input.files) {
    const file = join(host.agentHome.path, input.folder, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  }
  const published = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "plugins.publish",
      idempotencyKey: randomUUID(),
      name: input.name,
      parts: { sandbox: { path: input.folder } },
      ...(input.pluginId ? { pluginId: input.pluginId } : {}),
    },
    { headers: host.ownerHeaders },
  );
  if (published.type !== "plugins.publish") throw new Error("Missing the publication receipt");
  // The engine names a version by its deployment; everyone else names it by its number.
  const record = await new PluginStore(host.store.database).get(
    host.ownerId,
    published.pluginId,
    published.version,
  );
  const deploymentId = record?.version?.sandbox?.deploymentId;
  if (!deploymentId) throw new Error("The published version has no sandbox");
  return { pluginId: published.pluginId, version: published.version, deploymentId };
}

/**
 * A plugin whose only part is a server placed on `runnerId`, written as a publish commits it:
 * reserved, its generation staged on the computer, then its version made active. `pluginId` makes
 * it that plugin's next version instead. For tests that need the record and not a running program.
 * Its tools list under `app_server_<pluginId>`.
 */
export async function seedServerPlugin(
  database: OpensteerStore["database"],
  input: {
    readonly ownerId: UserId;
    readonly runnerId: RunnerId;
    readonly name: string;
    readonly descriptor?: PluginServerDescriptor;
    readonly pluginId?: string;
    /** `"server"` when the server serves the plugin's page. */
    readonly pageSource?: "server" | null;
    readonly threadId?: ThreadId | null;
    readonly runId?: RunId | null;
  },
): Promise<string> {
  const plugins = new PluginStore(database);
  const key = { callerKey: "fixture", publishKey: randomUUID() };
  const reserved = await plugins.reserve({
    ownerId: input.ownerId,
    ...(input.pluginId ? { pluginId: input.pluginId } : {}),
    name: input.name,
    ...key,
    threadId: input.threadId ?? null,
    runId: input.runId ?? null,
  });
  if (reserved.kind !== "reserved") throw new Error("Expected a new version");
  const descriptor: PluginServerDescriptor = input.descriptor ?? {
    kind: "launch",
    launch: { type: "stdio", command: "node", args: [], env: {}, cwd: "/tmp" },
  };
  const staged = await new PluginServerStore(database).stage({
    ownerId: input.ownerId,
    pluginId: reserved.pluginId,
    computerId: input.runnerId,
    descriptor,
    version: reserved.nextVersion,
  });
  await commitPersonalMutation(database, (tx) =>
    plugins.commitVersion(tx, {
      ownerId: input.ownerId,
      pluginId: reserved.pluginId,
      nextVersion: reserved.nextVersion,
      ...key,
      name: input.name,
      threadId: input.threadId ?? null,
      runId: input.runId ?? null,
      pageSource: input.pageSource ?? null,
      server: descriptor,
      stagedServer: { computerId: staged.computerId, generation: staged.generation, tools: [] },
    }),
  );
  return reserved.pluginId;
}

/** Versions of a plugin whose only part is one stored page, committed as a publish commits them. */
export class PagePlugins {
  readonly #database: OpensteerStore["database"];
  readonly #plugins: PluginStore;
  constructor(database: OpensteerStore["database"]) {
    this.#database = database;
    this.#plugins = new PluginStore(database);
  }

  async commit(input: {
    readonly scope: {
      readonly userId: UserId;
      readonly threadId: ThreadId | null;
      readonly runId: RunId | null;
      readonly callerKey?: string;
      readonly originConnectionId?: string;
    };
    readonly appId?: string;
    readonly name: string;
    readonly publishKey: string;
    readonly html: { readonly sha256: string; readonly sizeBytes: number };
    readonly pluginBinding?: PluginBindingRequest;
  }) {
    const { scope } = input;
    const key = { callerKey: scope.callerKey ?? "fixture", publishKey: input.publishKey };
    const reserved = await this.#plugins.reserve({
      ownerId: scope.userId,
      ...(input.appId ? { pluginId: input.appId } : {}),
      name: input.name,
      ...key,
      threadId: scope.threadId,
      runId: scope.runId,
      originConnectionId: scope.originConnectionId ?? null,
    });
    if (reserved.kind !== "reserved") throw new Error("Expected a new version");
    const binding = input.pluginBinding
      ? {
          originConnectionId: input.pluginBinding.originConnectionId,
          subject: input.pluginBinding.subject,
          connection: input.pluginBinding.connection,
          widening: input.pluginBinding.widening,
        }
      : {
          originConnectionId: scope.originConnectionId ?? null,
          subject: { kind: "person" as const },
          widening: "none" as const,
        };
    await commitPersonalMutation(this.#database, (tx) =>
      this.#plugins.commitVersion(tx, {
        ownerId: scope.userId,
        pluginId: reserved.pluginId,
        nextVersion: reserved.nextVersion,
        ...key,
        name: input.name,
        threadId: scope.threadId,
        runId: scope.runId,
        pages: input.html,
        pageSource: "pages",
        binding,
      }),
    );
    return { appId: reserved.pluginId, version: reserved.nextVersion };
  }

  /** Makes `version` active in place of `expected`, by default the version active now. */
  async rollback(userId: UserId, pluginId: string, version: number, expected?: number) {
    const expectedVersion =
      expected ?? (await this.#plugins.get(userId, pluginId))?.activeVersion ?? 0;
    await commitPersonalMutation(this.#database, (tx) =>
      this.#plugins.activateVersion(tx, {
        ownerId: userId,
        pluginId,
        version,
        expectedVersion,
        binding: { originConnectionId: null, subject: { kind: "person" }, widening: "none" },
      }),
    );
  }
}

/**
 * The Home's side of an install made straight on a `PluginService`. No publisher stands in front
 * of a bare engine, so this holds the person the Home belongs to and reserves each version the way
 * the publisher does before it asks the engine to build one.
 */
export class EngineHome {
  /** A Home on the cloned database at `url`, with its person seeded; `close` ends its connection. */
  static async open(url: string): Promise<EngineHome & { close(): Promise<void> }> {
    const database = ofNoCompany(createDatabase({ connectionString: url, maxConnections: 2 }));
    const { userId } = await seedPersonalFixture(database, "/fixture/agent-home");
    return Object.assign(new EngineHome(database, userId), { close: () => database.destroy() });
  }

  readonly database: Kysely<DatabaseSchema>;
  readonly ownerId: UserId;
  constructor(database: Kysely<DatabaseSchema>, ownerId: UserId) {
    this.database = database;
    this.ownerId = ownerId;
  }

  /** What an install of `name` carries; `pluginId` makes it that plugin's next version. */
  async publication(name: string, pluginId?: string): Promise<SandboxPublication> {
    const key = { callerKey: `owner:${this.ownerId}`, publishKey: randomUUID() };
    const reserved = await new PluginStore(this.database).reserve({
      ownerId: this.ownerId,
      ...(pluginId ? { pluginId } : {}),
      name,
      ...key,
    });
    if (reserved.kind !== "reserved") throw new Error("A fresh publish key replayed");
    return {
      commit: {
        ownerId: this.ownerId,
        pluginId: reserved.pluginId,
        nextVersion: reserved.nextVersion,
        ...key,
        name,
        pages: null,
        server: null,
      },
      publisher: { subject: { kind: "person" }, homeSource: false },
    };
  }

  /** The version the plugin has active now: what an activation must name as expected. */
  async activeVersion(pluginId: string): Promise<number> {
    const record = await new PluginStore(this.database).get(this.ownerId, pluginId);
    if (!record?.version) throw new Error("Missing the plugin");
    return record.version.version;
  }
}

const asOwner = { caller: pluginOwnerId, mode: "automatic" } as const;

/** Runs a saved schedule, as its time coming does and the person's Run now. */
export async function runScheduleNow(
  service: Pick<PluginService, "manage">,
  pluginId: string,
  name: string,
) {
  const saved = (await service.manage(
    { operation: "schedules.list", input: { app: pluginId } },
    asOwner,
  )) as { id: string; name: string }[];
  const copy = saved.find((schedule) => schedule.name === name)?.id;
  if (!copy) throw new Error(`${name} is not a saved schedule`);
  await service.manage(
    { operation: "schedules.runNow", input: { app: pluginId, name, copy } },
    asOwner,
  );
}

/**
 * Has the engine look for due work, as it does when the person stops agents' work and resumes it.
 * SQL a test runs beside the engine tells it nothing, as the engine's own writes do.
 */
export async function lookForDueWork(service: Pick<PluginService, "agentWork">) {
  for (const stopped of [true, false]) await service.agentWork({ stopped }, asOwner);
}

/** The person's choice for a whole plugin, saved and told to its API as `access.set` does. */
export async function choosePlugin(
  database: Kysely<DatabaseSchema>,
  api: Pick<PluginOwnerApi, "ruleChanged">,
  owner: UserId,
  pluginId: string,
  rule: AccessDecision,
) {
  const effects: PluginRuleEffect[] = [];
  await setPluginRule(
    database,
    {
      type: "access.set",
      idempotencyKey: randomUUID(),
      change: { kind: "plugin", pluginId, source: { kind: "plugin" }, rule },
    },
    { ownerUserId: owner, pluginChanged: (effect) => effects.push(effect) },
  );
  for (const effect of effects) await api.ruleChanged(owner, effect);
}

/**
 * The Home's plugin modules over a bare engine, where every plugin is a sandbox: the registry, its
 * inventory and the real publisher. No computer runs a server, nothing is hosted and no publish
 * has static pages, so those parts are never reached. Spread into a `PluginOwnerApi`'s options.
 */
export function sandboxHome(
  input: Pick<PluginPublisherOptions, "database" | "agentHome"> &
    Partial<Pick<PluginPublisherOptions, "revoked" | "changed" | "cancelPlugin">> & {
      readonly service: SandboxPartOptions["service"];
      /** A development catalog's index; without one there is no catalog to read. */
      readonly catalogUrl?: string;
    },
) {
  const plugins = new PluginStore(input.database);
  const catalog = new PluginCatalog(
    new CatalogFeed({ url: input.catalogUrl ?? "http://127.0.0.1:9/index.json" }),
    [],
  );
  const updater = {
    update: async () => {
      throw new Error("No plugin here is updated");
    },
  };
  return {
    plugins,
    catalog,
    updater,
    access: async (owner: UserId, pluginId: string) =>
      (await pluginAccessView(input.database, owner, null, undefined, pluginId))[0],
    catalogue: new PluginCatalogue({
      plugins,
      server: { online: () => true, observed: () => undefined, refusal: () => undefined },
      hosting: { detail: async () => ({ share: null, hosted: null }) },
      settings: new PluginAgentStore(input.database),
      accounts: (ids) => pluginAccountRecords(input.database, ids),
    }),
    publisher: new PluginPublisher({
      database: input.database,
      plugins,
      pages: {
        prepare: async () => {
          throw new Error("No publish here has static pages");
        },
        collectGarbage: async () => {},
      },
      sandbox: new SandboxPart({ service: input.service }),
      server: {
        remove: async () => {},
        deliverDataRemovals: async () => {},
      } as unknown as PluginPublisherOptions["server"],
      hosting: { endVisits: () => {}, removed: async () => {} },
      catalog,
      computers: async () => [],
      agentHome: input.agentHome,
      deviceRunner: async () => undefined,
      revoked: input.revoked ?? (() => {}),
      ...(input.cancelPlugin ? { cancelPlugin: input.cancelPlugin } : {}),
      changed: input.changed ?? (() => {}),
      onError: (error) => {
        throw error;
      },
    }),
    hosting: {} as PluginOwnerApiOptions["hosting"],
    server: {} as PluginOwnerApiOptions["server"],
  };
}
