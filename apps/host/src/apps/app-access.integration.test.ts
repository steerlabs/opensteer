import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { parseHostConfig } from "@opensteer/config";
import {
  createId,
  type AgentGrant,
  type ThreadAccessMode,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import type { InstalledPluginView } from "@opensteer/protocol";
import {
  DeployHostedAppMetadataSchema,
  HostedAppIdSchema,
  HostedAppKeySchema,
  hostedAppShareLink,
  hostPublishTokenPath,
  type HostedAppOperationStatus,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import { AgentConnectionStore, type DatabaseSchema } from "@opensteer/database";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { sql, type Kysely } from "kysely";
import { expect, it, vi } from "vitest";
import {
  connectionCredentialPrefix,
  credentialHash,
} from "../mcp/connections/connection-authenticator.js";
import { mcpResourcePath } from "../mcp/connections/connection-oauth.js";
import {
  RunnerBootIdSchema,
  RunnerDescriptorSchema,
  runEventsCapability,
} from "@opensteer/protocol";
import {
  closed,
  connectCallerMachine,
  connectPrimary,
  dispatchCallerRun,
  startPrivateMachineHost,
  waitForValue,
} from "../runtime/private-machine-host.test-support.js";
import { createHostRuntime, type PersonalHostRuntime } from "../runtime/runtime.js";
import { hostInternalRoutePaths } from "../server/internal-routes.js";
import { testRpcData } from "../server/test-host-api-request.js";

const home = "https://home.example.test";
const suffix = "home.apps.example.net";
const accountIssuer = "https://account.opensteer.test";
const publishOrigin = "https://publish.opensteerapp.test";
const setupCode = randomBytes(32).toString("base64url");
const mainToken = randomBytes(32).toString("base64url");
const password = "correct horse battery staple";
const page = "<!doctype html><title>Trip budget</title><h1>Trip budget for everyone</h1>";
const signInRequired = "Sign in to your Opensteer account to share apps.";

/** What the reverse proxy on a networked Home's own loopback interface forwards. */
const throughProxy = {
  host: "home.example.test",
  "x-forwarded-proto": "https",
  "x-forwarded-for": "203.0.113.20",
  ...apiVersionHeaders(),
};

function createFakeCloudPublishingFetch(): typeof fetch {
  const apps = new Map<string, HostedAppSummary>();
  /** Each attempt by the Home's operation ID, as the service records it: these go live at once. */
  const operations = new Map<string, HostedAppOperationStatus>();
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (
      url.origin === accountIssuer &&
      url.pathname === hostPublishTokenPath &&
      method === "POST"
    ) {
      return json({
        enabled: true,
        publishApiUrl: publishOrigin,
        hostedAppsDomain: "opensteerapp.test",
        token: "test.ed25519.publish-token-signature",
        expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        maxAppsPerAccount: 20,
        maxArchiveBytes: 50 * 1_024 * 1_024,
      });
    }

    if (url.origin === "https://r2.example.test" && method === "PUT") return new Response(null);

    if (url.origin !== publishOrigin) {
      return json({ error: { code: "not_found", message: "Unknown upstream" } }, 404);
    }

    if (url.pathname === "/v1/capabilities" && method === "GET") {
      return json({
        enabled: true,
        hostedAppsDomain: "opensteerapp.test",
        maxAppsPerAccount: 20,
        maxArchiveBytes: 50 * 1_024 * 1_024,
      });
    }

    const appMatch = /^\/v1\/apps\/([^/]+)(?:\/(.+))?$/u.exec(url.pathname);
    if (!appMatch) return json({ error: { code: "not_found", message: "Not found" } }, 404);
    const appId = decodeURIComponent(appMatch[1]!);
    const sub = appMatch[2] ?? "";

    if (!sub && method === "GET") {
      const existing = apps.get(appId);
      if (!existing) return json({ error: { code: "not_found", message: "Missing app" } }, 404);
      return json({ hostedApp: existing });
    }

    if (!sub && method === "PUT") {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        name: string;
        kind?: "static" | "server";
      };
      const existing = apps.get(appId);
      if (existing) return json({ hostedApp: existing });
      const appKey = HostedAppKeySchema.parse(
        `appkey${randomUUID().replaceAll("-", "").slice(0, 18)}`,
      );
      const summary: HostedAppSummary = {
        hostedAppId: HostedAppIdSchema.parse(`had_${randomUUID()}`),
        appId: appId as never,
        name: body.name,
        kind: body.kind ?? "static",
        status: "draft",
        appKey,
        url: `https://${appKey}.opensteerapp.test`,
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
      apps.set(appId, summary);
      return json({ hostedApp: summary });
    }

    if (sub === "upload" && method === "POST") {
      return json({ uploadId: randomUUID(), url: "https://r2.example.test/archive" });
    }

    if (sub === "deploy" && method === "POST") {
      const existing = apps.get(appId);
      if (!existing) return json({ error: { code: "not_found", message: "Missing app" } }, 404);
      const metadata = DeployHostedAppMetadataSchema.parse(JSON.parse(String(init?.body)).metadata);
      const now = new Date().toISOString();
      const updated: HostedAppSummary = {
        ...existing,
        kind: metadata.kind,
        status: "live",
        live: {
          sourceVersion: metadata.sourceVersion,
          deployedAt: now,
          ...(metadata.operationId ? { operationId: metadata.operationId } : {}),
          sourceSha256: metadata.sourceSha256,
        },
        operation: null,
        failure: null,
        updatedAt: now,
      };
      apps.set(appId, updated);
      if (metadata.operationId)
        operations.set(`${appId}/${metadata.operationId}`, {
          operationId: metadata.operationId,
          state: "succeeded",
          terminal: true,
          live: true,
          kind: metadata.kind,
          sourceVersion: metadata.sourceVersion,
          sourceSha256: metadata.sourceSha256,
          cancelling: false,
          failure: null,
          createdAt: now,
          finishedAt: now,
        });
      return json({ hostedApp: updated });
    }

    const operationMatch = /^operations\/([^/]+)$/u.exec(sub);
    if (operationMatch && method === "GET") {
      const operation = operations.get(`${appId}/${decodeURIComponent(operationMatch[1]!)}`);
      if (!operation)
        return json({ error: { code: "not_found", message: "Unknown operation" } }, 404);
      return json({ operation });
    }

    if (sub === "access" && method === "POST") {
      const existing = apps.get(appId);
      if (!existing) return json({ error: { code: "not_found", message: "Missing app" } }, 404);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        accessId: string;
        expiresAt?: string;
      };
      const access = {
        accessId: body.accessId,
        link: hostedAppShareLink(existing.url, body.accessId, "cloudmac1234567890abcdef"),
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
        expiresAt: body.expiresAt ?? null,
      };
      apps.set(appId, { ...existing, access: [...existing.access, access] });
      return json({ access });
    }

    if (sub === "access/revoke" && method === "POST") {
      const existing = apps.get(appId);
      if (!existing) return json({ revoked: 0, hostedApp: null });
      const body = JSON.parse(String(init?.body ?? "{}")) as { accessId?: string };
      const before = existing.access.length;
      const remaining = body.accessId
        ? existing.access.filter((entry) => entry.accessId !== body.accessId)
        : [];
      const updated: HostedAppSummary = { ...existing, access: remaining };
      apps.set(appId, updated);
      return json({ revoked: before - remaining.length, hostedApp: updated });
    }

    if (!sub && method === "DELETE") {
      apps.delete(appId);
      return json({ appId, deleted: true });
    }

    return json({ error: { code: "not_found", message: "Unhandled route" } }, 404);
  };
}

/**
 * Unified cloud sharing on a Personal Home, end to end:
 * - Static apps publish through `app.host.deploy` to the standalone cloud publishing service and
 *   mint `*.opensteerapp.test` share links through `app.access.grant` (never leaked into tables).
 * - The Home's own gateway stays 100% private ("Only you") and refuses unauthenticated visitors.
 * - A connected agent with `everything` goes through a person-approved Request; a grant without
 *   apps reads as `not_found`.
 */
it("publishes and shares a static app through Opensteer cloud while keeping the Home strictly private", async () => {
  const database = await cloneTestDatabase("host");
  const directory = await mkdtemp(join(tmpdir(), "opensteer-app-access-"));
  const port = await freePort();
  const environmentId = createId("environment");
  const config = parseHostConfig({
    OPENSTEER_MODE: "development",
    OPENSTEER_DEPLOYMENT_KIND: "personal",
    OPENSTEER_DATABASE_URL: database.url,
    OPENSTEER_AUTH_SECRET: "app-access-auth-secret".padEnd(48, "s"),
    OPENSTEER_HOST_DATA_DIR: join(directory, "host"),
    OPENSTEER_PORT: String(port),
    OPENSTEER_BIND_ADDRESS: "127.0.0.1",
    OPENSTEER_CANONICAL_ORIGIN: home,
    OPENSTEER_HOSTING_ENVIRONMENT_ID: environmentId,
    OPENSTEER_AGENT_HOME: join(directory, "agent-home"),
    OPENSTEER_NATIVE_FS_HELPER: resolve("apps/runner/native-fs-helper/opensteer-native-fs"),
    OPENSTEER_INITIAL_OWNER_ENROLLMENT_TOKEN: setupCode,
    OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN: mainToken,
    OPENSTEER_HOME_APP_HOST_SUFFIX: suffix,
  });
  const close: (() => Promise<unknown>)[] = [];
  try {
    const cloud = vi.fn(createFakeCloudPublishingFetch());
    const owned = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config, { accountControlFetch: cloud });
      if (runtime.kind !== "personal") throw new Error("Expected a Personal Home");
      let closing: Promise<void> | undefined;
      return { runtime, close: () => (closing ??= runtime.close()) };
    });
    close.unshift(owned.close);
    await owned.runtime.listen();
    const host = owned.runtime;
    const rpc = (name: string, payload: object, cookie = "") =>
      host.app.inject({
        method: "POST",
        url: `/v1/rpc/${name}`,
        headers: { ...throughProxy, origin: home, ...(cookie ? { cookie } : {}) },
        payload,
      });
    const cookies = (response: { cookies: readonly { name: string; value: string }[] }) =>
      response.cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    const admitted = await rpc("auth.setup.exchange", { token: setupCode });
    const claimed = await rpc(
      "auth.setup.claim",
      { email: "owner@example.test", kind: "password", password },
      cookies(admitted),
    );
    expect(claimed.statusCode).toBe(200);
    const session = cookies(claimed);
    const person = async <T>(command: Record<string, unknown>) => {
      const answered = await rpc(
        "commands.dispatch",
        { idempotencyKey: randomUUID(), ...command },
        session,
      );
      expect(answered.statusCode, answered.body).toBe(200);
      return answered.json<{ data: T }>().data;
    };
    const read = async () => {
      const answered = await host.app.inject({
        method: "GET",
        url: `/v1/rpc/plugins.get?input=${encodeURIComponent(JSON.stringify({ pluginId: appId }))}`,
        headers: { ...throughProxy, origin: home, cookie: session },
      });
      expect(answered.statusCode, answered.body).toBe(200);
      return answered.json<{ data: InstalledPluginView }>().data;
    };

    // Link an active Opensteer Account row so the Host can mint publish tokens.
    const now = new Date();
    await host.store.database
      .insertInto("personalRemoteAccountLink")
      .values({
        singletonKey: "opensteer-account",
        challengeId: `chl_${randomUUID()}`,
        grantId: `grt_${randomUUID()}`,
        issuer: accountIssuer,
        hostCredential: `osc_${randomBytes(32).toString("base64url")}`,
        linkGeneration: "1",
        state: "active",
        subject: `acct_${randomUUID()}`,
        linkedAt: now,
        updatedAt: now,
      })
      .execute();

    const main = await connectPrimary(
      port,
      RunnerDescriptorSchema.parse({
        bootId: RunnerBootIdSchema.parse(`rbt_${randomUUID()}`),
        capabilities: [runEventsCapability],
        modules: {
          agents: { environmentIds: [environmentId], harnessDrivers: [] },
        },
        name: "Hosting computer",
        runnerId: createId("runner"),
        runnerKind: "main",
        runtimeVersion: "integration",
      }),
      { token: mainToken },
    );
    close.unshift(async () => {
      main.socket.close();
      await closed(main.socket);
    });
    const owner = await waitForValue(
      async () =>
        (await host.store.database
          .selectFrom("personalSettings")
          .select(["ownerId", "agentHomeComputerId"])
          .executeTakeFirst()) ?? undefined,
    );
    const appId = await publishPage(
      host.store.database,
      config.dataDirectory,
      owner,
      "Trip budget",
    );
    const appHost = `${appOriginKey(appId)}.${suffix}`;

    expect(await read()).toMatchObject({
      share: { available: false, hostedAvailable: true, entries: [] },
    });

    // Publish the static app to Opensteer cloud synchronously, then mint a share link.
    await person({ type: "plugins.hosted.deploy", pluginId: appId });
    const grantCommand = {
      type: "plugins.share.grant",
      pluginId: appId,
      kind: "link",
      idempotencyKey: randomUUID(),
    };
    const granted = await person<Record<string, unknown>>(grantCommand);
    expect(granted).toEqual({
      type: "plugins.share.grant",
      pluginId: appId,
      shared: true,
      accessId: expect.any(String),
      createdAt: expect.any(String),
      expiresAt: null,
      next: "The person copies the link from this plugin's Share control in Opensteer.",
    });
    const viewed = await read();
    expect(viewed.hosted?.kind).toBe("static");
    expect(viewed.hosted?.status).toBe("live");
    expect(viewed.share?.entries).toEqual([
      expect.objectContaining({
        accessId: granted.accessId,
        link: expect.stringMatching(
          /^https:\/\/appkey[a-z0-9]+\.opensteerapp\.test\/\?opensteer-share=/u,
        ),
        grantedBy: { kind: "person" },
        lastUsedAt: null,
        expiresAt: null,
      }),
    ]);

    // The Home's own gateway stays 100% private: visitors with or without share tokens get 403.
    const link = new URL(viewed.share!.entries[0]!.link);
    const visitorOnHome = await host.app.inject({
      method: "GET",
      url: link.pathname + link.search,
      headers: { host: appHost },
    });
    expect(visitorOnHome.statusCode).toBe(403);

    // Revoking makes it private again.
    const revokeCommand = {
      type: "plugins.share.revoke",
      pluginId: appId,
      idempotencyKey: randomUUID(),
    };
    const revoked = await person<{ revoked: number }>(revokeCommand);
    expect(revoked).toMatchObject({ revoked: 1 });
    expect(await read()).toMatchObject({ share: { entries: [] } });

    // A connected agent with everything: a link would outlive its Disconnect, so the person is
    // asked, in plain words; approving does exactly that, as the person's act.
    const connections = new AgentConnectionStore(host.store.database);
    const connect = async (grant: AgentGrant) => {
      const record = await connections.create({
        userId: owner.ownerId,
        label: "Sharing agent",
        clientName: "Sharing agent",
        accessMode: "full-access",
        resource: new URL(mcpResourcePath, home).href,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        grant,
      });
      const token = `${connectionCredentialPrefix}${randomBytes(32).toString("base64url")}`;
      await connections.connect(record.id, { accessHash: credentialHash(token) });
      const client = new Client({ name: "app-access", version: "1" });
      close.unshift(() => client.close());
      await client.connect(
        new StreamableHTTPClientTransport(new URL(mcpResourcePath, home), {
          requestInit: { headers: { authorization: `Bearer ${token}` } },
          fetch: proxied(host),
        }) as unknown as Transport,
      );
      return client;
    };
    const everything = await connect({ scope: "everything" });
    const asked = await everything.callTool({
      name: "opensteer_command",
      arguments: { command: { type: "plugins.share.grant", pluginId: appId, kind: "link" } },
    });
    expect(asked.structuredContent).toMatchObject({ status: "pending" });
    const request = await waitForValue(
      async () =>
        (await host.store.database
          .selectFrom("requests")
          .select(["id", "presentation", "command"])
          .where("status", "=", "pending")
          .where("command", "is not", null)
          .executeTakeFirst()) ?? undefined,
    );
    expect(JSON.stringify(request.presentation)).toContain(
      "Share a plugin's page with anyone who has the link: “Trip budget”",
    );
    expect(JSON.stringify(request)).toContain(
      "Anyone who has the link could open this plugin's page",
    );
    expect((await read()).share?.entries).toEqual([]);
    await person({
      type: "request.command.approve",
      requestId: request.id,
      expectedRevision: (await host.store.requests.revision(request.id))!,
    });
    const approved = await read();
    expect(approved.share?.entries).toEqual([
      expect.objectContaining({ grantedBy: { kind: "person" } }),
    ]);
    cloud.mockClear();
    expect(await person(grantCommand)).toEqual(granted);
    expect(await person(revokeCommand)).toEqual(revoked);
    expect(cloud).not.toHaveBeenCalled();
    expect((await read()).share?.entries).toEqual(approved.share?.entries);
    const approvedLink = new URL(approved.share!.entries[0]!.link);
    // No record holds a link: not the approved Request, its outcome or any message of a task.
    const value = approvedLink.searchParams.get("opensteer-share")!;
    for (const table of ["requests", "messages", "commands", "command_attempts"] as const) {
      const { rows } = await sql<{ found: boolean }>`select exists (
          select 1 from ${sql.table(table)} as row where row::text like ${`%${value}%`}
            or row::text like '%opensteer-share=%') as "found"`.execute(host.store.database);
      expect(rows[0]?.found, table).toBe(false);
    }

    // A connected agent whose grant holds no apps: the app reads as nothing at all.
    const selected = await connect({ scope: "selected", tasks: true, resources: [] } as never);
    const outside = await selected.callTool({
      name: "opensteer_command",
      arguments: { command: { type: "plugins.share.revoke", pluginId: appId } },
    });
    expect(outside.isError).toBe(true);
    expect(JSON.stringify(outside)).toContain("not_found");
    expect((await read()).share?.entries).toHaveLength(1);
  } finally {
    for (const done of close) await done();
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * Your own agents reach the same two commands through the same door, under the table's faces:
 * Full access acts now, Supervised asks. Without a linked Opensteer account, sharing is refused
 * in one plain sentence, whoever asks; making an app private works either way.
 */
it("puts your own agents' sharing through the one door, and refuses it without an Opensteer account", async () => {
  const database = await cloneTestDatabase("host");
  const close: (() => Promise<unknown>)[] = [];
  try {
    const host = await startPrivateMachineHost(database.url, { logger: false });
    close.unshift(() => host.close());
    const machine = await connectCallerMachine(host, {
      name: "Local computer",
      token: host.hostingRunnerEnrollmentToken,
    });
    close.unshift(() => machine.close());
    const runFor = async (mode: ThreadAccessMode, key: string) => {
      const threadId = (
        (await testRpcData(
          host.origin,
          "commands.dispatch",
          {
            type: "thread.create",
            idempotencyKey: randomUUID(),
            environmentId: machine.environmentId,
            harnessInstanceId: machine.harnessInstanceId,
            modelSelection: { modelId: "gpt-5.6-sol", options: {}, providerId: "openai" },
            title: key,
            accessMode: mode,
          } as never,
          { headers: host.ownerHeaders },
        )) as { thread: { id: ThreadId } }
      ).thread.id;
      const run = await dispatchCallerRun(host, machine, { key, title: key, threadId });
      const client = new Client({ name: "app-access", version: "1" });
      close.unshift(() => client.close());
      await client.connect(
        new StreamableHTTPClientTransport(new URL(hostInternalRoutePaths.mcp, host.origin), {
          requestInit: { headers: { authorization: `Bearer ${run.toolsToken}` } },
        }) as unknown as Transport,
      );
      return client;
    };
    const owner = await host.store.database
      .selectFrom("personalSettings")
      .select(["ownerId", "agentHomeComputerId"])
      .executeTakeFirstOrThrow();
    const appId = await publishPage(
      host.store.database,
      host.config.dataDirectory,
      owner,
      "Local page",
    );
    const grant = { command: { type: "plugins.share.grant", pluginId: appId, kind: "link" } };

    // The person: refused, in one sentence; the person's read says sharing is not available.
    await expect(
      testRpcData(
        host.origin,
        "commands.dispatch",
        {
          type: "plugins.share.grant",
          idempotencyKey: randomUUID(),
          pluginId: appId,
          kind: "link",
        },
        { headers: host.ownerHeaders },
      ),
    ).rejects.toThrow(JSON.stringify(signInRequired).slice(1, -1));
    expect(
      await testRpcData(
        host.origin,
        "plugins.get",
        { pluginId: appId },
        { headers: host.ownerHeaders },
      ),
    ).toMatchObject({
      share: { available: false, hostedAvailable: false, entries: [] },
    });

    // Full access: admitted now, so its handler answers, with the same sentence; revoking acts.
    const full = await runFor("full-access", "share-full");
    const listed = await full.callTool({
      name: "opensteer_commands",
      arguments: { family: "plugins" },
    });
    expect((listed.structuredContent as { commands?: unknown } | undefined)?.commands).toEqual(
      expect.arrayContaining([
        // A plugin outside the agent's own lineage is asked for: the listing names both.
        expect.objectContaining({ type: "plugins.share.grant", answer: "now or ask" }),
        expect.objectContaining({ type: "plugins.share.revoke", answer: "now" }),
        expect.objectContaining({ type: "plugins.hosted.cancel", answer: "now" }),
      ]),
    );
    const refused = await full.callTool({ name: "opensteer_command", arguments: grant });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain(JSON.stringify(signInRequired).slice(1, -1));
    expect(
      (
        await full.callTool({
          name: "opensteer_command",
          arguments: { command: { type: "plugins.share.revoke", pluginId: appId } },
        })
      ).structuredContent,
    ).toMatchObject({ status: "done", result: { type: "plugins.share.revoke", revoked: 0 } });

    // Supervised: the grant waits for the person, as the table's face says.
    const supervised = await runFor("approval-required", "share-supervised");
    const marked = await supervised.callTool({
      name: "opensteer_commands",
      arguments: { family: "plugins" },
    });
    expect((marked.structuredContent as { commands?: unknown } | undefined)?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "plugins.share.grant", answer: "ask" }),
      ]),
    );
    const held = supervised.callTool({ name: "opensteer_command", arguments: grant });
    const request = await waitForValue(
      async () =>
        (await host.store.database
          .selectFrom("requests")
          .select(["id", "presentation"])
          .where("status", "=", "pending")
          .where("command", "is not", null)
          .executeTakeFirst()) ?? undefined,
    );
    expect(JSON.stringify(request.presentation)).toContain(
      "Share a plugin's page with anyone who has the link: “Local page”",
    );
    await testRpcData(
      host.origin,
      "commands.dispatch",
      {
        type: "request.respond",
        idempotencyKey: randomUUID(),
        requestId: request.id,
        expectedRevision: (await host.store.requests.revision(request.id))!,
        response: { kind: "form", answers: { decision: ["decline"] } },
      } as never,
      { headers: host.ownerHeaders },
    );
    expect((await held).isError).not.toBe(true);
    expect(await host.store.database.selectFrom("pluginAccess").select("id").execute()).toEqual([]);
  } finally {
    for (const done of close) await done();
    await database.drop();
  }
});

/** A page app as a publication leaves it: its version committed, its bytes in the Home's store. */
async function publishPage(
  database: Kysely<DatabaseSchema>,
  dataDirectory: string,
  owner: { readonly ownerId: UserId; readonly agentHomeComputerId: string },
  name: string,
): Promise<string> {
  const bytes = Buffer.from(page);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const directory = join(dataDirectory, "apps");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, sha256), bytes, { mode: 0o600 });
  const appId = `app_${randomUUID()}`;
  const now = new Date();
  await database.transaction().execute(async (tx) => {
    await tx
      .insertInto("pluginRegistryPlugins")
      .values({
        id: appId as never,
        ownerId: owner.ownerId,
        source: { kind: "app", computerId: owner.agentHomeComputerId },
        namespace: null,
        description: null,
        originConnectionId: null,
        activeVersion: 1,
        activeVersionBase: null,
        threadId: null,
        runId: null,
        name,
        creationKey: null,
        latestVersion: 1,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    await tx
      .insertInto("pluginRegistryVersions")
      .values({
        pluginId: appId,
        version: 1,
        sandbox: null,
        pages: { sha256, sizeBytes: bytes.byteLength },
        pageSource: "pages",
        packageDigest: null,
        packageFormat: null,
        packageManifest: null,
        publishCallerKey: null,
        server: null,
        createdByRun: null,
        publishKey: `publish-${randomUUID()}`,
        createdAt: now,
      })
      .execute();
  });
  return appId;
}

/** An MCP client's requests, as the Home's reverse proxy forwards them to its loopback listener. */
function proxied(host: PersonalHostRuntime): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    if (method === "GET") return new Response(null, { status: 405 });
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => (headers[name] = value));
    const answered = await host.app.inject({
      method: method as "POST",
      url: url.pathname + url.search,
      headers: { ...headers, ...throughProxy },
      ...(typeof init?.body === "string" ? { payload: init.body } : {}),
    });
    const outgoing = new Headers();
    for (const [name, value] of Object.entries(answered.headers))
      if (value !== undefined)
        for (const item of [value].flat()) outgoing.append(name, String(item));
    return new Response(
      [204, 304].includes(answered.statusCode) || !answered.rawPayload.length
        ? null
        : new Uint8Array(answered.rawPayload),
      { status: answered.statusCode, headers: outgoing },
    );
  };
}
