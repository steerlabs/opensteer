import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { appendFileSync } from "node:fs";
import {
  lockOrderMode,
  lockOrderModeVariable,
  type LockOrderMode,
} from "@opensteer/shared/lockOrderMode";
import {
  DefaultQueryExecutor,
  type AbortableOperationOptions,
  type DatabaseConnection,
} from "kysely";
import { Client, Pool, type QueryConfig, type QueryResult, type QueryResultRow } from "pg";
import {
  findConflictingApplicationLockCycles,
  findConflictingLockCycles,
  rowLockModesConflict,
  type LockOrderEdge,
  type RowLockMode,
} from "./lock-order-cycles.js";
import { advisoryLockResource, databaseLockRank } from "./lock-order.js";

export {
  findConflictingApplicationLockCycles,
  findConflictingLockCycles,
  rowLockModesConflict,
  type LockOrderEdge,
  type RowLockMode,
};
type Token = {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly depth: number;
};
const tokenCache = new Map<string, readonly Token[]>();
/** Every statement is lexed several times and the application repeats the same SQL text. */
function tokens(sql: string): readonly Token[] {
  let result = tokenCache.get(sql);
  if (!result) {
    result = lex(sql);
    if (tokenCache.size >= 4_096) tokenCache.clear();
    tokenCache.set(sql, result);
  }
  return result;
}
const dollarQuote = /\$(?:[a-z_][a-z_0-9]*)?\$/iuy;
const identifier = /[a-z_][a-z_0-9$]*/iuy;
/** SQL lexer: comments, escaped quotes and dollar strings cannot create SQL tokens. */
function lex(sql: string): Token[] {
  const result: Token[] = [];
  let depth = 0;
  for (let i = 0; i < sql.length;) {
    const start = i;
    if (/\s/u.test(sql[i]!)) {
      i++;
      continue;
    }
    if (sql.startsWith("--", i)) {
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (sql.startsWith("/*", i)) {
      let nested = 1;
      i += 2;
      while (i < sql.length && nested) {
        if (sql.startsWith("/*", i)) {
          nested++;
          i += 2;
        } else if (sql.startsWith("*/", i)) {
          nested--;
          i += 2;
        } else i++;
      }
      continue;
    }
    dollarQuote.lastIndex = i;
    const dollar = dollarQuote.exec(sql)?.[0];
    if (dollar) {
      const end = sql.indexOf(dollar, i + dollar.length);
      i = end < 0 ? sql.length : end + dollar.length;
      continue;
    }
    if (sql[i] === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "\\" || (sql[i] === "'" && sql[i + 1] === "'")) i += 2;
        else if (sql[i++] === "'") break;
      }
      continue;
    }
    if (sql[i] === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === '"' && sql[i + 1] === '"') i += 2;
        else if (sql[i++] === '"') break;
      }
      result.push({
        text: sql.slice(start + 1, i - 1).replaceAll('""', '"'),
        start,
        end: i,
        depth,
      });
      continue;
    }
    identifier.lastIndex = i;
    const word = identifier.exec(sql)?.[0];
    if (word) {
      i += word.length;
      result.push({
        text: word.toLowerCase(),
        start,
        end: i,
        depth,
      });
      continue;
    }
    if (sql[i] === ")") depth--;
    result.push({
      text: sql[i]!,
      start,
      end: ++i,
      depth,
    });
    if (sql[start] === "(") depth++;
  }
  return result;
}
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
type Target = {
  table: string;
  alias: string;
  qualified?: string;
};
const reserved = new Set([
  "where",
  "set",
  "join",
  "inner",
  "left",
  "right",
  "full",
  "cross",
  "on",
  "order",
  "group",
  "limit",
  "offset",
  "for",
  "returning",
  "using",
  ")",
  "(",
  ",",
  ";",
  "union",
  "values",
  // `insert into t select ...` / `default values` / `overriding`: no alias.
  "select",
  "default",
  "overriding",
]);
function relation(ts: readonly Token[], start: number): Target | undefined {
  let i = start;
  if (ts[i]?.text === "only") i++;
  let table = ts[i++]?.text;
  if (!table || table === "(" || !/^[a-z_]/iu.test(table)) return;
  let schema: string | undefined;
  if (ts[i]?.text === ".") {
    // The knowledge schema holds no ranked table.
    if (table === "knowledge") return;
    schema = table;
    table = ts[i + 1]?.text;
    i += 2;
  }
  if (!table) return;
  const explicit = ts[i]?.text === "as";
  if (explicit) i++;
  const alias = ts[i]?.text;
  // Public tables and their temporary test stand-ins share the unqualified ranks.
  const local = !schema || schema === "public" || schema === "pg_temp";
  const name = local && table === "thread_work_inputs" ? "thread_inputs" : table;
  return {
    table: local ? name : `${schema}.${name}`,
    ...(schema ? { qualified: `${quote(schema)}.${quote(name)}` } : {}),
    alias: alias && !reserved.has(alias) && /^[a-z_]/iu.test(alias) ? alias : table,
  };
}
const fromClauseEnds = new Set([
  "where",
  "group",
  "having",
  "window",
  "order",
  "limit",
  "offset",
  "fetch",
  "for",
  "union",
  "intersect",
  "except",
  "returning",
]);
/** A LATERAL item or a set-returning function call: neither has rows to lock. */
function fromFunction(ts: readonly Token[], start: number): boolean {
  let i = start;
  if (ts[i]?.text === "lateral") return true;
  if (ts[i]?.text === "only") i++;
  if (ts[i + 1]?.text === ".") i += 2;
  return ts[i + 1]?.text === "(";
}
function topLevelSql(sql: string): string {
  let previous: string;
  let current = sql;
  do {
    previous = current;
    current = current.replace(/\([^()]*\)/gu, " ");
  } while (current !== previous);
  return current;
}
function classify(sql: string): {
  targets: Target[];
  mutation: Target | undefined;
  insert: boolean;
  returning: boolean;
  ts: readonly Token[];
} {
  const ts = tokens(sql);
  const targets: Target[] = [];
  const add = (target: Target | undefined) => {
    if (target && !targets.some((t) => t.table === target.table && t.alias === target.alias))
      targets.push(target);
  };
  const operation = ts[0]?.text;
  // Their row locks would go unseen; refusing them keeps the checker honest.
  if (operation === "merge" || (operation === "with" && modifiesRows(ts)))
    throw new Error(`Lock-order checker cannot classify this statement: ${sql.slice(0, 200)}`);
  const mutation =
    operation === "update"
      ? relation(ts, 1)
      : operation === "delete" || operation === "insert"
        ? relation(ts, 2)
        : undefined;
  if (mutation) add(mutation);
  for (let i = 0; i < ts.length; i++) {
    if (ts[i]!.text !== "for" || !["update", "no", "share", "key"].includes(ts[i + 1]?.text ?? ""))
      continue;
    let end = i + 1;
    while (["update", "no", "share", "key"].includes(ts[end]?.text ?? "")) end++;
    const depth = ts[i]!.depth;
    const candidates: Target[] = [];
    const withQueries = new Set(
      ts
        .filter(
          (_, k) =>
            ts[k + 1]?.text === "as" &&
            ["(", "materialized", "not"].includes(ts[k + 2]?.text ?? ""),
        )
        .map((t) => t.text),
    );
    let inFrom = false;
    for (let j = 0; j < i; j++) {
      const token = ts[j]!;
      if (token.depth !== depth) continue;
      // IS [NOT] DISTINCT FROM compares values without introducing a relation.
      if (
        token.text === "from" &&
        ts[j - 1]?.text === "distinct" &&
        (ts[j - 2]?.text === "is" || (ts[j - 2]?.text === "not" && ts[j - 3]?.text === "is"))
      )
        continue;
      if (["from", "join"].includes(token.text)) {
        inFrom = true;
        const target = relation(ts, j + 1);
        if (target) candidates.push(target);
      } else if (fromClauseEnds.has(token.text)) inFrom = false;
      else if (token.text === "," && inFrom && !fromFunction(ts, j + 1)) {
        // A comma-separated FROM item is locked like a joined one.
        const target = relation(ts, j + 1);
        if (target && !withQueries.has(target.table)) candidates.push(target);
      }
    }
    if (ts[end]?.text === "of") {
      for (let j = end + 1; j < ts.length; j += 2) {
        add(candidates.find((t) => t.alias === ts[j]!.text));
        if (ts[j + 1]?.text !== ",") break;
      }
    } else candidates.forEach(add);
  }
  return {
    targets,
    mutation,
    insert: operation === "insert",
    returning: ts.some((t) => t.text === "returning" && t.depth === 0),
    ts,
  };
}
function modifiesRows(ts: readonly Token[]): boolean {
  return ts.some(
    (token, index) =>
      ["update", "delete", "insert"].includes(token.text) &&
      !["for", "no", "key"].includes(ts[index - 1]?.text ?? ""),
  );
}
// Inserts create new rows. A data-modifying WITH is refused only inside a transaction.
function locksRows(ts: readonly Token[]): boolean {
  const op = ts[0]?.text;
  if (op === "update" || op === "delete") return true;
  if (op !== "select" && (op !== "with" || modifiesRows(ts))) return false;
  return ts.some(
    ({ text }, i) =>
      text === "for" && ["update", "no", "share", "key"].includes(ts[i + 1]?.text ?? ""),
  );
}
/** Columns that say when an attempt's end was seen, never that it ended. */
const attemptEvidence = new Set(["terminal_evidence_at", "contact_lost_at"]);
/** Whether a statement writes attempts, and more of them than when their end was seen. */
function changesAttempts(ts: readonly Token[]): boolean {
  return ts.some(({ text, depth }, start) => {
    const writes =
      text === "update" || text === "into" || (text === "from" && ts[start - 1]?.text === "delete");
    if (!writes || relation(ts, start + 1)?.table !== "run_attempts") return false;
    if (text !== "update") return true;
    let assigns = false;
    for (let i = start + 1; i < ts.length && ts[i]!.depth >= depth; i++) {
      if (ts[i]!.depth !== depth) continue;
      if (ts[i]!.text === "set") assigns = true;
      else if (ts[i]!.text === "where" || ts[i]!.text === "returning") break;
      else if (!assigns || ts[i]!.text !== ",") continue;
      if (!attemptEvidence.has(ts[i + 1]?.text ?? "")) return true;
    }
    return false;
  });
}
const modeStrength: Record<RowLockMode, number> = {
  "KEY SHARE": 0,
  SHARE: 1,
  "NO KEY UPDATE": 2,
  UPDATE: 3,
};
export function lockOrderRecordOnly(): boolean {
  return lockOrderMode() === "record";
}

/**
 * Runs `observe` under another lock-order mode, then restores the inherited one.
 * A test that asserts on recorded edges opts in with "enforce", so it also runs
 * under a merge gate's `off`. The checker follows a transaction from its BEGIN,
 * so open the scope before the first transaction it should observe.
 */
export async function withLockOrderMode<T>(
  mode: LockOrderMode,
  observe: () => Promise<T>,
): Promise<T> {
  const inherited = process.env[lockOrderModeVariable];
  process.env[lockOrderModeVariable] = mode;
  try {
    return await observe();
  } finally {
    if (inherited === undefined) delete process.env[lockOrderModeVariable];
    else process.env[lockOrderModeVariable] = inherited;
  }
}
function rowMode(value: string): RowLockMode {
  const mode = value.toUpperCase().replace(/^FOR /u, "");
  if (mode === "KEY SHARE" || mode === "SHARE" || mode === "NO KEY UPDATE" || mode === "UPDATE")
    return mode;
  throw new Error(`Unknown PostgreSQL row-lock mode: ${value}`);
}
type Held = {
  resource: string;
  key: string;
  mode: RowLockMode;
  statement: string;
  stack: string;
  statementId?: number;
};
export const recordedLockOrderEdges: LockOrderEdge[] = [];
const tracedSignatures = new Set<string>();

/** The checker's own negative cases execute rejected orders on purpose. */
export function isLockOrderFixture(record: unknown): boolean {
  return JSON.stringify(record).includes("/lock-order-checker.integration.test.ts:");
}

/**
 * The suite's cycle check reads one witness per database, resource pair and
 * mode pair. Writing every repetition made a full enforcing run's trace
 * hundreds of megabytes; record mode keeps them all for diagnosis.
 */
function traceEdge(edge: LockOrderEdge): boolean {
  // The suite discards the negative fixture's edges, so they must not stand in
  // for an identical application edge seen later in the same process.
  if (lockOrderRecordOnly() || isLockOrderFixture(edge)) return true;
  const signature = JSON.stringify([
    edge.database,
    edge.from,
    edge.to,
    edge.heldMode,
    edge.requestedMode,
  ]);
  if (tracedSignatures.has(signature)) return false;
  tracedSignatures.add(signature);
  return true;
}
/** What a transaction holds and has written, as far as the checks ask. */
type Holdings = {
  held: Map<string, Held>;
  privateRows: Set<string>;
  mutatedTables: Set<string>;
  high?: Held;
  last: Map<string, string>;
};
type State = Holdings & {
  /** What it held as each savepoint began, oldest first. */
  savepoints: { readonly name: string; readonly before: Holdings }[];
  database: string;
  tableNamespace: string;
  legacyPluginTables: boolean;
  statementId: number;
  statementEdges: Set<string>;
  statementViolations: Set<string>;
  migration: boolean;
  functions: Map<string, readonly string[]>;
  triggers: Map<string, readonly string[]>;
  deferredTables: readonly string[];
  orderedDeferredTables: ReadonlySet<string>;
  /** Per table, those its row triggers lock in key order before they write them. */
  orderedTriggerTables: ReadonlyMap<string, ReadonlySet<string>>;
};
const states = new WeakMap<Client, State>();
const sessionLocks = new WeakMap<Client, Map<string, Held[]>>();
const queues = new WeakMap<Client, Promise<unknown>>();
/** How often this client dropped its prepared statements, which the checker's own are among. */
const deallocations = new WeakMap<Client, number>();
let statementSequence = 0;
const nativeQueryKey = Symbol.for("opensteer.integration.native-pg-query");
const nativeQuery =
  (Object.getOwnPropertyDescriptor(Client.prototype, nativeQueryKey)?.value as
    typeof Client.prototype.query | undefined) ?? Client.prototype.query;
if (!Object.hasOwn(Client.prototype, nativeQueryKey))
  Object.defineProperty(Client.prototype, nativeQueryKey, {
    value: nativeQuery,
  });
const nativeProvideConnectionKey = Symbol.for("opensteer.integration.native-kysely-provide");
const executorPrototype = DefaultQueryExecutor.prototype;
const nativeProvideConnection =
  (Object.getOwnPropertyDescriptor(executorPrototype, nativeProvideConnectionKey)?.value as
    typeof executorPrototype.provideConnection | undefined) ?? executorPrototype.provideConnection;
if (!Object.hasOwn(executorPrototype, nativeProvideConnectionKey))
  Object.defineProperty(executorPrototype, nativeProvideConnectionKey, {
    value: nativeProvideConnection,
  });
const nativePoolConnectKey = Symbol.for("opensteer.integration.native-pg-pool-connect");
const nativePoolConnect =
  (Object.getOwnPropertyDescriptor(Pool.prototype, nativePoolConnectKey)?.value as
    typeof Pool.prototype.connect | undefined) ?? Pool.prototype.connect;
if (!Object.hasOwn(Pool.prototype, nativePoolConnectKey))
  Object.defineProperty(Pool.prototype, nativePoolConnectKey, { value: nativePoolConnect });

type Hold = {
  parent: Hold | undefined;
  origin: StatementOrigin;
  pool?: Pool;
  acquiring: boolean;
  live: boolean;
};
const holds = new AsyncLocalStorage<Hold>();
const productScope = new AsyncLocalStorage<true>();
/** For the checker's own tests: statements inside count as issued by product code. */
export function issuedByProduct<T>(run: () => Promise<T>): Promise<T> {
  return productScope.run(true, run);
}

export const recordedLockOrderViolations: string[] = [];
export const recordedTransactionConflicts: {
  readonly code: string;
  readonly statement: string;
}[] = [];

/** For a test that causes conflicts on purpose: claims them so the suite does not fail it. */
export function takeTransactionConflicts(): readonly {
  readonly code: string;
  readonly statement: string;
}[] {
  return recordedTransactionConflicts.splice(0);
}
/** DISCARD ALL or DEALLOCATE [PREPARE] ALL, alone or among the statements of a batch. */
function dropsPreparedStatements(sql: string): boolean {
  if (!/deallocate|discard/iu.test(sql)) return false;
  const words = tokens(sql).map(({ text }) => text);
  return words.some((word, i) => {
    if (i > 0 && words[i - 1] !== ";") return false;
    const what = word === "deallocate" && words[i + 1] === "prepare" ? words[i + 2] : words[i + 1];
    return (word === "deallocate" || word === "discard") && what === "all";
  });
}
function raw(client: Client, config: string | QueryConfig): Promise<QueryResult<QueryResultRow>> {
  const result = Reflect.apply(nativeQuery, client, [config]) as Promise<
    QueryResult<QueryResultRow>
  >;
  // The checker's prepared reads go with the caller's, and then take new names.
  if (!dropsPreparedStatements(typeof config === "string" ? config : config.text)) return result;
  return result.finally(() => deallocations.set(client, (deallocations.get(client) ?? 0) + 1));
}
/**
 * The checker's own reads repeat for every tracked statement, so each connection plans them once.
 * Their text names every relation with its schema: a plan can never stand for another one.
 */
function prepared(client: Client, text: string, values: unknown[] = []) {
  const name = createHash("md5").update(text).digest("hex");
  return raw(client, {
    name: `lock_order_${deallocations.get(client) ?? 0}_${name}`,
    text,
    values,
  });
}
function report(
  message: string,
  detail: { prior: { stack: string } | undefined; current: { stack: string } },
  describe: () => string,
): Error | undefined {
  recordedLockOrderViolations.push(message);
  if (process.env.OPENSTEER_LOCK_ORDER_TRACE) {
    appendFileSync(
      process.env.OPENSTEER_LOCK_ORDER_TRACE,
      JSON.stringify({ type: "violation", message, ...detail }) + "\n",
    );
  }
  return lockOrderRecordOnly()
    ? undefined
    : new Error(`Database lock order: ${message}\n${describe()}`);
}
function violation(message: string, prior: Held | undefined, current: Held): void {
  const error = report(
    message,
    { prior, current },
    () =>
      `Previous ${prior?.resource}: ${prior?.statement}\n${prior?.stack}\nNext ${current.resource}: ${current.statement}\n${current.stack}`,
  );
  if (error) throw error;
}
function acquire(
  state: State,
  resource: string,
  key: string,
  mode: RowLockMode,
  statement: string,
  origin: StatementOrigin,
  checkResourceOrder = true,
): void {
  const identity = resource + ":" + key;
  const held = state.held.get(identity);
  if (state.privateRows.has(identity) || (held && modeStrength[held.mode] >= modeStrength[mode]))
    return;
  if (state.legacyPluginTables && (resource === "plugins" || resource === "plugin_versions"))
    resource = "legacy:" + resource;
  if (!resource.startsWith("advisory:")) resource = state.tableNamespace + resource;
  const current: Held = {
    resource,
    key,
    mode,
    statement,
    get stack() {
      return origin.stack;
    },
    statementId: state.statementId,
  };
  const rank = databaseLockRank(resource);
  if (checkResourceOrder) {
    // Record before enforcing: a rejected edge must remain visible in diagnostics.
    for (const prior of state.held.values()) {
      if (prior.resource === resource) continue;
      // Row IDs remain tracked individually for ordering and upgrades. Graph
      // edges describe statement acquisitions, with representative row keys;
      // repeating the same edge for every pair of rows adds no lock constraint.
      const signature = JSON.stringify([
        prior.statementId,
        prior.resource,
        prior.mode,
        resource,
        mode,
      ]);
      if (state.statementEdges.has(signature)) continue;
      state.statementEdges.add(signature);
      const edge: LockOrderEdge = {
        type: "edge",
        database: state.database,
        from: prior.resource,
        to: resource,
        heldMode: prior.mode,
        requestedMode: mode,
        heldKey: prior.key,
        requestedKey: key,
        statement,
        previous: prior.statement,
        stack: current.stack,
        previousStack: prior.stack,
      };
      recordedLockOrderEdges.push(edge);
      if (process.env.OPENSTEER_LOCK_ORDER_TRACE && traceEdge(edge))
        appendFileSync(process.env.OPENSTEER_LOCK_ORDER_TRACE, JSON.stringify(edge) + "\n");
    }
    if (rank < 0) violation(`unranked resource ${resource}`, state.high, current);
    for (const prior of state.held.values())
      if (rank < databaseLockRank(prior.resource) && rowLockModesConflict(prior.mode, mode)) {
        const signature = JSON.stringify([
          prior.statementId,
          prior.resource,
          prior.mode,
          resource,
          mode,
        ]);
        if (!state.statementViolations.has(signature)) {
          state.statementViolations.add(signature);
          violation(`${prior.resource} -> ${resource}`, prior, current);
        }
      }
  }
  const previousKey = state.last.get(resource);
  if (!held && previousKey && key < previousKey)
    for (const prior of state.held.values())
      if (
        prior.resource === resource &&
        prior.key > key &&
        rowLockModesConflict(prior.mode, mode)
      ) {
        const signature = JSON.stringify([
          "descending",
          prior.statementId,
          resource,
          prior.mode,
          mode,
        ]);
        if (!state.statementViolations.has(signature)) {
          state.statementViolations.add(signature);
          violation(`descending ${resource} IDs`, prior, current);
        }
      }
  state.held.set(identity, current);
  if (!state.high || rank > databaseLockRank(state.high.resource)) state.high = current;
  if (!previousKey || key > previousKey) state.last.set(resource, key);
}
/** Each name's relation now, by its full name (absent when there is none), and its primary key. */
async function relationCatalog(
  client: Client,
  names: readonly string[],
): Promise<ReadonlyMap<string, { readonly name: string | undefined; readonly keys: string[] }>> {
  const result = await prepared(
    client,
    `select t.name, (select format('%I.%I', n.nspname, c.relname) from pg_class c join pg_namespace n on n.oid=c.relnamespace where c.oid=to_regclass(t.name)) as relation,
      array(select a.attname::text from pg_index i join pg_attribute a on a.attrelid=i.indrelid and a.attnum=any(i.indkey) where i.indrelid=to_regclass(t.name) and i.indisprimary order by array_position(i.indkey,a.attnum)) as keys
      from unnest($1::text[]) as t(name)`,
    [names],
  );
  return new Map(
    result.rows.map((row) => [
      String(row.name),
      {
        name: row.relation === null ? undefined : String(row.relation),
        keys: (row.keys as string[]).map(String),
      },
    ]),
  );
}
function keyExpression(table: string, alias: string, keys: readonly string[]): string {
  if (!keys.length) return `${quote(alias)}.ctid::text`;
  const parts = keys.map((key) => `${quote(alias)}.${quote(key)}`);
  // Connection publishers order before plugin principals. Read the persisted role for
  // every lock, including an UPDATE of a row that another statement has already held.
  if (table === "agent_connections")
    parts.unshift(`to_jsonb(${quote(alias)})->>'plugin_id' is not null`);
  return `jsonb_build_array(${parts.join(",")})::text`;
}
const inScope = (namespace: string) =>
  `${namespace} in (to_regnamespace('public'), pg_my_temp_schema())`;
const rowVersions = (row: string, from: string) =>
  `(select concat(count(*), ':', bit_xor(hash_record_extended(row(${row}), 0))) from ${from})`;
/**
 * A name for all that `functionCatalog` reads: every version of a catalogue row has its own
 * transaction ID and place, and a database made from a template keeps them. So two databases, or
 * one at two times, share a name only while these rows are the same. A session's temporary
 * functions and tables are among them. Built-in functions have IDs below 16384.
 */
const schemaVersion = `concat_ws(' ', pg_postmaster_start_time(),
  ${rowVersions("p.oid, p.xmin, p.ctid", `pg_proc p where p.oid >= 16384 and ${inScope("p.pronamespace")}`)},
  ${rowVersions("c.oid, c.xmin, c.ctid", `pg_class c where ${inScope("c.relnamespace")}`)},
  ${rowVersions("t.oid, t.xmin, t.ctid, c.xmin, c.ctid, p.xmin, p.ctid", "pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_proc p on p.oid=t.tgfoid where not t.tgisinternal")})`;
const schemaState = `select ${schemaVersion} as version,
  to_regclass('public.cloud_deployment_operations') is not null as control_plane,
  exists (select 1 from pg_attribute where attrelid = to_regclass('public.plugins')
    and attname = 'installed_by' and not attisdropped) as legacy_plugin_tables`;
/**
 * Installed function bodies (including this session's temporary functions),
 * relations and triggers: read, and expanded below, once for each schema.
 */
const functionCatalog = `select ${schemaVersion} as version, json_build_array(
  coalesce((select json_agg(json_build_array(p.proname, p.prosrc) order by p.oid) from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace join pg_language l on l.oid=p.prolang
    where (n.nspname='public' or n.oid=pg_my_temp_schema()) and l.lanname in ('sql','plpgsql')), '[]'),
  coalesce((select json_agg(c.relname order by c.relname) from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where (n.nspname='public' or n.oid=pg_my_temp_schema()) and c.relkind in ('r','p')), '[]'),
  coalesce((select json_agg(json_build_array(c.relname, p.proname, t.tgdeferrable) order by (t.tgtype & 2) desc, t.tgname, c.relname)
    from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_proc p on p.oid=t.tgfoid where not t.tgisinternal), '[]')
)::text as catalog`;
type FunctionLocks = Pick<
  State,
  "functions" | "triggers" | "deferredTables" | "orderedDeferredTables" | "orderedTriggerTables"
>;
const functionLockCache = new Map<string, FunctionLocks>();
/**
 * Whether a trigger's own body takes this table's rows with one ordered locking read before it
 * writes any. Its statements are read in the order they stand.
 */
export function locksInOrderFirst(body: string, table: string): boolean {
  const target = `(?:only\\s+)?(?:public\\.)?${table}\\b`;
  const name = new RegExp(`\\b(?:from|join|update|into)\\s+${target}`, "iu");
  const write = new RegExp(`\\b(?:update|delete\\s+from)\\s+${target}`, "iu");
  for (const statement of body.replace(/--[^\n]*/gu, "").split(";")) {
    if (!name.test(statement)) continue;
    if (/\border\s+by\b[\s\S]*\bfor\s+(?:no\s+key\s+)?update\b/iu.test(statement)) return true;
    if (write.test(statement)) return false;
  }
  return false;
}
/** Expand callees before probing their relations, so a trigger wrapper cannot hide its locks.
 * Snapshots below observe only rows this backend actually locked or changed.
 */
async function functionLocks(client: Client, schema: string): Promise<FunctionLocks> {
  const cached = functionLockCache.get(schema);
  if (cached) return cached;
  const row = (await raw(client, functionCatalog)).rows[0]!;
  const [procedures, relationNames, triggerRows] = JSON.parse(String(row.catalog)) as [
    [string, string][],
    string[],
    [string, string, boolean][],
  ];
  const relations = new Set(relationNames);
  const byName = new Map(procedures);
  const functions = new Map<string, readonly string[]>();
  const expand = (name: string, visited: Set<string>): string[] => {
    if (visited.has(name)) return [];
    visited.add(name);
    const body = byName.get(name);
    if (!body) return [];
    const ts = lex(body);
    const tables: string[] = [];
    for (let i = 0; i < ts.length; i++) {
      const token = ts[i]!.text;
      if (byName.has(token) && ts[i + 1]?.text === "(") tables.push(...expand(token, visited));
      if (["from", "join", "update", "into"].includes(token)) {
        const target = relation(ts, i + 1);
        if (target && relations.has(target.table)) tables.push(target.table);
      }
    }
    return [...new Set(tables)];
  };
  for (const name of byName.keys()) functions.set(name, expand(name, new Set()));
  const triggers = new Map<string, string[]>();
  const deferredTables = new Set<string>();
  const orderedDeferredTables = new Set<string>();
  const orderedTriggerTables = new Map<string, Set<string>>();
  const writtenByTrigger = (table: string) =>
    triggerRows.filter(([on, , deferrable]) => on === table && !deferrable);
  for (const table of new Set(triggerRows.map(([on]) => on))) {
    const procedures = writtenByTrigger(table).map(([, procedure]) => procedure);
    for (const target of new Set(procedures.flatMap((name) => functions.get(name) ?? [])))
      if (
        procedures.every(
          (name) =>
            !functions.get(name)?.includes(target) ||
            locksInOrderFirst(byName.get(name) ?? "", target),
        )
      )
        orderedTriggerTables.set(
          table,
          (orderedTriggerTables.get(table) ?? new Set<string>()).add(target),
        );
  }
  for (const [table, procedure, deferrable] of triggerRows) {
    if (deferrable) {
      for (const target of functions.get(procedure) ?? []) deferredTables.add(target);
      // An app's locked legacy identity serializes its registry projection. The migration
      // explicitly locks existing versions in numeric order when it prunes several at once.
      if (procedure === "mirror_registry_app") {
        const sync = byName.get("registry_sync_app") ?? "";
        if (!/order\s+by\s+source\.version\s+loop\s+perform\s+registry_app_version/iu.test(sync))
          throw new Error("App registry flush no longer orders existing version rows");
        orderedDeferredTables.add("plugin_registry_versions");
      }
      if (procedure === "mirror_registry_local_source") {
        const sync = byName.get("registry_local_tool_catalog") ?? "";
        if (
          !/select\s+id\s+from\s+plugin_server_tools[\s\S]*?order\s+by\s+id\s+for\s+update\s+loop/iu.test(
            sync,
          )
        )
          throw new Error("Local plugin registry flush no longer orders tool rows");
        orderedDeferredTables.add("plugin_server_tools");
      }
      if (
        (procedure === "registry_recheck_runner_placement" ||
          procedure === "plugin_recheck_runner_placement") &&
        /order by placement\.plugin_id for no key update of placement\s+loop\s+update plugin_servers set desired_state = 'stopped', retired = true(?:,\s*runtime_requested = false, runtime_failed = false, runtime_start_key = null,\s*runtime_owner_attempt_id = null)? where plugin_id = plugin_key;/u.test(
          byName.get(procedure) ?? "",
        )
      )
        orderedDeferredTables.add("plugin_servers");
      if (procedure === "opensteer_check_plugin_placement") {
        const placements = byName.get("opensteer_flush_plugin_placement_checks") ?? "";
        if (
          !/perform opensteer_flush_plugin_placement_checks\(\);/u.test(
            byName.get(procedure) ?? "",
          ) ||
          !/order by placement\.plugin_id, placement\.installation_id for no key update of placement\s*\)\s*update plugin_servers placement[\s\S]*?from locked where placement\.installation_id = locked\.installation_id;/u.test(
            placements,
          )
        )
          throw new Error("Placement flush no longer locks installations in order");
        orderedDeferredTables.add("plugin_servers");
      }
      // This cursor is the generation-row ordering contract in migration 0078.
      // Check the installed body so a changed implementation cannot retain the ordering claim.
      if (procedure === "opensteer_flush_integration_authority") {
        if (!/order\s+by\s+owner_user_id\s+loop/iu.test(byName.get(procedure) ?? ""))
          throw new Error("Authority generation flush no longer orders owner rows");
        if (byName.has("opensteer_flush_plugin_placement_checks")) {
          const flush = byName.get(procedure) ?? "";
          const placements = byName.get("opensteer_flush_plugin_placement_checks") ?? "";
          if (
            !/perform opensteer_flush_plugin_placement_checks\(\);\s*for authority_owner_id in/u.test(
              flush,
            ) ||
            // One row per plugin before 0226; since then one per installation, locked in
            // plugin then installation order and joined back by installation.
            !/order by placement\.plugin_id(?:, placement\.installation_id)? for no key update of placement\s*\)\s*update plugin_servers placement[\s\S]*?from locked where placement\.(plugin_id|installation_id) = locked\.\1;/u.test(
              placements,
            )
          )
            throw new Error(
              "Authority flush no longer locks placement rows before owner generations",
            );
          orderedDeferredTables.add("plugin_servers");
        }
        orderedDeferredTables.add("integration_authority_generations");
        if (byName.has("opensteer_flush_plugin_settings_revisions")) {
          if (
            !/perform\s+opensteer_flush_plugin_settings_revisions\s*\(\)/iu.test(
              byName.get(procedure) ?? "",
            )
          )
            throw new Error("Authority flush no longer flushes plugin revisions first");
          if (
            !/order\s+by\s+owner_user_id,\s*target_key\s+loop/iu.test(
              byName.get("opensteer_flush_plugin_settings_revisions") ?? "",
            )
          )
            throw new Error("Plugin revision flush no longer orders owner targets");
          orderedDeferredTables.add("plugin_owner_settings");
        }
      }
    }
    triggers.set(table, [
      ...new Set([...(triggers.get(table) ?? []), ...(functions.get(procedure) ?? [])]),
    ]);
  }
  const locks = {
    functions,
    triggers,
    deferredTables: [...deferredTables],
    orderedDeferredTables,
    orderedTriggerTables,
  };
  if (functionLockCache.size >= 64) functionLockCache.clear();
  // Under the version read with it: another session may have changed the schema since.
  functionLockCache.set(String(row.version), locks);
  return locks;
}
function sessionState(client: Client): State {
  const held = new Map<string, Held>();
  let high: Held | undefined;
  for (const [key, locks] of sessionLocks.get(client) ?? []) {
    const strongest = locks.reduce((left, right) =>
      modeStrength[left.mode] >= modeStrength[right.mode] ? left : right,
    );
    held.set(key, strongest);
    if (!high || databaseLockRank(strongest.resource) > databaseLockRank(high.resource))
      high = strongest;
  }
  return {
    savepoints: [],
    database: JSON.stringify([client.host, client.port, client.database]),
    tableNamespace: "",
    legacyPluginTables: false,
    statementId: ++statementSequence,
    statementEdges: new Set(),
    statementViolations: new Set(),
    held,
    privateRows: new Set(),
    mutatedTables: new Set(),
    last: new Map(),
    migration: false,
    functions: new Map(),
    triggers: new Map(),
    deferredTables: [],
    orderedDeferredTables: new Set(),
    orderedTriggerTables: new Map(),
    ...(high
      ? {
          high,
        }
      : {}),
  };
}
/** A session's advisory lock knows no savepoint: once given up, going back to one brings none. */
function unlock(state: State, key: string): void {
  for (const { held } of [state, ...state.savepoints.map(({ before }) => before)]) held.delete(key);
}
async function trackAdvisories(
  client: Client,
  config: QueryConfig,
  origin: StatementOrigin,
  state: State,
): Promise<void> {
  const ts = tokens(config.text);
  if (ts.some((token) => token.text === "pg_advisory_unlock_all")) {
    for (const key of sessionLocks.get(client)?.keys() ?? []) unlock(state, key);
    sessionLocks.delete(client);
    return;
  }
  const expressions: string[] = [];
  const kinds: {
    mode: RowLockMode;
    session: boolean;
    release: boolean;
  }[] = [];
  for (let i = 0; i < ts.length; i++) {
    const name = ts[i]!.text;
    if (
      !/^pg_advisory_(?:xact_)?(?:lock|unlock)(?:_shared)?$/u.test(name) ||
      ts[i + 2]?.text !== "hashtextextended"
    )
      continue;
    const open = ts[i + 3]!;
    const comma = ts
      .slice(i + 4)
      .find((token) => token.text === "," && token.depth === open.depth + 1);
    const close = ts.slice(i + 4).find((token) => token.text === ")" && token.depth === open.depth);
    if (!comma || !close) throw new Error(`Unclassified advisory lock: ${config.text}`);
    expressions.push(
      `jsonb_build_array((${config.text.slice(open.end, comma.start)})::text, (${config.text.slice(comma.end, close.start)})::bigint)`,
    );
    kinds.push({
      mode: name.endsWith("_shared") ? "SHARE" : "UPDATE",
      session: !name.includes("_xact_"),
      release: name.includes("_unlock"),
    });
  }
  if (!expressions.length) return;
  const resolved = await raw(client, {
    text: `select jsonb_build_array(${expressions.join(",")}) as identities`,
    ...(config.values === undefined
      ? {}
      : {
          values: config.values,
        }),
  });
  const identities = resolved.rows[0]!.identities as [string, number][];
  for (const [index, [value, seed]] of identities.entries()) {
    const kind = kinds[index]!;
    const resource = advisoryLockResource(value, seed);
    const identity = resource + ":" + value;
    if (kind.release) {
      const held = sessionLocks.get(client)?.get(identity);
      const index = held?.findIndex((entry) => entry.mode === kind.mode) ?? -1;
      if (held && index >= 0) held.splice(index, 1);
      if (!held?.length) {
        sessionLocks.get(client)?.delete(identity);
        unlock(state, identity);
      }
      continue;
    }
    acquire(state, resource, value, kind.mode, config.text, origin);
    if (kind.session) {
      let locks = sessionLocks.get(client);
      if (!locks) {
        locks = new Map();
        sessionLocks.set(client, locks);
      }
      locks.set(identity, [
        ...(locks.get(identity) ?? []),
        {
          resource,
          key: value,
          mode: kind.mode,
          statement: config.text,
          get stack() {
            return origin.stack;
          },
          statementId: state.statementId,
        },
      ]);
    }
  }
}
const databaseHandle =
  /packages\/database\/src\/(?:connection|operation-budget-executor|lock-order-checker\.test-support)\.ts$|control-plane\/src\/database\/database\.ts$/u;
/** And what copies a whole database: its target has no other user, and its source is only read. */
const migrationCaller =
  /migration\/migrator\.js|packages\/database\/src\/(?:migrations|personal-state-schema|database-looks)\.ts|control-plane\/src\/database\/migrations\.ts/u;
/**
 * The code that issued a statement. Formatting a stack maps every frame through
 * the test runner's source maps, so its text is built only for an edge or a
 * violation; the migration exemption reads the frames' files directly.
 */
class StatementOrigin {
  readonly #frames: readonly NodeJS.CallSite[];
  readonly #prepare = Error.prepareStackTrace;
  #stack: string | undefined;
  #fromMigration: boolean | undefined;
  constructor() {
    const limit = Error.stackTraceLimit;
    const holder: {
      stack?: NodeJS.CallSite[];
    } = {};
    Error.stackTraceLimit = 40;
    Error.prepareStackTrace = (_error, frames) => frames;
    try {
      // Frames start at the patched query, as they did when it built an Error
      // itself. Reading the stack here, under the override, keeps them unformatted.
      Error.captureStackTrace(holder, StatementOrigin);
      this.#frames = holder.stack ?? [];
    } finally {
      Error.prepareStackTrace = this.#prepare;
      Error.stackTraceLimit = limit;
    }
  }
  get fromMigration(): boolean {
    this.#fromMigration ??= this.#frames.some((frame) =>
      migrationCaller.test(frame.getFileName() || frame.getScriptNameOrSourceURL() || ""),
    );
    return this.#fromMigration;
  }
  /**
   * Whether product code issued it: the nearest frame of this repository, past the database
   * handles and their operation budget, is not a test's. A statement with no such frame counts.
   */
  get fromProduct(): boolean {
    for (const frame of this.#frames) {
      const file = frame.getFileName() || frame.getScriptNameOrSourceURL() || "";
      if (!/\.[cm]?[jt]sx?$/u.test(file) || /node_modules|node:/u.test(file)) continue;
      if (databaseHandle.test(file)) continue;
      return !/\.test\.|\.test-support\.|\/fixtures\//u.test(file);
    }
    return true;
  }
  get stack(): string {
    if (this.#stack === undefined) {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 0;
      const error = new Error("Lock acquisition");
      Error.stackTraceLimit = limit;
      this.#stack = String(this.#prepare(error, [...this.#frames]));
    }
    return this.#stack;
  }
}
function exemptLoneStatement(sql: string, issuer: StatementOrigin): boolean {
  // Better Auth owns this best-effort prune. Two Account replicas can race, but the
  // library logs a failed prune and continues. Actual deadlocks still fail the suite.
  if (sql === 'delete from "auth_rate_limits" where "auth_rate_limits"."last_request" < $1')
    return issuer.stack.includes("/better-auth/dist/api/rate-limiter/");
  // The Host holds the deployment lease and has not begun serving shell or browser
  // work. Deployment adoption uses an explicit transaction and stays checked.
  if (sql.startsWith('update "machine_access_sessions"'))
    return issuer.stack.includes("endAllOpenShellSessions");
  return (
    sql.startsWith("update browser_sessions b") &&
    issuer.stack.includes("recoverConnectionCdpAttempts")
  );
}
/**
 * Attempts are created, replaced and ended in line, each under the deployment's sync lock, so what
 * a Runner's report reads of its attempt under that lock stays true until it commits.
 */
function requireSyncLock(
  state: State | undefined,
  ts: readonly Token[],
  statement: string,
  issuer: StatementOrigin,
): void {
  if (!changesAttempts(ts) || !issuedInProduct(issuer)) return;
  for (const [row, { mode }] of state?.held ?? [])
    if (row.startsWith("client_sync_state:") && modeStrength[mode] >= modeStrength["NO KEY UPDATE"])
      return;
  violation("run_attempts written without the client_sync_state lock", state?.high, {
    resource: "run_attempts",
    key: "",
    mode: "NO KEY UPDATE",
    statement,
    stack: issuer.stack,
  });
}
function issuedInProduct(issuer: StatementOrigin): boolean {
  return !issuer.fromMigration && (productScope.getStore() === true || issuer.fromProduct);
}
function copyHoldings({ held, privateRows, mutatedTables, high, last }: Holdings): Holdings {
  return {
    held: new Map(held),
    privateRows: new Set(privateRows),
    mutatedTables: new Set(mutatedTables),
    ...(high ? { high } : {}),
    last: new Map(last),
  };
}
/** Going back to a savepoint gives up what was locked since; releasing one keeps it. */
function followSavepoint(client: Client, state: State, ts: readonly Token[]): void {
  const name = ts.findLast(({ text }) => text !== ";")!.text;
  if (ts[0]!.text === "savepoint") {
    state.savepoints.push({ name, before: copyHoldings(state) });
    return;
  }
  const index = state.savepoints.findLastIndex((savepoint) => savepoint.name === name);
  if (index < 0) return;
  const [savepoint] = state.savepoints.splice(index);
  if (ts[0]!.text === "release") return;
  delete state.high;
  Object.assign(state, copyHoldings(savepoint!.before));
  const session = sessionState(client);
  for (const [key, lock] of session.held) state.held.set(key, lock);
  const restored = savepoint!.before.high;
  if (
    session.high &&
    (!restored || databaseLockRank(session.high.resource) > databaseLockRank(restored.resource))
  )
    state.high = session.high;
  // The savepoint itself stays, to go back to again.
  state.savepoints.push(savepoint!);
}
async function checked(
  client: Client,
  config: QueryConfig,
  origin: StatementOrigin,
): Promise<QueryResult<QueryResultRow>> {
  const sql = config.text;
  const statementTokens = tokens(sql);
  const op = statementTokens[0]?.text;
  const open = states.get(client);
  if (open && (open.migration || origin.fromMigration)) {
    // Nothing in a migration transaction is checked, so a batch that neither
    // begins nor ends a transaction runs as sent instead of one statement at a time.
    let starts = true;
    let control = false;
    for (const token of statementTokens) {
      if (starts && ["begin", "start", "commit", "rollback"].includes(token.text)) control = true;
      starts = token.text === ";" && token.depth === 0;
    }
    if (!control) {
      open.migration = true;
      return raw(client, config);
    }
  }
  if (states.has(client) || op === "begin" || op === "start") {
    const parts: string[] = [];
    let start = 0;
    for (const token of statementTokens) {
      if (token.text !== ";" || token.depth !== 0) continue;
      const part = sql.slice(start, token.start);
      if (tokens(part).length) parts.push(part);
      start = token.end;
    }
    if (tokens(sql.slice(start)).length) parts.push(sql.slice(start));
    if (parts.length > 1 && !config.values?.length) {
      const results: QueryResult<QueryResultRow>[] = [];
      for (const part of parts)
        results.push(
          await checked(
            client,
            {
              ...config,
              text: part,
            },
            origin,
          ),
        );
      // pg's simple-query protocol returns one result per statement. This
      // driver-boundary shape is preserved for the adapter's raw SQL batches.
      return results as unknown as QueryResult<QueryResultRow>;
    }
  }
  if (op === "begin" || op === "start") {
    // Migration tests recreate public on a reused client; connection identity
    // does not imply the extension still exists. Check the live catalogue.
    if (
      !(
        await raw(
          client,
          "select to_regprocedure('public.pgrowlocks(text)') is not null as present",
        )
      ).rows[0]!.present
    ) {
      try {
        await raw(client, "create extension if not exists pgrowlocks with schema public");
      } catch (error) {
        // Concurrent first BEGINs can both observe an absent extension. A
        // competing installation is sufficient; never mask any other failure.
        if (
          !(
            await raw(
              client,
              "select to_regprocedure('public.pgrowlocks(text)') is not null as present",
            )
          ).rows[0]!.present
        )
          throw error;
      }
    }
    const result = await raw(client, config);
    try {
      // Host and Account service schemas live in separate databases; identically
      // named tables are different resources. Recheck after schema recreation, and
      // only after BEGIN: another session may commit a change until then.
      const catalog = (await prepared(client, schemaState)).rows[0]!;
      states.set(client, {
        ...sessionState(client),
        tableNamespace: catalog.control_plane ? "control-plane:" : "",
        legacyPluginTables: Boolean(catalog.legacy_plugin_tables),
        ...(await functionLocks(client, String(catalog.version))),
      });
      return result;
    } catch (error) {
      states.delete(client);
      try {
        await raw(client, "rollback");
      } catch {
        // pg-pool discards an ended client when its owner releases it.
        await client.end().catch(() => undefined);
      }
      throw error;
    }
  }
  const state = states.get(client);
  if (!state) {
    const issuer = holds.getStore()?.origin ?? origin;
    requireSyncLock(undefined, statementTokens, sql, issuer);
    if (
      locksRows(statementTokens) &&
      issuedInProduct(issuer) &&
      !exemptLoneStatement(sql, issuer)
    ) {
      // A lone statement is a transaction of its own, and locks its rows like any other.
      await checked(client, { text: "begin" }, issuer);
      try {
        const result = await checked(client, config, issuer);
        await checked(client, { text: "commit" }, issuer);
        return result;
      } catch (error) {
        await checked(client, { text: "rollback" }, issuer).catch(() => undefined);
        throw error;
      }
    }
    await trackAdvisories(client, config, origin, sessionState(client));
    return raw(client, config);
  }
  const toSavepoint = op === "rollback" && statementTokens.some(({ text }) => text === "to");
  if (op === "commit" || (op === "rollback" && !toSavepoint)) {
    try {
      // Without an xid, no row change could have queued a deferred trigger.
      // Probing their tables anyway can deadlock a reader against fixture TRUNCATE.
      if (
        op === "commit" &&
        !state.migration &&
        state.deferredTables.length &&
        (await raw(client, "select pg_current_xact_id_if_assigned() is not null as assigned"))
          .rows[0]!.assigned
      )
        await checked(
          client,
          {
            text: "set constraints all immediate",
          },
          origin,
        );
      return await raw(client, config);
    } finally {
      states.delete(client);
    }
  }
  // Kysely's migration transaction uses a database-wide lock and historical DDL.
  // It cannot participate in application row-lock cycles; test/application DML is checked.
  if (/kysely_migration_lock/u.test(sql) || origin.fromMigration) state.migration = true;
  if (state.migration) return raw(client, config);
  if (toSavepoint || op === "savepoint" || op === "release") {
    const result = await raw(client, config);
    followSavepoint(client, state, statementTokens);
    return result;
  }
  state.statementId = ++statementSequence;
  state.statementEdges.clear();
  state.statementViolations.clear();
  await trackAdvisories(client, config, origin, state);
  const classification = classify(sql);
  requireSyncLock(state, classification.ts, sql, holds.getStore()?.origin ?? origin);
  if (classification.mutation) state.mutatedTables.add(classification.mutation.table);
  const flushingDeferred = /^set\s+constraints\s+all\s+immediate\s*;?$/iu.test(sql);
  // pgrowlocks reports physical order. Recognize the verified placement cursor only when
  // this transaction retires a device and leaves the app and package adapters alone.
  const retiringPlacements =
    flushingDeferred &&
    ["runners", "devices", "device_drivers"].some((table) => state.mutatedTables.has(table)) &&
    !(state.legacyPluginTables && state.mutatedTables.has("plugins")) &&
    ![
      "integration_servers",
      "integration_installations",
      "apps",
      "app_servers",
      "app_versions",
    ].some((table) => state.mutatedTables.has(table));
  if (flushingDeferred)
    for (const table of state.deferredTables)
      classification.targets.push({
        table,
        alias: table,
      });
  for (let i = 0; i < classification.ts.length; i++) {
    const token = classification.ts[i]!;
    if (classification.ts[i + 1]?.text !== "(") continue;
    for (const table of state.functions.get(token.text) ?? []) {
      if (!classification.targets.some((target) => target.table === table))
        classification.targets.push({
          table,
          alias: table,
        });
    }
  }
  if (!classification.targets.length) return raw(client, config);
  const names = new Map(
    classification.targets.map(({ table, qualified }) => [table, qualified ?? quote(table)]),
  );
  const tables = [...names.keys()];
  // A mutation's trigger targets join only while they still exist; the first
  // table to name a target places it.
  const triggered: {
    readonly table: string;
    readonly target: string;
  }[] = [];
  for (const table of classification.mutation ? tables : [])
    for (const target of state.triggers.get(table) ?? [])
      if (!tables.includes(target) && !triggered.some((entry) => entry.target === target))
        triggered.push({
          table,
          target,
        });
  // Asked for each statement: this transaction or another session may have changed a key since.
  // The same full name then serves the primary key, both snapshots and pgrowlocks.
  const catalog = await relationCatalog(client, [
    ...names.values(),
    ...triggered.map(({ target }) => quote(target)),
  ]);
  for (const { target } of triggered)
    if (catalog.get(quote(target))!.name !== undefined) tables.push(target);
  const found = tables.map((table) => catalog.get(names.get(table) ?? quote(table))!);
  const relations = tables.map(
    (table, index) => found[index]!.name ?? names.get(table) ?? quote(table),
  );
  const keys = found.map((relation) => relation.keys);
  // Every table's snapshot and the transaction ID come from one statement, in
  // that order, so the statement below is bracketed by two round trips.
  const snapshots = await prepared(
    client,
    tables
      .map(
        (table, index) =>
          `select ${index} as t, ${keyExpression(table, "r", keys[index]!)} as key, r.xmin::text as xmin from ${relations[index]} r union all `,
      )
      .join("") + "select -1, pg_current_xact_id()::xid::text, null",
  );
  // Each table's row keys before the statement, with their xmin.
  const before = tables.map(() => new Map<string, string>());
  let xid = "";
  for (const row of snapshots.rows) {
    if (row.t < 0) xid = String(row.key);
    else before[row.t as number]!.set(String(row.key), String(row.xmin));
  }
  let statement = sql;
  const mutation = classification.mutation;
  if (mutation) {
    const clean = sql.replace(/;\s*$/u, "");
    statement =
      clean +
      (classification.returning ? ", " : " returning ") +
      keyExpression(mutation.table, mutation.alias, keys[tables.indexOf(mutation.table)]!) +
      " as __opensteer_lock_key";
  }
  const result = await raw(client, {
    ...config,
    text: statement,
  });
  // An open savepoint locks and writes under an ID of its own, which this backend holds a lock on.
  const own = new Set([xid]);
  if (state.savepoints.length)
    for (const { id } of (
      await prepared(
        client,
        "select transactionid::text as id from pg_locks where locktype = 'transactionid' and pid = pg_backend_pid() and mode = 'ExclusiveLock'",
      )
    ).rows)
      own.add(String(id));
  const keyShare = /for key share/u.test(classification.ts.map((token) => token.text).join(" "));
  const observed = await prepared(
    client,
    tables
      .map((table, index) => {
        const key = keyExpression(table, "r", keys[index]!);
        const relation = relations[index]!;
        return `select ${index} as t, true as locked, ${key} as key, held.mode as value from public.pgrowlocks($${index + 2}) p join ${relation} r on r.ctid=p.locked_row cross join lateral unnest(p.xids,p.modes) as held(xid,mode) where held.xid = any($1::xid[])${keyShare ? "" : " and held.mode <> 'For Key Share'"} union all select ${index}, false, ${key}, r.xmin::text from ${relation} r where r.xmin = any($1::xid[])`;
      })
      .join(" union all "),
    [[...own], ...relations],
  );
  for (const [index, table] of tables.entries()) {
    const prior = before[index]!;
    const rows = observed.rows.filter((row) => row.t === index);
    const locked = rows.filter((row) => row.locked);
    // Rows this transaction wrote, excluding those it had written before this statement.
    const written = rows
      .filter((row) => !row.locked && !own.has(prior.get(String(row.key)) ?? ""))
      .map((row) => String(row.key));
    const returned =
      mutation?.table === table ? result.rows.map((row) => String(row.__opensteer_lock_key)) : [];
    const acquired = new Map<string, RowLockMode>();
    const note = (key: string, mode: RowLockMode) => {
      const previous = acquired.get(key);
      if (!previous || modeStrength[mode] > modeStrength[previous]) acquired.set(key, mode);
    };
    for (const row of locked) note(String(row.key), rowMode(String(row.value)));
    for (const key of written) note(key, "NO KEY UPDATE");
    for (const key of returned)
      note(key, classification.ts[0]?.text === "delete" ? "UPDATE" : "NO KEY UPDATE");
    for (const key of acquired.keys()) {
      if (!prior.has(key)) state.privateRows.add(table + ":" + key);
    }
    // Multi-row writes need a preceding ordered fence; read-only batches do
    // not conflict with one another. Upgrades remain visible acquisitions.
    // Only a top-level ORDER BY on a locking read orders its row locks: one in
    // a subquery or window does not, and UPDATE or DELETE cannot carry one.
    const statement = topLevelSql(sql);
    const ordered =
      (!/^\s*(?:update|delete|insert)\b/iu.test(statement) && /\border\s+by\b/iu.test(statement)) ||
      // Feed rows are written and pruned only under the deployment fence, so prunes never interleave.
      (table === "client_changes" &&
        /^\s*delete\b/iu.test(statement) &&
        [...state.held.keys()].some((key) => key.startsWith("client_sync_state:"))) ||
      // One changed row fires each trigger once, so the order in its body is the whole order.
      (mutation !== undefined &&
        mutation.table !== table &&
        (result.rowCount ?? 0) <= 1 &&
        state.orderedTriggerTables.get(mutation.table)?.has(table)) ||
      (flushingDeferred &&
        state.orderedDeferredTables.has(table) &&
        (table !== "plugin_servers" || retiringPlacements)) ||
      (table === "plugin_owner_settings" &&
        state.orderedDeferredTables.has(table) &&
        classification.ts.some(
          (token, index) =>
            token.text === "opensteer_flush_plugin_settings_revisions" &&
            classification.ts[index + 1]?.text === "(",
        ));
    const existing = [...acquired].filter(([key, mode]) => {
      const held = state.held.get(table + ":" + key);
      return (
        !state.privateRows.has(table + ":" + key) &&
        (!held || modeStrength[held.mode] < modeStrength[mode])
      );
    });
    if (
      existing.length > 1 &&
      !ordered &&
      existing.some(([, mode]) => rowLockModesConflict(mode, mode))
    )
      violation(`unordered multi-row ${table} acquisition`, state.high, {
        resource: table,
        key: existing.map(([key]) => key).join(","),
        mode: existing[0]![1],
        statement: sql,
        stack: origin.stack,
      });
    const checkedModes = new Set<RowLockMode>();
    for (const [key, mode] of existing.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      // This table's new rows cannot change the other resources held by the transaction.
      acquire(state, table, key, mode, sql, origin, !checkedModes.has(mode));
      checkedModes.add(mode);
    }
  }
  if (mutation) {
    for (const row of result.rows) delete row.__opensteer_lock_key;
    result.fields = result.fields.filter((field) => field.name !== "__opensteer_lock_key");
    if (!classification.returning) result.rows = [];
  }
  return result;
}

/** Off: the statement runs as sent, and a transaction observed so far is abandoned. */
function unobserved(client: Client, config: QueryConfig): Promise<QueryResult<QueryResultRow>> {
  states.delete(client);
  return raw(client, config);
}

/**
 * Patch the driver and executor before database handles exist. Integration setupFiles must run
 * first because createDatabase binds the executor method when it installs its operation budget.
 * The raw authority and startup lock sessions reserve process-singleton pool capacity outside
 * the Kysely callback scopes used to detect nested checkouts.
 */
export function installLockOrderChecker(): void {
  executorPrototype.provideConnection = function <T>(
    this: DefaultQueryExecutor,
    consumer: (connection: DatabaseConnection) => Promise<T>,
    options?: AbortableOperationOptions,
  ): Promise<T> {
    const provide = nativeProvideConnection<T>;
    if (lockOrderMode() === "off") return provide.call(this, consumer, options);
    const hold: Hold = {
      parent: holds.getStore(),
      origin: new StatementOrigin(),
      acquiring: true,
      live: true,
    };
    return holds.run(hold, async () => {
      try {
        return await provide.call(
          this,
          (connection) => {
            hold.acquiring = false;
            return consumer(connection);
          },
          options,
        );
      } finally {
        hold.live = false;
      }
    });
  };

  Pool.prototype.connect = function (this: Pool, callback?: (error: Error) => void) {
    if (lockOrderMode() !== "off") {
      const hold = holds.getStore();
      for (let holder = hold; holder; holder = holder.parent) {
        if (!holder.live || holder.pool !== this) continue;
        const prior = { stack: holder.origin.stack };
        const current = { stack: new StatementOrigin().stack };
        const error = report(
          "nested checkout from a pool this call already holds",
          { prior, current },
          () => `Previous checkout:\n${prior.stack}\nNext checkout:\n${current.stack}`,
        );
        if (error) {
          if (callback) {
            process.nextTick(callback, error);
            return;
          }
          return Promise.reject(error);
        }
        break;
      }
      if (hold?.acquiring && hold.pool === undefined) hold.pool = this;
    }
    return Reflect.apply(nativePoolConnect, this, callback ? [callback] : []);
  } as typeof Pool.prototype.connect;

  Client.prototype.query = function (
    this: Client,
    input: string | QueryConfig,
    values?: unknown[] | ((error: Error | null, result?: QueryResult) => void),
    callback?: (error: Error | null, result?: QueryResult) => void,
  ) {
    const config =
      typeof input === "string"
        ? {
            text: input,
            ...(Array.isArray(values)
              ? {
                  values,
                }
              : {}),
          }
        : input;
    const cb = typeof values === "function" ? values : callback;
    // Read per statement, so a test can opt in or out for its own scope. Off still
    // queues behind earlier checked statements to keep this client's order.
    const origin = lockOrderMode() === "off" ? undefined : new StatementOrigin();
    const previous = queues.get(this) ?? Promise.resolve();
    const pending = previous
      .catch(() => undefined)
      .then(() => (origin ? checked(this, config, origin) : unobserved(this, config)))
      .catch((error: unknown) => {
        if (
          error instanceof Error &&
          "code" in error &&
          (error.code === "40P01" || error.code === "40001")
        ) {
          recordedTransactionConflicts.push({
            code: error.code,
            statement: config.text,
          });
        }
        throw error;
      });
    queues.set(this, pending);
    if (cb) {
      void pending.then(
        (result) => cb(null, result),
        (error) => cb(error instanceof Error ? error : new Error(String(error))),
      );
      return;
    }
    return pending;
  } as typeof Client.prototype.query;
}
