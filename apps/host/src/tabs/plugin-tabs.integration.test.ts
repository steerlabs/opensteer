import { chooseAccess } from "../mcp/device-things.test-support.js";
import { PluginAgentStore, pluginListLimit, PluginStore } from "@opensteer/database";
import { createId, tabsMaxPerOwner, workOwnerKey } from "@opensteer/core";
import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { PluginCatalogue } from "../plugins/plugin-catalogue.js";
import {
  PluginPages,
  pluginNoPageReason,
  pluginOffReason,
} from "../plugins/plugin-page-gateway.js";
import type { TabActor } from "./ports.js";
import {
  authorizeTabActor,
  authorizeTabTarget,
  canReadTab,
  tabComputer,
  tabReadAuthority,
} from "./tab-authority.js";
import { tabDatabaseFixture } from "./tab-service.integration.test-support.js";
import { TabService } from "./tab-service.js";

const integration = describe.skipIf(!process.env.OPENSTEER_TEST_DATABASE_URL);

/** A person's tabs over the plugins a test puts in the database, whose servers report `server`. */
async function pluginTabs(
  server: Pick<ConstructorParameters<typeof PluginCatalogue>[0]["server"], "online" | "observed">,
) {
  const f = await tabDatabaseFixture();
  const plugin = async (
    name: string,
    version: {
      readonly pageSource: "pages" | "server" | "sandbox" | null;
      readonly server?: object;
      readonly sandbox?: object;
    },
    ownerId = f.ownerId,
  ) => {
    const id = `app_${randomUUID()}`;
    const now = new Date();
    await f.database.transaction().execute(async (tx) => {
      await tx
        .insertInto("plugins")
        .values({
          id,
          ownerId,
          source: version.sandbox ? { kind: "engine" } : { kind: "app", computerId: f.runnerId },
          namespace: null,
          description: null,
          activeVersion: 1,
          activeVersionBase: null,
          originConnectionId: null,
          name,
          createdAt: now,
          updatedAt: now,
          threadId: null,
          runId: null,
          creationKey: null,
          latestVersion: 1,
        })
        .execute();
      await tx
        .insertInto("pluginVersions")
        .values({
          pluginId: id,
          version: 1,
          pages: version.pageSource === "pages" ? { sha256: "0".repeat(64), sizeBytes: 10 } : null,
          pageSource: version.pageSource,
          // Only the parts a page reads: a server's kind and a sandbox's page.
          server: (version.server ?? null) as never,
          sandbox: (version.sandbox ?? null) as never,
          packageDigest: null,
          packageFormat: null,
          packageManifest: null,
          createdByRun: null,
          publishCallerKey: null,
          publishKey: null,
          createdAt: now,
        })
        .execute();
    });
    return id;
  };
  const catalogue = new PluginCatalogue({
    plugins: new PluginStore(f.database),
    server: { ...server, refusal: () => undefined },
    hosting: { detail: async () => ({ share: null, hosted: null }) },
    settings: new PluginAgentStore(f.database),
    accounts: async () => new Map(),
  });
  const unused = async (): Promise<never> => {
    throw new Error("Unexpected native work");
  };
  const tabs = new TabService({
    store: f.tabs,
    devices: f.store,
    pages: {
      open: unused,
      state: async () => ({ state: "asleep", usedBy: [] }),
      activate: unused,
      bind: unused,
      closeViewers: async () => {},
    },
    nativeTargets: {
      resolveWindow: unused,
      windowState: async () => ({ state: "asleep", usedBy: [] }),
      phoneState: async () => ({ state: "asleep", usedBy: [] }),
      openOwnerView: unused,
      closeOwnerViews: async () => {},
      onTargetAcquired: () => () => {},
    },
    plugins: {
      page: (...asked) => catalogue.pageState(...asked),
      pages: (...asked) => catalogue.pageStates(...asked),
    },
    computer: async (ownerId, id, db) => ({
      ...(await tabComputer(ownerId, id, db)),
      connected: true,
    }),
    canRead: canReadTab,
    readAuthority: tabReadAuthority,
    readableWork: async (_actor, owners) => new Set(owners.map(workOwnerKey)),
    authorize: authorizeTabTarget,
    authorizeMembership: authorizeTabActor,
    onError: (error) => {
      throw error;
    },
  });
  return { f, plugin, catalogue, tabs, unused };
}

integration("a plugin's tab opens from its canonical page record", () => {
  it("opens a sandbox page, refuses Off and pageless plugins and a moved page, and shows a stopped server", async () => {
    // The stopped server is on a computer that is online and has reported nothing running.
    const { f, plugin, catalogue, tabs, unused } = await pluginTabs({
      online: () => true,
      observed: () => undefined,
    });
    const sandbox = await plugin("Sandbox page", {
      pageSource: "sandbox",
      sandbox: { deploymentId: "deployment-1", hasPage: true },
    });
    const pageless = await plugin("Tools only", {
      pageSource: null,
      sandbox: { deploymentId: "deployment-2", hasPage: false },
    });
    const off = await plugin("Turned off", { pageSource: "pages" });
    const moved = await plugin("Moved page", { pageSource: "pages" });
    const stopped = await plugin("Stopped server", {
      pageSource: "server",
      server: { kind: "start", page: true },
    });
    await chooseAccess(f.database, f.ownerId, {
      kind: "plugin",
      pluginId: off,
      source: { kind: "plugin" },
      rule: "refuse",
    });
    const actor: TabActor = { kind: "person", ownerId: f.ownerId };
    try {
      const opened = await tabs.open(actor, { kind: "plugin", pluginId: sandbox }, "sandbox");
      expect(opened.tab).toMatchObject({ kind: "plugin", title: "Sandbox page", state: "open" });
      await expect(
        tabs.open(actor, { kind: "plugin", pluginId: off }, "off"),
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        tabs.open(actor, { kind: "plugin", pluginId: pageless }, "pageless"),
      ).rejects.toMatchObject({ code: "not_found" });
      // A new activation lands between the page read and the tab's write.
      const authorize = tabs.options.authorize;
      tabs.options.authorize = async (who, target, tx) => {
        await authorize(who, target, tx);
        if (target.kind === "plugin" && !("id" in target))
          await tx
            .updateTable("plugins")
            .set((eb) => ({ activationGeneration: eb("activationGeneration", "+", 1) }))
            .where("id", "=", moved)
            .execute();
      };
      await expect(
        tabs.open(actor, { kind: "plugin", pluginId: moved }, "moved"),
      ).rejects.toMatchObject({ code: "conflict" });
      tabs.options.authorize = authorize;
      const server = await tabs.open(actor, { kind: "plugin", pluginId: stopped }, "stopped");
      expect(server.tab).toMatchObject({
        title: "Stopped server",
        state: "unavailable",
        unavailableCode: "plugin-stopped",
        unavailableReason: "This plugin's server is stopped.",
      });
      expect((await tabs.list(actor, {})).tabs.map((tab) => tab.title).sort()).toEqual([
        "Sandbox page",
        "Stopped server",
      ]);

      // Turning an already-open plugin Off projects `plugin-off`, distinct from `plugin-no-page`.
      expect(await catalogue.pageState(f.ownerId, off)).toEqual({
        name: "Turned off",
        state: "off",
      });
      expect(await catalogue.pageState(f.ownerId, pageless)).toBeNull();
      await chooseAccess(f.database, f.ownerId, {
        kind: "plugin",
        pluginId: sandbox,
        source: { kind: "plugin" },
        rule: "refuse",
      });
      tabs.pluginsChanged([sandbox]);
      expect(
        (await tabs.list(actor, {})).tabs.find((tab) => tab.tabId === opened.tab.tabId),
      ).toMatchObject({
        state: "unavailable",
        unavailableCode: "plugin-off",
        unavailableReason: "Set this plugin to Allow to open its page.",
      });

      // Turning it back on and dropping its page projects `plugin-no-page`.
      await chooseAccess(f.database, f.ownerId, {
        kind: "plugin",
        pluginId: sandbox,
        source: { kind: "plugin" },
        rule: "allow",
      });
      await f.database
        .updateTable("pluginVersions")
        .set({ pageSource: null })
        .where("pluginId", "=", sandbox)
        .execute();
      tabs.pluginsChanged([sandbox]);
      expect(
        (await tabs.list(actor, {})).tabs.find((tab) => tab.tabId === opened.tab.tabId),
      ).toMatchObject({
        state: "unavailable",
        unavailableCode: "plugin-no-page",
        unavailableReason: "This plugin has no page now.",
      });

      // `PluginPages.view` refuses with typed 404 reasons distinguishing Off from pageless/missing.
      const unusedSync = (): never => {
        throw new Error("Unexpected native work");
      };
      const pages = new PluginPages({
        catalogue,
        plugins: new PluginStore(f.database),
        assertOwner: async () => undefined,
        pages: { response: unused, errorResponse: unusedSync },
        server: { connect: unused },
        sandbox: { page: unused, readStream: unusedSync, discardStream: unusedSync },
      });
      await expect(pages.view(f.ownerId, off, "dark")).rejects.toMatchObject({
        code: "not_found",
        reason: pluginOffReason,
      });
      await expect(pages.view(f.ownerId, pageless, "dark")).rejects.toMatchObject({
        code: "not_found",
        reason: pluginNoPageReason,
      });
      await expect(pages.view(f.ownerId, `app_${randomUUID()}`, "dark")).rejects.toMatchObject({
        code: "not_found",
        reason: pluginNoPageReason,
      });
    } finally {
      tabs.dispose();
    }
  });

  it("answers for all plugins at once as for each alone, in one statement up to the inventory's limit", async () => {
    const states = new Map<string, "running" | "stopped" | "failed" | "starting">();
    const away = createId("runner");
    const { f, plugin, catalogue, tabs } = await pluginTabs({
      online: (computerId) => computerId !== away,
      observed: (installationId) => states.get(installationId),
    });
    const server = async (
      name: string,
      state?: "running" | "stopped" | "failed" | "starting",
      computerId = f.runnerId,
    ) => {
      const id = await plugin(name, {
        pageSource: "server",
        server: { kind: "start", page: true },
      });
      await f.database
        .insertInto("pluginServers")
        .values({
          pluginId: id,
          installationId: id,
          computerId,
          version: 1,
          port: null,
          generation: 1,
          desiredState: "running",
          lastError: null,
        })
        .execute();
      if (state) states.set(id, state);
      return id;
    };
    await sql`insert into runners select (jsonb_populate_record(null::runners,
      to_jsonb(runner) || jsonb_build_object('id', ${away}::text, 'name', 'Away', 'kind', 'local',
        'owner_kind', 'user', 'owner_user_id', ${f.ownerId}::text,
        'public_key_fingerprint', ${`sha256:key-${away}`}::text,
        'enrollment_token_hash', ${`sha256:${away}`}::text))).*
      from runners runner where id = ${f.runnerId}`.execute(f.database);
    const other = createId("user");
    await f.database
      .insertInto("users")
      .values({
        id: other,
        displayName: "Other",
        email: "other@example.test",
        emailVerified: true,
        image: null,
        disabledAt: null,
      })
      .execute();
    // Named against the order they are asked in: the inventory answers by name.
    const expected = new Map([
      [await server("Z running", "running"), { name: "Z running", state: "open" }],
      [await server("Y stopped", "stopped"), { name: "Y stopped", state: "stopped" }],
      [await server("X failed", "failed"), { name: "X failed", state: "failed" }],
      [await server("W starting", "starting"), { name: "W starting", state: "stopped" }],
      [await server("V away", "running", away), { name: "V away", state: "offline" }],
      [await plugin("U static", { pageSource: "pages" }), { name: "U static", state: "open" }],
      [
        await plugin("T sandbox", { pageSource: "sandbox", sandbox: { hasPage: true } }),
        { name: "T sandbox", state: "open" },
      ],
      [await plugin("S off", { pageSource: "pages" }), { name: "S off", state: "off" }],
      [await plugin("R no page", { pageSource: null, sandbox: { hasPage: false } }), null],
      [await plugin("Q being removed", { pageSource: "pages" }), null],
      [await plugin("P not theirs", { pageSource: "pages" }, other), null],
      [`app_${randomUUID()}`, null],
    ]);
    const ids = [...expected.keys()];
    await chooseAccess(f.database, f.ownerId, {
      kind: "plugin",
      pluginId: ids[7]!,
      source: { kind: "plugin" },
      rule: "refuse",
    });
    await f.database
      .updateTable("plugins")
      .set({ deleting: true })
      .where("id", "=", ids[9]!)
      .execute();

    let statements = 0;
    const counted = f.database.withPlugin({
      transformQuery: ({ node }) => {
        statements++;
        return node;
      },
      transformResult: async ({ result }) => result,
    });
    const ask = async (pluginIds: readonly string[]) => {
      statements = 0;
      const answers = await catalogue.pageStates(f.ownerId, pluginIds, counted);
      return { answers, statements };
    };
    const asked = await ask([...ids, ...ids]);
    expect([...asked.answers]).toEqual([...expected]);
    expect(asked.statements).toBe(1);
    for (const id of ids)
      expect(await catalogue.pageState(f.ownerId, id)).toEqual(expected.get(id));
    expect(await catalogue.pageStates(other, [ids[10]!, ids[5]!])).toEqual(
      new Map([
        [ids[10]!, { name: "P not theirs", state: "open" }],
        [ids[5]!, null],
      ]),
    );
    expect(await ask([])).toEqual({ answers: new Map(), statements: 0 });
    expect((await ask(ids.slice(0, 1))).statements).toBe(1);
    // More than one statement asks for: what each of them finds is answered.
    const gone = Array.from({ length: pluginListLimit - 1 }, () => `app_${randomUUID()}`);
    const many = await ask([ids[0]!, ...gone, ids[5]!]);
    expect(many.statements).toBe(2);
    expect(many.answers.size).toBe(pluginListLimit + 1);
    expect(many.answers.get(gone[0]!)).toBeNull();
    for (const id of [ids[0]!, ids[5]!]) expect(many.answers.get(id)).toEqual(expected.get(id));

    // The same through their tabs; one more is on a computer that was removed.
    const now = new Date();
    const computerId = await f.store.requireSelfDeviceId(f.runnerId);
    const removed = await plugin("Removed computer", { pageSource: "pages" });
    await f.database
      .insertInto("personalTabs")
      .values(
        [...ids, removed].map((pluginId) => ({
          id: createId("tab"),
          ownerId: f.ownerId,
          kind: "plugin" as const,
          computerId: pluginId === removed ? createId("device") : computerId,
          title: "Title when opened",
          pluginId,
          openedBy: sql<"person">`'"person"'::jsonb`,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .execute();
    try {
      const listed = await tabs.resourceTabs(f.ownerId, f.database, { limit: tabsMaxPerOwner });
      const shown = new Map(
        listed.map(({ tab }) => [tab?.pluginId, [tab?.title, tab?.unavailableCode ?? tab?.state]]),
      );
      const code = {
        open: "open",
        off: "plugin-off",
        stopped: "plugin-stopped",
        failed: "plugin-failed",
        offline: "computer-offline",
      };
      expect(shown).toEqual(
        new Map([
          ...[...expected].map(
            ([id, page]) =>
              [
                id,
                page
                  ? [page.name, code[page.state as keyof typeof code]]
                  : ["Title when opened", "plugin-no-page"],
              ] as const,
          ),
          [removed, ["Title when opened", "computer-removed"]],
        ]),
      );
    } finally {
      tabs.dispose();
    }
  });
});
