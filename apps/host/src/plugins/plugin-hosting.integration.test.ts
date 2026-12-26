import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HostedAppSummarySchema,
  type HostedAppOperationStatus,
} from "@opensteer/control-plane-protocol";
import { AppIdSchema, createId } from "@opensteer/core";
import {
  createDatabase,
  migrateToLatest,
  openHostedAttempt,
  PluginHostingStore,
  PluginStore,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { pluginPartsTestMigrationProvider } from "@opensteer/database/test-support/migrations";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import type { HostApiServerContext, PluginCommand } from "@opensteer/protocol";
import { expect, it, type TestContext } from "vitest";
import type { HostedAppsClientPort } from "./hosted-apps-client.js";
import { PluginHosting } from "./plugin-hosting.js";
import { PluginOwnerApi, type PluginOwnerApiOptions } from "./plugin-owner-api.js";

/** A Home with one plugin of stored pages, and a cloud that takes its upload and never answers. */
async function fixture(test: TestContext) {
  const clone = await cloneTestDatabase("host");
  const database = createDatabase({ connectionString: clone.url });
  test.onTestFinished(async () => {
    await database.destroy();
    await clone.drop();
  });
  await migrateToLatest(database, pluginPartsTestMigrationProvider());
  const dataDirectory = await mkdtemp(join(tmpdir(), "plugin-hosting-"));
  test.onTestFinished(() => rm(dataDirectory, { force: true, recursive: true }));
  const { userId: ownerId } = await seedPersonalFixture(database, "/tmp/plugin-hosting-fixture");
  const plugins = new PluginStore(database);
  const key = { callerKey: "fixture", publishKey: "first" };
  const draft = await plugins.reserve({ ownerId, ...key, name: "Notes" });
  if (draft.kind !== "reserved") throw new Error("Expected a draft");
  const { pluginId } = draft;
  await commitPersonalMutation(database, (tx) =>
    plugins.commitVersion(tx, {
      ownerId,
      pluginId,
      nextVersion: 1,
      ...key,
      name: "Notes",
      pageSource: "pages",
      pages: { sha256: "a".repeat(64), sizeBytes: 10 },
    }),
  );

  const now = new Date().toISOString();
  const summary = HostedAppSummarySchema.parse({
    hostedAppId: `had_${randomUUID()}`,
    appId: pluginId,
    name: "Notes",
    appKey: "a".repeat(26),
    kind: "static",
    status: "draft",
    url: "https://notes.opensteerapp.test",
    live: null,
    operation: null,
    failure: null,
    persistentData: false,
    envKeys: [],
    unsharedAt: null,
    cleanupAt: null,
    archivedAt: null,
    updatedAt: now,
    access: [],
  });
  const status = (operationId: string, terminal: boolean): HostedAppOperationStatus => ({
    operationId: operationId as HostedAppOperationStatus["operationId"],
    state: terminal ? "cancelled" : "preparing",
    terminal,
    live: false,
    kind: "static",
    sourceVersion: 1,
    sourceSha256: null,
    cancelling: false,
    failure: null,
    createdAt: now,
    finishedAt: terminal ? now : null,
  });
  const uploading = Promise.withResolvers<void>();
  const ended: string[] = [];
  const cloud: Partial<HostedAppsClientPort> = {
    blocker: async () => null,
    register: async () => summary,
    deploy: (_metadata, _archive, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
        uploading.resolve();
      }),
    operation: async (_appId, id) => status(id, ended.includes(id)),
    get: async () => summary,
    cancel: async (_appId, input) => {
      const id = input?.operationId;
      if (id) ended.push(id);
      return {
        cancelled: true,
        removed: false,
        hostedApp: summary,
        ...(id ? { operation: status(id, true) } : {}),
      };
    },
    remove: async () => undefined,
  };
  const hosting = new PluginHosting({
    dataDirectory,
    plugins,
    hosting: new PluginHostingStore(database),
    pages: {
      entries: async () => [
        { path: "index.html", mode: 0o644, content: Buffer.from("<p>Notes</p>") },
      ],
    },
    collectSources: async () => [],
    agentHome: async () => {
      throw new Error("Stored pages need no Agent home");
    },
    changed: () => undefined,
    hostedApps: cloud as HostedAppsClientPort,
  });
  test.onTestFinished(() => hosting.close());
  const api = new PluginOwnerApi({
    hosting,
    assertOwner: async () => undefined,
    changed: () => undefined,
  } as unknown as PluginOwnerApiOptions);
  const context = {
    session: { id: createId("authSession"), user: { id: ownerId } },
  } as unknown as HostApiServerContext;
  return {
    database,
    ended,
    pluginId: AppIdSchema.parse(pluginId),
    uploading: uploading.promise,
    command: (type: "plugins.hosted.deploy" | "plugins.hosted.cancel" | "plugins.hosted.remove") =>
      api.command({ type, pluginId, idempotencyKey: randomUUID() } as PluginCommand, context),
  };
}

it.for(["plugins.hosted.cancel", "plugins.hosted.remove"] as const)(
  "%s ends a publish whose upload is still going",
  async (type, test) => {
    const f = await fixture(test);
    const deploy = f.command("plugins.hosted.deploy").catch((error: unknown) => error);
    await f.uploading;
    const { id } = (await openHostedAttempt(f.database, f.pluginId))!;
    await expect(f.command(type)).resolves.toEqual({ type });
    expect(await deploy).toMatchObject({ reason: "outcome_unknown" });
    expect(f.ended).toContain(id);
    expect(await openHostedAttempt(f.database, f.pluginId)).toBeUndefined();
  },
);
