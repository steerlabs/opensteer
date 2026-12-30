import { createStoreFixture } from "@opensteer/database/test-support/store";
import { DiskTooFullError } from "@opensteer/deployment-archive";
import { sql } from "kysely";
import { afterEach, expect, it, vi } from "vitest";
import { restoreArchivedDatabase } from "./own-tables.js";
import { closeAll, dumpOf, emptyDatabase, folder } from "./own-tables.test-support.js";
import { postgresTools } from "./postgres-tools.test-support.js";

afterEach(closeAll);

it("ends before the database's disk is full", async () => {
  const MiB = 1024 * 1024;
  const work = await folder();
  const binDirectory = await postgresTools(work);
  const fixture = await createStoreFixture();
  await sql`insert into auth_rate_limits (id, key, count, last_request)
    select n::text, n::text, 1, 1 from generate_series(1, 2000000) n`.execute(fixture.database);
  const dump = await dumpOf(fixture.databaseUrl, work, binDirectory);
  const target = await emptyDatabase();
  const size = async () =>
    Number(
      (
        await sql<{
          bytes: string;
        }>`select pg_database_size(current_database())::text as bytes`.execute(target.database)
      ).rows[0]!.bytes,
    );
  const before = await size();
  let most = 0;
  await expect(
    restoreArchivedDatabase({
      binDirectory,
      databaseUrl: target.url,
      dump,
      folder: work,
      free: async () => {
        most = Math.max(most, (await size()) - before);
        // 256 MB always stay free, and here are 48 more.
        return { bytes: 304 * MiB - most, entries: Number.POSITIVE_INFINITY };
      },
    }),
  ).rejects.toThrow(DiskTooFullError);
  expect(most).toBeGreaterThan(30 * MiB);
  expect(most).toBeLessThan(72 * MiB);
}, 120_000);

it("has the server give up an index at once when its disk fills", async () => {
  const work = await folder();
  const binDirectory = await postgresTools(work);
  const fixture = await createStoreFixture();
  await sql`insert into auth_rate_limits (id, key, count, last_request)
    select md5(n::text), md5(n::text), 1, 1 from generate_series(1, 3000000) n`.execute(
    fixture.database,
  );
  const target = await emptyDatabase();
  const indexing = async () =>
    (
      await sql<{ count: number }>`select count(*)::int as count from pg_stat_activity
        where datname = current_database() and pid <> pg_backend_pid() and state = 'active'
          and query ~* '^\\s*(create (unique )?index|alter table .* add constraint)'`.execute(
        target.database,
      )
    ).rows[0]!.count;
  let begun = false;
  await expect(
    restoreArchivedDatabase({
      binDirectory,
      databaseUrl: target.url,
      dump: await dumpOf(fixture.databaseUrl, work, binDirectory),
      folder: work,
      free: async () => {
        begun ||= (await indexing()) > 0;
        const left = begun ? 0 : Number.POSITIVE_INFINITY;
        return { bytes: left, entries: Number.POSITIVE_INFINITY };
      },
    }),
  ).rejects.toThrow(DiskTooFullError);
  expect(begun).toBe(true);
  // Three million keys take the server longer than this.
  await vi.waitFor(async () => expect(await indexing()).toBe(0), { timeout: 700, interval: 50 });
}, 180_000);
