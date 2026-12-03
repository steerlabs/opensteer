import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { ComputerFolder, UserId } from "@opensteer/core";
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

function fakeHostedAppsClient() {
  const deployed = new Map<
    string,
    {
      summary: HostedAppSummary;
      files: readonly string[];
      metadata: DeployHostedAppMetadata;
      revokedAccessIds: string[];
    }
  >();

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
    async deploy(metadata, archive) {
      const entries = extractAppArchive(archive);
      const existing = deployed.get(metadata.appId);
      const now = new Date().toISOString();
      const appKey =
        existing?.summary.appKey ??
        HostedAppKeySchema.parse(`appkey${randomUUID().replaceAll("-", "").slice(0, 18)}`);
      const summary: HostedAppSummary = {
        hostedAppId:
          existing?.summary.hostedAppId ?? HostedAppIdSchema.parse(`had_${randomUUID()}`),
        appId: metadata.appId,
        name: metadata.name,
        appKey,
        state: "running",
        url: `https://${appKey}.apps.opensteer.test`,
        sourceVersion: metadata.sourceVersion,
        sourceSha256: metadata.sourceSha256,
        persistentData: metadata.persistentData ?? existing?.summary.persistentData ?? false,
        envKeys: metadata.env
          ? Object.keys(metadata.env).sort()
          : (existing?.summary.envKeys ?? []),
        lastError: null,
        deployedAt: now,
        updatedAt: now,
        access: existing?.summary.access ?? [],
      };
      deployed.set(metadata.appId, {
        summary,
        files: entries.map((entry) => entry.path),
        metadata,
        revokedAccessIds: existing?.revokedAccessIds ?? [],
      });
      return summary;
    },
    async get(appId) {
      const entry = deployed.get(appId);
      if (!entry) throw new Error("Not found");
      return entry.summary;
    },
    async stop(appId) {
      const entry = deployed.get(appId);
      if (!entry) throw new Error("Not found");
      entry.summary = { ...entry.summary, state: "stopped", updatedAt: new Date().toISOString() };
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
        state: entry.summary.state,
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

  return { client, deployed };
}

describeStore("Hosted server apps on Home (AppService + AppStore + HostedAppsClient)", (it) => {
  it("keeps unhosted server apps private, deploys snapshot excluding .env, shares via cloud link without admitting local Home visitors, and tears down cleanly", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const db = database as unknown as Kysely<DatabaseSchema>;
    const fixture = await storeFixture.startRunFixture("hosted-apps");
    const ownerId: UserId = fixture.userId;
    const agentHome: ComputerFolder = fixture.agentHome;

    const store = new AppStore(db);
    const { client: hostedApps, deployed } = fakeHostedAppsClient();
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

    // 2. Deploy to cloud: packages files excluding .env/.venv/node_modules and persists hosted view.
    const deployedApp = await service.deployHosted(
      { kind: "person", ownerId },
      {
        type: "app.host.deploy",
        idempotencyKey: randomUUID(),
        appId,
        persistentData: true,
        env: { OPENSTEER_WEBHOOK_URL: "https://hook.example.test/hooks/v1/abc" },
      },
    );
    expect(deployedApp.hosted).toMatchObject({
      state: "running",
      sourceVersion: 1,
      persistentData: true,
      envKeys: ["OPENSTEER_WEBHOOK_URL"],
    });
    expect(deployed.get(appId)?.files).toEqual(["data/seed.json", "index.html", "server.py"]);

    // 3. Granting a share link now succeeds, never leaks link in result or agent list item,
    //    appears in person's read, and NEVER admits local Home visitors!
    const grantResult = await service.grantAccess(
      { kind: "person", ownerId },
      {
        type: "app.access.grant",
        idempotencyKey: randomUUID(),
        appId,
        kind: "link",
      },
    );
    expect(grantResult.shared).toBe(true);
    expect("link" in grantResult).toBe(false);

    const personRead = await service.read(ownerId, appId);
    expect(personRead.shared).toBe(true);
    expect(personRead.access.entries).toHaveLength(1);
    expect(personRead.access.entries[0]?.link).toMatch(
      /^https:\/\/appkey[a-z0-9]+\.apps\.opensteer\.test\/\?opensteer-share=/u,
    );
    expect("access" in appListItem(personRead)).toBe(false);

    // Local Home visitor admission MUST return null for hosted server app links!
    expect(
      await admitAppVisitor(db, { appId, accessId: grantResult.accessId, use: true }),
    ).toBeNull();

    // 4. Logs, stop, revoke, and remove work cleanly end-to-end.
    const logs = await service.hostedLogs(ownerId, appId);
    expect(logs.logs).toContain("python3 server.py");

    const stopped = await service.stopHosted(
      { kind: "person", ownerId },
      { type: "app.host.stop", idempotencyKey: randomUUID(), appId },
    );
    expect(stopped.hosted?.state).toBe("stopped");

    const revoked = await service.revokeAccess(
      { kind: "person", ownerId },
      { type: "app.access.revoke", idempotencyKey: randomUUID(), appId },
    );
    expect(revoked.revoked).toBe(1);
    expect(deployed.get(appId)?.revokedAccessIds).toContain(grantResult.accessId);

    const removed = await service.removeHosted(
      { kind: "person", ownerId },
      { type: "app.host.remove", idempotencyKey: randomUUID(), appId },
    );
    expect(removed.hosted).toBeUndefined();
    expect(deployed.has(appId)).toBe(false);
  });
});
