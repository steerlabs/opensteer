import { createDatabase, migrateToLatest } from "@opensteer/database";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { seedPersonalFixture } from "@opensteer/database/test-support/personal";
import { defaultPlugins } from "@opensteer/plugin-engine-catalog/defaults";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { beforePluginCutover } from "@opensteer/database/test-support/migrations";
import { emptyPublicSchema } from "@opensteer/database/test-support/released-home";
import {
  checkDeploymentUpdate,
  prepareRestoredDeployment,
} from "../transfer/deployment-transfer.js";
import { privateMachineHostConfig } from "./private-machine-host.test-support.js";

it.for(["an upgraded", "a restored"])(
  "gives %s Home's Mac the plugins this Host carries, each at the catalog's own version",
  async (home, test) => {
    const clone = await cloneTestDatabase("host");
    test.onTestFinished(() => clone.drop());
    const database = createDatabase({ connectionString: clone.url });
    test.onTestFinished(() => database.destroy());
    await sql.raw(emptyPublicSchema()).execute(database);
    await migrateToLatest(database, beforePluginCutover);
    await seedPersonalFixture(database, "/tmp/home-migrations");
    await sql`update devices set platform = 'macos'`.execute(database);
    const config = privateMachineHostConfig(4_000, "/tmp/home-migrations", clone.url);
    if (home === "an upgraded") {
      expect(await checkDeploymentUpdate(config)).toBe("changed");
      expect(await checkDeploymentUpdate(config)).toBe("unchanged");
    } else await prepareRestoredDeployment(config);

    const carried = defaultPlugins.flatMap(({ entry, document }) =>
      "server" in document && "permissions" in entry ? [{ entry, document }] : [],
    );
    const plugins = await database
      .selectFrom("plugins as plugin")
      .innerJoin("pluginVersions as version", "version.pluginId", "plugin.id")
      .select(["plugin.name", "plugin.source", "version.server"])
      .execute();
    expect(plugins).toHaveLength(carried.length);
    expect(plugins).toEqual(
      expect.arrayContaining(
        carried.map(({ entry, document }) => ({
          name: entry.name,
          source: {
            origin: "catalog",
            id: entry.id,
            installed: { version: 1, digest: entry.sha256 },
          },
          server: {
            ...document.server,
            tools: document.tools,
            permissions: entry.permissions,
          },
        })),
      ),
    );
    expect(await database.selectFrom("pluginServers").select("retired").execute()).toEqual(
      carried.map(() => ({ retired: false })),
    );
  },
);
