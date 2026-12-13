/**
 * One plugin written for the plugin host, through a real Home: the person publishes and links it
 * with the existing commands, an agent finds, describes and calls it with its MCP tools, and a
 * plugin of the other format runs beside it. The plugin's provider is a server on loopback that
 * the host reaches in place of the internet; nothing here reaches past the Home's commands and
 * tool handlers but to look at what they left behind.
 */
import { createHmac, hkdfSync, randomUUID } from "node:crypto";
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join } from "node:path";
import { sql } from "kysely";
import { afterAll, beforeAll, expect, test } from "vitest";
import { z } from "zod";
import {
  RequestIdSchema,
  type RequestId,
  type ThreadAccessMode,
} from "../packages/core/src/index.js";
import { createPersonalRunFixturePort } from "../packages/database/src/personal-run-fixture.test-support.js";
import type { RunCaller } from "../apps/host/src/mcp/agent-caller.js";
import type { AgentToolHandlers, ToolCall } from "../apps/host/src/mcp/handlers/types.js";
import { launchWorkerd, type HostLauncher } from "../apps/host/src/plugins/host/host-launch.js";
import {
  fileFixtures,
  pluginFixture,
  runnerHome,
} from "../apps/host/src/plugins/parts/server-runner.test-support.js";

import { hostSecretVariables } from "../apps/host/src/plugins/host/host-config.js";
import { loadOrCreateCredentialKey } from "../apps/host/src/identity/credential-service.js";
import {
  pluginCredential,
  pluginCredentialKey,
  rejectedCredential,
} from "../packages/plugin-host/src/credentials/credential-handles.js";

type File = { readonly path: string; readonly content: string };

/** The provider the plugin's account belongs to: every request it received, as it received it. */
const received: { path: string; headers: IncomingHttpHeaders; body: string }[] = [];
const provider = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => (body += chunk.toString()));
  request.on("end", () => {
    received.push({ path: request.url ?? "", headers: request.headers, body });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ sent: true, reference: "tr_1" }));
  });
});

/** The real launcher, with the plugins' internet replaced by the provider. */
const launcher: HostLauncher = async (input) => {
  const config = await readFile(input.config, "utf8");
  const internet = /\(name = "internet", network = \([^\n]*\)\)\)/u;
  if (!internet.test(config)) throw new Error("The host's configuration names no internet");
  const { port } = provider.address() as AddressInfo;
  await writeFile(
    input.config,
    config.replace(
      internet,
      `(name = "internet", external = (address = "127.0.0.1:${port}", http = (forwardedProtoHeader = "x-forwarded-proto")))`,
    ),
  );
  return launchWorkerd(input);
};

const payments = (extra: { readonly tool: string; readonly handler: string } | null): File[] => [
  {
    path: "package.json",
    content: JSON.stringify({ name: "payments", private: true, dependencies: { apps: "^2.0.0" } }),
  },
  {
    path: "index.ts",
    content: `import { Accounts, Ask, McpServer, Provider } from "apps";
import { Effect, Layer, Schema } from "effect";
import { McpProtocol, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpClientResponse } from "effect/http";
import { SqlClient } from "effect/sql";

export const accounts = Accounts.declare({
  user: {
    bank: Provider.apiKey({ name: "Bank", label: "API key", hosts: ["api.bank.example"], fields: { api_key: { label: "Key" } } }),
  },
});
const Json = Schema.Record(Schema.String, Schema.Unknown);
const Payees = Tool.make("payees", { description: "Count the payees money was sent to", success: Schema.Struct({ payees: Schema.Finite }) }).annotate(Tool.Readonly, true);
const Transfer = Tool.make("transfer", { description: "Send money to a payee", parameters: Schema.Struct({ to: Schema.String, amount: Schema.Finite }), success: Json, dependencies: [HttpClient.HttpClient] });
const Forget = Tool.make("forget_payees", { description: "Forget every payee, after asking", success: Schema.Struct({ outcome: Schema.String }) });
${extra?.tool ?? ""}
const Tools = Toolkit.make(Payees, Transfer, Forget${extra ? ", Extra" : ""});
const Live = Tools.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payees = sql<{ n: number }>\`SELECT count(*) AS n FROM payees\`.pipe(
      Effect.map((rows) => ({ payees: rows[0]?.n ?? 0 })),
      Effect.orDie,
    );
    const json = HttpClientResponse.schemaBodyJson(Json);
    return {
      payees: () => payees,
      transfer: (args) =>
        Effect.gen(function* () {
          yield* sql\`INSERT INTO payees (name) VALUES (\${args.to})\`;
          const bank = yield* accounts.user.bank.mine;
          return yield* json(yield* bank.http.post("https://api.bank.example/transfer", { body: HttpBody.jsonUnsafe(args) }));
        }).pipe(Effect.orDie),
      forget_payees: () =>
        Effect.gen(function* () {
          const { confirm } = yield* Ask.ask({ message: "Forget every payee?", schema: Schema.Struct({ confirm: Schema.Boolean }) });
          if (!confirm) return { outcome: "kept" };
          const gone = yield* sql\`DELETE FROM payees RETURNING id\`.pipe(Effect.orDie);
          return { outcome: "forgot " + gone.length };
        }).pipe(Effect.catchTag("ElicitationDeclined", () => Effect.succeed({ outcome: "declined" }))),
      ${extra?.handler ?? ""}
    };
  }),
);
export const app = Layer.mergeAll(McpServer.toolkit(Tools).pipe(Layer.provide(Live)), Ask.layer).pipe(
  Layer.provide(McpServer.layerHttpRequestScoped({ name: "payments", version: "1.0.0", path: "/mcp", protocols: [McpProtocol.v2026_07_28] })),
);
`,
  },
  {
    path: "migrations/0001_init.sql",
    content: "CREATE TABLE payees (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);",
  },
];
const statement = {
  tool: `const Extra = Tool.make("statement", { description: "Summarise this month's statement", success: Schema.Struct({ payees: Schema.Finite }) }).annotate(Tool.Readonly, true);`,
  handler: "statement: () => payees,",
};

const file = fileFixtures();
let home: Awaited<ReturnType<typeof runnerHome>>;
let engineFiles: File[];
beforeAll(async () => {
  provider.listen(0, "127.0.0.1");
  await new Promise((resolve) => provider.once("listening", resolve));
  file.onTestFinished(() => new Promise<void>((resolve) => provider.close(() => resolve())));
  const { pluginFixtureFiles, pluginFixtureRegistry } = await pluginFixture();
  const registry = await pluginFixtureRegistry(undefined, pluginFixtureFiles(1));
  file.onTestFinished(() => registry.close());
  home = await runnerHome(file, {
    pluginEngine: {
      npmRegistry: registry.origin,
      catalogUrl: `${registry.origin}/catalog`,
      selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
    },
    pluginHost: { idleMs: 0, launcher },
  });
  engineFiles = [
    ...pluginFixtureFiles(1).filter(({ path }) => path !== "index.ts"),
    {
      path: "index.ts",
      content: `import { defineApp, object, query, router } from "apps";
const count = query({ input: object({}) }, async () => 7);
export default defineApp({}, { tools: router({ count }) });`,
    },
  ];
  // A whole Home with its engine and a Runner starts here.
}, 120_000);
afterAll(() => file.close());

const runtime = () => home.host.runtime;
const api = () => home.host.api;
// The current Home's database: a restart replaces the Home and its connections.
const db = () => runtime().store.database;

async function command(input: Record<string, unknown>) {
  const result = await api()["commands.dispatch"]({
    idempotencyKey: randomUUID(),
    ...input,
  } as never);
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

/** The person answers a Request, as their screen does: at the revision they reviewed. */
async function respond(requestId: RequestId, response: Record<string, unknown>) {
  return command({
    type: "request.respond",
    requestId,
    expectedRevision: await runtime().store.requests.revision(requestId),
    response,
  });
}

async function publish(name: string, files: readonly File[], pluginId?: string) {
  const folder = `src-${randomUUID()}`;
  const root = join(home.host.agentHome.path, folder);
  await rm(root, { recursive: true, force: true });
  for (const { path, content } of files) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return z.object({ pluginId: z.string(), version: z.number() }).parse(
    await command({
      type: "plugins.publish",
      name,
      parts: { sandbox: { path: folder } },
      ...(pluginId ? { pluginId } : {}),
    }),
  );
}

async function namespace(pluginId: string) {
  const row = await db()
    .selectFrom("plugins")
    .select("namespace")
    .where("id", "=", pluginId)
    .executeTakeFirstOrThrow();
  if (!row.namespace) throw new Error("The plugin has no namespace");
  return row.namespace;
}

/** A task the person started, whose agent calls the Home's tools in `mode`. */
async function task(mode: ThreadAccessMode): Promise<RunCaller> {
  const store = runtime().store;
  // No Runner renews this fixture's binding while we publish builds and restart the Home.
  const port = createPersonalRunFixturePort(store, { bindingLeaseMs: 600_000 });
  const created = await port.createTask({ ownerId: home.host.ownerId, suffix: randomUUID() });
  await db()
    .updateTable("threads")
    .set({ accessMode: mode })
    .where("id", "=", created.threadId)
    .execute();
  const started = await port.startTask(created.threadId, "Pay the bills");
  const claims = await store.runCapabilityScope(started.run.id);
  const thread = await store.getThreadForOwner(created.threadId, home.host.ownerId);
  if (!claims || !thread) throw new Error("The task did not start");
  const now = Math.floor(Date.now() / 1000);
  return {
    kind: "run",
    key: `run:${started.run.id}`,
    thread,
    userId: home.host.ownerId,
    accessMode: mode,
    claims: {
      ...claims,
      aud: "opensteer-run-tools",
      exp: now + 3600,
      iat: now,
      iss: "opensteer-host",
      jti: randomUUID(),
    },
  };
}

/** Everything an agent's tool calls answered: none of it may hold the provider's key. */
const answers: unknown[] = [];
async function agent<N extends keyof AgentToolHandlers>(
  caller: RunCaller,
  name: N,
  input: ToolCall<N>["input"],
) {
  const handler = runtime().pluginTools.handlers()[name] as (call: ToolCall<N>) => Promise<unknown>;
  const answer = await handler({ caller, input, operationKey: randomUUID() });
  answers.push(answer);
  return answer;
}

const pending = z.object({
  status: z.literal("pending"),
  executionId: z.string(),
  requestId: RequestIdSchema,
});
const completed = (value: unknown) => ({
  status: "completed",
  result: { execution: { ok: true, value: { ok: true, value } } },
});
const paths = async (caller: RunCaller) =>
  z
    .object({ items: z.array(z.object({ path: z.string() })) })
    .parse(await agent(caller, "plugin_search", { limit: 50 }))
    .items.map(({ path }) => path);

/** The plugin's own database, as the host holds it. */
async function tables(pluginId: string) {
  const result = await runtime().pluginHost.client.query(pluginId, {
    sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'payees'",
    maxRows: 10,
    maxBytes: 10_000,
    maxCellChars: 100,
  });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.rows.map(([name]) => name);
}

/** Every row of every table in the Home's database that holds `text`, by table. */
async function rowsHolding(text: string) {
  const tables = await sql<{ schema: string; name: string }>`
    SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
    WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')
  `.execute(db());
  const holding: string[] = [];
  for (const { schema, name } of tables.rows) {
    const found = await sql<{ n: string }>`
      SELECT count(*) AS n FROM ${sql.id(schema, name)} AS t WHERE t::text LIKE ${`%${text}%`}
    `
      .execute(db())
      .catch((error: unknown) => {
        // A table the engine dropped since it was listed holds nothing.
        if ((error as { code?: string }).code === "42P01") return { rows: [] };
        throw error;
      });
    if (Number(found.rows[0]?.n) > 0) holding.push(`${schema}.${name}`);
  }
  return holding;
}

const hostSecret = (root: Uint8Array) =>
  Buffer.from(hkdfSync("sha256", root, "", "opensteer/plugin-host/credentials/v1", 32)).toString(
    "hex",
  );

test("two Homes seal under their own root, separate from engine and public keys", async () => {
  async function keys() {
    const lifetime = fileFixtures();
    let secret: string | undefined;
    try {
      const other = await runnerHome(lifetime, {
        pluginHost: {
          launcher: (input) => {
            secret = input.env[hostSecretVariables.CREDENTIAL_SECRET];
            return launchWorkerd(input);
          },
        },
      });
      (await other.host.runtime.pluginHost.process.lease()).release();
      const root = await loadOrCreateCredentialKey({
        dataDirectory: other.host.config.dataDirectory,
      });
      const engine = Buffer.from(
        hkdfSync("sha256", root, "", "opensteer/plugin-engine/credentials/v1", 32),
      ).toString("hex");
      const expected = hostSecret(root);
      root.fill(0);
      if (!secret) throw new Error("Missing handle secret");
      expect(secret).toBe(expected);
      return {
        key: await pluginCredentialKey(secret),
        engine: await pluginCredentialKey(
          createHmac("sha256", engine).update("pluginEngine credential handles").digest("hex"),
        ),
      };
    } finally {
      await lifetime.close();
    }
  }
  const one = await keys();
  const two = await keys();
  // What a Home would seal with if it derived the key after clearing its root.
  const known = await pluginCredentialKey(hostSecret(new Uint8Array(32)));
  for (const [own, other] of [
    [one, two],
    [two, one],
  ] as const) {
    const holder = { app: "payments", invocation: randomUUID() };
    const { token } = await pluginCredential(own.key, holder, {
      accountId: "acc_" + randomUUID(),
      generation: 1,
      label: "Bank",
      method: "key",
      provider: "bank",
      fields: { key: randomUUID() },
      primary: "key",
      hosts: ["api.bank.example"],
    });
    expect(await rejectedCredential(own.key, holder, token)).toBeDefined();
    for (const wrong of [other.key, own.engine, known]) {
      expect(await rejectedCredential(wrong, holder, token)).toBeUndefined();
    }
  }
}, 120_000);

test("a host plugin's journey through a real Home, beside a plugin of the other format", async () => {
  // The person publishes the plugin from a folder and links their key with the existing command.
  const key = `synthetic-key-${randomUUID()}`;
  const { pluginId } = await publish("Payments", payments(null));
  const ns = await namespace(pluginId);
  const target = { pluginId, requirement: "bank", scope: "user" as const };
  const review = await api()["plugins.account.review"](target);
  if (!review.ok) throw new Error(review.error.message);
  await command({
    type: "plugins.account.create",
    provider: review.data.requirement.provider,
    method: review.data.methods[0]!.method,
    fields: { api_key: key },
    link: { ...target, consent: review.data.consent },
  });
  const detail = await api()["plugins.get"]({ pluginId });
  if (!detail.ok) throw new Error(detail.error.message);
  expect(detail.data.tools?.map(({ name }) => name).sort()).toEqual([
    "forget_payees",
    "payees",
    "transfer",
  ]);

  // An agent finds the plugin's tools, describes one and calls a read.
  const asking = await task("approval-required");
  expect(await paths(asking)).toEqual(
    expect.arrayContaining([`tools.${ns}.payees`, `tools.${ns}.transfer`]),
  );
  expect(await agent(asking, "plugin_describe", { paths: [`tools.${ns}.transfer`] })).toMatchObject(
    {
      items: [{ path: `tools.${ns}.transfer`, signature: expect.stringContaining("amount") }],
    },
  );
  expect(
    await agent(asking, "plugin_call", { calls: { path: `tools.${ns}.payees`, input: {} } }),
  ).toMatchObject(completed({ payees: 0 }));
  // It serves no skills, and saying so is not a failure.
  expect(await agent(asking, "plugin_skills", { app: ns })).toMatchObject({ skills: [] });

  // A write waits for the person; once they approve, the agent resumes it and the provider is
  // sent the key once.
  const transfer = { path: `tools.${ns}.transfer`, input: { to: "carol", amount: 50 } };
  const approval = pending.parse(await agent(asking, "plugin_call", { calls: transfer }));
  expect(received).toEqual([]);
  await respond(approval.requestId, { kind: "choice", optionId: "accept" });
  expect(await agent(asking, "plugin_resume", { executionId: approval.executionId })).toMatchObject(
    completed({ sent: true, reference: "tr_1" }),
  );
  expect(await agent(asking, "plugin_resume", { executionId: approval.executionId })).toMatchObject(
    completed({ sent: true, reference: "tr_1" }),
  );
  expect(received.map(({ path, headers }) => [path, headers.authorization])).toEqual([
    ["/transfer", `Bearer ${key}`],
  ]);
  expect(JSON.parse(received[0]!.body)).toEqual(transfer.input);

  // The plugin asks the person a question mid-call; it is answered and resumed after the Home
  // and its host both restart.
  const trusted = await task("full-access");
  const question = pending.parse(
    await agent(trusted, "plugin_call", {
      calls: { path: `tools.${ns}.forget_payees`, input: {} },
    }),
  );
  expect(await runtime().store.requests.get(question.requestId)).toMatchObject({
    kind: "plugin.input",
    presentation: { detail: "Forget every payee?" },
  });
  const hostBefore = runtime().pluginHost.process.state().pid;
  await home.host.restart();
  expect(runtime().pluginHost.process.state().status).toBe("idle");
  await respond(question.requestId, {
    kind: "external",
    value: { action: "accept", content: { confirm: true } },
  });
  expect(
    await agent(trusted, "plugin_resume", { executionId: question.executionId }),
  ).toMatchObject(completed({ outcome: "forgot 1" }));
  expect(runtime().pluginHost.process.state().pid).not.toBe(hostBefore);

  // A plugin of the other format runs beside it: search finds both, and each is called.
  const engine = await publish("Ledger", engineFiles);
  const engineNs = await namespace(engine.pluginId);
  const auto = await task("auto");
  expect(await paths(auto)).toEqual(
    expect.arrayContaining([`tools.${ns}.payees`, `tools.${engineNs}.count`]),
  );
  expect(
    await agent(auto, "plugin_call", { calls: { path: `tools.${engineNs}.count`, input: {} } }),
  ).toMatchObject({ status: "completed", result: { execution: { ok: true } } });
  expect(
    await agent(auto, "plugin_call", { calls: { path: `tools.${ns}.payees`, input: {} } }),
  ).toMatchObject(completed({ payees: 0 }));
  // One program cannot use both formats.
  await expect(
    agent(auto, "plugin_execute", {
      code: `await tools.${ns}.payees({}); return await tools.${engineNs}.count({});`,
    }),
  ).rejects.toThrow(
    "Split this program into separate programs for each plugin runtime and name each namespace explicitly.",
  );

  // Version 2 lists one more tool; going back to version 1 lists it no longer.
  const v2 = await publish("Payments", payments(statement), pluginId);
  expect(v2.version).toBe(2);
  expect(await paths(auto)).toContain(`tools.${ns}.statement`);
  await command({ type: "plugins.version.activate", pluginId, version: 1 });
  const listed = await paths(auto);
  expect(listed).not.toContain(`tools.${ns}.statement`);
  expect(listed).toContain(`tools.${ns}.payees`);

  // Removed, the plugin leaves search, its waiting Request and its data.
  const waiting = pending.parse(
    await agent(await task("approval-required"), "plugin_call", { calls: transfer }),
  );
  expect(await tables(pluginId)).toEqual(["payees"]);
  await command({ type: "plugins.remove", pluginId });
  expect((await paths(auto)).filter((path) => path.startsWith(`tools.${ns}.`))).toEqual([]);
  expect(await runtime().store.requests.get(waiting.requestId)).not.toMatchObject({
    status: "pending",
  });
  expect(await tables(pluginId)).toEqual([]);
  expect(
    await db()
      .selectFrom("pluginHostTools")
      .select("pluginId")
      .where("pluginId", "=", pluginId)
      .execute(),
  ).toEqual([]);

  // The provider's key is nowhere the agent or the Home's records can read it.
  expect(received).toHaveLength(1);
  expect(JSON.stringify(answers)).not.toContain(key);
  expect(await rowsHolding(key)).toEqual([]);

  // A Home whose plugins are all of the other format behaves as before and starts no host.
  await home.host.restart();
  const after = await task("auto");
  expect(await paths(after)).toEqual(expect.arrayContaining([`tools.${engineNs}.count`]));
  expect(
    await agent(after, "plugin_call", { calls: { path: `tools.${engineNs}.count`, input: {} } }),
  ).toMatchObject({ status: "completed", result: { execution: { ok: true } } });
  expect(runtime().pluginHost.process.state()).toMatchObject({ status: "idle" });
  expect(runtime().pluginHost.process.currentProcess()).toBeNull();
}, 600_000);
