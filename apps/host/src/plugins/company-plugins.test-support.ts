import { createHash, randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { PluginStore } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { putCompanyInForce } from "@opensteer/database/test-support/company";
import { PluginCallResultSchema } from "@opensteer/protocol";
import { expect, vi, type TestContext } from "vitest";
import { CompanyService } from "../company/company-service.js";
import type { CompanyPluginReport } from "../company/company-state.js";
import type { TestCompanyServer } from "../company/company-server.test-support.js";
import { builtPluginEngine } from "../runtime/machine-access-protocol.test-support.js";
import { startPrivateMachineHost } from "../runtime/private-machine-host.test-support.js";
import { createHostRuntime } from "../runtime/runtime.js";
import { testRpcData } from "../server/test-host-api-request.js";
import { pluginFixture } from "./parts/server-runner.test-support.js";
import { PluginUpdater } from "./plugin-updater.js";

type Files = readonly { readonly path: string; readonly content: string }[];
const framework = async () => {
  const { pluginFixtureFiles } = await pluginFixture();
  return pluginFixtureFiles(1).filter(({ path }) => path === "package.json")[0]!.content;
};

/** What a plugin that signs in answers: what its service saw, and what it says of itself. */
export const signedIn = (service: string, value: number, more = "") => `
import { defineApp, defineProvider, mutation, object, query, router, secrets, string } from "apps";
const service = defineProvider({
  name: "CRM", hosts: ["${new URL(service).host}"],
  auth: { key: secrets({ label: "Key", fields: object({ token: string() }) }) },
});
const seen = async (ctx, path) => {
  const account = ctx.app.accounts.crm;
  const answer = await ctx.fetch("${service}" + path, { headers: { authorization: "Bearer " + account.fields.token } });
  return answer.status + " " + (await answer.text());
};
export default defineApp({ app: { accounts: { crm: service } } }, { tools: router({
  version: query({ input: object({}) }, async () => ${value}),
  reach: query({ input: object({ url: string() }) }, async (ctx, { url }) => {
    try { const answer = await ctx.fetch(url); return answer.status + " " + (await answer.text()).slice(0, 40); }
    catch (error) { return error?._tag ?? "failed"; }
  }),
  whoami: query({ input: object({}) }, (ctx) => seen(ctx, "/whoami")),
  slow: mutation({ input: object({}) }, (ctx) => seen(ctx, "/slow")),
  ${more}
}) });`;

/**
 * One a company gives with everything a plugin can have, and what its service hears of it: a
 * workflow of three steps, the first of which waits for the test, a schedule, a page and data.
 */
export const roundsman = (service: string) => `
import { defineApp, defineProvider, mutation, object, query, router, secrets, string, userInterval, workflow } from "apps";
const service = defineProvider({
  name: "CRM", hosts: ["${new URL(service).host}"],
  auth: { key: secrets({ label: "Key", fields: object({ token: string() }) }) },
});
const none = object({});
const tick = mutation({ input: none }, async (ctx) => (await ctx.fetch("${service}/heard/tick")).status);
export default defineApp({ app: { accounts: { crm: service } } }, {
  tools: router({
    tick,
    whoami: query({ input: none }, async (ctx) => {
      const { token } = ctx.app.accounts.crm.fields;
      const answer = await ctx.fetch("${service}/whoami", { headers: { authorization: "Bearer " + token } });
      return answer.status + " " + (await answer.text());
    }),
  }),
  schedules: { hourly: userInterval({ hours: 1 }, tick, {}) },
  workflows: { round: workflow({ input: none }, async (ctx) => {
    const say = (name) => ctx.step.do(name, async (step) => (await step.fetch("${service}/heard/" + name)).status);
    await say("first");
    await say("second");
    return say("third");
  }) },
});`;

/** One of the person's own: a page, a webhook on their account and a schedule. */
export const personal = (service: string) => `
import { defineApp, defineProvider, mutation, object, query, router, secrets, string, userInterval, workflow } from "apps";
const service = defineProvider({ name: "Mail", hosts: ["mail.example.com", "${new URL(service).host}"],
  auth: { key: secrets({ label: "Key", fields: object({ token: string() }) }) } });
const tick = mutation({ input: object({}) }, async () => "ticked");
const none = object({});
export default defineApp({ user: { accounts: { mail: service } } }, {
  tools: router({
    tick,
    hello: query({ input: none }, async () => "hello"),
    doze: mutation({ input: none }, () => new Promise((done) => setTimeout(() => done("slept"), 60_000))),
    peek: query({ input: none }, async (ctx) => {
      try { return String((await ctx.fetch("${service}/whoami")).status); } catch { return "refused"; }
    }),
    whoami: query({ input: none }, async (ctx) => {
      const answer = await ctx.fetch("${service}/whoami", {
        headers: { authorization: "Bearer " + ctx.user.accounts.mail.fields.token },
      });
      return answer.status + " " + (await answer.text());
    }),
  }),
  schedules: { hourly: userInterval({ hours: 1 }, tick, {}) },
  workflows: { round: workflow({ input: none }, async (ctx) => {
    await ctx.step.do("first", async () => 1);
    await ctx.step.sleep("pause", "3 seconds");
    return ctx.step.do("second", async () => 2);
  }) },
  webhooks: { news: {
    account: { user: "mail" }, config: none, state: none,
    register: async () => ({}), unregister: async () => {},
    handle: async () => new Response("heard", { status: 200 }),
  } },
});`;

/**
 * A Home whose catalog lists `documents`, beside a company's own services on this computer's
 * private network: a CRM and an MCP server that say who signed in.
 */
export async function startCompanyHome(
  test: TestContext,
  /** With a real company side: its folder, its server's address and its clocks. */
  more: Pick<
    NonNullable<Parameters<typeof startPrivateMachineHost>[1]>,
    "company" | "accountDirectoryFetch" | "mode" | "personalAccountIssuer" | "webDistribution"
  > & {
    /** The catalog's address, in place of this fixture's own site. */
    readonly catalogUrl?: string;
  } = {},
) {
  const { pluginFixtureRegistry } = await pluginFixture();
  const manifest = await framework();
  const documents = new Map<string, Files>();
  const packageOf = (id: string) => `@demo/${id}`;
  const document = (id: string) =>
    JSON.stringify({ package: packageOf(id), files: documents.get(id)! });
  const waiting: ServerResponse[] = [];
  /** What a `roundsman` told its service, in order. */
  const heard: string[] = [];
  const json = (response: ServerResponse, value: unknown) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(value));
  };
  const mcp = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.headers.authorization !== "Bearer jira-secret") {
      response.statusCode = 401;
      response.end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const { id, method, params } = JSON.parse(body || "{}");
    if (id === undefined) {
      response.statusCode = 202;
      response.end();
      return;
    }
    const result =
      method === "initialize"
        ? {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "jira", version: "1" },
          }
        : method === "tools/list"
          ? {
              tools: [
                {
                  name: "issues",
                  description: "Lists issues",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true },
                },
              ],
            }
          : { content: [{ type: "text", text: "ACME-1" }] };
    json(response, { jsonrpc: "2.0", id, result });
  };
  const registry = await pluginFixtureRegistry(undefined, undefined, (request, response) => {
    const url = request.url ?? "";
    const id = /^\/apps\/(.+)\.json$/u.exec(url)?.[1];
    if (id && documents.has(id)) response.end(document(id));
    else if (url === "/crm/whoami") response.end(request.headers.authorization ?? "nobody");
    else if (url === "/crm/slow") waiting.push(response);
    else if (url.startsWith("/crm/heard/")) {
      heard.push(url.slice("/crm/heard/".length));
      if (url.endsWith("/first")) waiting.push(response);
      else response.end("heard");
    }
    // Answers as services do, and leads wherever it is asked to.
    else if (url === "/crm/zipped") {
      response.writeHead(200, { "content-encoding": "gzip", "content-type": "text/plain" });
      response.end(gzipSync("unzipped"));
    } else if (url.startsWith("/crm/to?url=")) {
      response.writeHead(302, { location: decodeURIComponent(url.slice("/crm/to?url=".length)) });
      response.end();
    } else if (url === "/mcp") void mcp(request, response);
    else if (url === "/index.json")
      json(response, {
        version: 1,
        epoch: 1,
        local: [],
        apps: [...documents.keys()].map((id) => ({
          id,
          package: packageOf(id),
          name: id,
          description: "",
          auth: [],
          icons: [],
          source: `apps/${id}.json`,
          sha256: createHash("sha256").update(document(id)).digest("hex"),
        })),
      });
    else return false;
    return true;
  });
  test.onTestFinished(() => registry.close());
  const list = (id: string, source: string, more: Files = []) =>
    documents.set(id, [
      { path: "package.json", content: manifest.replace("fixture-plugin", packageOf(id)) },
      { path: "index.ts", content: source },
      ...more,
    ]);
  const service = registry.origin;
  list("mail", personal(`${service}/crm`), [
    { path: "ui/index.html", content: "<!doctype html><title>Mail</title>Mail" },
  ]);
  list(
    "calendar",
    `import { defineApp, object, query, router } from "apps";
export default defineApp({}, { tools: router({ today: query({ input: object({}) }, async () => "free") }) });`,
  );

  const database = await cloneTestDatabase("host");
  test.onTestFinished(() => database.drop());
  const checks = vi.spyOn(PluginUpdater.prototype, "check");
  const reports = vi.spyOn(CompanyService.prototype, "reportPlugins");
  test.onTestFinished(() => {
    checks.mockRestore();
    reports.mockRestore();
  });
  const loads = vi.spyOn(CompanyService.prototype, "load");
  test.onTestFinished(() => loads.mockRestore());
  const start = {
    logger: false as const,
    pluginCatalog: { url: more.catalogUrl ?? `${service}/index.json`, defaults: [] },
    // Where webhooks reach a Home is its own setting, which tests of it alone may name.
    pluginEngine: {
      npmRegistry: service,
      idleMs: 0,
      webhookOrigin: async () => "https://home.example.com",
    } as object,
  };
  const { personalAccountIssuer, webDistribution, ...runtimeMore } = more;
  const host = await startPrivateMachineHost(database.url, { ...start, ...more });
  test.onTestFinished(() => host.close());
  let runtime = host.runtime;
  /** What the Host that runs now is made of. */
  const parts = () => ({
    runtime,
    database: runtime.store.database,
    updater: checks.mock.contexts.at(-1) as PluginUpdater,
    company: loads.mock.contexts.at(-1) as CompanyService,
    plugins: new PluginStore(runtime.store.database),
  });
  await parts().updater.idle();
  const auth = { headers: host.ownerHeaders };
  const plugins = new PluginStore(host.store.database);
  const command = (input: Record<string, unknown>) =>
    host.api["commands.dispatch"]({ idempotencyKey: randomUUID(), ...input } as never);
  return {
    host,
    parts,
    heard,
    /** Ends the Host and starts it again on the same data, as a computer that restarts does. */
    restart: async (meanwhile: () => void = () => undefined) => {
      await runtime.close();
      meanwhile();
      const started = checks.mock.calls.length;
      const next = await createHostRuntime(
        {
          ...host.config,
          ...(personalAccountIssuer ? { personalAccountIssuer } : {}),
          ...(webDistribution ? { webDistribution } : {}),
        },
        { ...start, ...runtimeMore, pluginEngine: { ...builtPluginEngine, ...start.pluginEngine } },
      );
      if (next.kind !== "personal") throw new Error("Expected a Personal Host");
      runtime = next;
      test.onTestFinished(() => next.close());
      await next.listen();
      await vi.waitFor(() => expect(checks.mock.calls.length).toBeGreaterThan(started));
      await parts().updater.idle();
    },
    /** The person's browser, from the Home's own page to the company's server and back. */
    join: async (company: TestCompanyServer, email = "ann@acme.example") => {
      await joinCompany(command, company, email);
      // The rules follow in the first check-in, and the plugins in the pass after it.
      await parts().company.settled();
      await parts().updater.idle();
    },
    plugins,
    service,
    manifest,
    waiting,
    list,
    command,
    /** Puts rules in force and waits until the plugins they give are what they say. */
    give: async (
      settings: object | null,
      files: Record<string, string> = {},
      secrets: Record<string, string> = {},
      suspended = false,
    ) => {
      putCompanyInForce(parts().database, settings && { name: "Acme", ...settings }, {
        files,
        secrets,
        suspended,
      });
      await parts().updater.idle();
    },
    states: () =>
      Object.fromEntries(
        ((reports.mock.lastCall?.[1] ?? []) as readonly CompanyPluginReport[]).map((plugin) => [
          plugin.key,
          plugin.problem
            ? [plugin.state, plugin.code, ...(plugin.detail ? [plugin.detail] : [])]
            : plugin.state,
        ]),
      ),
    given: async () =>
      new Map(
        (await parts().plugins.ofCompany(host.ownerId)).map((row) => [row.key, row] as const),
      ),
    installed: async () =>
      (await testRpcData(host.origin, "plugins.installed.list", {}, auth)).plugins,
    screen: (pluginId: string) => testRpcData(host.origin, "plugins.get", { pluginId }, auth),
    accounts: async () =>
      (await testRpcData(host.origin, "plugins.accounts.list", {}, auth)).accounts,
    /** A command that must succeed. */
    /** The runs of a plugin's workflows, as its page lists them. */
    runs: async (pluginId: string) =>
      (await testRpcData(host.origin, "plugins.workflow.runs", { pluginId }, auth)).runs.map(
        ({ status, failure }) => [status, failure],
      ),
    done: async (input: Record<string, unknown>) => {
      const answer = await command(input);
      if (!answer.ok) throw new Error(answer.error.message);
      return answer.data as unknown;
    },
    call: async (pluginId: string, tool: string, input: object = {}) => {
      const { result } = await testRpcData(
        host.origin,
        "plugins.call",
        { pluginId, tool, input: input as never, idempotencyKey: randomUUID() },
        auth,
      );
      const call = PluginCallResultSchema.parse(result);
      return call.status === "completed" ? call.value : call;
    },
  };
}
export type CompanyHome = Awaited<ReturnType<typeof startCompanyHome>>;

/** As the person's browser goes: the launch address, the company's page, and back here. */
export async function joinCompany(
  command: (input: Record<string, unknown>) => ReturnType<CompanyHome["command"]>,
  company: TestCompanyServer,
  email = "ann@acme.example",
) {
  const joining = await command({ type: "company.join", server: company.url });
  if (!joining.ok) throw new Error(joining.error.message);
  const { launchUrl } = joining.data as unknown as { launchUrl: string };
  const launch = await fetch(launchUrl, { redirect: "manual" });
  const cookie = launch.headers.getSetCookie().map((one) => one.split(";")[0]!);
  const back = await company.visit(launch.headers.get("location")!, email);
  const page = await fetch(back, { redirect: "manual", headers: { cookie: cookie.join("; ") } });
  expect(await page.text()).toContain("Joined Acme");
}

/** Installs Mail as the person does, with their own account in it. */
export async function installOwnMail({ host, done }: CompanyHome) {
  const { result } = (await done({
    type: "plugins.install",
    source: { kind: "catalog", catalogId: "mail" },
  })) as { result: { pluginId: string } };
  const { pluginId } = result;
  const target = { pluginId, requirement: "mail", scope: "user" };
  const review = await testRpcData(host.origin, "plugins.account.review", target as never, {
    headers: host.ownerHeaders,
  });
  await done({
    type: "plugins.account.create",
    provider: review.requirement.provider,
    method: "key",
    fields: { token: "own-secret" },
    link: { ...target, consent: review.consent },
  });
  return { pluginId, target, consent: review.consent };
}
