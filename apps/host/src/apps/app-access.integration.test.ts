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
  type App,
  type ThreadAccessMode,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { AgentConnectionStore, type DatabaseSchema } from "@opensteer/database";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { apiVersionHeaders } from "@opensteer/deployment-authority";
import { appOriginKey } from "@opensteer/shared/appFrame";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { sql, type Kysely } from "kysely";
import { expect, it } from "vitest";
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
const setupCode = randomBytes(32).toString("base64url");
const mainToken = randomBytes(32).toString("base64url");
const password = "correct horse battery staple";
const page = "<!doctype html><title>Trip budget</title><h1>Trip budget for everyone</h1>";
const noAddress = "This Home has no address other people can reach, so its apps can't be shared.";

/** What the reverse proxy on a networked Home's own loopback interface forwards. */
const throughProxy = {
  host: "home.example.test",
  "x-forwarded-proto": "https",
  "x-forwarded-for": "203.0.113.20",
  ...apiVersionHeaders(),
};

/**
 * Sharing an app by link on a networked Home, end to end: the person's two commands through the
 * one door, the link at the real gateway decided by the real decision, a connected agent's grant
 * put to the person and approving it doing exactly that, and a grant that does not hold apps.
 */
it("shares a page app by link on a networked Home, and the gateway opens it to the link alone", async () => {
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
    const owned = await ownTestDatabaseProducer(database.url, async () => {
      const runtime = await createHostRuntime(config);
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
        url: `/v1/rpc/apps.get?input=${encodeURIComponent(JSON.stringify({ appId }))}`,
        headers: { ...throughProxy, origin: home, cookie: session },
      });
      expect(answered.statusCode, answered.body).toBe(200);
      return answered.json<{ data: App }>().data;
    };
    // The hosting computer enrolls, and the Home is the person's.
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
    const visit = (path: string, cookie?: string, method: "GET" | "HEAD" = "GET") =>
      host.app.inject({
        method,
        url: path,
        headers: { host: appHost, ...(cookie ? { cookie } : {}) },
      });
    expect(await read()).toMatchObject({ shared: false, access: { available: true, entries: [] } });

    // The person: on, the link, a visitor with no Opensteer session opens it; off, and it is gone.
    const granted = await person<Record<string, unknown>>({
      type: "app.access.grant",
      appId,
      kind: "link",
    });
    // The command's answer holds no link: the link is read with the app, by the person alone.
    expect(granted).toEqual({
      type: "app.access.grant",
      appId,
      shared: true,
      accessId: expect.any(String),
      createdAt: expect.any(String),
      expiresAt: null,
      next: "The person copies the link from this app's Share control in Opensteer.",
    });
    const viewed = await read();
    expect(viewed.shared).toBe(true);
    expect(viewed.access?.entries).toEqual([
      expect.objectContaining({
        accessId: granted.accessId,
        link: expect.stringMatching(/\?opensteer-share=/u),
        grantedBy: { kind: "person" },
        lastUsedAt: null,
        expiresAt: null,
      }),
    ]);
    const link = new URL(viewed.access!.entries[0]!.link);
    expect(link.origin).toBe(`https://${appHost}`);
    const unknown = await visit("/");
    expect(unknown.statusCode).toBe(403);
    const entered = await visit(link.pathname + link.search);
    expect(entered.statusCode).toBe(303);
    expect(entered.headers.location).toBe("/");
    expect(entered.headers["referrer-policy"]).toBe("no-referrer");
    const cookie = String(entered.headers["set-cookie"]).split(";")[0]!;
    const opened = await visit("/", cookie);
    expect(opened.statusCode).toBe(200);
    expect(opened.body).toContain("Trip budget for everyone");
    // The same link opens it again; its use is recorded where it is redeemed.
    expect((await visit(link.pathname + link.search)).statusCode).toBe(303);
    expect((await read()).access?.entries[0]?.lastUsedAt).toEqual(expect.any(String));
    // The visitor's cookie is nothing on the Home's own name.
    const homeRead = await host.app.inject({
      method: "GET",
      url: "/v1/auth/session",
      headers: { ...throughProxy, origin: home, cookie },
    });
    expect(homeRead.body).not.toContain("owner@example.test");

    // Making it private: one command; the cookie issued before it is refused exactly as no one.
    expect(await person<{ revoked: number }>({ type: "app.access.revoke", appId })).toMatchObject({
      revoked: 1,
    });
    const sameAsUnknown = (response: Awaited<ReturnType<typeof visit>>) => {
      const { date: _date, ...headers } = response.headers;
      const { date: _unknownDate, ...unknownHeaders } = unknown.headers;
      expect({ status: response.statusCode, headers, body: response.body }).toEqual({
        status: unknown.statusCode,
        headers: unknownHeaders,
        body: unknown.body,
      });
    };
    sameAsUnknown(await visit("/", cookie));
    sameAsUnknown(await visit(link.pathname + link.search));
    expect(await read()).toMatchObject({ shared: false, access: { entries: [] } });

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
      arguments: { command: { type: "app.access.grant", appId, kind: "link" } },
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
    // What the person reads: the change in the Home's words, and what it gives to whom.
    expect(JSON.stringify(request.presentation)).toContain(
      "Share an app with anyone who has the link: “Trip budget”",
    );
    expect(JSON.stringify(request)).toContain("Anyone who has the link could open this app");
    expect((await read()).shared).toBe(false);
    await person({
      type: "request.command.approve",
      requestId: request.id,
      expectedRevision: (await host.store.requests.revision(request.id))!,
    });
    const approved = await read();
    expect(approved.access?.entries).toEqual([
      expect.objectContaining({ grantedBy: { kind: "person" } }),
    ]);
    const approvedLink = new URL(approved.access!.entries[0]!.link);
    expect((await visit(approvedLink.pathname + approvedLink.search)).statusCode).toBe(303);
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
      arguments: { command: { type: "app.access.revoke", appId } },
    });
    expect(outside.isError).toBe(true);
    expect(JSON.stringify(outside)).toContain("not_found");
    expect((await read()).shared).toBe(true);
  } finally {
    for (const done of close) await done();
    await database.drop();
    await rm(directory, { recursive: true, force: true });
  }
});

/**
 * Your own agents reach the same two commands through the same door, under the table's faces:
 * Full access acts now, Supervised asks. On a Home no one else can reach, sharing is refused in
 * one plain sentence, whoever asks; making an app private needs no address.
 */
it("puts your own agents' sharing through the one door, and refuses it where no one else can reach the Home", async () => {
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
    const grant = { command: { type: "app.access.grant", appId, kind: "link" } };

    // The person: refused, in one sentence; the person's read says sharing is not available.
    await expect(
      testRpcData(
        host.origin,
        "commands.dispatch",
        { type: "app.access.grant", idempotencyKey: randomUUID(), appId, kind: "link" } as never,
        { headers: host.ownerHeaders },
      ),
    ).rejects.toThrow(JSON.stringify(noAddress).slice(1, -1));
    expect(
      await testRpcData(host.origin, "apps.get", { appId }, { headers: host.ownerHeaders }),
    ).toMatchObject({ shared: false, access: { available: false, entries: [] } });

    // Full access: admitted now, so its handler answers, with the same sentence; revoking acts.
    const full = await runFor("full-access", "share-full");
    const listed = await full.callTool({
      name: "opensteer_commands",
      arguments: { family: "tabs-apps" },
    });
    expect((listed.structuredContent as { commands?: unknown } | undefined)?.commands).toEqual(
      expect.arrayContaining([
        // This caller is one of your own agents in Full access: the listing says what the door
        // answers it, now. A connection's listing says ask.
        expect.objectContaining({ type: "app.access.grant", answer: "now" }),
        expect.objectContaining({ type: "app.access.revoke", answer: "now" }),
      ]),
    );
    const refused = await full.callTool({ name: "opensteer_command", arguments: grant });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused)).toContain(JSON.stringify(noAddress).slice(1, -1));
    expect(
      (
        await full.callTool({
          name: "opensteer_command",
          arguments: { command: { type: "app.access.revoke", appId } },
        })
      ).structuredContent,
    ).toMatchObject({ status: "done", result: { type: "app.access.revoke", revoked: 0 } });
    // Its list of apps says whether each is shared, and nothing more.
    const apps = await full.callTool({ name: "app_list", arguments: {} });
    expect(apps.structuredContent).toMatchObject({
      apps: [expect.objectContaining({ appId, shared: false })],
    });
    expect(JSON.stringify(apps)).not.toContain('"access"');

    // Supervised: the grant waits for the person, as the table's face says.
    const supervised = await runFor("approval-required", "share-supervised");
    const marked = await supervised.callTool({
      name: "opensteer_commands",
      arguments: { family: "tabs-apps" },
    });
    expect((marked.structuredContent as { commands?: unknown } | undefined)?.commands).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "app.access.grant", answer: "ask" }),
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
      "Share an app with anyone who has the link: “Local page”",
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
    expect(await host.store.database.selectFrom("appAccess").select("id").execute()).toEqual([]);
  } finally {
    for (const done of close) await done();
    await database.drop();
  }
});

/** A page app as `app_publish` leaves it: its version committed, its bytes in the Home's store. */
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
      .insertInto("apps")
      .values({
        id: appId as never,
        ownerId: owner.ownerId,
        computerId: owner.agentHomeComputerId as never,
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
      .insertInto("appVersions")
      .values({
        appId,
        version: 1,
        sha256,
        sizeBytes: bytes.byteLength,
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
    // The client's optional standing stream is not this test's: it is declined, as some servers do.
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
