import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { applyDatabaseLook, DatabaseLooks } from "@opensteer/database/looks";
import { createStoreFixture } from "@opensteer/database/test-support/store";
import { dumpDatabase, postgresConnection } from "@opensteer/deployment-archive";
import { sql } from "kysely";
import { afterEach, expect, it } from "vitest";
import { NotOnlyOursError } from "./archived-rows.js";
import {
  assertOnlyOwnTables,
  DeploymentArchiveNeedsUpdateError,
  restoreArchivedDatabase,
} from "./own-tables.js";
import { closeAll, closing, dumpOf, emptyDatabase, folder } from "./own-tables.test-support.js";
import { postgresTools } from "./postgres-tools.test-support.js";

afterEach(closeAll);

it("says before a move begins what couldn't go with it", async () => {
  const work = await folder();
  const binDirectory = await postgresTools(work);
  const fixture = await createStoreFixture();
  const computer = { binDirectory, databaseUrl: fixture.databaseUrl };
  await assertOnlyOwnTables(computer);
  await sql`create table notes (id text primary key)`.execute(fixture.database);
  const refused = assertOnlyOwnTables(computer);
  await expect(refused).rejects.toThrow(NotOnlyOursError);
  await expect(refused).rejects.toThrow("something Opensteer didn't make (public.notes)");
  await sql`drop table notes; create sequence turns; select lo_create(0)`.execute(fixture.database);
  await expect(assertOnlyOwnTables(computer)).rejects.toThrow("(public.turns, large objects)");
}, 120_000);

it("lets two look at the same Home at once, and clears away what a power cut left", async () => {
  const work = await folder();
  const binDirectory = await postgresTools(work);
  const fixture = await createStoreFixture();
  const computer = { binDirectory, databaseUrl: fixture.databaseUrl };
  const { rows: named } = await sql<{ begins: string }>`select 'opensteer_tables_'
    || left(encode(sha256(current_database()::text::bytea), 'hex'), 16) || '_' as begins`.execute(
    fixture.database,
  );
  const { begins } = named[0]!;
  await sql.raw(`create database ${begins}00000000 template template0`).execute(fixture.database);
  await Promise.all([assertOnlyOwnTables(computer), assertOnlyOwnTables(computer)]);
  const { rows } = await sql`select datname from pg_database
    where starts_with(datname, ${begins})`.execute(fixture.database);
  expect(rows).toEqual([]);
}, 120_000);

it("refuses no Home for what a function or a comment says", async () => {
  const work = await folder();
  const binDirectory = await postgresTools(work);
  const fixture = await createStoreFixture();
  await sql
    .raw(
      `create function notes() returns void language plpgsql as $$ begin
CREATE TABLE public.notes (
    id text
);
end $$;
      comment on table auth_rate_limits is 'Once
CREATE TABLE public.others (
    id text'`,
    )
    .execute(fixture.database);
  const target = await emptyDatabase();
  const restored = await restoreArchivedDatabase({
    binDirectory,
    databaseUrl: target.url,
    dump: await dumpOf(fixture.databaseUrl, work, binDirectory),
    folder: work,
  });
  await restored.finish();
  await restored.check();
}, 120_000);

it("takes only the one format that a Home's dump has", async () => {
  const work = await folder();
  const binDirectory = await postgresTools(work);
  const fixture = await createStoreFixture();
  const { database, host, password, port, user } = postgresConnection(fixture.databaseUrl);
  const { stdout } = await promisify(execFile)(
    join(binDirectory, "pg_dump"),
    [
      `--host=${host}`,
      `--port=${port}`,
      `--username=${user}`,
      `--dbname=${database}`,
      "--format=tar",
    ],
    {
      encoding: "buffer",
      maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, ...(password === undefined ? {} : { PGPASSWORD: password }) },
    },
  );
  const dump = join(work, "tar.dump");
  await writeFile(dump, stdout);
  const target = await emptyDatabase();
  await expect(
    restoreArchivedDatabase({ binDirectory, databaseUrl: target.url, dump, folder: work }),
  ).rejects.toThrow(/pg_restore failed/u);
}, 120_000);

it("checks what a look brought as it checks the dump's own rows", async () => {
  const work = await folder();
  const binDirectory = await postgresTools(work);
  const fixture = await createStoreFixture();
  const { userId } = await fixture.startRunFixture("looks");
  const looks = await DatabaseLooks.open(fixture.databaseUrl);
  closing.push(() => looks.close());
  const dump = join(work, "first.dump");
  await looks.first((snapshot) =>
    dumpDatabase({
      binDirectory,
      connection: postgresConnection(fixture.databaseUrl),
      output: createWriteStream(dump),
      snapshot,
    }),
  );
  const lines: string[] = [];
  await looks.next(async (line) => void lines.push(line));
  const target = await emptyDatabase();
  const restored = await restoreArchivedDatabase({
    binDirectory,
    databaseUrl: target.url,
    dump,
    folder: work,
  });
  // The person goes, and all that names them stays.
  const end = JSON.parse(lines.pop()!) as { rows: Record<string, string> };
  end.rows["public.users"] = `${Number(end.rows["public.users"]) - 1}`;
  await applyDatabaseLook(
    target.url,
    [
      ...lines,
      JSON.stringify({ remove: "public.users", keys: [JSON.stringify([userId])] }),
      JSON.stringify(end),
    ],
    restored.tables,
  );
  await expect(restored.finish()).rejects.toThrow("violates foreign key constraint");
}, 120_000);

it("asks for an update where the rows say a newer Opensteer wrote them", async () => {
  const work = await folder();
  const binDirectory = await postgresTools(work);
  const fixture = await createStoreFixture();
  await sql`insert into kysely_migration (name, timestamp) values ('9999_later', 'now')`.execute(
    fixture.database,
  );
  const target = await emptyDatabase();
  await expect(
    restoreArchivedDatabase({
      binDirectory,
      databaseUrl: target.url,
      dump: await dumpOf(fixture.databaseUrl, work, binDirectory),
      folder: work,
    }),
  ).rejects.toThrow(DeploymentArchiveNeedsUpdateError);
}, 120_000);
