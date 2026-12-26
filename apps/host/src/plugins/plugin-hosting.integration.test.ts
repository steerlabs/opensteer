import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HostedAppSummarySchema,
  type DeployHostedAppMetadata,
  type HostedAppOperationStatus,
} from "@opensteer/control-plane-protocol";
import { createId } from "@opensteer/core";
import {
  createDatabase,
  migrateToLatest,
  PluginHostingStore,
  PluginStore,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { ofNoCompany } from "@opensteer/database/test-support/company";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { pluginPartsTestMigrationProvider } from "@opensteer/database/test-support/migrations";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import type { HostApiServerContext, PluginCommand } from "@opensteer/protocol";
import { expect, it, vi, type TestContext } from "vitest";
import type { HostedAppsClientPort } from "./hosted-apps-client.js";
import { PluginHosting } from "./plugin-hosting.js";
import { PluginOwnerApi, type PluginOwnerApiOptions } from "./plugin-owner-api.js";

const now = new Date().toISOString();

/** A cloud with one app: each upload it takes goes live, or ends, only when the test says so. */
function fakeCloud(appId: string) {
  let live: { readonly sourceVersion: number; readonly operationId?: string | undefined } | null =
    null;
  const uploads: {
    readonly version: number;
    readonly operationId: string | undefined;
    stopped(): boolean;
    land(): void;
  }[] = [];
  const ended = new Set<string>();
  /** A cancel the cloud took and ends only after its record was read once more, without a word of it. */
  let slowCancel = false;
  let registered = Promise.resolve();
  let cancelling: string | null = null;
  const summary = () =>
    HostedAppSummarySchema.parse({
      hostedAppId: "had_00000000-0000-4000-8000-000000000001",
      appId,
      name: "Notes",
      appKey: "a".repeat(26),
      kind: "static",
      status: live ? "live" : "draft",
      url: "https://notes.opensteerapp.test",
      live: live && { sourceVersion: live.sourceVersion, deployedAt: now },
      operation: cancelling && {
        stage: "uploading",
        sourceVersion: uploads.at(-1)!.version,
        startedAt: now,
        operationId: cancelling,
      },
      failure: null,
      persistentData: false,
      envKeys: [],
      unsharedAt: null,
      cleanupAt: null,
      archivedAt: null,
      updatedAt: now,
      access: [],
    });
  const status = (id: string, terminal: boolean): HostedAppOperationStatus => ({
    operationId: id as HostedAppOperationStatus["operationId"],
    state: live?.operationId === id ? "succeeded" : terminal ? "cancelled" : "preparing",
    terminal,
    live: live?.operationId === id,
    kind: "static",
    sourceVersion: uploads.find(({ operationId }) => operationId === id)?.version ?? null,
    sourceSha256: null,
    cancelling: false,
    failure: null,
    createdAt: now,
    finishedAt: terminal ? now : null,
  });
  const port: Partial<HostedAppsClientPort> = {
    blocker: async () => null,
    register: async () => {
      await registered;
      return summary();
    },
    deploy: ({ sourceVersion, operationId }: DeployHostedAppMetadata, _archive, signal) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
        uploads.push({
          version: sourceVersion,
          operationId,
          stopped: () => signal?.aborted === true,
          land: () => {
            live = { sourceVersion, operationId };
            if (operationId) ended.add(operationId);
            resolve(summary());
          },
        });
      }),
    operation: async (_appId, id) =>
      uploads.some(({ operationId }) => operationId === id) || ended.has(id)
        ? status(id, ended.has(id))
        : null,
    get: async () => {
      const read = summary();
      if (cancelling) ended.add(cancelling);
      cancelling = null;
      return read;
    },
    cancel: async (_appId, input) => {
      const id = input?.operationId;
      if (id && slowCancel) cancelling = id;
      else if (id) ended.add(id);
      return {
        cancelled: true,
        removed: false,
        hostedApp: summary(),
        ...(id ? { operation: status(id, !slowCancel) } : {}),
      };
    },
    remove: async () => undefined,
    grantAccess: async (_appId, { accessId }) => ({
      accessId: accessId as never,
      link: `https://notes.opensteerapp.test/#${accessId}`,
      createdAt: now,
      lastUsedAt: null,
      expiresAt: null,
    }),
  };
  return {
    port: port as HostedAppsClientPort,
    ended,
    live: () => live?.sourceVersion ?? null,
    cancelSlowly: () => {
      slowCancel = true;
    },
    registerAfter: (moment: Promise<void>) => {
      registered = moment;
    },
    /** The upload with this number, once it began. */
    upload: (count: number) =>
      vi.waitFor(() => {
        const upload = uploads[count - 1];
        if (!upload) throw new Error(`No upload ${count} yet`);
        return upload;
      }),
    uploads,
  };
}

/** A Home with one plugin of stored pages, driven by the person's own commands. */
async function fixture(test: TestContext) {
  const clone = await cloneTestDatabase("host");
  const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  test.onTestFinished(async () => {
    await database.destroy();
    await clone.drop();
  });
  await migrateToLatest(database, pluginPartsTestMigrationProvider());
  const dataDirectory = await mkdtemp(join(tmpdir(), "plugin-hosting-"));
  test.onTestFinished(() => rm(dataDirectory, { force: true, recursive: true }));
  const { userId: ownerId } = await seedPersonalFixture(database, "/tmp/plugin-hosting-fixture");
  const plugins = new PluginStore(database);
  let pluginId: string | undefined;
  const version = async (nextVersion: number) => {
    const key = { callerKey: "fixture", publishKey: `version-${nextVersion}` };
    const reserved = await plugins.reserve({
      ownerId,
      ...key,
      ...(pluginId ? { pluginId } : {}),
      name: "Notes",
    });
    if (reserved.kind !== "reserved") throw new Error("Expected a new version");
    const committed = reserved.pluginId;
    await commitPersonalMutation(database, (tx) =>
      plugins.commitVersion(tx, {
        ownerId,
        pluginId: committed,
        nextVersion,
        ...key,
        name: "Notes",
        pageSource: "pages",
        pages: { sha256: String(nextVersion).repeat(64), sizeBytes: 10 },
      }),
    );
    return committed;
  };
  pluginId = await version(1);
  const cloud = fakeCloud(pluginId);
  const hostingStore = new PluginHostingStore(database);
  const hosting = new PluginHosting({
    dataDirectory,
    plugins,
    hosting: hostingStore,
    pages: {
      entries: async ({ sha256 }) => [
        { path: "index.html", mode: 0o644, content: Buffer.from(`<p>${sha256}</p>`) },
      ],
    },
    collectSources: async () => [],
    agentHome: async () => {
      throw new Error("Stored pages need no Agent home");
    },
    changed: () => undefined,
    hostedApps: cloud.port,
  });
  test.onTestFinished(() => hosting.close());
  const api = new PluginOwnerApi({
    plugins,
    hosting,
    publisher: {
      remove: () => Promise.reject(new Error("A workflow of this plugin is still running.")),
    },
    assertOwner: async () => undefined,
    changed: () => undefined,
  } as unknown as PluginOwnerApiOptions);
  const context = {
    session: { id: createId("authSession"), user: { id: ownerId } },
  } as unknown as HostApiServerContext;
  const run = (type: PluginCommand["type"]) =>
    api.command(
      {
        type,
        pluginId,
        idempotencyKey: randomUUID(),
        ...(type === "plugins.share.grant" ? { kind: "link" } : {}),
      } as PluginCommand,
      context,
    );
  return {
    cloud,
    hosting,
    run,
    version,
    failure: async () => (await hostingStore.get(ownerId, pluginId!))?.failure ?? null,
  };
}

it("ends a publish whose upload is still going when Cancel comes", async (test) => {
  const f = await fixture(test);
  const deploy = f.run("plugins.hosted.deploy").catch((error: unknown) => error);
  const { operationId } = await f.cloud.upload(1);
  await expect(f.run("plugins.hosted.cancel")).resolves.toEqual({ type: "plugins.hosted.cancel" });
  expect(f.cloud.ended).toContain(operationId);
  expect(await deploy).toBeInstanceOf(Error);
  expect(f.cloud.live()).toBeNull();
});

it("never uploads a publish that Cancel reached while the cloud registered it", async (test) => {
  const f = await fixture(test);
  const registering = Promise.withResolvers<void>();
  f.cloud.registerAfter(registering.promise);
  const register = vi.spyOn(f.cloud.port, "register");
  const stop = vi.spyOn(f.hosting, "stopUpload");
  const deploy = f.run("plugins.hosted.deploy").catch((error: unknown) => error);
  await vi.waitFor(() => expect(register).toHaveBeenCalled());
  const cancel = f.run("plugins.hosted.cancel");
  await vi.waitFor(() => expect(stop).toHaveResolved());
  registering.resolve();
  await expect(cancel).resolves.toEqual({ type: "plugins.hosted.cancel" });
  expect(await deploy).toBeInstanceOf(Error);
  expect(f.cloud.uploads).toEqual([]);
});

it("goes on with a publish when the plugin's removal is refused", async (test) => {
  const f = await fixture(test);
  const deploy = f.run("plugins.hosted.deploy");
  const upload = await f.cloud.upload(1);
  const removal = f.run("plugins.remove").catch((error: unknown) => error);
  // Two reads later, whatever the removal did ahead of its turn has happened.
  await f.failure();
  await f.failure();
  expect(upload.stopped()).toBe(false);
  upload.land();
  await expect(deploy).resolves.toMatchObject({ version: 1 });
  expect(await removal).toMatchObject({ message: "A workflow of this plugin is still running." });
  expect(f.cloud.live()).toBe(1);
});

it.for(["at once", "after a refresh"])(
  "never publishes a cancelled version of a shared app by itself (the cloud ends it %s)",
  async (when, test) => {
    const f = await fixture(test);
    const shared = f.run("plugins.share.grant");
    (await f.cloud.upload(1)).land();
    await expect(shared).resolves.toMatchObject({ shared: true });

    await f.version(2);
    f.hosting.followShared();
    await f.cloud.upload(2);
    if (when === "after a refresh") f.cloud.cancelSlowly();
    await f.run("plugins.hosted.cancel");
    await vi.waitFor(
      async () =>
        expect(await f.failure()).toMatchObject({
          sourceVersion: 2,
          message: expect.stringContaining("Cancelled"),
        }),
      // The Home asks the cloud again after a moment.
      { timeout: 10_000 },
    );
    f.hosting.followShared();
    await f.hosting.followed();
    expect(f.cloud.uploads).toHaveLength(2);
    expect(f.cloud.live()).toBe(1);

    // The person publishes it after all.
    const again = f.run("plugins.hosted.deploy");
    (await f.cloud.upload(3)).land();
    await expect(again).resolves.toMatchObject({ version: 2 });
    expect(await f.failure()).toBeNull();

    // Another version goes up on its own again.
    await f.version(3);
    f.hosting.followShared();
    const third = await f.cloud.upload(4);
    expect(third.version).toBe(3);
    third.land();
    await f.hosting.followed();
    expect(f.cloud.live()).toBe(3);
  },
);
