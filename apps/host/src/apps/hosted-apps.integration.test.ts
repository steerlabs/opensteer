import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { OpensteerError, type ComputerFolder, type UserId } from "@opensteer/core";
import {
  HostedAppIdSchema,
  HostedAppKeySchema,
  hostedAppShareLink,
  type DeployHostedAppMetadata,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import { AppStore, admitAppVisitor, type DatabaseSchema } from "@opensteer/database";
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
  | { readonly kind: "fail"; readonly stage: "building" | "starting" | "checking" };

/**
 * A cloud like the account service: registering gives an app its record with nothing live; a
 * deploy answers at once with the deploy in progress, and settles (`outcome`) on the next read.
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
  const calls = { register: 0, deploy: 0 };
  let outcome: CloudOutcome = { kind: "live" };
  let failUpload: Error | null = null;

  const client: HostedAppsClientPort = {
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
    async register(appId, name) {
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
        appKey,
        url: `https://${appKey}.apps.opensteer.test`,
        live: null,
        operation: null,
        failure: null,
        persistentData: false,
        envKeys: [],
        updatedAt: new Date().toISOString(),
        access: [],
      };
      deployed.set(appId, { summary, files: [], metadata: null, env: {}, revokedAccessIds: [] });
      return summary;
    },
    async deploy(metadata, archive) {
      calls.deploy += 1;
      if (failUpload) throw failUpload;
      const entry = deployed.get(metadata.appId);
      if (!entry) throw new OpensteerError({ code: "not_found", message: "Not registered" });
      entry.files = extractAppArchive(archive).map((file) => file.path);
      entry.metadata = metadata;
      entry.summary = {
        ...entry.summary,
        operation: {
          stage: "building",
          sourceVersion: metadata.sourceVersion,
          startedAt: new Date().toISOString(),
        },
        failure: null,
      };
      return entry.summary;
    },
    async get(appId) {
      const entry = deployed.get(appId);
      if (!entry) throw new OpensteerError({ code: "not_found", message: "Not found" });
      const operation = entry.summary.operation;
      if (operation && entry.metadata) {
        const now = new Date().toISOString();
        if (outcome.kind === "live") {
          const env = { ...entry.env };
          for (const [key, value] of Object.entries(entry.metadata.env ?? {})) {
            if (value === null) delete env[key];
            else env[key] = value;
          }
          entry.env = env;
          entry.summary = {
            ...entry.summary,
            live: { sourceVersion: operation.sourceVersion, deployedAt: now },
            operation: null,
            persistentData: entry.metadata.persistentData ?? entry.summary.persistentData,
            envKeys: Object.keys(env).sort(),
            updatedAt: now,
          };
        } else {
          entry.summary = {
            ...entry.summary,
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
    async remove(appId) {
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
      entry.summary = { ...entry.summary, access: [...entry.summary.access, access] };
      return access;
    },
    async revokeAccess(appId, accessId) {
      const entry = deployed.get(appId);
      if (!entry) return 0;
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
      return before - entry.summary.access.length;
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
  };
}

describeStore("Hosted server apps on Home (AppService + AppStore + HostedAppsClient)", (it) => {
  it("keeps unhosted server apps private, deploys in the background, shares via a cloud link at once, keeps the live version through failures, and tears down cleanly", async ({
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

    // Reserve & commit a server app record directly via AppStore (same shape as app_publish).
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

    // 1. Before hosting, sharing a server app is refused with reason "app-share-server",
    //    and the person's read reports hostedAvailable: true.
    const beforeHost = await service.read(ownerId, appId);
    expect(beforeHost.hosted).toBeUndefined();
    expect(beforeHost.access.available).toBe(false);
    expect(beforeHost.access.hostedAvailable).toBe(true);

    await expect(
      service.grantAccess(
        { kind: "person", ownerId },
        {
          type: "app.access.grant",
          idempotencyKey: randomUUID(),
          appId,
          kind: "link",
        },
      ),
    ).rejects.toMatchObject({ reason: "app-share-server" });

    const person = { kind: "person", ownerId } as const;
    const deploy = (
      input: { persistentData?: boolean; env?: Record<string, string | null> } = {},
    ) =>
      service.deployHosted(person, {
        type: "app.host.deploy",
        idempotencyKey: randomUUID(),
        appId,
        ...input,
      });
    const settled = async () => {
      await vi.waitFor(
        async () => expect((await service.read(ownerId, appId)).hosted?.operation).toBeNull(),
        { timeout: 15_000, interval: 50 },
      );
      return service.read(ownerId, appId);
    };

    // 2. Deploying answers at once, before packaging: the app has its cloud record and the
    //    deploy's stage, and nothing is live yet.
    const accepted = await deploy({
      persistentData: true,
      env: { OPENSTEER_WEBHOOK_URL: "https://hook.example.test/hooks/v1/abc" },
    });
    expect(accepted.hosted).toMatchObject({
      live: null,
      operation: { stage: "packaging", sourceVersion: 1 },
      failure: null,
    });

    // Asking again while it runs answers the same deploy instead of starting another.
    const again = await deploy();
    expect(again.hosted?.operation).not.toBeNull();
    expect(hosted.calls.register).toBe(1);

    // 3. A link can be made at once, before anything is live; it never leaks into results or
    //    agent list items, and NEVER admits local Home visitors.
    const grantResult = await service.grantAccess(person, {
      type: "app.access.grant",
      idempotencyKey: randomUUID(),
      appId,
      kind: "link",
    });
    expect(grantResult.shared).toBe(true);
    expect("link" in grantResult).toBe(false);
    expect(
      await admitAppVisitor(db, { appId, accessId: grantResult.accessId, use: true }),
    ).toBeNull();

    // 4. The Host follows the cloud's deploy into the app's record until it is live; the
    //    snapshot left out .env, .venv and node_modules.
    const live = await settled();
    expect(live.hosted).toMatchObject({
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

    // 6. An upload that fails before the cloud has it fails at uploading; live is untouched.
    hosted.settleWith({ kind: "live" });
    hosted.failUploadWith(new Error("socket hang up"));
    await deploy();
    const uploadFailed = await settled();
    expect(uploadFailed.hosted).toMatchObject({
      live: { sourceVersion: 1 },
      failure: { stage: "uploading", message: "socket hang up" },
    });
    hosted.failUploadWith(null);

    // 7. Environment changes are a patch: removing a key leaves the others as they are.
    await deploy({ env: { OPENSTEER_WEBHOOK_URL: null, API_TOKEN: "t0ken" } });
    expect((await settled()).hosted).toMatchObject({ envKeys: ["API_TOKEN"], failure: null });

    // 8. Logs, revoke, and remove work cleanly end-to-end; removal waits for a deploy to end.
    const logs = await service.hostedLogs(ownerId, appId);
    expect(logs.logs).toContain("python3 server.py");

    const revoked = await service.revokeAccess(person, {
      type: "app.access.revoke",
      idempotencyKey: randomUUID(),
      appId,
    });
    expect(revoked.revoked).toBe(1);
    expect(deployed.get(appId)?.revokedAccessIds).toContain(grantResult.accessId);

    await deploy();
    await expect(
      service.removeHosted(person, {
        type: "app.host.remove",
        idempotencyKey: randomUUID(),
        appId,
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    await settled();
    const removed = await service.removeHosted(person, {
      type: "app.host.remove",
      idempotencyKey: randomUUID(),
      appId,
    });
    expect(removed.hosted).toBeUndefined();
    expect(deployed.has(appId)).toBe(false);

    // 9. A Host that stopped mid-upload ends that deploy as interrupted when it starts again.
    await deploy();
    await service.closeHostedOperations();
    await store.updateHostedDeployment(ownerId, appId, {
      ...(await store.get(ownerId, appId)).hosted!,
      operation: { stage: "uploading", sourceVersion: 1, startedAt: new Date() },
    });
    deployed.get(appId)!.summary = { ...deployed.get(appId)!.summary, operation: null };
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
    await restarted.closeHostedOperations();
  });

  it("emits metadata-only changes on hosted transitions and suppresses unchanged poll broadcasts", async ({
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

    const hostedApps: HostedAppsClientPort = {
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
      async register(id, name) {
        registeredSummary = {
          hostedAppId,
          appId: id,
          name,
          appKey,
          url: `https://${appKey}.apps.opensteer.test`,
          live: null,
          operation: null,
          failure: null,
          persistentData: false,
          envKeys: [],
          updatedAt: baseUpdatedAt,
          access: [],
        };
        return registeredSummary;
      },
      async deploy() {
        return {
          ...registeredSummary,
          operation: { stage: "building", sourceVersion: 1, startedAt: buildingStartedAt },
          updatedAt: buildingStartedAt,
        };
      },
      async get() {
        pollCount += 1;
        // First 2 polls return the exact same "building" summary; 3rd moves to "starting";
        // 4th repeats "starting"; 5th settles to live.
        if (pollCount <= 2) {
          return {
            ...registeredSummary,
            operation: { stage: "building", sourceVersion: 1, startedAt: buildingStartedAt },
            updatedAt: buildingStartedAt,
          };
        }
        if (pollCount <= 4) {
          return {
            ...registeredSummary,
            operation: { stage: "starting", sourceVersion: 1, startedAt: buildingStartedAt },
            updatedAt: startingUpdatedAt,
          };
        }
        return {
          ...registeredSummary,
          live: { sourceVersion: 1, deployedAt: liveAt },
          operation: null,
          updatedAt: liveAt,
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
        return 1;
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
      { type: "app.host.deploy", idempotencyKey: randomUUID(), appId },
    );

    await vi.waitFor(
      async () => {
        const current = await service.read(ownerId, appId);
        expect(current.hosted?.operation).toBeNull();
        expect(current.hosted?.live?.sourceVersion).toBe(1);
      },
      { timeout: 15_000, interval: 100 },
    );
    await service.closeHostedOperations();

    // All 5 polls ran, including 3 unchanged polls (2× building, 1× starting).
    expect(pollCount).toBe(5);
    // Exactly 5 real state transitions: packaging -> uploading -> building -> starting -> live.
    expect(changes).toHaveLength(5);
    for (const change of changes) {
      expect(change).toEqual({
        ownerId,
        appIds: [appId],
        effect: { view: false, tab: false, surfaces: false },
      });
    }

    // Direct AppStore.updateHostedDeployment contract: unchanged -> updated -> missing.
    const stored = (await store.get(ownerId, appId)).hosted!;
    expect(await store.updateHostedDeployment(ownerId, appId, stored)).toBe("unchanged");
    expect(
      await store.updateHostedDeployment(ownerId, appId, {
        ...stored,
        updatedAt: new Date(stored.updatedAt.getTime() + 1_000),
      }),
    ).toBe("updated");

    // Share grant, revoke, and hosted removal all emit metadata-only changes (no view reload).
    changes.length = 0;
    const person = { kind: "person", ownerId } as const;
    await service.grantAccess(person, {
      type: "app.access.grant",
      idempotencyKey: randomUUID(),
      appId,
      kind: "link",
    });
    await service.revokeAccess(person, {
      type: "app.access.revoke",
      idempotencyKey: randomUUID(),
      appId,
    });
    await service.removeHosted(person, {
      type: "app.host.remove",
      idempotencyKey: randomUUID(),
      appId,
    });
    expect(changes).toEqual([
      { ownerId, appIds: [appId], effect: { view: false, tab: false, surfaces: false } },
      { ownerId, appIds: [appId], effect: { view: false, tab: false, surfaces: false } },
      { ownerId, appIds: [appId], effect: { view: false, tab: false, surfaces: false } },
    ]);
    expect(await store.updateHostedDeployment(ownerId, appId, stored)).toBe("missing");
  });
});
