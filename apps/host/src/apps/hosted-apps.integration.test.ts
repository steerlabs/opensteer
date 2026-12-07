import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpensteerError, type ComputerFolder, type UserId } from "@opensteer/core";
import {
  HostedAppIdSchema,
  HostedAppKeySchema,
  hostedAppShareLink,
  type DeployHostedAppMetadata,
  type HostedAppOperationStatus,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import { AppStore, type DatabaseSchema } from "@opensteer/database";
import { describeStore } from "@opensteer/database/test-support/store";
import { extractAppArchive } from "@opensteer/shared/appArchive";
import type { Kysely } from "kysely";
import { expect, vi } from "vitest";
import { AppService, appListItem } from "./app-service.js";
import { AppTunnelHub, type AppRunners } from "./app-tunnel-hub.js";
import type { HostedAppsClientPort } from "./hosted-apps-client.js";

const offline: AppRunners = {
  appConnection: () => undefined,
  requestApp: async () => {
    throw new Error("No Runner is connected");
  },
  syncApps: async () => {
    throw new Error("No Runner is connected");
  },
};

function serverFolderFiles(tree: Record<string, string>) {
  const dirs = new Map<string, Map<string, "file" | "directory">>();
  const ensureDir = (dir: string) => {
    let map = dirs.get(dir);
    if (!map) {
      map = new Map();
      dirs.set(dir, map);
    }
    return map;
  };
  ensureDir("");
  for (const fullPath of Object.keys(tree)) {
    const parts = fullPath.split("/");
    let cur = "";
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      const isFile = index === parts.length - 1;
      ensureDir(cur).set(part, isFile ? "file" : "directory");
      cur = cur ? `${cur}/${part}` : part;
      if (!isFile) ensureDir(cur);
    }
  }
  return {
    list: vi.fn(async (input: { parentKey: string }) => {
      const children = dirs.get(input.parentKey);
      if (!children) throw new Error(`Missing dir ${input.parentKey}`);
      return {
        parentKey: input.parentKey,
        rootScope: "scope_1",
        revision: "rev_1",
        cursor: null,
        entries: [...children.entries()].map(([name, kind]) => {
          const key = input.parentKey ? `${input.parentKey}/${name}` : name;
          return {
            key,
            name,
            kind,
            executable: false,
            hidden: name.startsWith("."),
            mode: kind === "file" ? 0o644 : 0o755,
            revision: `scope_1:rev_${key}`,
            sizeBytes: kind === "file" ? Buffer.byteLength(tree[key]!, "utf8") : 0,
            modifiedAt: "2026-12-03T00:00:00.000Z",
          };
        }),
      };
    }),
    download: vi.fn(async (key: string) => {
      const content = tree[key];
      if (content === undefined) return new Response("not found", { status: 404 });
      return new Response(content, { status: 200 });
    }),
  };
}

type CloudOutcome =
  | { readonly kind: "live" }
  | { readonly kind: "pending" }
  | { readonly kind: "fail"; readonly stage: "building" | "starting" | "checking" };

/**
 * In-memory simulation of the standalone `apps/hosted-apps` service:
 * - Static deploys commit synchronously to `live`.
 * - Server deploys answer immediately with `operation: { stage: "building" }` and settle on `get`.
 * - `cancel` stops active deploys immediately (and deletes draft records when `removeIfNeverLive`).
 * - `revokeAccess` transitions live server apps to `unshared` with a 7-day `cleanupAt`.
 * - Each attempt is known by its operation ID; a cancel naming one the service never received
 *   fences it, so it can never start afterwards.
 */
function fakeHostedAppsClient() {
  const deployed = new Map<
    string,
    {
      summary: HostedAppSummary;
      files: readonly string[];
      metadata: DeployHostedAppMetadata | null;
      env: Record<string, string>;
      revokedAccessIds: string[];
    }
  >();
  const calls = { register: 0, deploy: 0, cancel: 0, remove: 0 };
  let outcome: CloudOutcome = { kind: "live" };
  let failUpload: Error | null = null;
  let holdUpload: Promise<void> | null = null;
  const operations = new Map<string, HostedAppOperationStatus>();
  const fenced = new Set<string>();
  const finish = (
    operationId: string | undefined,
    state: "succeeded" | "failed" | "cancelled",
    failure: HostedAppOperationStatus["failure"] = null,
  ) => {
    const current = operationId && operations.get(operationId);
    if (!current || current.terminal) return;
    operations.set(operationId, {
      ...current,
      state,
      terminal: true,
      live: state === "succeeded",
      cancelling: false,
      failure,
      finishedAt: new Date().toISOString(),
    });
    // Only one attempt is live at a time.
    if (state === "succeeded")
      for (const [id, other] of operations)
        if (id !== operationId && other.live) operations.set(id, { ...other, live: false });
  };
  const fence = (operationId: string): HostedAppOperationStatus => {
    fenced.add(operationId);
    const now = new Date().toISOString();
    return {
      operationId,
      state: "cancelled",
      terminal: true,
      live: false,
      kind: null,
      sourceVersion: null,
      sourceSha256: null,
      cancelling: false,
      failure: null,
      createdAt: now,
      finishedAt: now,
    };
  };

  const client: HostedAppsClientPort = {
    async contactLost() {
      return false;
    },
    async isAvailable() {
      return true;
    },
    async capabilities() {
      return {
        enabled: true,
        hostedAppsDomain: "apps.opensteer.test",
        maxAppsPerAccount: 20,
        maxArchiveBytes: 50 * 1_024 * 1_024,
      };
    },
    async register(appId, name, kind) {
      calls.register += 1;
      const existing = deployed.get(appId);
      if (existing) return existing.summary;
      const appKey = HostedAppKeySchema.parse(
        `appkey${randomUUID().replaceAll("-", "").slice(0, 18)}`,
      );
      const summary: HostedAppSummary = {
        hostedAppId: HostedAppIdSchema.parse(`had_${randomUUID()}`),
        appId,
        name,
        kind,
        status: "draft",
        appKey,
        url: `https://${appKey}.apps.opensteer.test`,
        live: null,
        operation: null,
        failure: null,
        persistentData: false,
        envKeys: [],
        unsharedAt: null,
        cleanupAt: null,
        archivedAt: null,
        updatedAt: new Date().toISOString(),
        access: [],
      };
      deployed.set(appId, { summary, files: [], metadata: null, env: {}, revokedAccessIds: [] });
      return summary;
    },
    async deploy(metadata, archive, signal) {
      calls.deploy += 1;
      if (holdUpload)
        await Promise.race([
          holdUpload,
          new Promise((_, reject) =>
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
          ),
        ]);
      if (failUpload) throw failUpload;
      const entry = deployed.get(metadata.appId);
      if (!entry) throw new OpensteerError({ code: "not_found", message: "Not registered" });
      if (metadata.operationId && fenced.has(metadata.operationId))
        throw new OpensteerError({ code: "conflict", message: "This publish was cancelled." });
      if (metadata.operationId && operations.has(metadata.operationId))
        throw new OpensteerError({ code: "conflict", message: "Already deployed." });
      entry.files = extractAppArchive(archive).map((file) => file.path);
      entry.metadata = metadata;
      const now = new Date().toISOString();
      if (metadata.operationId)
        operations.set(metadata.operationId, {
          operationId: metadata.operationId,
          state: "building",
          terminal: false,
          live: false,
          kind: metadata.kind,
          sourceVersion: metadata.sourceVersion,
          sourceSha256: metadata.sourceSha256,
          cancelling: false,
          failure: null,
          createdAt: now,
          finishedAt: null,
        });
      if (metadata.kind === "static") {
        finish(metadata.operationId, "succeeded");
        entry.summary = {
          ...entry.summary,
          kind: "static",
          status: "live",
          live: { sourceVersion: metadata.sourceVersion, deployedAt: now },
          operation: null,
          failure: null,
          unsharedAt: null,
          cleanupAt: null,
          archivedAt: null,
          updatedAt: now,
        };
        return entry.summary;
      }
      entry.summary = {
        ...entry.summary,
        kind: "server",
        status: entry.summary.live ? "live" : "draft",
        operation: {
          stage: "building",
          sourceVersion: metadata.sourceVersion,
          startedAt: now,
          ...(metadata.operationId ? { operationId: metadata.operationId } : {}),
          sourceSha256: metadata.sourceSha256,
        },
        failure: null,
        updatedAt: now,
      };
      return entry.summary;
    },
    async cancel(appId, input) {
      calls.cancel += 1;
      const entry = deployed.get(appId);
      const named = input?.operationId;
      if (named) {
        const known = operations.get(named);
        if (!known)
          return {
            cancelled: false,
            removed: false,
            hostedApp: entry?.summary ?? null,
            operation: fence(named),
          };
        if (known.terminal || entry?.summary.operation?.operationId !== named)
          return {
            cancelled: false,
            removed: false,
            hostedApp: entry?.summary ?? null,
            operation: known,
          };
      }
      if (!entry) throw new OpensteerError({ code: "not_found", message: "Not found" });
      const wasActive = entry.summary.operation !== null;
      finish(entry.summary.operation?.operationId, "cancelled");
      const status = named ? (operations.get(named) ?? null) : undefined;
      if (input?.removeIfNeverLive && !entry.summary.live) {
        deployed.delete(appId);
        return {
          cancelled: wasActive,
          removed: true,
          hostedApp: null,
          ...(named ? { operation: status } : {}),
        };
      }
      const now = new Date().toISOString();
      entry.summary = {
        ...entry.summary,
        status: entry.summary.live ? "live" : "draft",
        operation: null,
        updatedAt: now,
      };
      return {
        cancelled: wasActive,
        removed: false,
        hostedApp: entry.summary,
        ...(named ? { operation: status } : {}),
      };
    },
    async get(appId) {
      const entry = deployed.get(appId);
      if (!entry) throw new OpensteerError({ code: "not_found", message: "Not found" });
      const operation = entry.summary.operation;
      if (operation && entry.metadata && entry.metadata.kind === "server") {
        if (outcome.kind === "pending") return entry.summary;
        const now = new Date().toISOString();
        if (outcome.kind === "live") {
          const env = { ...entry.env };
          for (const [key, value] of Object.entries(entry.metadata.env ?? {})) {
            if (value === null) delete env[key];
            else env[key] = value;
          }
          entry.env = env;
          finish(operation.operationId, "succeeded");
          entry.summary = {
            ...entry.summary,
            status: "live",
            live: { sourceVersion: operation.sourceVersion, deployedAt: now },
            operation: null,
            persistentData: entry.metadata.persistentData ?? entry.summary.persistentData,
            envKeys: Object.keys(env).sort(),
            unsharedAt: null,
            cleanupAt: null,
            archivedAt: null,
            updatedAt: now,
          };
        } else {
          finish(operation.operationId, "failed", {
            stage: outcome.stage,
            message: "ModuleNotFoundError: No module named 'flask'",
          });
          entry.summary = {
            ...entry.summary,
            status: entry.summary.live ? "live" : "draft",
            operation: null,
            failure: {
              stage: outcome.stage,
              sourceVersion: operation.sourceVersion,
              message: "ModuleNotFoundError: No module named 'flask'",
              at: now,
            },
            updatedAt: now,
          };
        }
      }
      return entry.summary;
    },
    async operation(appId, operationId) {
      // An app's attempts are read through its record, as the service reads them.
      if (deployed.has(appId)) await client.get(appId as never);
      return operations.get(operationId) ?? null;
    },
    async remove(appId) {
      calls.remove += 1;
      const entry = deployed.get(appId);
      finish(entry?.summary.operation?.operationId, "cancelled");
      deployed.delete(appId);
    },
    async logs(appId) {
      const entry = deployed.get(appId);
      if (!entry) throw new Error("Not found");
      return {
        hostedAppId: entry.summary.hostedAppId,
        appId,
        logs: "python3 server.py listening on 127.0.0.1:49152\n",
        truncated: false,
      };
    },
    async grantAccess(appId, input) {
      const entry = deployed.get(appId);
      if (!entry) throw new Error("Not found");
      const access = {
        accessId: input.accessId,
        link: hostedAppShareLink(entry.summary.url, input.accessId, "mockmac1234567890abcdef"),
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        expiresAt: input.expiresAt,
      };
      entry.summary = {
        ...entry.summary,
        status: entry.summary.live ? "live" : entry.summary.status,
        unsharedAt: null,
        cleanupAt: null,
        access: [...entry.summary.access, access],
      };
      return access;
    },
    async revokeAccess(appId, accessId) {
      const entry = deployed.get(appId);
      if (!entry) return { revoked: 0, hostedApp: null };
      const before = entry.summary.access.length;
      if (accessId) {
        entry.revokedAccessIds.push(accessId);
        entry.summary = {
          ...entry.summary,
          access: entry.summary.access.filter((a) => a.accessId !== accessId),
        };
      } else {
        entry.revokedAccessIds.push(...entry.summary.access.map((a) => a.accessId));
        entry.summary = { ...entry.summary, access: [] };
      }
      const now = new Date();
      if (
        entry.summary.access.length === 0 &&
        entry.summary.kind === "server" &&
        entry.summary.live
      ) {
        const cleanupAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1_000);
        entry.summary = {
          ...entry.summary,
          status: "unshared",
          unsharedAt: now.toISOString(),
          cleanupAt: cleanupAt.toISOString(),
          updatedAt: now.toISOString(),
        };
      }
      return { revoked: before - entry.summary.access.length, hostedApp: entry.summary };
    },
  };

  return {
    client,
    deployed,
    calls,
    settleWith(next: CloudOutcome) {
      outcome = next;
    },
    failUploadWith(error: Error | null) {
      failUpload = error;
    },
    /** Holds every upload until the returned release is called, or its request is aborted. */
    holdUploads() {
      let release!: () => void;
      holdUpload = new Promise((resolve) => (release = resolve));
      return () => {
        holdUpload = null;
        release();
      };
    },
    operations,
    fenced,
  };
}

describeStore("Hosted apps on Home (AppService + AppStore + HostedAppsClient)", (it) => {
  it("keeps a hosted deployment running when local pages are published", async ({
    storeFixture,
  }) => {
    const fixture = await storeFixture.startRunFixture("hosted-local-draft");
    const store = new AppStore(storeFixture.database);
    const hosted = fakeHostedAppsClient();
    hosted.settleWith({ kind: "pending" });
    const directory = await mkdtemp(join(tmpdir(), "opensteer-hosted-local-draft-"));
    const tunnels = new AppTunnelHub(offline);
    vi.spyOn(tunnels, "connection").mockReturnValue({
      connectionId: `rcn_${randomUUID()}` as import("@opensteer/protocol").RunnerConnectionId,
      signal: new AbortController().signal,
    });
    vi.spyOn(tunnels, "sync").mockResolvedValue({ ok: true } as Awaited<
      ReturnType<typeof tunnels.sync>
    >);
    vi.spyOn(tunnels, "stop").mockResolvedValue();
    const service = new AppService({
      dataDirectory: directory,
      apps: store,
      files: serverFolderFiles({
        "server/server.cjs": "console.log('server')",
        "draft.html": "<p>Draft</p>",
      }),
      agentHome: async () => fixture.agentHome,
      tokens: { reauthorize: async (scope) => scope },
      tunnels,
      tabs: { removeTabs: async () => [] },
      changed: () => undefined,
      hostedApps: hosted.client,
    });
    const person = { kind: "person", ownerId: fixture.userId } as const;
    const scope = { threadId: fixture.thread.id, runId: fixture.run.id, userId: fixture.userId };
    try {
      const reservation = await store.reserve({
        scope,
        name: "Hosted copy",
        creationKey: randomUUID(),
        computerId: fixture.runnerId,
      });
      const { appId } = await store.commit({
        scope,
        appId: reservation.appId,
        name: "Hosted copy",
        publishKey: randomUUID(),
        serverGeneration: reservation.generation,
        server: {
          folder: { ...fixture.agentHome, path: join(fixture.agentHome.path, "server") },
          command: "node server.cjs",
        },
      });
      await service.onRunnerConnected(fixture.runnerId);
      await service.deployHosted(person, {
        type: "plugins.hosted.deploy",
        pluginId: appId,
        idempotencyKey: randomUUID(),
      });
      await vi.waitFor(async () => {
        expect((await service.read(fixture.userId, appId)).hosted?.operation?.stage).toBe(
          "building",
        );
      });
      await expect(
        service.publish(person, randomUUID(), { appId, path: "draft.html", name: "Local draft" }),
      ).resolves.toMatchObject({ appId, version: 2 });
      expect((await service.read(fixture.userId, appId)).hosted?.operation).toMatchObject({
        sourceVersion: 1,
      });
      hosted.settleWith({ kind: "live" });
      await vi.waitFor(
        async () => {
          expect((await service.read(fixture.userId, appId)).hosted).toMatchObject({
            live: { sourceVersion: 1 },
            operation: null,
          });
        },
        { timeout: 15_000 },
      );
    } finally {
      await service.closeHostedOperations();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps unhosted server apps private, deploys in the background, shares via a cloud link at once, keeps live through failures, and supports mid-deploy delete", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const db = database as unknown as Kysely<DatabaseSchema>;
    const fixture = await storeFixture.startRunFixture("hosted-apps");
    const ownerId: UserId = fixture.userId;
    const agentHome: ComputerFolder = fixture.agentHome;

    const store = new AppStore(db);
    const hosted = fakeHostedAppsClient();
    const { client: hostedApps, deployed } = hosted;
    const files = serverFolderFiles({
      "erdos-617-explorer/server.py": "print('proof server')\n",
      "erdos-617-explorer/index.html": "<h1>Erdos 617</h1>",
      "erdos-617-explorer/data/seed.json": '{"proof":true}',
      "erdos-617-explorer/.env": "LOCAL_SECRET=must_not_leave_computer",
      "erdos-617-explorer/.venv/bin/python": "ignored",
      "erdos-617-explorer/node_modules/foo/index.js": "ignored",
    });

    const service = new AppService({
      dataDirectory: tmpdir(),
      apps: store,
      files,
      agentHome: async () => agentHome,
      tokens: { reauthorize: async (scope) => scope },
      tunnels: new AppTunnelHub(offline),
      tabs: { removeTabs: async () => [] },
      changed: () => undefined,
      hostedApps,
    });

    const reservation = await store.reserve({
      scope: {
        threadId: fixture.thread.id,
        runId: fixture.run.id,
        userId: ownerId,
      },
      creationKey: `hosted-test:${randomUUID()}`,
      name: "Erdos 617 Explorer",
      computerId: agentHome.computerId,
    });
    await store.commit({
      scope: {
        threadId: fixture.thread.id,
        runId: fixture.run.id,
        userId: ownerId,
        environmentId: fixture.environmentId,
      },
      appId: reservation.appId,
      name: "Erdos 617 Explorer",
      publishKey: `pub:${randomUUID()}`,
      server: {
        folder: {
          computerId: agentHome.computerId,
          path: `${agentHome.path}/erdos-617-explorer`,
        },
        command: "/opt/homebrew/bin/python3 -B server.py",
      },
      serverGeneration: reservation.generation,
    });
    const appId = reservation.appId;

    // 1. Before hosting, sharing is refused with reason "app-share-not-published",
    //    and the person's read reports hostedAvailable: true.
    const beforeHost = await service.read(ownerId, appId);
    expect(beforeHost.hosted).toBeUndefined();
    expect(beforeHost.access.available).toBe(false);
    expect(beforeHost.access.hostedAvailable).toBe(true);

    await expect(
      service.grantAccess(
        { kind: "person", ownerId },
        {
          type: "plugins.share.grant",
          idempotencyKey: randomUUID(),
          pluginId: appId,
          kind: "link",
        },
      ),
    ).rejects.toMatchObject({ reason: "app-share-not-published" });

    const person = { kind: "person", ownerId } as const;
    const deploy = async (
      input: { persistentData?: boolean; env?: Record<string, string | null> } = {},
      idempotencyKey: string = randomUUID(),
    ) =>
      (
        await service.deployHosted(person, {
          type: "plugins.hosted.deploy",
          idempotencyKey,
          pluginId: appId,
          ...input,
        })
      ).app;
    const settled = async () => {
      await vi.waitFor(
        async () => expect((await service.read(ownerId, appId)).hosted?.operation).toBeNull(),
        { timeout: 15_000, interval: 50 },
      );
      return service.read(ownerId, appId);
    };

    // 2. Deploying answers at once, once its attempt is recorded and handed off: the app has its
    //    cloud record and the deploy in flight, and nothing is live yet.
    hosted.settleWith({ kind: "pending" });
    const firstKey = randomUUID();
    const accepted = await deploy(
      {
        persistentData: true,
        env: { OPENSTEER_WEBHOOK_URL: "https://hook.example.test/hooks/v1/abc" },
      },
      firstKey,
    );
    expect(accepted.hosted).toMatchObject({
      kind: "server",
      live: null,
      operation: { sourceVersion: 1 },
      failure: null,
    });

    // The same command asked again is the same attempt: it is never registered or sent twice.
    const again = await deploy({}, firstKey);
    expect(again.hosted?.operation).not.toBeNull();
    expect(hosted.calls.register).toBe(1);
    // Another publish while one is in flight is refused before anything leaves the Home.
    await expect(deploy()).rejects.toMatchObject({ code: "conflict" });
    expect(hosted.calls.register).toBe(1);
    await vi.waitFor(() => expect(hosted.calls.deploy).toBe(1));
    hosted.settleWith({ kind: "live" });

    // 3. A link can be made at once, before anything is live; it never leaks into results or
    //    agent list items.
    const grantResult = await service.grantAccess(person, {
      type: "plugins.share.grant",
      idempotencyKey: randomUUID(),
      pluginId: appId,
      kind: "link",
    });
    expect(grantResult).toMatchObject({ appId, accessId: expect.any(String) });
    expect("link" in grantResult).toBe(false);

    // 4. The Host follows the cloud's deploy into the app's record until it is live; the
    //    snapshot left out .env, .venv and node_modules.
    const live = await settled();
    expect(live.hosted).toMatchObject({
      kind: "server",
      status: "live",
      live: { sourceVersion: 1 },
      operation: null,
      failure: null,
      persistentData: true,
      envKeys: ["OPENSTEER_WEBHOOK_URL"],
    });
    expect(deployed.get(appId)?.files).toEqual(["data/seed.json", "index.html", "server.py"]);
    expect(hosted.calls.deploy).toBe(1);
    expect(live.shared).toBe(true);
    expect(live.access.entries[0]?.link).toMatch(
      /^https:\/\/appkey[a-z0-9]+\.apps\.opensteer\.test\/\?opensteer-share=/u,
    );
    expect("access" in appListItem(live)).toBe(false);

    // 5. An update that does not answer leaves the live version serving, with the failure kept.
    hosted.settleWith({ kind: "fail", stage: "checking" });
    await deploy();
    const failed = await settled();
    expect(failed.hosted).toMatchObject({
      live: { sourceVersion: 1 },
      failure: { stage: "checking", sourceVersion: 1, message: expect.stringContaining("flask") },
    });

    // 6. An upload that fails before the cloud has it fails at uploading; live is untouched. The
    //    Home never sends it again: it fences the operation, which ends it.
    hosted.settleWith({ kind: "live" });
    hosted.failUploadWith(new Error("socket hang up"));
    const deploysBefore = hosted.calls.deploy;
    await deploy();
    const uploadFailed = await settled();
    expect(uploadFailed.hosted).toMatchObject({
      live: { sourceVersion: 1 },
      failure: { stage: "uploading", message: "socket hang up" },
    });
    expect(hosted.calls.deploy).toBe(deploysBefore + 1);
    expect(hosted.fenced.size).toBe(1);
    hosted.failUploadWith(null);

    // 7. Environment changes are a patch: removing a key leaves the others as they are.
    await deploy({ env: { OPENSTEER_WEBHOOK_URL: null, API_TOKEN: "t0ken" } });
    expect((await settled()).hosted).toMatchObject({ envKeys: ["API_TOKEN"], failure: null });

    // 8. Logs, revoke (sets unshared grace window), re-share (clears grace window), and
    //    mid-deploy removeHosted ALL succeed (never 409!).
    const logs = await service.hostedLogs(ownerId, appId);
    expect(logs.logs).toContain("python3 server.py");

    const revoked = await service.revokeAccess(person, {
      type: "plugins.share.revoke",
      idempotencyKey: randomUUID(),
      pluginId: appId,
    });
    expect(revoked.revoked).toBe(1);
    expect(deployed.get(appId)?.revokedAccessIds).toContain(grantResult.accessId);
    const unshared = await service.read(ownerId, appId);
    expect(unshared.hosted?.status).toBe("unshared");
    expect(unshared.hosted?.unsharedAt).toEqual(expect.any(String));
    expect(unshared.hosted?.cleanupAt).toEqual(expect.any(String));

    // Re-sharing clears unsharedAt/cleanupAt immediately.
    await service.grantAccess(person, {
      type: "plugins.share.grant",
      idempotencyKey: randomUUID(),
      pluginId: appId,
      kind: "link",
    });
    const reshared = await service.read(ownerId, appId);
    expect(reshared.hosted?.status).toBe("live");
    expect(reshared.hosted?.unsharedAt).toBeNull();
    expect(reshared.hosted?.cleanupAt).toBeNull();

    // Remove succeeds immediately even while a deploy is actively running!
    hosted.settleWith({ kind: "pending" });
    await deploy();
    const removed = await service.removeHosted(person, {
      type: "plugins.hosted.remove",
      idempotencyKey: randomUUID(),
      pluginId: appId,
    });
    expect(removed.hosted).toBeUndefined();
    expect(deployed.has(appId)).toBe(false);
    hosted.settleWith({ kind: "live" });

    // 9. A Host that stopped mid-upload ends that deploy as interrupted when it starts again: the
    //    attempt is still recorded, the service never received it, and fencing it ends it.
    const release = hosted.holdUploads();
    await deploy();
    await vi.waitFor(() => expect(hosted.calls.deploy).toBe(deploysBefore + 4));
    await service.closeHostedOperations();
    release();
    const open = await db
      .selectFrom("pluginServerAttempts")
      .select(["id", "terminalEvidenceAt"])
      .where("backend", "=", "hosted")
      .where("terminalEvidenceAt", "is", null)
      .execute();
    expect(open).toHaveLength(1);
    const restarted = new AppService({
      dataDirectory: tmpdir(),
      apps: store,
      files,
      agentHome: async () => agentHome,
      tokens: { reauthorize: async (scope) => scope },
      tunnels: new AppTunnelHub(offline),
      tabs: { removeTabs: async () => [] },
      changed: () => undefined,
      hostedApps: hosted.client,
    });
    await restarted.resumeHostedOperations();
    await vi.waitFor(
      async () =>
        expect((await restarted.read(ownerId, appId)).hosted).toMatchObject({
          operation: null,
          failure: { stage: "uploading", message: "Interrupted before it finished. Try again." },
        }),
      { timeout: 5_000, interval: 50 },
    );
    expect(hosted.fenced.has(open[0]!.id)).toBe(true);
    expect(
      await db
        .selectFrom("pluginServerAttempts")
        .select(["outcome", "terminalEvidenceAt"])
        .where("id", "=", open[0]!.id)
        .executeTakeFirstOrThrow(),
    ).toMatchObject({ outcome: "cancelled", terminalEvidenceAt: expect.any(Date) });
    await restarted.closeHostedOperations();
  });

  it("publishes static HTML & bundle apps synchronously, propagates agent persistentData, cancels active deploys, and auto-cleans accidental first shares", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const db = database as unknown as Kysely<DatabaseSchema>;
    const fixture = await storeFixture.startRunFixture("hosted-apps-unified");
    const ownerId: UserId = fixture.userId;
    const agentHome: ComputerFolder = fixture.agentHome;
    const person = { kind: "person", ownerId } as const;

    const dataDir = await mkdtemp(join(tmpdir(), "opensteer-hosted-unified-"));
    try {
      const store = new AppStore(db);
      const hosted = fakeHostedAppsClient();
      const files = serverFolderFiles({
        "sqlite-app/server.py": "print('sqlite')\n",
      });
      const service = new AppService({
        dataDirectory: dataDir,
        apps: store,
        files,
        agentHome: async () => agentHome,
        tokens: { reauthorize: async (scope) => scope },
        tunnels: new AppTunnelHub(offline),
        tabs: { removeTabs: async () => [] },
        changed: () => undefined,
        hostedApps: hosted.client,
      });

      // 1. Static HTML app publishes synchronously to R2 (`kind: "static"`).
      const htmlBytes = Buffer.from("<!doctype html><h1>Hello Static</h1>", "utf8");
      const htmlSha = createHash("sha256").update(htmlBytes).digest("hex");
      await mkdir(join(dataDir, "apps"), { recursive: true });
      await writeFile(join(dataDir, "apps", htmlSha), htmlBytes);
      const staticCommitted = await store.commit({
        scope: {
          threadId: fixture.thread.id,
          runId: fixture.run.id,
          userId: ownerId,
          environmentId: fixture.environmentId,
        },
        name: "Static Note",
        publishKey: `static-html:${randomUUID()}`,
        html: { sha256: htmlSha, sizeBytes: htmlBytes.byteLength },
      });
      const staticDeployed = await service.deployHosted(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId: staticCommitted.appId,
      });
      expect(staticDeployed.app.hosted).toMatchObject({
        kind: "static",
        status: "live",
        live: { sourceVersion: 1 },
        operation: null,
      });
      expect(hosted.deployed.get(staticCommitted.appId)?.files).toEqual(["index.html"]);

      const staticShare = await service.grantAccess(person, {
        type: "plugins.share.grant",
        idempotencyKey: randomUUID(),
        pluginId: staticCommitted.appId,
        kind: "link",
      });
      expect(staticShare).toMatchObject({
        appId: staticCommitted.appId,
        accessId: expect.any(String),
      });
      expect((await service.read(ownerId, staticCommitted.appId)).access.entries).toHaveLength(1);

      // 2. Static multi-file bundle also publishes synchronously with all assets included.
      const indexBytes = Buffer.from(
        "<!doctype html><link rel='stylesheet' href='app.css'>",
        "utf8",
      );
      const cssBytes = Buffer.from("body { color: teal; }", "utf8");
      const indexSha = createHash("sha256").update(indexBytes).digest("hex");
      const cssSha = createHash("sha256").update(cssBytes).digest("hex");
      await mkdir(join(dataDir, "apps", "blobs"), { recursive: true });
      await writeFile(join(dataDir, "apps", "blobs", indexSha), indexBytes);
      await writeFile(join(dataDir, "apps", "blobs", cssSha), cssBytes);
      const bundleCommitted = await store.commit({
        scope: {
          threadId: fixture.thread.id,
          runId: fixture.run.id,
          userId: ownerId,
          environmentId: fixture.environmentId,
        },
        name: "Static Bundle",
        publishKey: `static-bundle:${randomUUID()}`,
        bundle: {
          manifest: {
            "index.html": {
              sha256: indexSha,
              sizeBytes: indexBytes.byteLength,
              contentType: "text/html; charset=utf-8",
            },
            "app.css": {
              sha256: cssSha,
              sizeBytes: cssBytes.byteLength,
              contentType: "text/css; charset=utf-8",
            },
          },
          totalBytes: indexBytes.byteLength + cssBytes.byteLength,
        },
      });
      const bundleDeployed = await service.deployHosted(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId: bundleCommitted.appId,
      });
      expect(bundleDeployed.app.hosted?.kind).toBe("static");
      expect(bundleDeployed.app.hosted?.status).toBe("live");
      expect(hosted.deployed.get(bundleCommitted.appId)?.files).toEqual(["app.css", "index.html"]);

      // 3. Server app with agent-declared `persistentData: true`:
      //    - exposed in `app.server.persistentData`
      //    - automatically propagated on first cloud deploy without user toggling anything!
      const reservation = await store.reserve({
        scope: { threadId: fixture.thread.id, runId: fixture.run.id, userId: ownerId },
        creationKey: `sqlite-app:${randomUUID()}`,
        name: "SQLite Tracker",
        computerId: agentHome.computerId,
      });
      await store.commit({
        scope: {
          threadId: fixture.thread.id,
          runId: fixture.run.id,
          userId: ownerId,
          environmentId: fixture.environmentId,
        },
        appId: reservation.appId,
        name: "SQLite Tracker",
        publishKey: `sqlite:${randomUUID()}`,
        server: {
          folder: { computerId: agentHome.computerId, path: `${agentHome.path}/sqlite-app` },
          command: "python3 server.py",
          persistentData: true,
        },
        serverGeneration: reservation.generation,
      });
      const before = await service.read(ownerId, reservation.appId);
      expect(before.server?.persistentData).toBe(true);

      // 3a. Accidental first publish: switching back to "Only you" (revokeAccess) while still
      //     deploying before live automatically cancels and cleans up the draft cloud record!
      hosted.settleWith({ kind: "pending" });
      await service.deployHosted(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId: reservation.appId,
      });
      await service.grantAccess(person, {
        type: "plugins.share.grant",
        idempotencyKey: randomUUID(),
        pluginId: reservation.appId,
        kind: "link",
      });
      await service.revokeAccess(person, {
        type: "plugins.share.revoke",
        idempotencyKey: randomUUID(),
        pluginId: reservation.appId,
      });
      const afterAccidentalRevoke = await service.read(ownerId, reservation.appId);
      expect(afterAccidentalRevoke.hosted).toBeUndefined();
      expect(hosted.deployed.has(reservation.appId)).toBe(false);

      // 3b. Explicit `cancelHosted` with `removeIfNeverLive: true` cleans up draft cleanly.
      await service.deployHosted(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId: reservation.appId,
      });
      const afterCancel = await service.cancelHosted(person, {
        type: "plugins.hosted.cancel",
        idempotencyKey: randomUUID(),
        pluginId: reservation.appId,
        removeIfNeverLive: true,
      });
      expect(afterCancel.hosted).toBeUndefined();
      expect(hosted.deployed.has(reservation.appId)).toBe(false);

      // 3c. Normal deploy propagates `persistentData: true` automatically, and explicit
      //     `persistentData: false` overrides it.
      hosted.settleWith({ kind: "live" });
      await service.deployHosted(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId: reservation.appId,
      });
      await vi.waitFor(
        async () => {
          const cur = await service.read(ownerId, reservation.appId);
          expect(cur.hosted?.operation).toBeNull();
          expect(cur.hosted?.live?.sourceVersion).toBe(1);
        },
        { timeout: 15_000, interval: 50 },
      );
      expect((await service.read(ownerId, reservation.appId)).hosted?.persistentData).toBe(true);

      await service.deployHosted(person, {
        type: "plugins.hosted.deploy",
        idempotencyKey: randomUUID(),
        pluginId: reservation.appId,
        persistentData: false,
      });
      await vi.waitFor(
        async () => {
          const cur = await service.read(ownerId, reservation.appId);
          expect(cur.hosted?.operation).toBeNull();
          expect(cur.hosted?.persistentData).toBe(false);
        },
        { timeout: 15_000, interval: 50 },
      );

      await service.closeHostedOperations();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  it("follows a publish after an unconfirmed cancel and emits metadata only when it changes", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const db = database as unknown as Kysely<DatabaseSchema>;
    const fixture = await storeFixture.startRunFixture("hosted-apps-poll-dedup");
    const ownerId: UserId = fixture.userId;
    const agentHome: ComputerFolder = fixture.agentHome;
    const store = new AppStore(db);
    const files = serverFolderFiles({
      "poll-app/server.py": "print('ok')\n",
    });

    const appKey = HostedAppKeySchema.parse(
      `appkey${randomUUID().replaceAll("-", "").slice(0, 18)}`,
    );
    const hostedAppId = HostedAppIdSchema.parse(`had_${randomUUID()}`);
    const baseUpdatedAt = new Date("2026-12-04T15:41:22.000Z").toISOString();
    const buildingStartedAt = new Date("2026-12-04T15:41:28.000Z").toISOString();
    const startingUpdatedAt = new Date("2026-12-04T15:41:35.000Z").toISOString();
    const liveAt = new Date("2026-12-04T15:41:40.000Z").toISOString();

    let registeredSummary!: HostedAppSummary;
    let pollCount = 0;
    let cancelCount = 0;
    let operationId: string | undefined;
    const building = () => ({
      stage: "building" as const,
      sourceVersion: 1,
      startedAt: buildingStartedAt,
      ...(operationId ? { operationId } : {}),
    });

    const hostedApps: HostedAppsClientPort = {
      async contactLost() {
        return false;
      },
      async isAvailable() {
        return true;
      },
      async capabilities() {
        return {
          enabled: true,
          hostedAppsDomain: "apps.opensteer.test",
          maxAppsPerAccount: 20,
          maxArchiveBytes: 50 * 1_024 * 1_024,
        };
      },
      async register(id, name, kind) {
        registeredSummary = {
          hostedAppId,
          appId: id,
          name,
          kind,
          status: "draft",
          appKey,
          url: `https://${appKey}.apps.opensteer.test`,
          live: null,
          operation: null,
          failure: null,
          persistentData: false,
          envKeys: [],
          unsharedAt: null,
          cleanupAt: null,
          archivedAt: null,
          updatedAt: baseUpdatedAt,
          access: [],
        };
        return registeredSummary;
      },
      async deploy(metadata) {
        operationId = metadata.operationId;
        return {
          ...registeredSummary,
          status: "draft",
          operation: building(),
          updatedAt: buildingStartedAt,
        };
      },
      async cancel() {
        cancelCount += 1;
        throw new Error("Publish cancellation request timed out");
      },
      async get() {
        pollCount += 1;
        if (pollCount <= 2) {
          return {
            ...registeredSummary,
            status: "draft",
            operation: building(),
            updatedAt: buildingStartedAt,
          };
        }
        if (pollCount <= 4) {
          return {
            ...registeredSummary,
            status: "draft",
            operation: { ...building(), stage: "starting" },
            updatedAt: startingUpdatedAt,
          };
        }
        return {
          ...registeredSummary,
          status: "live",
          live: { sourceVersion: 1, deployedAt: liveAt },
          operation: null,
          updatedAt: liveAt,
        };
      },
      // The attempt is live once the record says so; reading it never advances the record.
      async operation(_appId, id) {
        if (id !== operationId) return null;
        const live = pollCount >= 5;
        return {
          operationId: id,
          state: live ? "succeeded" : "building",
          terminal: live,
          live,
          kind: "server",
          sourceVersion: 1,
          sourceSha256: null,
          cancelling: false,
          failure: null,
          createdAt: buildingStartedAt,
          finishedAt: live ? liveAt : null,
        };
      },
      async remove() {},
      async logs() {
        return { hostedAppId, appId: registeredSummary.appId, logs: "", truncated: false };
      },
      async grantAccess(_id, input) {
        return {
          accessId: input.accessId,
          link: hostedAppShareLink(
            registeredSummary.url,
            input.accessId,
            "mockmac1234567890abcdef",
          ),
          createdAt: liveAt,
          lastUsedAt: null,
          expiresAt: input.expiresAt,
        };
      },
      async revokeAccess() {
        return { revoked: 1, hostedApp: null };
      },
    };

    const changes: Array<{
      readonly ownerId: UserId;
      readonly appIds: readonly string[];
      readonly effect: unknown;
    }> = [];
    const service = new AppService({
      dataDirectory: tmpdir(),
      apps: store,
      files,
      agentHome: async () => agentHome,
      tokens: { reauthorize: async (scope) => scope },
      tunnels: new AppTunnelHub(offline),
      tabs: { removeTabs: async () => [] },
      changed: (owner, appIds, effect) => {
        changes.push({ ownerId: owner, appIds, effect });
      },
      hostedApps,
    });

    const reservation = await store.reserve({
      scope: { threadId: fixture.thread.id, runId: fixture.run.id, userId: ownerId },
      creationKey: `hosted-poll:${randomUUID()}`,
      name: "Poll App",
      computerId: agentHome.computerId,
    });
    await store.commit({
      scope: {
        threadId: fixture.thread.id,
        runId: fixture.run.id,
        userId: ownerId,
        environmentId: fixture.environmentId,
      },
      appId: reservation.appId,
      name: "Poll App",
      publishKey: `pub:${randomUUID()}`,
      server: {
        folder: { computerId: agentHome.computerId, path: `${agentHome.path}/poll-app` },
        command: "python3 server.py",
      },
      serverGeneration: reservation.generation,
    });
    const appId = reservation.appId;

    await service.deployHosted(
      { kind: "person", ownerId },
      { type: "plugins.hosted.deploy", idempotencyKey: randomUUID(), pluginId: appId },
    );
    await vi.waitFor(async () => {
      expect((await store.get(ownerId, appId)).hosted?.operation?.stage).toBe("building");
    });
    await expect(
      service.cancelHosted(
        { kind: "person", ownerId },
        { type: "plugins.hosted.cancel", idempotencyKey: randomUUID(), pluginId: appId },
      ),
    ).rejects.toThrow("Opensteer could not confirm the publish was cancelled in the cloud.");

    await vi.waitFor(
      async () => {
        const current = await service.read(ownerId, appId);
        expect(current.hosted?.operation).toBeNull();
        expect(current.hosted?.live?.sourceVersion).toBe(1);
        // The attempt ends only on the service's own answer about it.
        expect(
          await store.database
            .selectFrom("pluginServerAttempts")
            .select("outcome")
            .where("id", "=", operationId!)
            .executeTakeFirstOrThrow(),
        ).toEqual({ outcome: "live" });
      },
      { timeout: 15_000, interval: 100 },
    );
    await service.closeHostedOperations();

    // Five reads follow the publish to live; the sixth is the record written as it ends.
    expect(pollCount).toBe(6);
    expect(cancelCount).toBe(1);
    // Recorded, building, cancelling (shown as the cancel is asked), the cloud's record without
    // it (the cancel never took), starting, live, and the attempt's end: never an unchanged poll.
    expect(changes).toHaveLength(7);
    for (const change of changes) {
      expect(change).toEqual({
        ownerId,
        appIds: [appId],
        effect: { view: false, tab: false },
      });
    }

    const stored = (await store.get(ownerId, appId)).hosted!;
    expect(await store.updateHostedDeployment(ownerId, appId, stored)).toBe("unchanged");
    expect(
      await store.updateHostedDeployment(ownerId, appId, {
        ...stored,
        updatedAt: new Date(stored.updatedAt.getTime() + 1_000),
      }),
    ).toBe("updated");

    changes.length = 0;
    const person = { kind: "person", ownerId } as const;
    await service.grantAccess(person, {
      type: "plugins.share.grant",
      idempotencyKey: randomUUID(),
      pluginId: appId,
      kind: "link",
    });
    await service.revokeAccess(person, {
      type: "plugins.share.revoke",
      idempotencyKey: randomUUID(),
      pluginId: appId,
    });
    await service.removeHosted(person, {
      type: "plugins.hosted.remove",
      idempotencyKey: randomUUID(),
      pluginId: appId,
    });
    expect(changes).toEqual([
      { ownerId, appIds: [appId], effect: { view: false, tab: false } },
      { ownerId, appIds: [appId], effect: { view: false, tab: false } },
      { ownerId, appIds: [appId], effect: { view: false, tab: false } },
    ]);
    expect(await store.updateHostedDeployment(ownerId, appId, stored)).toBe("missing");
  });
});
