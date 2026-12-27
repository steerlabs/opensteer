import { ofNoCompany } from "@opensteer/database/test-support/company";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDatabase,
  migrateToLatest,
  PluginServerStore,
  PluginStore,
} from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { pluginPartsTestMigrationProvider } from "@opensteer/database/test-support/migrations";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import type { DefaultPlugin } from "@opensteer/plugin-engine-catalog/defaults";
import {
  CatalogUnavailable,
  type CatalogFeed,
  type CatalogIndex,
  type CatalogLocal,
} from "@opensteer/plugin-engine-catalog/feed";
import { expect, it, type TestContext } from "vitest";
import {
  addMac,
  appLaunch,
  calendarTools,
  FakeMacs,
  macPluginParts,
} from "./parts/mac-app.test-support.js";
import { PluginCatalog } from "./plugin-catalog.js";
import { pluginComputers } from "./plugin-computers.js";
import { PluginPublisher, type PluginPublisherOptions } from "./plugin-publisher.js";
import { PluginUpdater } from "./plugin-updater.js";

/** Calendar as a Host or an index has it, with the app of that build. */
const calendar = (build: number) => {
  const entry: CatalogLocal = {
    id: "apple-calendar",
    name: "Calendar",
    description: "Calendars on a Mac",
    icons: [],
    platforms: ["macos"],
    minimumOS: "14.0",
    permissions: ["calendars"],
    size: 1_000,
    source: `local/apple-calendar/${build}.json`,
    sha256: String(build).repeat(64),
  };
  const server = { kind: "app", platforms: ["macos"], launch: appLaunch(build) };
  const document = { package: "@opensteer-plugins/apple-calendar", server, tools: calendarTools };
  return { entry, document } as unknown as Extract<
    DefaultPlugin,
    { document: { server: unknown } }
  > & {
    entry: CatalogLocal;
  };
};

/** The real catalog, publisher and updater over fake Macs, by a Host that carries build 1. */
async function calendarHome(test: TestContext) {
  const clone = await cloneTestDatabase("host");
  const database = ofNoCompany(createDatabase({ connectionString: clone.url }));
  const directory = await mkdtemp(join(tmpdir(), "plugin-defaults-"));
  test.onTestFinished(async () => {
    await database.destroy();
    await clone.drop();
    await rm(directory, { recursive: true, force: true });
  });
  await migrateToLatest(database, pluginPartsTestMigrationProvider());
  const { userId: owner, runnerId } = await seedPersonalFixture(database, "/tmp/plugin-defaults");
  await database.updateTable("devices").set({ platform: "macos" }).execute();

  const site = { online: false, newest: calendar(2), documents: 0 };
  const index = (): CatalogIndex => ({
    version: 1,
    epoch: 1,
    apps: [],
    local: [site.newest.entry],
  });
  const whenOnline = async <T>(answer: () => T) => {
    if (!site.online) throw new CatalogUnavailable("offline");
    return answer();
  };
  const catalog = new PluginCatalog(
    {
      kept: async () => index(),
      read: () => whenOnline(index),
      document: () => whenOnline(() => ((site.documents += 1), site.newest.document)),
      address: (path: string) => path,
    } as unknown as CatalogFeed,
    [calendar(1)],
  );
  const plugins = new PluginStore(database);
  const part = macPluginParts(database, new FakeMacs(calendarTools));
  test.onTestFinished(() => part.close());
  const errors: unknown[] = [];
  const onError = (error: unknown) => void errors.push(error);
  const computers: PluginPublisherOptions["computers"] = (user, platforms) =>
    pluginComputers(database, user, platforms);
  const publisher = new PluginPublisher({
    database,
    plugins,
    pages: {} as PluginPublisherOptions["pages"],
    sandbox: {} as PluginPublisherOptions["sandbox"],
    server: part,
    hosting: { endVisits: () => {}, removed: async () => {} },
    catalog,
    computers,
    agentHome: async () => {
      throw new Error("Nothing here is read from Agent home");
    },
    deviceRunner: async () => undefined,
    revoked: () => {},
    changed: () => {},
    onError,
  });
  const updater = new PluginUpdater({
    catalog,
    plugins,
    publisher,
    server: part,
    computers,
    working: async () => false,
    serialize: (_id, work) => work(),
    changed: () => {},
    directory,
    releaseVersion: "1.0.0",
    onError,
  });
  test.onTestFinished(() => updater.close());
  return {
    site,
    errors,
    plugins,
    publisher,
    owner,
    runnerId,
    otherMac: () => addMac(database, runnerId, "Other Mac"),
    look: async () => {
      updater.check();
      await updater.idle();
    },
    /** Calendar as the Home has it now: the build it chose, and the build on each Mac. */
    installed: async () => {
      const [plugin, ...more] = await plugins.fromCatalog(owner);
      expect(more).toEqual([]);
      const build = (from: unknown) => (from as { launch: { build: number } }).launch.build;
      const rows = await new PluginServerStore(database).installations(owner, plugin!.id);
      return {
        chosen: build((await plugins.get(owner, plugin!.id))!.version!.server),
        macs: Object.fromEntries(rows.map((row) => [row.computerId, build(row.descriptor)])),
      };
    },
  };
}

it("puts a default on each Mac that joins while the catalog it once read is out of reach", async (test) => {
  const f = await calendarHome(test);
  // The Home knows of a newer Calendar and cannot get it: the Host carries one.
  await f.look();
  expect(await f.installed()).toEqual({ chosen: 1, macs: { [f.runnerId]: 1 } });
  // Another Mac gets the version the Home has.
  const other = await f.otherMac();
  await f.look();
  const both = { [f.runnerId]: 1, [other.runnerId]: 1 };
  expect(await f.installed()).toEqual({ chosen: 1, macs: both });
  // So does one the person names, by the catalog's ID.
  const third = await f.otherMac();
  await f.publisher.install(
    { owner: f.owner },
    {
      type: "plugins.install",
      source: { kind: "catalog", catalogId: "apple-calendar" },
      deviceId: third.deviceId,
      idempotencyKey: "third",
    },
  );
  const all = { ...both, [third.runnerId]: 1 };
  expect(await f.installed()).toEqual({ chosen: 1, macs: all });

  // The update waits for the catalog, and is one version for all of them.
  f.site.online = true;
  await f.look();
  expect(f.site.documents).toBe(1);
  // None is connected: each keeps the build it has until it is.
  expect(await f.installed()).toEqual({ chosen: 2, macs: all });
});
