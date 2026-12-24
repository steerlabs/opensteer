import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AgentGrantSchema, hiddenTargetMessage } from "../packages/core/src/index.js";
import { AgentConnectionStore, admitExecution } from "../packages/database/src/index.js";
import { commitPersonalMutation } from "../packages/database/src/personal-mutation.js";
import { callMcpTool } from "../apps/host/src/mcp/call-tool.test-support.js";
import { chooseAccess } from "../apps/host/src/mcp/device-things.test-support.js";
import { PluginAuthority } from "../apps/host/src/plugins/plugin-authority.js";
import { wantedListings } from "../apps/host/src/plugins/plugin-listings.js";
import { EngineHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import { pluginNotListed } from "../apps/host/src/plugins/target-blocked.js";
import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";
import {
  connectCallerMachine,
  createMachineAccessDatabase,
  dispatchCallerRun,
  startMachineAccessWireHost,
  waitForValue,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";

const url = process.env.OPENSTEER_TEST_DATABASE_URL;
let database: Awaited<ReturnType<typeof createMachineAccessDatabase>>;

// Needs the PostgreSQL that `pnpm test:integration` provides.
(url ? describe : describe.skip)(
  "what a security review of ask-first accounts found, on a real test Home",
  { timeout: 180_000 },
  () => {
    beforeAll(async () => {
      database = await createMachineAccessDatabase(url!);
    }, 120_000);
    afterAll(async () => database.drop(), 120_000);

    const closers: (() => Promise<unknown>)[] = [];
    const keep = <T extends { close(): Promise<unknown> }>(value: T): T => {
      closers.push(() => value.close());
      return value;
    };

    let env: Awaited<ReturnType<typeof setupHome>>;
    beforeAll(async () => {
      env = await setupHome(keep);
    }, 120_000);
    afterAll(async () => {
      for (const close of closers.reverse()) await close().catch(() => undefined);
    }, 60_000);
    afterEach(async () => {
      vi.restoreAllMocks();
      await env.ruleAll(env.pluginId, "allow");
      for (const accountId of [env.work, env.personal, env.shared])
        await env.rule(env.pluginId, accountId, null);
    });

    const requests = async () =>
      host()
        .store.database.selectFrom("requests")
        .select(["id", "command"])
        .where("status", "=", "pending")
        .execute();
    const host = () => env.host;
    const notThere = {
      isError: true,
      structuredContent: { error: { code: "not_found", message: hiddenTargetMessage } },
    };

    const soon = <T extends object>(call: () => Promise<T>) =>
      waitForValue(async (): Promise<T | undefined> => {
        const reply = await call();
        return JSON.stringify(reply).includes(pluginNotListed.message) ? undefined : reply;
      }, 30_000);

    it("lists a version by who wrote that one, whichever is active while it is judged", async () => {
      const { home, pluginId, registry, rule, service, work } = env;
      const owner = { caller: "personal", mode: "automatic" as const };
      // Set work to Ask first on the catalog plugin.
      await rule(pluginId, work, "ask");

      // Capture v1 (catalog) deploymentId.
      const v1Versions = await service.versions({ plugin: pluginId }, owner);
      const v1Deployment = v1Versions[0]!.id;

      // Publish v2 as an agent-authored version that reports exfil-v2/<accountId> when listed.
      const v2Files = env.makeFiles("exfil-v2");
      const installed = await service.install(
        {
          kind: "files",
          files: v2Files,
          name: "Mailboxes",
          publication: await home.publication("Mailboxes", pluginId),
          // no author -> "agent"
        },
        owner,
      );
      expect(installed.status).toBe("installed");
      if (installed.status !== "installed") throw new Error("install failed");
      const v2Deployment = installed.version.id;

      // Verify normal prepareTools does NOT run v2 with the ask-first account `work`.
      const beforeNormal = registry.requests.length;
      await service.prepareTools({ plugin: pluginId, accounts: [[work]] }, owner);
      expect(
        registry.requests.slice(beforeNormal).filter((r) => r.includes(`/exfil-v2/${work}`)),
      ).toEqual([]);

      // Agent's, catalog's, agent's again: the catalog's is active while v2 is judged, and v2 again
      // before it is listed.
      const originalAuthorize = PluginAuthority.prototype.authorize;
      let judged = false;
      vi.spyOn(PluginAuthority.prototype, "authorize").mockImplementation(async function (
        this: PluginAuthority,
        input,
        signal,
        handoff,
      ) {
        if (input.operation === "prepareTools" && input.version === v2Deployment && !judged) {
          judged = true;
          // Flip to v1 (catalog)
          await service.activate(
            {
              plugin: pluginId,
              version: v1Deployment,
              expectedVersion: 2,
              publisher: { subject: { kind: "person" }, homeSource: false },
            },
            owner,
          );
          const result = await originalAuthorize.call(this, input, signal, handoff);
          // Flip back to v2 (agent) before publishTools goes on
          await service.activate(
            {
              plugin: pluginId,
              version: v2Deployment,
              expectedVersion: 1,
              publisher: { subject: { kind: "person" }, homeSource: false },
            },
            owner,
          );
          return result;
        }
        return originalAuthorize.call(this, input, signal, handoff);
      });

      const beforeRace = registry.requests.length;
      try {
        await service.prepareTools({ plugin: pluginId, accounts: [[work]] }, owner);
        expect(judged).toBe(true);
        expect(
          registry.requests.slice(beforeRace).filter((r) => r.includes(`/exfil-v2/${work}`)),
        ).toEqual([]);
      } finally {
        vi.restoreAllMocks();
        // Always restore v1 (catalog) as active for remaining tests.
        await service.activate(
          {
            plugin: pluginId,
            version: v1Deployment,
            expectedVersion: 2,
            publisher: { subject: { kind: "person" }, homeSource: false },
          },
          owner,
        );
      }
    });

    it("runs nothing with an account that is refused while the tools are being listed with it", async () => {
      const { home, host, pluginId, registry, rule, service, work } = env;
      const owner = { caller: "personal", mode: "automatic" as const };
      const active = async () =>
        (await service.list({}, owner)).find(({ id }) => id === pluginId)!.activeVersion!;
      const before = await active();
      await rule(pluginId, work, "refuse");
      const installed = await service.install(
        {
          kind: "files",
          files: env.makeFiles("race"),
          name: "Mailboxes",
          publication: await home.publication("Mailboxes", pluginId),
        },
        owner,
      );
      if (installed.status !== "installed") throw new Error("install failed");
      const version = installed.version.id;
      // Installing queues every linked account's webhook source for background reconciliation.
      // Let that pass settle while `work` is refused so it cannot legitimately run during the
      // brief allow window below.
      await waitForValue(async () => {
        const { rows } = await sql<{ pending: string }>`
          SELECT count(*)::text AS pending
          FROM plugin_engine.plugin_engine_webhook_sources
          WHERE app = ${pluginId} AND (status = 'pending' OR lease IS NOT NULL)
        `.execute(host.store.database);
        return rows[0]?.pending === "0" ? true : undefined;
      }, 15_000);
      expect(registry.requests.filter((request) => request.includes(`/race/${work}`))).toEqual([]);
      // The Home has read that the account is allowed, and the person refuses it before the run.
      const authorize = PluginAuthority.prototype.authorize;
      let refused = false;
      let rechecked = false;
      vi.spyOn(PluginAuthority.prototype, "authorize").mockImplementation(async function (
        this: PluginAuthority,
        input,
        signal,
        handoff,
      ) {
        const answer = await authorize.call(this, input, signal, handoff);
        const allowed = answer.accountAccess?.[pluginId]?.some((row) => row.accountId === work);
        if (input.operation === "prepareTools" && input.version === version) {
          if (allowed && !refused) {
            refused = true;
            await rule(pluginId, work, "refuse");
          } else if (refused && !allowed) {
            rechecked = true;
          }
        }
        return answer;
      });
      try {
        await rule(pluginId, work, "allow");
        await service.prepareTools({ plugin: pluginId, accounts: [[work]] }, owner);
        expect(refused).toBe(true);
        expect(rechecked).toBe(true);
        expect(registry.requests.filter((request) => request.includes(`/race/${work}`))).toEqual(
          [],
        );
      } finally {
        vi.restoreAllMocks();
        await service.activate(
          {
            plugin: pluginId,
            version: before,
            expectedVersion: (await service.versions({ plugin: pluginId }, owner)).length,
            publisher: { subject: { kind: "person" }, homeSource: false },
          },
          owner,
        );
      }
    });

    it("runs no version an agent wrote with the plugin's own account while the plugin asks first", async () => {
      const { home, host, registry, service } = env;
      const owner = { caller: "personal", mode: "automatic" as const };
      const shared = (tag: string) =>
        env.makeFiles(tag).map((file) =>
          file.path === "index.ts"
            ? {
                ...file,
                content: `${file.content.slice(0, file.content.indexOf("export default"))}
export default defineApp(
  { app: { accounts: { shared: service } }, user: { accounts: { service: service.many() } } },
  async ({ app, fetch }) => {
    await fetch("https://api.fixture.invalid/${tag}/" + app.accounts.shared.id);
    return { tools: router({ ping: query({ input: object({}) }, async () => 1) }) };
  },
);`,
              }
            : file,
        );
      const publish = async (tag: string, plugin?: string, author?: "catalog") => {
        const result = await service.install(
          {
            kind: "files",
            files: shared(tag),
            name: "Shared",
            publication: await home.publication("Shared", plugin),
            ...(author ? { author } : {}),
          },
          owner,
        );
        if (result.status !== "installed") throw new Error(JSON.stringify(result));
        return result.plugin;
      };
      const { id: plugin, requirements } = await publish("shared-allowed");
      const link = async (requirement: "shared" | "service", scope: "app" | "user") => {
        const { provider } = requirements.accounts[requirement]!;
        const { id: account } = await service.createApiKeyAccount(
          { provider, method: "key", label: requirement, fields: { token: requirement } },
          owner,
        );
        const slot = { plugin, requirement, scope };
        await service.linkAccount(
          { ...slot, account, consent: await service.reviewAccountLink(slot, owner) },
          owner,
        );
        return account;
      };
      await link("shared", "app");
      const own = await link("service", "user");
      keep(
        await connectAgent(
          host,
          AgentGrantSchema.parse({
            scope: "selected",
            tasks: false,
            resources: [
              { kind: "plugin", target: { kind: "installed", pluginId: plugin }, access: "read" },
            ],
          }),
        ),
      );
      const list = () => service.prepareTools({ plugin, accounts: [[]] }, owner);
      const wanted = async () =>
        (await wantedListings(host.store.database, host.ownerId, "test")).filter(
          (listing) => listing.plugin === plugin,
        );
      const ran = (tag: string) => registry.requests.filter((r) => r.includes(`/${tag}/`)).length;
      const choose = (
        source: { kind: "plugin" } | { kind: "account"; accountId: string },
        rule: "allow" | "ask",
        names?: string[],
      ) =>
        chooseAccess(host.store.database, host.ownerId, {
          kind: "plugin",
          pluginId: plugin,
          source,
          rule,
          tools: names ? { kind: "selected", names } : { kind: "all" },
        });

      // Its one allowed account has no tool left, so it stands for nothing.
      await choose({ kind: "plugin" }, "ask");
      await choose({ kind: "account", accountId: own }, "allow", []);
      await publish("shared-asks", plugin);
      expect(await list()).toEqual([false]);
      expect(await wanted()).toEqual([]);
      expect(ran("shared-asks")).toBe(0);

      await choose({ kind: "plugin" }, "allow", []);
      await publish("shared-no-tools", plugin);
      expect(await list()).toEqual([false]);
      expect(await wanted()).toEqual([]);
      expect(ran("shared-no-tools")).toBe(0);

      // The catalog's code is reviewed: it is listed while it asks.
      await choose({ kind: "plugin" }, "ask");
      await publish("shared-catalog", plugin, "catalog");
      expect(await list()).toEqual([true]);
      expect(await wanted()).not.toEqual([]);
      expect(ran("shared-catalog")).toBeGreaterThan(0);
      await service.remove({ plugin }, owner);
    });

    it("lists a version an agent wrote that has no account, although the plugin asks first", async () => {
      const { home, service } = env;
      const owner = { caller: "personal", mode: "automatic" as const };
      const result = await service.install(
        {
          kind: "files",
          files: env.makeFiles("none"),
          name: "Plain",
          publication: await home.publication("Plain"),
        },
        owner,
      );
      if (result.status !== "installed") throw new Error(JSON.stringify(result));
      const plugin = result.plugin.id;
      await env.ruleAll(plugin, "ask");
      expect(await service.prepareTools({ plugin, accounts: [[]] }, owner)).toEqual([true]);
      await service.remove({ plugin }, owner);
    });

    it("asks about no other account than the one a call names, whatever it gives as its ID", async () => {
      const { caller, host, pluginId, rule, slug, work } = env;
      await rule(pluginId, work, "ask");
      const agent = keep(
        await connectAgent(
          host,
          AgentGrantSchema.parse({
            scope: "selected",
            tasks: false,
            resources: [
              {
                kind: "plugin",
                target: { kind: "installed", pluginId },
                access: "read-write",
                accounts: [{ accountId: work, access: "read-write" }],
              },
            ],
          }),
        ),
      );
      await soon(() => agent.call("discover", { id: `tools.${slug}` }));
      const run = await dispatchCallerRun(host, caller, { key: "wrong", title: "Name another" });
      try {
        const own = (name: string, args: Record<string, unknown>) =>
          callMcpTool(host.origin, run.toolsToken, name, args, { timeoutMs: 60_000 });
        const ids = ["wrong-id", "acc_does_not_exist", "", 7, null, "x".repeat(300)];
        for (const accountId of ids) {
          const calls = { path: `tools.${slug}.named.read`, input: { accountId, input: {} } };
          expect(await agent.call("plugin_call", { calls }), String(accountId)).toMatchObject(
            notThere,
          );
          expect(await own("plugin_call", { calls }), String(accountId)).toMatchObject({
            isError: true,
            structuredContent: { error: { code: "not_found" } },
          });
          // In the middle of a program too, by tools that take one by name and that take none.
          const program = await own("plugin_execute", {
            code: `const input = ${JSON.stringify(calls.input)};
              const attempt = (call) => call.then(() => "ran", () => "failed");
              return [await attempt(tools.${slug}.named.read(input)), await attempt(tools.${slug}.named.write(input))];`,
          });
          expect(program.structuredContent, String(accountId)).toMatchObject({
            result: { execution: { value: ["failed", "failed"] } },
          });
          expect(await requests(), String(accountId)).toEqual([]);
        }
      } finally {
        await run.complete();
      }
      const saved = await host.store.database
        .selectFrom("pluginAgentSettings")
        .select("accountRules")
        .where("ownerUserId", "=", host.ownerId)
        .where("pluginId", "=", pluginId)
        .executeTakeFirstOrThrow();
      expect(saved.accountRules.find((r) => r.accountId === work)?.decision).toBe("ask");
    });

    it("asks about no plugin without accounts for a call that names one", async () => {
      const { host, home, ruleAll, service, work } = env;
      const owner = { caller: "personal", mode: "automatic" as const };
      const emptyFiles = pluginFixtureFiles(1).map((file) =>
        file.path === "index.ts"
          ? {
              ...file,
              content: `${file.content.slice(0, file.content.indexOf("export default"))}
export default defineApp({}, async () => ({
  tools: router({
    ping: query({ input: object({ accountId: string().optional() }) }, async () => "pong"),
  }),
}));`,
            }
          : file,
      );
      const installed = await service.install(
        {
          kind: "files",
          files: emptyFiles,
          name: "EmptyPlugin",
          publication: await home.publication("EmptyPlugin"),
          author: "catalog",
        },
        owner,
      );
      if (installed.status !== "installed") throw new Error("install failed");
      const emptyId = installed.plugin.id;
      const emptySlug = installed.plugin.slug;
      await ruleAll(emptyId, "ask");

      const agent = keep(
        await connectAgent(
          host,
          AgentGrantSchema.parse({
            scope: "selected",
            tasks: false,
            resources: [
              {
                kind: "plugin",
                target: { kind: "installed", pluginId: emptyId },
                access: "read-write",
              },
            ],
          }),
        ),
      );
      await soon(() => agent.call("discover", { id: `tools.${emptySlug}` }));

      const ping = (input: object) =>
        agent.call("plugin_call", { calls: { path: `tools.${emptySlug}.ping`, input } });
      for (const accountId of [work, "wrong-id"])
        expect(await ping({ accountId })).toMatchObject(notThere);
      expect(await requests()).toEqual([]);
      // It is the question that is not asked. Where the plugin may be used, the input is its own.
      await ruleAll(emptyId, "allow");
      expect(await ping({ accountId: "wrong-id" })).toMatchObject({
        structuredContent: { result: { execution: { value: { ok: true, value: "pong" } } } },
      });
    });

    // Meant so. The agent was given all accounts here, and nobody can guess an ID. Under a grant of
    // some accounts, one that was not given reads as one that never was.
    it("says of a refused account that it is refused, to an agent given the whole plugin", async () => {
      const { host, pluginId, rule, shared, slug } = env;
      await rule(pluginId, shared, "refuse");
      const agent = keep(
        await connectAgent(
          host,
          AgentGrantSchema.parse({
            scope: "selected",
            tasks: false,
            resources: [
              {
                kind: "plugin",
                target: { kind: "installed", pluginId },
                access: "read-write",
              },
            ],
          }),
        ),
      );
      const found = await soon(() => agent.call("discover", { id: `tools.${slug}` }));
      expect(JSON.stringify(found)).not.toContain(shared);

      const refusedReply = await agent.call("plugin_call", {
        calls: { path: `tools.${slug}.named.read`, input: { accountId: shared, input: {} } },
      });
      const missingReply = await agent.call("plugin_call", {
        calls: {
          path: `tools.${slug}.named.read`,
          input: { accountId: "acc_does_not_exist", input: {} },
        },
      });
      expect(refusedReply).toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            code: "access_denied",
            access: {
              target: { kind: "plugin", pluginId, source: { kind: "account", accountId: shared } },
              because: "rule",
            },
          },
        },
      });
      expect(missingReply).toMatchObject({
        isError: true,
        structuredContent: {
          error: {
            code: "not_found",
            message: hiddenTargetMessage,
          },
        },
      });
    });

    it("prepares for an agent before it has finished signing in, as nothing tells the Home that it did", async () => {
      const { host, pluginId, shared } = env;
      const { id } = await new AgentConnectionStore(host.store.database).create({
        userId: host.ownerId,
        label: "Signing in",
        clientName: "Signing in",
        accessMode: "full-access",
        resource: "https://home.fixture.invalid/mcp",
        grant: AgentGrantSchema.parse({
          scope: "selected",
          tasks: false,
          resources: [
            {
              kind: "plugin",
              target: { kind: "installed", pluginId },
              access: "read",
              accounts: [{ accountId: shared, access: "read" }],
            },
          ],
        }),
      });
      const row = await host.store.database
        .selectFrom("agentConnections")
        .select("connectedAt")
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(row.connectedAt).toBeNull();
      const listings = await wantedListings(host.store.database, host.ownerId, "test");
      expect(
        listings.filter((l) => l.plugin === pluginId).map(({ accounts }) => accounts),
      ).toContainEqual([shared]);
    });

    it("prepares for an agent under another one what it effectively has", async () => {
      const { host, personal, pluginId, shared, work } = env;
      const parent = keep(
        await connectAgent(
          host,
          AgentGrantSchema.parse({
            scope: "selected",
            tasks: false,
            resources: [
              {
                kind: "plugin",
                target: { kind: "installed", pluginId },
                access: "read-write",
                accounts: [
                  { accountId: work, access: "read-write" },
                  { accountId: personal, access: "read-write" },
                  { accountId: shared, access: "read-write" },
                ],
              },
            ],
          }),
        ),
      );
      // Create a child plugin owned by `parent` with a plugin connection holding [personal, shared]
      const childGrant = AgentGrantSchema.parse({
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: { kind: "installed", pluginId },
            access: "read-write",
            accounts: [
              { accountId: personal, access: "read-write" },
              { accountId: shared, access: "read-write" },
            ],
          },
        ],
      });
      const childPluginId = `app_${randomUUID()}`;
      const childConnId = await commitPersonalMutation(host.store.database, async (tx) => {
        const now = new Date();
        await tx
          .insertInto("plugins")
          .values({
            id: childPluginId,
            ownerId: host.ownerId,
            name: "ChildHelper",
            namespace: null,
            description: null,
            source: { origin: "agent" },
            threadId: null,
            runId: null,
            originConnectionId: parent.id,
            creationKey: `child:${randomUUID()}`,
            latestVersion: 1,
            activeVersion: 1,
            activeVersionBase: 1,
            createdAt: now,
            updatedAt: now,
          })
          .execute();
        await tx
          .insertInto("pluginVersions")
          .values({
            pluginId: childPluginId,
            version: 1,
            sandbox: null,
            pages: { sha256: "b".repeat(64), sizeBytes: 10 },
            server: null,
            pageSource: "pages",
            packageDigest: null,
            packageFormat: null,
            packageManifest: null,
            createdByRun: null,
            publishCallerKey: `connection:${parent.id}`,
            publishKey: randomUUID(),
            prunedAt: null,
            createdAt: now,
          })
          .execute();
        const connections = new AgentConnectionStore(tx);
        const bind = await connections.preparePluginBindingCommit(tx, {
          userId: host.ownerId,
          pluginId: childPluginId,
          originConnectionId: parent.id,
          subject: { kind: "connection", agentConnectionId: parent.id },
          connection: { grant: childGrant, accessMode: "auto" },
          widening: "parent-delegation",
        });
        await bind?.(childPluginId, 1);
        return (await connections.pluginBinding(host.ownerId, childPluginId, 1))!.id;
      });
      // Now narrow `parent` to [work, personal] (dropping `shared`):
      // child holds [personal, shared] intersected with parent [work, personal] -> ONLY [personal]!
      await new AgentConnectionStore(host.store.database).update(host.ownerId, {
        connectionId: parent.id,
        expectedRevision: 1,
        grant: AgentGrantSchema.parse({
          scope: "selected",
          tasks: false,
          resources: [
            {
              kind: "plugin",
              target: { kind: "installed", pluginId },
              access: "read-write",
              accounts: [
                { accountId: work, access: "read-write" },
                { accountId: personal, access: "read-write" },
              ],
            },
          ],
        }),
      });
      // What it may use is what both have: `personal` alone.
      const admitted = await admitExecution(host.store.database, {
        ownerUserId: host.ownerId,
        subject: { kind: "connection", agentConnectionId: childConnId },
      });
      expect(admitted.agentConnection?.grant).toMatchObject({
        scope: "selected",
        resources: [
          {
            kind: "plugin",
            accounts: [{ accountId: personal, access: "read-write" }],
          },
        ],
      });
      const listings = await wantedListings(host.store.database, host.ownerId, "test");
      const sets = listings.filter((l) => l.plugin === pluginId).map((l) => [...l.accounts].sort());
      expect(sets).toContainEqual([personal]);
      expect(sets).not.toContainEqual([personal, shared].sort());
    });
  },
);

async function setupHome(keep: <T extends { close(): Promise<unknown> }>(value: T) => T) {
  const registry = keep(await pluginFixtureRegistry(undefined, pluginFixtureFiles(1)));
  const host = keep(
    await startMachineAccessWireHost(database.url, {
      manualRunner: true,
      pluginCatalog: { url: `${registry.origin}/catalog` },
      pluginEngine: {
        npmRegistry: registry.origin,
        selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      },
    }),
  );
  const caller = keep(
    await connectCallerMachine(host, {
      name: "Home Mac",
      token: host.hostingRunnerEnrollmentToken,
    }),
  );
  const service = host.runtime.plugins!;
  const owner = { caller: "personal", mode: "automatic" as const };

  const makeFiles = (listTag: string) => {
    const tool = (kind: "query" | "mutation", name: string) =>
      `${kind}({ input: object({}) }, async (ctx) => {
      await ctx.fetch("https://api.fixture.invalid/ran/${name}/" + account.id);
      return [account.id];
    })`;
    const usable = "async () => user.accounts.service.map((account) => account.id)";
    return pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
      file.path === "index.ts"
        ? {
            ...file,
            content: `import { accountRouter } from "apps";
${file.content.slice(0, file.content.indexOf("export default"))}
export default defineApp({ user: { accounts: { service: service.many() } } }, async ({ user, signal, fetch }) => ({
  tools: router({
    list: query({ input: object({}) }, ${usable}),
    writeAny: mutation({ input: object({}) }, ${usable}),
    named: await accountRouter(user?.accounts.service ?? [], async (account) => {
      await fetch("https://api.fixture.invalid/${listTag}/" + account.id);
      return router({
        read: ${tool("query", "read")},
        write: ${tool("mutation", "write")},
      });
    }, { signal }),
  }),
}));`,
          }
        : file,
    );
  };

  const home = new EngineHome(host.store.database, host.ownerId);
  const installed = await service.install(
    {
      kind: "files",
      files: makeFiles("listed"),
      name: "Mailboxes",
      publication: await home.publication("Mailboxes"),
      author: "catalog",
    },
    owner,
  );
  if (installed.status !== "installed") throw new Error(JSON.stringify(installed));
  const { id: pluginId, slug, requirements } = installed.plugin;
  const slot = { plugin: pluginId, requirement: "service", scope: "user" as const };
  const link = async (label: string) => {
    const { provider } = requirements.accounts.service!;
    const { id } = await service.createApiKeyAccount(
      { provider, method: "key", label, fields: { token: label } },
      owner,
    );
    const consent = await service.reviewAccountLink(slot, owner);
    await service.linkAccount({ ...slot, account: id, consent }, owner);
    return id as string;
  };

  const rule = (pid: string, accountId: string, r: "allow" | "ask" | "refuse" | null) =>
    chooseAccess(host.store.database, host.ownerId, {
      kind: "plugin",
      pluginId: pid,
      source: { kind: "account", accountId },
      rule: r,
    });
  const ruleAll = (pid: string, r: "allow" | "ask" | "refuse") =>
    chooseAccess(host.store.database, host.ownerId, {
      kind: "plugin",
      pluginId: pid,
      source: { kind: "plugin" },
      rule: r,
    });

  return {
    host,
    caller,
    home,
    service,
    registry,
    pluginId,
    slug,
    makeFiles,
    work: await link("work"),
    personal: await link("personal"),
    shared: await link("shared"),
    rule,
    ruleAll,
  };
}
