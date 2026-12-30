import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { migrateToLatest } from "@opensteer/database";
import {
  loadReleasedHome,
  seedReleasedHomeTask,
} from "@opensteer/database/test-support/released-home";
import { sql } from "kysely";
import { afterEach, expect, it } from "vitest";
import { homeMigrationNames, homeMigrations } from "../runtime/home-migrations.js";
import { restoreArchivedDatabase } from "./own-tables.js";
import {
  closeAll,
  contents,
  dumpOf,
  emptyDatabase,
  firstArchive,
  folder,
  upTo,
} from "./own-tables.test-support.js";
import { postgresTools } from "./postgres-tools.test-support.js";

const wholeLoopMs = 300_000;

afterEach(closeAll);

it(
  "brings in all of an older Home, and takes it to this version",
  async () => {
    const work = await folder();
    const binDirectory = await postgresTools(work);
    const steps = (await homeMigrationNames()).filter((name) => name >= firstArchive);
    // The first that could write an archive, the last before this one, and some in between.
    const some = steps.filter((_, at) => at % 25 === 0 || at === steps.length - 2);
    for (const step of some) {
      const source = await emptyDatabase();
      await loadReleasedHome(source.url);
      await seedReleasedHomeTask(source.database, "An older Home");
      await migrateToLatest(source.database, upTo(step));
      const target = await emptyDatabase();
      const into = join(work, step);
      await mkdir(into);
      const restored = await restoreArchivedDatabase({
        binDirectory,
        databaseUrl: target.url,
        dump: await dumpOf(source.url, work, binDirectory),
        folder: into,
      });
      await restored.finish();
      await restored.check();
      expect(await contents(target.database), step).toEqual(await contents(source.database));
      await migrateToLatest(target.database, homeMigrations);
      const { rows } = await sql<{ title: string }>`select title from threads`.execute(
        target.database,
      );
      expect(rows, step).toContainEqual({ title: "An older Home" });
    }
  },
  wholeLoopMs,
);
