import { Client, type QueryResultRow } from "pg";

/**
 * A database copied to another computer while it is in use, and afterwards only what changed, look
 * by look: as a move's files travel (`ServedCopy`).
 *
 * Each look reads one moment of the source. PostgreSQL keeps with every row the transaction that
 * wrote it, so what changed since the look before is every row from a transaction that was not over
 * by then; what went is every key that look had and this one has not. The keys are kept in temporary
 * tables of the source's own connection. Nothing else is asked of the source: no setting, and
 * nothing that stays behind, however a look ends.
 */
export interface DatabaseLook {
  /** Rows to put in place of whatever has their keys, and keys to take away. */
  readonly changed: number;
  readonly gone: number;
}

/** The tables or columns are not those of the first look: the copy has to begin anew. */
export class DatabaseChangedShapeError extends Error {
  constructor() {
    super("The database's tables changed while it was being copied");
    this.name = "DatabaseChangedShapeError";
  }
}

interface Table {
  readonly name: string;
  readonly key: readonly string[];
  readonly keyTypes: readonly string[];
  readonly columns: readonly string[];
}

/** One line of a look. All that goes is taken away before anything is put in place. */
type LookLine =
  | { readonly remove: string; readonly keys: readonly string[] }
  | { readonly insert: string; readonly rows: readonly string[] }
  | {
      readonly counters: readonly (readonly [string, string, boolean])[];
      /** How many rows each table has, to compare. */
      readonly rows: Readonly<Record<string, string>>;
    };

const rowsAtOnce = 200;
const keysAtOnce = 10_000;

const ownTables = `c.relkind = 'r' and c.relpersistence <> 't'
  and n.nspname not in ('pg_catalog', 'information_schema')`;

/** Every table with the columns a row is written by, and its primary key. Names come quoted. */
async function readTables(client: Client): Promise<readonly Table[]> {
  const { rows } = await client.query<Table & QueryResultRow>(`
    select c.oid::regclass::text as name,
      array(select quote_ident(a.attname) from pg_attribute a
        where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped and a.attgenerated = ''
        order by a.attnum) as columns,
      array(select quote_ident(a.attname) from pg_index i, unnest(i.indkey) with ordinality k(attnum, n)
        join pg_attribute a on a.attnum = k.attnum
        where i.indrelid = c.oid and i.indisprimary and a.attrelid = c.oid order by k.n) as key,
      array(select format_type(a.atttypid, a.atttypmod)
        from pg_index i, unnest(i.indkey) with ordinality k(attnum, n)
        join pg_attribute a on a.attnum = k.attnum
        where i.indrelid = c.oid and i.indisprimary and a.attrelid = c.oid order by k.n) as "keyTypes"
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where ${ownTables} order by 1`);
  return rows;
}

/** Every counter's own value, and whether it was given out: `pg_sequences` hides one that wasn't. */
async function readCounters(client: Client) {
  const { rows: names } = await client.query<{ name: string }>(
    `select format('%I.%I', schemaname, sequencename) as name from pg_sequences
     where schemaname !~ '^pg_' order by 1`,
  );
  if (names.length === 0) return [];
  const { rows } = await client.query<{ name: string; value: string; called: boolean }>(
    names
      .map(
        ({ name }) =>
          `select ${literal(name)} as name, last_value::text as value, is_called as called from ${name}`,
      )
      .join(" union all "),
  );
  return rows.map(({ called, name, value }) => [name, value, called] as const);
}

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`;

async function countRows(
  client: Client,
  tables: Iterable<Table>,
): Promise<Readonly<Record<string, string>>> {
  const counts = [...tables].map(
    ({ name }) => `select ${literal(name)} as name, count(*)::text as rows from ${name}`,
  );
  const { rows } = await client.query<{ name: string; rows: string }>(counts.join(" union all "));
  return Object.fromEntries(rows.map(({ name, rows }) => [name, rows]));
}

/** What holds rows or bytes in a way a look at the tables doesn't see; this Home has none. */
const unseen = `select format('%s (%s)', c.oid::regclass, c.relkind) as name
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_toast'
      and c.relpersistence <> 't' and (c.relkind in ('m', 'p', 'f')
        or exists (select from pg_inherits where inhparent = c.oid))
  union all (select 'a large object' from pg_largeobject_metadata limit 1)`;

/**
 * A digest over what a dump would say beside the rows. The Home itself changes its tables only as it
 * starts, which ends this copy; this is for whoever else may.
 */
async function readShape(client: Client): Promise<string> {
  const { rows } = await client.query<{ shape: string }>(`
    with own as (select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where ${ownTables})
    select md5(string_agg(line, e'\\n' order by line)) as shape from (
      select concat_ws(' ', a.attrelid::regclass, a.attnum, a.attname, format_type(a.atttypid, a.atttypmod),
        a.attnotnull, a.attgenerated, a.attidentity, pg_get_expr(d.adbin, d.adrelid)) as line
      from own join pg_attribute a on a.attrelid = own.oid and a.attnum > 0 and not a.attisdropped
      left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
      union all select conrelid::regclass || pg_get_constraintdef(o.oid) from own
        join pg_constraint o on o.conrelid = own.oid
      union all select pg_get_indexdef(indexrelid) from own join pg_index on indrelid = own.oid
      union all select pg_get_triggerdef(t.oid) from own join pg_trigger t on t.tgrelid = own.oid
        where not t.tgisinternal
      union all select p.oid::regprocedure || md5(p.prosrc) from pg_proc p
        join pg_namespace n on n.oid = p.pronamespace
        where n.nspname not in ('pg_catalog', 'information_schema')
      union all select concat_ws(' ', schemaname, sequencename, data_type) from pg_sequences
        where schemaname !~ '^pg_'
      union all select c.oid::regclass || pg_get_viewdef(c.oid) from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where c.relkind = 'v' and n.nspname not in ('pg_catalog', 'information_schema')
      union all select enumtypid::regtype || ' ' || enumsortorder || enumlabel from pg_enum
      union all select name from (${unseen}) unseen
    ) lines`);
  return rows[0]!.shape;
}

/**
 * Names in full, and values written the way every PostgreSQL reads them back exactly. Whatever a
 * cursor finds here is read to its end, so it is planned for all of it.
 */
const sessionSettings = `set search_path = pg_catalog; set datestyle = iso; set intervalstyle = postgres;
  set bytea_output = hex;
  set extra_float_digits = 1; set statement_timeout = 0; set idle_in_transaction_session_timeout = 0;
  set lock_timeout = '500ms'; set cursor_tuple_fraction = 1;
  set jit = off`;

async function connected(connectionString: string): Promise<Client> {
  const client = new Client({ connectionString, application_name: "opensteer-database-copy" });
  // A connection that is lost while nothing is asked: the next question says so.
  client.on("error", () => undefined);
  await client.connect();
  await client.query(sessionSettings);
  return client;
}

/** Somebody was changing a table: this look gave way, and can be taken again. */
export function isLookGivingWay(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "55P03" || code === "40P01";
}

/** The source of the copy. */
export class DatabaseLooks {
  readonly #client: Client;
  #first: { readonly tables: readonly Table[]; readonly shape: string } | undefined;
  /** The oldest transaction that was not over at the last look. */
  #since = "0";

  private constructor(client: Client) {
    this.#client = client;
  }

  static async open(connectionString: string): Promise<DatabaseLooks> {
    return new DatabaseLooks(await connected(connectionString));
  }

  async databaseBytes(): Promise<number> {
    const { rows } = await this.#client.query<{ bytes: string }>(
      "select pg_database_size(current_database())::text as bytes",
    );
    return Number(rows[0]!.bytes);
  }

  /** `dump` saves the whole database as of the snapshot it is given (`pg_dump --snapshot`). */
  async first(dump: (snapshot: string) => Promise<void>): Promise<void> {
    if (this.#first) throw new Error("This copy has begun already");
    const client = this.#client;
    await this.#look(async () => {
      const tables = await readTables(client);
      const without = tables.find(({ key }) => key.length === 0);
      if (without)
        throw new Error(`${without.name} has no primary key, so its changes can't be told`);
      const others = await client.query<{ name: string }>(`select name from (${unseen}) unseen`);
      if (others.rows[0]) throw new Error(`Changes to ${others.rows[0].name} can't be told`);
      const { rows } = await client.query<{ snapshot: string }>(
        "select pg_export_snapshot() as snapshot",
      );
      // Before this connection holds any table: whoever waited to change one would keep the dump
      // waiting, and this for the dump.
      await dump(rows[0]!.snapshot);
      const shape = await readShape(client);
      for (const [at, { key, name }] of tables.entries())
        await client.query(`create temp table seen_${at} as select ${key.join(", ")} from ${name};
          alter table pg_temp.seen_${at} add primary key (${key.join(", ")});
          analyze pg_temp.seen_${at}`);
      this.#first = { tables, shape };
    });
  }

  /**
   * What changed since the last look, a line at a time; a look that fails can be taken again. The
   * `last` one also has the counters, and says how many rows there are.
   */
  async next(write: (line: string) => Promise<void>, last = true): Promise<DatabaseLook> {
    const first = this.#first;
    if (!first) throw new Error("This copy has not begun yet");
    const client = this.#client;
    const say = (line: LookLine) => write(JSON.stringify(line));
    let [changed, gone] = [0, 0];
    await this.#look(async () => {
      if ((await readShape(client)) !== first.shape) throw new DatabaseChangedShapeError();
      const { rows } = await client.query<{ age: number }>("select age($1::xid) as age", [
        this.#since,
      ]);
      const isNew = `age(t.xmin) <= ${rows[0]!.age}`;
      const touched: Table[] = [];
      for (const [at, table] of first.tables.entries()) {
        const { key, name } = table;
        const seen = `pg_temp.seen_${at}`;
        const same = key.map((column) => `t.${column} = s.${column}`).join(" and ");
        const keyOf = (row: string) =>
          `jsonb_build_array(${key.map((column) => `${row}.${column}::text`).join(", ")})::text`;
        const went = `from ${seen} s where not exists (select from ${name} t where ${same})`;
        const left = await this.#each(`select ${keyOf("s")} as value ${went}`, keysAtOnce, (keys) =>
          say({ remove: name, keys }),
        );
        if (left > 0) await client.query(`delete ${went}`);
        gone += left;
        const rewritten = await this.#each(
          `select ${keyOf("t")} as value from ${name} t where ${isNew}`,
          keysAtOnce,
          (keys) => say({ remove: name, keys }),
        );
        if (rewritten === 0) continue;
        await client.query(
          `insert into ${seen} select ${key.map((column) => `t.${column}`).join(", ")}
           from ${name} t where ${isNew} on conflict do nothing`,
        );
        touched.push(table);
        changed += rewritten;
      }
      for (const { name } of touched)
        await this.#each(
          `select t::text as value from ${name} t where ${isNew}`,
          rowsAtOnce,
          (rows) => say({ insert: name, rows }),
        );
      if (last)
        await say({
          counters: await readCounters(client),
          rows: await countRows(client, first.tables),
        });
    });
    return { changed, gone };
  }

  /** Also ends a look under way, which fails then. */
  async close(): Promise<void> {
    await this.#client.end().catch(() => undefined);
  }

  /** One moment of the source; what is remembered of it counts only once the look is whole. */
  async #look(read: () => Promise<void>): Promise<void> {
    const client = this.#client;
    await client.query("begin isolation level repeatable read");
    try {
      const { rows } = await client.query<{ since: string }>(
        "select pg_snapshot_xmin(pg_current_snapshot())::xid::text as since",
      );
      await read();
      await client.query("commit");
      this.#since = rows[0]!.since;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  }

  /** What `select` finds, `atOnce` at a time: all of it could be more than this computer holds. */
  async #each(
    select: string,
    atOnce: number,
    write: (values: readonly string[]) => Promise<void>,
  ): Promise<number> {
    await this.#client.query(`declare found no scroll cursor for ${select}`);
    for (let count = 0; ;) {
      const { rows } = await this.#client.query<{ value: string }>(`fetch ${atOnce} from found`);
      if (rows.length === 0) {
        await this.#client.query("close found");
        return count;
      }
      count += rows.length;
      await write(rows.map(({ value }) => value));
    }
  }
}

/** Puts one look in place, or several in their order: all of it or nothing. */
export async function applyDatabaseLook(
  connectionString: string,
  lines: AsyncIterable<string> | Iterable<string>,
): Promise<void> {
  const client = await connected(connectionString);
  try {
    const tables = new Map((await readTables(client)).map((table) => [table.name, table]));
    const known = (name: string) => {
      const table = tables.get(name);
      if (!table) throw new DatabaseChangedShapeError();
      return table;
    };
    await client.query("begin");
    // The source's own triggers and references held there when the rows were written.
    await client.query("set local session_replication_role = replica");
    let end: Extract<LookLine, { counters: unknown }> | undefined;
    for await (const text of lines) {
      const line = JSON.parse(text) as LookLine;
      if ("remove" in line) {
        const { key, keyTypes, name } = known(line.remove);
        await client.query(
          `delete from ${name} t using (select ${keyTypes
            .map((type, at) => `(value::jsonb ->> ${at})::${type} as key_${at}`)
            .join(", ")} from unnest($1::text[]) value) gone
           where ${key.map((column, at) => `t.${column} = gone.key_${at}`).join(" and ")}`,
          [line.keys],
        );
      } else if ("insert" in line) {
        const { columns, name } = known(line.insert);
        await client.query(
          `insert into ${name} (${columns.join(", ")}) overriding system value
           select ${columns.map((column) => `(whole).${column}`).join(", ")}
           from (select value::${name} as whole from unnest($1::text[]) value offset 0) given`,
          [line.rows],
        );
      } else end = line;
    }
    if (!end) throw new Error("The last look at the database has no end");
    // A row that was missed would be gone for good, and nobody would know.
    const counted = await countRows(client, Object.keys(end.rows).map(known));
    for (const [name, rows] of Object.entries(end.rows))
      if (counted[name] !== rows)
        throw new Error(`${name} has ${counted[name]} rows after this look, not ${rows}`);
    const { counters } = end;
    // Last: unlike all else, a counter that was set stays set when the transaction fails.
    await client.query(
      `select setval(c.name::regclass, c.value::bigint, c.called)
       from unnest($1::text[], $2::text[], $3::bool[]) c(name, value, called)`,
      [0, 1, 2].map((at) => counters.map((counter) => counter[at])),
    );
    await client.query("commit");
  } finally {
    await client.end().catch(() => undefined);
  }
}
