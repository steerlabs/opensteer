import { migrateToLatest } from "@opensteer/database";
import {
  emptyPublicSchema,
  loadReleasedHome,
} from "@opensteer/database/test-support/released-home";
import { sql } from "kysely";
import { afterEach, expect, it } from "vitest";
import { homeMigrationNames } from "../runtime/home-migrations.js";
import { closeAll, emptyDatabase, firstArchive, shape, upTo } from "./own-tables.test-support.js";

const wholeLoopMs = 300_000;

afterEach(closeAll);

it(
  "makes the tables that an older Home has, at every step since there are archives",
  async () => {
    const releases = ["0046", "0.1.808"] as const;
    const made = await emptyDatabase();
    await sql.raw(emptyPublicSchema()).execute(made.database);
    const older = await Promise.all(
      releases.map(async (release) => {
        const { database, url } = await emptyDatabase();
        await loadReleasedHome(url, release);
        return { database, release };
      }),
    );
    const steps = (await homeMigrationNames()).filter((name) => name >= firstArchive);
    expect(steps[0]).toBe(firstArchive);
    const differs: Record<string, unknown> = {};
    for (const step of steps) {
      await Promise.all(
        [made, ...older].map(({ database }) => migrateToLatest(database, upTo(step))),
      );
      const ours = new Set(await shape(made.database));
      for (const { database, release } of older) {
        const others = (await shape(database)).filter((line) => !ours.has(line));
        if (others.length > 0) differs[`${release} at ${step}`] = others;
      }
    }
    expect(differs).toEqual({});
  },
  wholeLoopMs,
);
