import { PluginAgentStore, PluginRegistryStore } from "@opensteer/database";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { PluginOwnerApi, type PluginOwnerApiOptions } from "../plugins/plugin-owner-api.js";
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
integration("a plugin's tab opens from its canonical page record", () => {
  it("opens a sandbox page, refuses Off and pageless plugins and a moved page, and shows a stopped server", async () => {
    const f = await tabDatabaseFixture();
    const registry = new PluginRegistryStore(f.database);
    const plugin = async (
      name: string,
      version: {
        readonly pageSource: "pages" | "server" | "sandbox" | null;
        readonly server?: object;
        readonly sandbox?: object;
      },
    ) => {
      const id = `app_${randomUUID()}`;
      const now = new Date();
      await f.database.transaction().execute(async (tx) => {
        await tx
          .insertInto("pluginRegistryPlugins")
          .values({
            id,
            ownerId: f.ownerId,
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
          .insertInto("pluginRegistryVersions")
          .values({
            pluginId: id,
            version: 1,
            pages:
              version.pageSource === "pages" ? { sha256: "0".repeat(64), sizeBytes: 10 } : null,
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
      server: { kind: "http", page: true },
    });
    await new PluginAgentStore(f.database).setAccess(f.ownerId, off, "off");
    const owner = new PluginOwnerApi({
      registry,
      published: {
        registry,
        apps: {
          read: async (_owner: unknown, appId: string) => {
            expect(appId).toBe(stopped);
            return {
              computerId: f.runnerId,
              state: "stopped",
              server: { desiredState: "stopped", lastError: null },
            };
          },
        },
      },
    } as unknown as PluginOwnerApiOptions);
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
      plugins: { page: (ownerId, pluginId) => owner.pageState(ownerId, pluginId) },
      computer: async (ownerId, id, db) => ({
        ...(await tabComputer(ownerId, id, db)),
        connected: true,
      }),
      canRead: canReadTab,
      readAuthority: tabReadAuthority,
      canReadTask: async () => true,
      authorize: authorizeTabTarget,
      authorizeMembership: authorizeTabActor,
      onError: (error) => {
        throw error;
      },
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
            .updateTable("pluginRegistryPlugins")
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
    } finally {
      tabs.dispose();
    }
  });
});
