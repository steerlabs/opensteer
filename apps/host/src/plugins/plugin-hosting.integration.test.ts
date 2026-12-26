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
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { pluginPartsTestMigrationProvider } from "@opensteer/database/test-support/migrations";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import type { HostApiServerContext, PluginCommand } from "@opensteer/protocol";
import { expect, it, vi, type TestContext } from "vitest";
import type { HostedAppsClientPort } from "./hosted-apps-client.js";
import { PluginHosting, type PluginHostingOptions } from "./plugin-hosting.js";
import { PluginOwnerApi, type PluginOwnerApiOptions } from "./plugin-owner-api.js";

const now = new Date().toISOString();

/** A cloud with one app: each upload it takes goes live, or ends, only when the test says so. */
function fakeCloud(appId: string) {
  let live: { readonly sourceVersion: number; readonly operationId?: string | undefined } | null =
    null;
  const uploads: {
    readonly version: number;
    readonly operationId: string | undefined;
    land(): void;
  }[] = [];
  const ended = new Set<string>();
  const links: string[] = [];
  /** A cancel the cloud took but has not finished yet. */
  let slowCancel = false;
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
    register: async () => summary(),
    deploy: ({ sourceVersion, operationId }: DeployHostedAppMetadata, _archive, signal) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason));
        uploads.push({
          version: sourceVersion,
          operationId,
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
    get: async () => summary(),
    cancel: async (_appId, input) => {
      const id = input?.operationId;
      if (id) ended.add(id);
      return {
        cancelled: true,
        removed: false,
        hostedApp: summary(),
        ...(id ? { operation: status(id, !slowCancel) } : {}),
      };
    },
    remove: async () => undefined,
    grantAccess: async (_appId, { accessId }) => {
      links.push(accessId);
      return {
        accessId: accessId as never,
        link: `https://notes.opensteerapp.test/#${accessId}`,
        createdAt: now,
        lastUsedAt: null,
        expiresAt: null,
      };
    },
    revokeAccess: async () => ({ hostedApp: summary() }) as never,
  };
  return {
    port: port as HostedAppsClientPort,
    ended,
    links,
    live: () => live?.sourceVersion ?? null,
    cancelSlowly: () => {
      slowCancel = true;
    },
    reset: () => {
      live = null;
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
  const entries = vi.fn<PluginHostingOptions["pages"]["entries"]>(async ({ sha256 }) => [
    { path: "index.html", mode: 0o644, content: Buffer.from(`<p>${sha256}</p>`) },
  ]);
  const hostingStore = new PluginHostingStore(database);
  const hosting = new PluginHosting({
    dataDirectory,
    plugins,
    hosting: hostingStore,
    pages: { entries },
    collectSources: async () => [],
    agentHome: async () => {
      throw new Error("Stored pages need no Agent home");
    },
    changed: () => undefined,
    hostedApps: cloud.port,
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
  const run = (type: PluginCommand["type"], idempotencyKey: string = randomUUID()) =>
    api.command(
      {
        type,
        pluginId,
        idempotencyKey,
        ...(type === "plugins.share.grant" ? { kind: "link" } : {}),
      } as PluginCommand,
      context,
    );
  return {
    ownerId,
    pluginId,
    cloud,
    entries,
    hosting,
    run,
    version,
    failure: async () => (await hostingStore.get(ownerId, pluginId!))?.failure ?? null,
    shares: () => plugins.get(ownerId, pluginId!).then((plugin) => plugin!.shared),
  };
}

it.for(["plugins.hosted.cancel", "plugins.hosted.remove"] as const)(
  "%s ends a publish whose upload is still going, and the publish says so",
  async (type, test) => {
    const f = await fixture(test);
    const deploy = f.run("plugins.hosted.deploy").catch((error: unknown) => error);
    const { operationId } = await f.cloud.upload(1);
    await expect(f.run(type)).resolves.toEqual({ type });
    expect(f.cloud.ended).toContain(operationId);
    expect(await deploy).toMatchObject({ code: "conflict" });
    expect(await deploy).not.toMatchObject({ reason: "outcome_unknown" });
    expect(f.cloud.live()).toBeNull();
  },
);

it("ends a publish that was still reading its pages when Cancel came", async (test) => {
  const f = await fixture(test);
  const reading = Promise.withResolvers<void>();
  const pages = f.entries.getMockImplementation()!;
  f.entries.mockImplementationOnce(async (input) => {
    await reading.promise;
    return pages(input);
  });
  const deploy = f.run("plugins.hosted.deploy").catch((error: unknown) => error);
  await vi.waitFor(() => expect(f.entries).toHaveBeenCalled());
  const cancel = f.run("plugins.hosted.cancel");
  reading.resolve();
  await expect(cancel).resolves.toEqual({ type: "plugins.hosted.cancel" });
  expect(await deploy).toMatchObject({ code: "conflict" });
  expect(f.cloud.live()).toBeNull();
});

it("answers a repeated publish with the upload under way, without ending it", async (test) => {
  const f = await fixture(test);
  const deploy = f.run("plugins.hosted.deploy", "same");
  const upload = await f.cloud.upload(1);
  const repeated = f.hosting.deploy(
    { kind: "person", ownerId: f.ownerId },
    { type: "plugins.hosted.deploy", pluginId: f.pluginId, idempotencyKey: "same" },
  );
  // Whatever comes next has its turn after the repeat was taken.
  await f.run("plugins.share.revoke");
  upload.land();
  const { operationId } = upload;
  await expect(repeated).resolves.toEqual({ version: 1, operationId });
  await expect(deploy).resolves.toMatchObject({ version: 1, operationId });
  expect(f.cloud.uploads).toHaveLength(1);
});

it("makes no link when sharing is turned off, or its publish cancelled, before the app is up", async (test) => {
  const f = await fixture(test);
  const off = f.run("plugins.share.grant").catch((error: unknown) => error);
  const first = await f.cloud.upload(1);
  await f.run("plugins.share.revoke");
  first.land();
  expect(await off).toMatchObject({ message: expect.stringContaining("turned off") });
  expect(await f.shares()).toBe(false);
  expect(f.cloud.links).toEqual([]);

  await f.run("plugins.hosted.remove");
  f.cloud.reset();
  const cancelled = f.run("plugins.share.grant").catch((error: unknown) => error);
  await f.cloud.upload(2);
  await f.run("plugins.hosted.cancel");
  expect(await cancelled).toMatchObject({ code: "conflict" });
  expect(f.cloud.links).toEqual([]);
});

it.for(["at once", "later"])(
  "never publishes a cancelled version of a shared app by itself (the cloud ends it %s)",
  async (when, test) => {
    const f = await fixture(test);
    const shared = f.run("plugins.share.grant");
    (await f.cloud.upload(1)).land();
    await expect(shared).resolves.toMatchObject({ shared: true });

    await f.version(2);
    f.hosting.followShared();
    await f.cloud.upload(2);
    if (when === "later") f.cloud.cancelSlowly();
    await f.run("plugins.hosted.cancel");
    await vi.waitFor(async () =>
      expect(await f.failure()).toMatchObject({
        sourceVersion: 2,
        message: expect.stringContaining("Cancelled"),
      }),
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
