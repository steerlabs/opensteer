import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDatabase } from "@opensteer/database/connection";
import {
  applyDatabaseLook,
  DatabaseChangedShapeError,
  DatabaseLooks,
  type DatabaseLook,
} from "@opensteer/database/looks";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { withLockOrderMode } from "@opensteer/database/test-support/lock-order";
import { createStoreFixture } from "@opensteer/database/test-support/store";
import {
  ServedCopy,
  dumpDatabase,
  postgresConnection,
  type RoomLeftOptions,
} from "@opensteer/deployment-archive";
import type { DeploymentId } from "@opensteer/core";
import { sql } from "kysely";
import { Client } from "pg";
import { afterEach, expect, it, vi } from "vitest";
import { localCopy } from "../main-computer/move-copies.js";
import { openDump, openOwnDump, restoreRows } from "./archived-rows.js";
import { DatabaseAhead, restoreDatabaseAhead, type DatabaseLooksSent } from "./database-ahead.js";
import { readDumpHere } from "./dump-reader.js";
import { postgresTools } from "./postgres-tools.test-support.js";

// Each test saves a whole Home's database and reads it in, some three times: on a slow or busy
// computer that is more than the usual half minute of work.
vi.setConfig({ testTimeout: 240_000 });

const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close().catch(() => undefined);
});

/** One connection, which keeps the transaction it is told to begin. */
function connect(connectionString: string) {
  const database = createDatabase({
    connectionString,
    applicationName: "opensteer-looks-test",
    maxConnections: 1,
    // The pool ends a connection nobody used for ten seconds, and its transaction with it.
    idleTimeoutMs: 0,
  });
  closing.push(() => database.destroy());
  return {
    // The checker of the Home's lock order knows nothing of the table made here.
    query: async <Row>(text: string) =>
      (await withLockOrderMode("off", () => sql.raw<Row>(text).execute(database))).rows,
  };
}
type Connection = ReturnType<typeof connect>;

/** A table with one column of every kind that has to be written and read back exactly. */
const made = `create type mood as enum ('fine', 'so, so');
  create table made (
    part int, name text, primary key (part, name),
    loud text generated always as (upper(name)) stored,
    number bigint generated always as identity,
    slot int unique deferrable,
    place int unique,
    at timestamptz, for_ interval, exact double precision, money numeric, feeling mood,
    bytes bytea, tags text[], more jsonb
  )`;

/** Every table's rows, whatever their order, and every counter. */
async function contents(client: Connection): Promise<Record<string, unknown>> {
  const tables = await client.query<{ name: string }>(
    `select format('%I.%I', n.nspname, c.relname) as name from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where c.relkind = 'r' and c.relpersistence <> 't'
       and n.nspname not in ('pg_catalog', 'information_schema') order by 1`,
  );
  const all: Record<string, unknown> = {};
  for (const { name } of tables) {
    const rows = await client.query<{ row: string }>(
      `select t::text as row from ${name} t order by 1`,
    );
    all[name] = rows.map(({ row }) => row);
  }
  const counters = await client.query<{ name: string }>(
    "select format('%I.%I', schemaname, sequencename) as name from pg_sequences order by 1",
  );
  for (const { name } of counters)
    all[name] = await client.query(`select last_value, is_called from ${name}`);
  return all;
}

/** A Home that is in use, and an empty database beside it that gets its copy. */
async function setup() {
  const work = await realpath(await mkdtemp(join(tmpdir(), "opensteer-looks-")));
  closing.push(() => rm(work, { recursive: true, force: true }));
  const binDirectory = await postgresTools(work);
  const fixture = await createStoreFixture();
  await fixture.startRunFixture("looks");
  const source = connect(fixture.databaseUrl);
  await source.query(made);
  await source.query(`insert into made (part, name, slot, place, at, for_, exact, money, feeling, bytes, tags, more)
    values (1, 'plain', 1, 1, now(), '1 day 2.5 seconds', 0.1::float8 + 0.2, 1.10, 'fine', '\\x00ff', '{}', 'null'),
      (1, 'odd "quotes", (commas) \\ and' || chr(10) || 'lines é 😀', 2, 2, '-infinity', null, 'NaN', null,
        'so, so', null, array['a,b', null, '"', '{}', ''], '{"a": "\\"\\\\"}'),
      (2, '', 3, 3, 'infinity', null, '-0', 0.000, null, '', null, null)`);
  const { url: targetUrl } = await cloneTestDatabase("host");
  const target = connect(targetUrl);
  await target.query("drop schema public cascade; create schema public");

  let finish = async () => undefined as void;
  /** Takes a dump's rows into tables made as the source's are now. */
  const restore = async (dump: string) => {
    const tables = join(work, `${randomUUID()}.tables`);
    await dumpDatabase({
      binDirectory,
      connection: postgresConnection(fixture.databaseUrl),
      output: createWriteStream(tables),
      definitionsOnly: true,
    });
    const theirs = await openDump(readDumpHere(binDirectory, dump));
    const ours = await openOwnDump(binDirectory, tables);
    finish = await restoreRows({ databaseUrl: targetUrl, theirs, ours, disk: work });
    return theirs;
  };

  const looks = await DatabaseLooks.open(fixture.databaseUrl);
  closing.push(() => looks.close());
  const first = async () => {
    const dump = join(work, "first.dump");
    await looks.first((snapshot) =>
      dumpDatabase({
        binDirectory,
        connection: postgresConnection(fixture.databaseUrl),
        output: createWriteStream(dump),
        snapshot,
      }),
    );
    await restore(dump);
    await finish();
    await target.query(`create function no_insert() returns trigger language plpgsql as
        $$ begin raise exception 'a copied row runs no trigger'; end $$`);
    await target.query("create trigger never before insert on made execute function no_insert()");
  };
  const look = async (): Promise<DatabaseLook> => {
    const lines: string[] = [];
    const seen = await looks.next(async (line) => void lines.push(line));
    await applyDatabaseLook(targetUrl, lines);
    return seen;
  };
  const same = async () => expect(await contents(target)).toEqual(await contents(source));
  /**
   * Until no transaction on this server is older than what was written here. Others test beside this
   * one, and a look sends again whatever came after the oldest that was open at the look before.
   * Tests that copy whole databases keep theirs open for longer than 20 seconds on a busy machine.
   */
  const settled = async () => {
    const [mine] = await source.query<{ id: string }>("select pg_current_xact_id()::text as id");
    await vi.waitFor(
      async () =>
        expect(
          await source.query(
            `select pg_snapshot_xmin(pg_current_snapshot()) > '${mine!.id}'::xid8 as over`,
          ),
        ).toEqual([{ over: true }]),
      { timeout: 100_000, interval: 50 },
    );
  };
  /** The same through the files of a move. */
  const folder = join(work, "ahead");
  const archive = {
    archiveId: `arc_${randomUUID()}`,
    deploymentId: "dep_looks",
    dataKey: randomBytes(32).toString("base64"),
  };
  const problems: unknown[] = [];
  const ahead = () => {
    const started = new DatabaseAhead({
      archive,
      folder,
      binDirectory,
      databaseUrl: fixture.databaseUrl,
      onError: (error) => problems.push(error),
    });
    closing.push(() => started.close());
    return started;
  };
  const looksFolder = DatabaseAhead.tree(folder);
  const elsewhere = await realpath(await mkdtemp(join(tmpdir(), "opensteer-looks-dump-")));
  closing.push(() => rm(elsewhere, { recursive: true, force: true }));
  const readIn = (
    sent: DatabaseLooksSent | null,
    key = archive.dataKey,
    free?: RoomLeftOptions["free"],
  ) => {
    // The dump lies on another disk than the database, as on a Cloud Computer it may.
    const dump = join(elsewhere, `${randomUUID()}.dump`);
    return restoreDatabaseAhead(
      { folder: looksFolder, sent: sent!, archive: { ...archive, dataKey: key } },
      dump,
      work,
      () => restore(dump),
      targetUrl,
      free,
    ).then(() => finish());
  };
  return {
    ahead,
    archive,
    binDirectory,
    work,
    databaseUrl: fixture.databaseUrl,
    first,
    folder,
    looksFolder,
    look,
    looks,
    problems,
    readIn,
    same,
    settled,
    source,
    target,
    targetUrl,
  };
}

it("brings a database over while it is written to, and then only what changed", async () => {
  const { databaseUrl, first, look, same, settled, source } = await setup();
  const [early, late] = [connect(databaseUrl), connect(databaseUrl)];
  await settled();
  // Begun before the first look and not over by then: neither look may miss it.
  await early.query("begin; insert into made (part, name) values (10, 'early')");
  await early.query("savepoint inside; insert into made (part, name) values (10, 'early inside')");
  await first();
  await late.query("begin; savepoint inside; insert into made (part, name) values (11, 'late')");
  expect(await look()).toEqual({ changed: 0, gone: 0 });
  await early.query("release inside; commit");
  expect((await look()).changed).toBe(2);
  await same();
  await late.query("release inside; commit");
  expect((await look()).changed).toBeGreaterThanOrEqual(1);
  await same();

  // Two rows change places, one is written anew under its own key, one gets another key.
  await source.query(`begin;
    update made set place = -1 where name = 'plain'; update made set place = 1 where part = 2;
    update made set place = 3 where name = 'plain';
    set constraints all deferred; update made set slot = 4 - slot where slot in (1, 3);
    delete from made where name = 'early'; insert into made (part, name, exact) values (10, 'early', 1e-300);
    update made set name = 'later' where name = 'late'; commit`);
  // Nothing of what was taken back.
  await source.query(
    "begin; delete from made; insert into made (part, name) values (99, 'x'); rollback",
  );
  await look();
  await same();

  await source.query("delete from made where part = 10; truncate commands cascade");
  await settled();
  expect((await look()).gone).toBeGreaterThanOrEqual(2);
  await same();
  expect(await look()).toEqual({ changed: 0, gone: 0 });
});

it("sends too much, never too little, while somebody else on the server writes for long", async () => {
  const { first, look, same, settled, source } = await setup();
  await settled();
  const other = connect((await cloneTestDatabase("host")).url);
  await other.query("begin; create table held (a int); insert into held values (1)");
  await source.query(
    "insert into made (part, name) select 25, n::text from generate_series(1, 5) n",
  );
  await first();
  // Its number is older than theirs: they come with every look until it's over, and once more.
  expect(await look()).toEqual({ changed: 5, gone: 0 });
  await same();
  await source.query("delete from made where part = 25 and name = '1'");
  expect(await look()).toEqual({ changed: 4, gone: 1 });
  await same();
  await other.query("commit");
  await settled();
  expect(await look()).toEqual({ changed: 4, gone: 0 });
  expect(await look()).toEqual({ changed: 0, gone: 0 });
  await same();
});

it("holds no more at once than it sends at once, however much changed", async () => {
  const { first, looks, settled, source } = await setup();
  await settled();
  await first();
  const many = 100_000;
  /** One look, the most keys in one of its lines, and the most rows one question brought. */
  const look = async () => {
    let [inOneLine, inOneAnswer] = [0, 0];
    const query = Client.prototype.query;
    const asked = vi.spyOn(Client.prototype, "query").mockImplementation(async function (
      this: Client,
      ...question: unknown[]
    ) {
      const answer = await (query as (...asked: unknown[]) => Promise<{ rows?: unknown[] }>).apply(
        this,
        question,
      );
      inOneAnswer = Math.max(inOneAnswer, answer.rows?.length ?? 0);
      return answer;
    } as never);
    try {
      const seen = await looks.next(async (line) => {
        inOneLine = Math.max(
          inOneLine,
          (JSON.parse(line) as { keys?: string[] }).keys?.length ?? 0,
        );
      });
      return { ...seen, inOneLine, inOneAnswer };
    } finally {
      asked.mockRestore();
    }
  };
  await source.query(
    `insert into made (part, name) select 50, n::text from generate_series(1, ${many}) n`,
  );
  expect(await look()).toEqual({
    changed: many,
    gone: 0,
    inOneLine: 10_000,
    inOneAnswer: 10_000,
  });
  await source.query("delete from made where part = 50");
  expect(await look()).toEqual({
    changed: 0,
    gone: many,
    inOneLine: 10_000,
    inOneAnswer: 10_000,
  });
  await settled();
  expect(await look()).toMatchObject({ changed: 0, gone: 0 });
});

it("sends again what a look that broke off had begun to send", async () => {
  const { first, look, looks, same, settled, source } = await setup();
  await settled();
  await first();
  await source.query(
    "insert into made (part, name) select 20, n::text from generate_series(1, 450) n",
  );
  await source.query("delete from made where part = 1");
  let lines = 0;
  await expect(
    looks.next(async () => {
      if (++lines === 3) throw new Error("the disk is full");
    }),
  ).rejects.toThrow("the disk is full");
  expect(await look()).toEqual({ changed: 450, gone: 2 });
  await same();
});

it("takes no look that leaves another number of rows than the source has", async () => {
  const { first, looks, source, target, targetUrl } = await setup();
  await first();
  await source.query("insert into made (part, name) values (50, 'one'), (50, 'two')");
  const lines: string[] = [];
  await looks.next(async (line) => void lines.push(line));
  const before = await contents(target);
  const short = lines.map((line) => line.replace(/"\(50,two[^"]*\)",?/u, "").replace(",]", "]"));
  expect(short).not.toEqual(lines);
  await expect(applyDatabaseLook(targetUrl, short)).rejects.toThrow(
    "public.made has 4 rows after this look, not 5",
  );
  expect(await contents(target)).toEqual(before);
  await applyDatabaseLook(targetUrl, lines);
});

it("puts a look in place whole or not at all", async () => {
  const { first, looks, source, target, targetUrl } = await setup();
  await first();
  const before = await contents(target);
  await source.query("delete from made; insert into made (part, name) values (30, 'new')");
  const lines: string[] = [];
  await looks.next(async (line) => void lines.push(line));
  await expect(applyDatabaseLook(targetUrl, [...lines, "{ cut off"])).rejects.toThrow();
  expect(await contents(target)).toEqual(before);
});

it("reads a row by the source's own columns, wherever they stand here", async () => {
  const { first, looks, source, target, targetUrl } = await setup();
  await first();
  await source.query("insert into made (part, name, tags) values (80, 'moved', array['a'])");
  const lines: string[] = [];
  await looks.next(async (line) => void lines.push(line));
  const order = await target.query<{ name: string }>(
    `select attname::text as name from pg_attribute where attrelid = 'made'::regclass
      and attnum > 0 and not attisdropped order by attnum`,
  );
  const sent = new Map([["public made", order.map(({ name }) => name)]]);
  // The same columns, two of a kind in each other's place, and one that the source had not.
  await target.query(`alter table made rename column slot to was_slot;
    alter table made add column slot int unique deferrable;
    update made set slot = was_slot; alter table made drop column was_slot;
    alter table made add column only_here text default 'here'`);
  // The other tables stand here as they do there.
  const columns = new Map(
    (
      await target.query<{ name: string; columns: string[] }>(
        `select n.nspname || ' ' || c.relname as name, array(select a.attname::text
            from pg_attribute a where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
            order by a.attnum) as columns
          from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relkind = 'r'
            and n.nspname not in ('pg_catalog', 'information_schema')`,
      )
    ).map((table) => [table.name, sent.get(table.name) ?? table.columns] as const),
  );
  await applyDatabaseLook(targetUrl, lines, columns);
  const values = `select part, name, loud, number::text, slot, place, tags from made order by part, name`;
  expect(await target.query(values)).toEqual(await source.query(values));
  expect(await target.query("select only_here from made where part = 80")).toEqual([
    { onlyHere: "here" },
  ]);
});

it("writes only into the tables and counters that are here", async () => {
  const { first, looks, target, targetUrl } = await setup();
  await first();
  const lines: string[] = [];
  await looks.next(async (line) => void lines.push(line));
  const end = JSON.parse(lines.at(-1)!) as { counters: unknown[] };
  const before = await contents(target);
  const last = lines.at(-1)!;
  for (const wrong of [
    [JSON.stringify({ insert: "public.others", rows: [] }), last],
    [JSON.stringify({ remove: "public.others", keys: [] }), last],
    [JSON.stringify({ ...end, counters: [["public.others", "1", true]] })],
  ])
    await expect(applyDatabaseLook(targetUrl, wrong)).rejects.toThrow(DatabaseChangedShapeError);
  const crowded = { insert: "public.made", rows: Array.from({ length: 10_001 }, () => "()") };
  for (const wrong of [
    [JSON.stringify(crowded), last],
    [JSON.stringify({ insert: "public.made", rows: [1] }), last],
    // Rows that no count comes after.
    [last, JSON.stringify({ remove: "public.made", keys: [] })],
  ])
    await expect(applyDatabaseLook(targetUrl, wrong)).rejects.toThrow();
  // A table the last line is silent about.
  const silent = JSON.parse(last) as { rows: Record<string, string> };
  delete silent.rows["public.made"];
  const everyTable = new Map(
    Object.keys((JSON.parse(last) as typeof silent).rows).map(
      (name) => [name.replaceAll('"', "").replace(".", " "), []] as const,
    ),
  );
  await expect(applyDatabaseLook(targetUrl, [JSON.stringify(silent)], everyTable)).rejects.toThrow(
    "says nothing of public made",
  );
  expect(await contents(target)).toEqual(before);
});

it("begins anew when the tables themselves change, and says which has no key", async () => {
  const { databaseUrl, first, looks, source } = await setup();
  await first();
  await source.query("alter table made add column later text");
  await expect(looks.next(async () => undefined)).rejects.toThrow(DatabaseChangedShapeError);
  await source.query("create table keyless (a int)");
  const again = await DatabaseLooks.open(databaseUrl);
  closing.push(() => again.close());
  await expect(again.first(async () => undefined)).rejects.toThrow("keyless has no primary key");
});

it("misses nothing that PostgreSQL froze or moved to another place between two looks", async () => {
  const { first, look, same, source } = await setup();
  await first();
  for (const [part, tidy] of [
    "vacuum (freeze) made",
    "vacuum full made",
    "cluster made using made_pkey",
  ].entries()) {
    await source.query(`insert into made (part, name) values (${60 + part}, 'frozen')`);
    await source.query(`update made set exact = ${part} where part = 1`);
    // Until every row here counts as older than all transactions, the ones just written too: whoever
    // reads this database at that moment, as PostgreSQL itself does now and then, keeps them back.
    await vi.waitFor(
      async () => {
        await source.query(tidy);
        expect(
          await source.query(`select bool_and(age(t.xmin) > age(c.relfrozenxid)) as frozen
            from made t, pg_class c where c.oid = 'made'::regclass group by ()`),
        ).toEqual([{ frozen: true }]);
      },
      { timeout: 10_000, interval: 200 },
    );
    // More than these where another transaction on this server is open meanwhile.
    expect((await look()).changed).toBeGreaterThanOrEqual(3);
    await same();
  }
});

it("travels as files, and begins anew after a restart or when the tables change", async () => {
  const { ahead, looksFolder, problems, readIn, same, settled, source, target } = await setup();
  const files = async () => (await readdir(looksFolder)).sort();
  const before = ahead();
  await settled();
  await before.look(null);
  // Nobody wrote anything: no file for it.
  await before.look(null);
  expect(await files()).toEqual(["0"]);
  await source.query("insert into made (part, name) values (40, 'before the restart')");
  await before.look(null);
  expect(await files()).toEqual(["0", "1"]);
  await before.close();

  const after = ahead();
  await after.look(null);
  expect(await files()).toEqual(["0"]);
  await source.query("alter table made add column later text default 'yes'");
  await after.look(null);
  expect(await files()).toEqual(["0"]);
  await source.query(
    `insert into made (part, name) values (41, 'one' || chr(8232) || 'two' || chr(8233) || chr(133) || chr(13))`,
  );
  await after.look(null);
  // Set back by hand, and not given out yet.
  await source.query("select setval('made_number_seq', 5000, false)");
  expect(await after.sent("seal")).toMatchObject({ last: 2 });
  expect(await after.sent("seal")).toMatchObject({ last: 2 });
  // The move was given up, somebody wrote, and it is sealed again.
  await source.query("delete from made where part = 40");
  const sent = await after.sent("another seal");
  expect(sent).toMatchObject({ last: 3 });

  const empty = () => target.query("drop schema public cascade; create schema public");
  // Another key opens nothing, and no look stands in for another.
  await expect(readIn(sent, randomBytes(32).toString("base64"))).rejects.toThrow();
  const [second, aside] = ["1", "aside"].map((name) => join(looksFolder, name));
  await rename(second!, aside!);
  await copyFile(join(looksFolder, "2"), second!);
  await expect(readIn(sent)).rejects.toThrow("another look");
  await rename(aside!, second!);
  await empty();
  await readIn({ ...sent!, last: 2 }).then(
    () => expect.fail("a look was left out"),
    (error: Error) => expect(error.message).toContain("not those this archive ends"),
  );
  await empty();
  await readIn(sent);
  await same();
  expect(problems).toEqual([]);
});

it("looks at the disk the database is on, whatever room the dump's own has", async () => {
  const { ahead, readIn, settled, source, target, work } = await setup();
  const started = ahead();
  await settled();
  await started.look(null);
  await source.query(`insert into made (part, name, more)
    select 90, n::text, to_jsonb(repeat(md5(n::text), 1000)) from generate_series(1, 100) n`);
  const sent = await started.sent("seal");
  const asked = new Set<string>();
  const left = (full: string) => async (folder: string) => {
    asked.add(folder);
    return {
      bytes: folder === full ? 0 : Number.POSITIVE_INFINITY,
      entries: Number.POSITIVE_INFINITY,
    };
  };
  await expect(readIn(sent, undefined, left(work))).rejects.toThrow("too little room");
  expect(asked).toContain(work);
  await target.query("drop schema public cascade; create schema public");
  await readIn(sent, undefined, left("/nowhere"));
});

it("follows a table that was emptied, and refuses what a look at the tables can't see", async () => {
  const { ahead, first, look, problems, same, source } = await setup();
  await first();
  await source.query("truncate made");
  await source.query("insert into made (part, name) values (1, 'plain')");
  await look();
  await same();
  for (const [make, drop] of [
    ["select lo_create(0)", "select lo_unlink(oid) from pg_largeobject_metadata"],
    [
      "create materialized view summed as select count(*) from made",
      "drop materialized view summed",
    ],
    ["create table heir () inherits (made)", "drop table heir"],
  ]) {
    await source.query(make!);
    await expect(look()).rejects.toThrow(DatabaseChangedShapeError);
    const started = ahead();
    await started.look(null);
    expect(String(problems.at(-1))).toMatch(/^Error: (Changes to .* can't be told|.*heir has no)/u);
    expect(await started.sent("seal")).toBeNull();
    await source.query(drop!);
  }
  await look();
  await same();
});

it("copies what a trigger wrote", async () => {
  const { first, look, same, source } = await setup();
  await source.query(`create table log (id int primary key generated always as identity, name text);
    create function note() returns trigger language plpgsql as
      $$ begin insert into log (name) values (new.name); return new; end $$;
    create trigger noting after insert or update on made for each row execute function note()`);
  await first();
  await source.query("insert into made (part, name) values (70, 'noted')");
  await source.query("update made set exact = 1 where part = 70");
  expect((await look()).changed).toBeGreaterThanOrEqual(3);
  await same();
  expect(await source.query("select name from log")).toHaveLength(2);
});

it("gives up where it can't tell what changed, and leaves nothing behind", async () => {
  const { ahead, folder, problems, source } = await setup();
  const started = ahead();
  await started.look(null);
  await source.query("create table keyless (a int)");
  await started.look(null);
  expect(await started.sent("seal")).toBeNull();
  await expect(readdir(folder)).rejects.toThrow("ENOENT");
  expect(problems).toHaveLength(1);
});

it("knows a first look of before a restart, which has as many rows as the new one", async () => {
  const { ahead, looksFolder, readIn, same, source, target, work } = await setup();
  const before = ahead();
  await before.look(null);
  await copyFile(join(looksFolder, "0"), join(work, "old"));
  const under = await before.sent("seal");
  await before.close();

  // It restarted once everything rested: the archive carries the database, and what its first
  // archive may name is still there. Working again, it begins anew.
  const after = ahead();
  expect(await after.sent("seal")).toBeNull();
  expect((await readdir(looksFolder)).sort()).toEqual(["0", "1"]);
  await readIn(under);
  await same();
  await source.query("update made set exact = 7 where name = 'plain'");
  await after.look(null);
  const sent = await after.sent("another seal");
  await rename(join(looksFolder, "0"), join(work, "new"));
  await copyFile(join(work, "old"), join(looksFolder, "0"));
  const empty = () => target.query("drop schema public cascade; create schema public");
  await empty();
  await expect(readIn(sent)).rejects.toThrow("not those this archive ends");
  await rename(join(work, "new"), join(looksFolder, "0"));
  await empty();
  await readIn(sent);
  await same();
});

it("gives way to whoever is changing a table, and looks again later", async () => {
  const { ahead, databaseUrl, looksFolder, problems, readIn, same, source } = await setup();
  const other = connect(databaseUrl);
  const started = ahead();
  await started.look(null);
  await source.query("insert into made (part, name) values (80, 'meanwhile')");
  await other.query("begin; lock table made in access exclusive mode");
  await started.look(null);
  expect(await readdir(looksFolder)).toEqual(["0"]);
  await other.query("commit");
  await started.look(null);
  expect((await readdir(looksFolder)).sort()).toEqual(["0", "1"]);
  await readIn(await started.sent("seal"));
  await same();
  expect(problems).toEqual([]);
});

it("lets the archive carry the database when its first look gives way again and again", async () => {
  const { archive, databaseUrl, folder, problems, source, work } = await setup();
  // One that needs no table, so that only what follows the dump has to wait.
  await writeFile(join(work, "pg_dump"), "#!/bin/sh\necho dumped\n", { mode: 0o700 });
  const started = new DatabaseAhead({
    archive,
    folder,
    databaseUrl,
    binDirectory: work,
    onError: (error) => problems.push(error),
  });
  closing.push(() => started.close());
  await source.query("begin; lock table made in access exclusive mode");
  for (const begun of [false, false, true]) {
    await started.look(null);
    expect(started.begun).toBe(begun);
    // Nothing of a dump that came to nothing stays.
    expect(await readdir(folder).catch(() => [])).toEqual(begun ? [] : ["looks"]);
  }
  await source.query("commit");
  expect(await started.sent("seal")).toBeNull();
  expect(problems).toHaveLength(1);
});

it("ends at once in the middle of a look, and its connections with it", async () => {
  const { ahead, databaseUrl, problems, source } = await setup();
  const watcher = connect(databaseUrl);
  const connections = async () =>
    (
      await watcher.query(`select application_name from pg_stat_activity
        where datname = current_database() and application_name in ('pg_dump', 'opensteer-database-copy')
          and pid not in (select pid from pg_stat_activity where state = 'idle' and query like 'set %')`)
    ).length;
  // What the dump waits for.
  await source.query("begin; lock table made in access exclusive mode");
  const started = ahead();
  const looking = started.look(null);
  await vi.waitFor(async () => expect(await connections()).toBeGreaterThan(0));
  await started.close();
  await looking;
  await source.query("commit");
  await vi.waitFor(async () => expect(await connections()).toBe(0));
  expect(await started.sent("seal")).toBeNull();
  // Nobody has to hear that it was closed.
  expect(problems).toEqual([]);
});

it("lets nobody rest before the database is on its way, whatever look was under way", async () => {
  const { archive, binDirectory, databaseUrl, problems, work } = await setup();
  const files = join(work, "files");
  await mkdir(files);
  const write = (text: string) =>
    Promise.all(["a", "b", "c"].map((name) => writeFile(join(files, name), text)));
  await write("before");
  const copy = await localCopy({
    dataDirectory: join(work, "data"),
    deploymentId: archive.deploymentId as DeploymentId,
    offer: {
      ...archive,
      transferId: `dtr_${randomUUID()}`,
      downloadToken: "otd_looks",
      seal: null,
      ahead: true,
    },
    name: "host",
    trees: [{ root: "host/plugins", directory: files }],
    database: { databaseUrl, binDirectory, onError: (error) => problems.push(error) },
    partBytes: 1,
    restMs: () => 0,
  });
  closing.push(() => copy.close());
  let position = { part: 0, chain: "0".repeat(64) };
  const ask = async (ahead?: true) => {
    const next = await copy.next(position, { seal: null, ...(ahead ? { ahead } : {}) });
    if (next === "making" || next.kind !== "part") return false;
    const chain = createHash("sha256")
      .update(position.chain, "hex")
      .update(next.digest, "hex")
      .digest("hex");
    position = { part: position.part + 1, chain };
    return true;
  };
  // After so many looks one that ends is enough to rest.
  while (copy.progress.looks < 5) await ask(true);
  await write("meanwhile");
  while (!(await ask(true)));
  // Now somebody starts the move.
  for (let asked = 0; asked < 200 && !copy.progress.caughtUp; asked += 1) await ask();
  expect(copy.progress.caughtUp).toBe(true);
  expect((await copy.databaseLooks!("seal"))?.last).toBeGreaterThanOrEqual(1);
  expect(problems).toEqual([]);
});

it("needs room for three of it, and gives up where the disk fills up later", async () => {
  const { archive, binDirectory, databaseUrl, folder, problems, work } = await setup();
  const size = Number(
    (
      await connect(databaseUrl).query<{ bytes: string }>(
        "select pg_database_size(current_database())::text as bytes",
      )
    )[0]!.bytes,
  );
  const options = {
    archive,
    folder,
    binDirectory,
    databaseUrl,
    onError: (error: unknown) => problems.push(error),
  };
  // It grows a little while it is looked at.
  const short = new DatabaseAhead({ ...options, freeBytes: async () => 2.9 * size });
  closing.push(() => short.close());
  await short.look(null);
  expect(short.begun).toBe(true);
  expect(await short.sent("seal")).toBeNull();
  await expect(readdir(folder)).rejects.toThrow("ENOENT");
  expect(String(problems.splice(0))).toContain("too little room");

  const files = join(work, "files");
  await mkdir(files);
  await writeFile(join(files, "file"), "of the Home");
  const copy = await localCopy({
    dataDirectory: join(work, "data"),
    deploymentId: archive.deploymentId as DeploymentId,
    offer: { ...archive, transferId: "dtr_full", downloadToken: "otd_looks", seal: null },
    name: "host",
    trees: [{ root: "host/plugins", directory: files }],
    database: { databaseUrl, binDirectory, onError: options.onError },
    restMs: () => 0,
  });
  closing.push(() => copy.close());
  const looks = join(work, "data", "main-computer-transfers", "dtr_full", "database", "looks");
  const start = { part: 0, chain: "0".repeat(64) };
  await copy.next(start, { seal: null });
  expect(await readdir(looks)).toEqual(["0"]);
  const full = vi
    .spyOn(ServedCopy.prototype, "next")
    .mockRejectedValueOnce(Object.assign(new Error("No space left"), { code: "ENOSPC" }));
  try {
    await expect(copy.next(start, { seal: null })).rejects.toThrow("No space left");
  } finally {
    full.mockRestore();
  }
  await expect(readdir(looks)).rejects.toThrow("ENOENT");
  expect(await copy.databaseLooks!("seal")).toBeNull();
  expect(problems).toHaveLength(1);
  // The files go on without it.
  expect(await copy.next(start, { seal: null })).toMatchObject({ kind: "part" });
});
