import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { createServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { createDatabase } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { loadHomeDump } from "@opensteer/database/test-support/released-home";
import { freePort } from "@opensteer/shared/test-support/loopbackPort";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { z } from "zod";
import { mcpResourcePath } from "../mcp/connections/connection-oauth.js";
import { pluginFixture } from "../plugins/parts/server-runner.test-support.js";
import { testRpcData } from "../server/test-host-api-request.js";
import { builtPluginEngine } from "./machine-access-protocol.test-support.js";
import {
  claimPrivateMachineOwner,
  privateMachineHostConfig,
} from "./private-machine-host.test-support.js";
import { createHostRuntime } from "./runtime.js";

/**
 * `fixtures/plugin-accounts-home.tar.br` is a whole Home as the last release with the old plugin
 * system left it (main at b154ab13a, migration 0256), written by that release's own Host over its
 * API and stopped: its database, its data folder with the key its accounts are sealed with, and
 * `home.json`, which names what is in it. Every account, token and key in it was made up for it.
 *
 * - Keys, from the catalog, with four API keys: A allowed to read, B refused, C asks first, D
 *   allowed two named tools.
 * - Signed in, from the catalog, with an OAuth account whose access token ran out long ago.
 * - Edited, from the catalog and changed by an agent since; Made by agent, twice published. Both
 *   have a page and a stored note.
 * - A Mac with Messages allowed, Calendar allowed to read, Contacts refused and Reminders asking.
 * - Two connected agents: one with everything, one with account D to read, the OAuth account and
 *   that Mac's Calendar to read.
 */
const HomeSchema = z.object({
  plugins: z.object({ keys: z.string(), oauth: z.string(), edited: z.string(), mine: z.string() }),
  accounts: z.object({ A: z.string(), B: z.string(), C: z.string(), D: z.string() }),
  agents: z.object({ everything: z.string(), selected: z.string() }),
  /** What the desktop app keeps to start this Home and sign its owner in. */
  authSecret: z.string(),
  ownerClaim: z.string(),
  refreshToken: z.string(),
  clientId: z.string(),
  clientSecret: z.string(),
});
/** The plugin names its provider, so the provider answers where it did then. CI keeps the port free. */
const providerPort = 48612;

it("keeps every plugin, account, rule and grant of a Home from before the one plugin system", async ({
  onTestFinished,
}) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "opensteer-carryover-")));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  execFileSync("tar", ["-xf", "-", "-C", directory], {
    input: brotliDecompressSync(
      await readFile(new URL("./fixtures/plugin-accounts-home.tar.br", import.meta.url)),
    ),
  });
  const had = HomeSchema.parse(JSON.parse(await readFile(join(directory, "home.json"), "utf8")));

  const credentials: string[] = [];
  const renewals: string[] = [];
  const access = new Set<string>();
  const { pluginFixtureRegistry } = await pluginFixture();
  const registry = await pluginFixtureRegistry(undefined, undefined, (request, response) => {
    if (request.method !== "POST") return false;
    const credential = String(request.headers.authorization).replace("Bearer ", "");
    credentials.push(`${request.url} ${access.has(credential) ? "signed in" : credential}`);
    response.setHeader("content-type", "application/json");
    response.end(
      JSON.stringify(
        request.url === "/oauth"
          ? { signedIn: access.has(credential) }
          : { account: credential.replace("key-", "") },
      ),
    );
    return true;
  });
  onTestFinished(() => registry.close());
  const [certificate, key] = [join(directory, "cert.pem"), join(directory, "key.pem")];
  execFileSync(
    "openssl",
    // prettier-ignore
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
      "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", key, "-out", certificate],
    { stdio: "ignore" },
  );
  const trusted = process.env.NODE_EXTRA_CA_CERTS;
  process.env.NODE_EXTRA_CA_CERTS = certificate;
  onTestFinished(() => {
    if (trusted === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
    else process.env.NODE_EXTRA_CA_CERTS = trusted;
  });
  let refreshToken = had.refreshToken;
  const provider = createServer(
    { cert: await readFile(certificate), key: await readFile(key) },
    (request, response) => {
      let body = "";
      request.on("data", (chunk) => (body += String(chunk)));
      request.on("end", () => {
        const sent = new URLSearchParams(body).get("refresh_token");
        const client = Buffer.from(`${had.clientId}:${had.clientSecret}`).toString("base64");
        const known = sent === refreshToken && request.headers.authorization === `Basic ${client}`;
        renewals.push(known ? "renewed" : "refused");
        response.setHeader("content-type", "application/json");
        response.statusCode = known ? 200 : 400;
        if (!known) return response.end(JSON.stringify({ error: "invalid_grant" }));
        const token = `access-${randomUUID()}`;
        access.clear();
        access.add(token);
        refreshToken = `refresh-${randomUUID()}`;
        return response.end(
          JSON.stringify({
            access_token: token,
            refresh_token: refreshToken,
            token_type: "Bearer",
            scope: "read",
            // Too short to last until the next call, so each start has to renew it.
            expires_in: 1,
          }),
        );
      });
    },
  );
  provider.listen(providerPort, "127.0.0.1");
  await once(provider, "listening");
  onTestFinished(() => {
    provider.closeAllConnections();
    provider.close();
  });

  const clone = await cloneTestDatabase("host");
  onTestFinished(() => clone.drop());
  await loadHomeDump(clone.url, await readFile(join(directory, "home.sql"), "utf8"));
  const fresh = privateMachineHostConfig(await freePort(), join(directory, "data"), clone.url);
  const config = {
    ...fresh,
    authSecret: had.authSecret,
    identity: { ...fresh.identity, localOwnerClaimToken: had.ownerClaim },
  };
  const origin = config.canonicalOrigin;
  const database = createDatabase({ connectionString: clone.url, maxConnections: 1 });
  onTestFinished(() => database.destroy());
  // The Home answers on another port here than where it was written, and it is not today that its
  // agents were last seen: they would be signed out after three months.
  await sql`update deployments set canonical_origin = ${origin.origin}`.execute(database);
  await sql`update agent_connections set expires_at = now() + interval '1 day'`.execute(database);
  await sql`update agent_connection_tokens set expires_at = now() + interval '1 day'`.execute(
    database,
  );

  const start = async () => {
    const runtime = await createHostRuntime(config, {
      logger: false,
      pluginEngine: {
        ...builtPluginEngine,
        npmRegistry: registry.origin,
        selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      },
    });
    onTestFinished(() => runtime.close());
    if (runtime.kind !== "personal") throw new Error("Expected a Personal Host");
    await runtime.listen();
    return { runtime, headers: await claimPrivateMachineOwner(runtime, config) };
  };
  /** One tool call by an agent that signed in before the update, with the token it kept. */
  const agentCall = async (agent: keyof typeof had.agents, path: string, input: object = {}) => {
    const client = new Client({ name: agent, version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(mcpResourcePath, origin), {
        requestInit: { headers: { authorization: `Bearer ${had.agents[agent]}` } },
      }) as unknown as Transport,
    );
    try {
      const result = await client.callTool({
        name: "plugin_call",
        arguments: { calls: { path, input }, operationKey: randomUUID(), reason: "Carry over" },
      });
      const execution = z
        .object({
          result: z.object({
            execution: z.object({ value: z.object({ ok: z.boolean(), value: z.unknown() }) }),
          }),
        })
        .safeParse(result.structuredContent).data?.result.execution.value;
      return execution?.ok ? execution.value : "refused";
    } finally {
      await client.close();
    }
  };
  const keys =
    (agent: keyof typeof had.agents, tool: string) => async (name: keyof typeof had.accounts) =>
      agentCall(agent, `tools.keys.${tool}`, { account: had.accounts[name] });
  const saw = (account: string) => ({ revision: 1, saw: { account } });
  const signedIn = { revision: 1, saw: { signedIn: true } };

  const works = async (headers: Awaited<ReturnType<typeof start>>["headers"]) => {
    credentials.length = 0;
    renewals.length = 0;
    const { plugins } = await testRpcData(origin, "plugins.installed.list", {}, { headers });
    const listed = new Map(plugins.map((plugin) => [plugin.id, plugin]));
    expect(listed.get(had.plugins.keys)).toMatchObject({ name: "Keys", version: 1 });
    expect(listed.get(had.plugins.oauth)).toMatchObject({ name: "Signed in", decision: "allow" });
    for (const [id, name, notes, revision] of [
      [had.plugins.edited, "Edited", ["note of edited"], "agent-edit"],
      [had.plugins.mine, "Made by agent", ["note of mine"], "mine-2"],
    ] as const) {
      expect(listed.get(id)).toMatchObject({ name, version: 2, author: "agent", hasPage: true });
      const { versions } = await testRpcData(
        origin,
        "plugins.versions.list",
        { pluginId: id },
        { headers },
      );
      expect(versions.map(({ version }) => version)).toEqual([2, 1]);
      const read = await testRpcData(
        origin,
        "plugins.call",
        { pluginId: id, tool: "read", input: {}, idempotencyKey: randomUUID() },
        { headers },
      );
      expect(read.result).toEqual({ status: "completed", value: { notes, revision } });
      const view = await testRpcData(
        origin,
        "plugins.page.view",
        { pluginId: id, theme: "light" },
        { headers },
      );
      const page = await fetch(new URL(view.path, origin), { headers });
      expect(await page.text()).toContain(`page r${revision}`);
    }

    // The rules: A reads, D does its two named tools, B and C reach no agent unasked.
    const [read, write, other] = ["read_item", "write_item", "other_read"].map((tool) =>
      keys("everything", tool),
    );
    expect(await read!("A")).toEqual(saw("A"));
    expect(await write!("A")).toBe("refused");
    expect(await other!("A")).toEqual(saw("A"));
    expect(await read!("D")).toEqual(saw("D"));
    expect(await write!("D")).toEqual(saw("D"));
    expect(await other!("D")).toBe("refused");
    for (const name of ["B", "C"] as const)
      for (const call of [read!, write!, other!]) expect(await call(name)).toBe("refused");

    // The grant: account D to read and the OAuth account, and nothing else.
    expect(await keys("selected", "read_item")("D")).toEqual(saw("D"));
    expect(await keys("selected", "write_item")("D")).toBe("refused");
    for (const name of ["A", "B", "C"] as const)
      expect(await keys("selected", "read_item")(name)).toBe("refused");
    expect(await agentCall("selected", "tools.edited.read")).toBe("refused");

    // Signed in without anybody signing in: its refresh token and its app's secret still open.
    expect(await agentCall("selected", 'tools["signed-in"].whoami')).toEqual(signedIn);
    expect(new Set(renewals)).toEqual(new Set(["renewed"]));
    expect(new Set(credentials)).toEqual(
      new Set(["/read key-A", "/other key-A", "/read key-D", "/write key-D", "/oauth signed in"]),
    );
  };
  const saved = async () =>
    (
      await sql<{ home: unknown }>`select jsonb_build_object(
        'plugins', (select jsonb_agg(jsonb_build_array(name, source, active_version) order by name) from plugins),
        'servers', (select jsonb_agg(jsonb_build_array(p.name, s.access_rule, s.access_level, s.access_tools) order by p.name)
          from plugin_servers s join plugins p on p.id = s.plugin_id),
        'grants', (select jsonb_agg(jsonb_build_array(label, "grant") order by label) from agent_connections)
      ) as home`.execute(database)
    ).rows[0]!.home;

  const first = await start();
  const home = await saved();
  expect(home).toMatchObject({
    plugins: [
      ["Calendar", { origin: "catalog", id: "apple-calendar" }, 1],
      ["Contacts", { origin: "catalog", id: "apple-contacts" }, 1],
      // The catalog's own still update by themselves; one an agent changed waits for the person.
      ["Edited", { origin: "catalog", id: "edited", installed: { version: 1 } }, 2],
      ["Keys", { origin: "catalog", id: "keys", installed: { version: 1 } }, 1],
      ["Made by agent", { origin: "agent" }, 2],
      ["Messages", { origin: "catalog", id: "apple-messages" }, 1],
      ["Reminders", { origin: "catalog", id: "apple-reminders" }, 1],
      ["Signed in", { origin: "catalog", id: "oauth", installed: { version: 1 } }, 1],
    ],
    servers: [
      ["Calendar", "allow", "read", null],
      ["Contacts", "refuse", "read-write", null],
      ["Messages", "allow", "read-write", null],
      ["Reminders", "ask", "read-write", null],
    ],
    grants: [
      ["everything", { scope: "everything" }],
      [
        "selected",
        {
          scope: "selected",
          tasks: false,
          resources: Array(3).fill({ kind: "plugin", access: "read" }),
        },
      ],
    ],
  });
  await works(first.headers);
  await first.runtime.close();

  const second = await start();
  expect(await saved()).toEqual(home);
  await works(second.headers);
}, 120_000);
