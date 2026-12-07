import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RunId, RunnerId, ThreadId, UserId } from "@opensteer/core";
import {
  PluginServerStore,
  PluginStore,
  type OpensteerStore,
  type PluginBindingRequest,
  type PluginServerDescriptor,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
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
 * reserved, its generation staged on the computer, then its first version made active. For tests
 * that need the record and not a running program. Its tools list under `app_server_<pluginId>`.
 */
export async function seedServerPlugin(
  database: OpensteerStore["database"],
  input: {
    readonly ownerId: UserId;
    readonly runnerId: RunnerId;
    readonly name: string;
    readonly descriptor?: PluginServerDescriptor;
    readonly threadId?: ThreadId | null;
    readonly runId?: RunId | null;
  },
): Promise<string> {
  const plugins = new PluginStore(database);
  const key = { callerKey: "fixture", publishKey: randomUUID() };
  const reserved = await plugins.reserve({
    ownerId: input.ownerId,
    name: input.name,
    ...key,
    source: { origin: "files" },
    threadId: input.threadId ?? null,
    runId: input.runId ?? null,
  });
  if (reserved.kind !== "reserved") throw new Error("Expected a new plugin");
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
      pageSource: null,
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
      source: { origin: "files" },
      threadId: scope.threadId,
      runId: scope.runId,
      originConnectionId: scope.originConnectionId ?? null,
    });
    if (reserved.kind !== "reserved") throw new Error("Expected a new version");
    const binding = input.pluginBinding && {
      originConnectionId: input.pluginBinding.originConnectionId,
      subject: input.pluginBinding.subject,
      connection: input.pluginBinding.connection,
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
        ...(binding ? { binding } : {}),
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
      }),
    );
  }
}
