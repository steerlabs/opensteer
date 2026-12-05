## App data

An app with SQL files in `migrations/` owns a per-installation SQLite database
(persisted across versions) accessed synchronously through `ctx.sql` (see
`framework.describe("Sql")`). Without `migrations/`, the app has no database and
every SQL call fails.

```ts
import {
  defineApp,
  mutation,
  object,
  query,
  router,
  string,
  type MutationContext,
  type QueryContext,
} from "apps";

const requirements = {};
type Message = { id: string; subject: string };

const list = query(
  { input: object({ mailbox: string() }) },
  async ({ sql }: QueryContext<typeof requirements>, { mailbox }) =>
    sql
      .exec<Message>(
        "SELECT id, subject FROM messages WHERE mailbox = ? ORDER BY created_at DESC LIMIT 50",
        mailbox,
      )
      .toArray(),
);

const add = mutation(
  { input: object({ mailbox: string(), subject: string() }) },
  async ({ sql }: MutationContext<typeof requirements>, message) =>
    sql
      .exec<Message>(
        "INSERT INTO messages (id, mailbox, subject, created_at) VALUES (?, ?, ?, ?) RETURNING id, subject",
        crypto.randomUUID(),
        message.mailbox,
        message.subject,
        Date.now(),
      )
      .one(),
);

export default defineApp(requirements, { tools: router({ list, add }) });
```

`migrations/0001_messages.sql`:

```sql
CREATE TABLE messages (
  id TEXT PRIMARY KEY NOT NULL,
  mailbox TEXT NOT NULL,
  subject TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX messages_mailbox ON messages (mailbox, created_at);
```

## Durable Object SQLite semantics

`ctx.sql` mirrors Cloudflare Durable Object `SqlStorage` on every host, local
included:

- **Bound numbers are `REAL`**: JavaScript numbers bind as SQLite `REAL`, even
  whole integers. An `INTEGER` column still stores `5` as `5`, but in
  expressions `? / 10` evaluates to `0.5` and `'acct-' || ?` evaluates to
  `'acct-5.0'`. Use `CAST(? AS INTEGER)` when integer semantics matter. Always
  bind inputs with `?`; never interpolate values into SQL.
- **Cursor materialization**: `exec(query, ...bindings)` returns already-read
  rows (`toArray()`, `one()`, iteration, `columnNames`, `rowsRead`,
  `rowsWritten`). `one()` throws unless exactly one row was returned.
- **`rowsWritten` counts index writes**: updating an indexed column on one row
  reports `rowsWritten === 2`. Check `rowsWritten > 0`, never `=== 1`, for
  conditional updates:

```ts
import { mutation, object, string, type MutationContext } from "apps";

export const cancel = mutation(
  { input: object({ id: string() }) },
  async ({ sql }: MutationContext<Record<string, never>>, { id }) =>
    sql.exec("UPDATE requests SET status = 'cancelled' WHERE id = ? AND status = 'pending'", id)
      .rowsWritten > 0,
);
```

- **Transactions**: outside `transaction(work)`, every statement auto-commits.
  `transaction(work)` runs synchronously (cannot `await`, cannot nest), prevents
  interleaving with concurrent calls, and rolls back the entire transaction if
  any statement throws—even if you catch its error.
- **Read-only queries**: `query` tools run inside a transaction that is always
  rolled back and fail on any write. Mutations, webhooks, and scheduled tools
  can write.
- **Outside calls**: because transactions cannot `await` and external `fetch`
  calls cannot be rolled back, split external mutations into reserve
  (`INSERT ... 'sending'`) → `await fetch(...)` → publish (`UPDATE ... 'sent'`
  or `'failed'`), with a scheduled cleanup for rows stranded in `'sending'`.

## Migrations and reserved tables

- Place SQL files directly in `migrations/` with numeric ordering prefixes
  (`0001_messages.sql`, `0002_add_status.sql`). Comments may appear anywhere,
  including after the last statement.
- Deploy applies unseen migrations in numeric order inside one transaction; any
  failure aborts the deploy without applying migrations or replacing the active
  version. Rolling back to an older version does not undo applied migrations.
- Applied migrations are hash-checked and immutable: renaming, editing, or
  deleting an applied file fails deploy. Schema changes require a new migration.
- `_plugin_engine_*` tables belong to the host (applied migrations, workflow
  step receipts, and `_plugin_engine_legacy_rows (table_name, id, body)` from
  pre-`apps@0.0.1-beta.38` document apps; see
  [upgrades/0.0.1-beta.38.md](upgrades/0.0.1-beta.38.md)). Reading them is
  allowed; modifying them breaks deploys or replays workflow steps.

## Limits and deadlines

- **100 bound parameters per statement**: pass longer lists as one JSON array
  and unpack with `json_each`:

```ts
import { array, object, query, string, type QueryContext } from "apps";

export const byIds = query(
  { input: object({ ids: array(string()) }) },
  async ({ sql }: QueryContext<Record<string, never>>, { ids }) =>
    sql
      .exec<{ id: string; subject: string }>(
        "SELECT id, subject FROM messages WHERE id IN (SELECT value FROM json_each(?))",
        JSON.stringify(ids),
      )
      .toArray(),
);
```

- **100 KB SQL limit**: applies to any statement AND to each entire migration
  file (each migration executes as one SQL string). Split large seeds across
  multiple migration files or insert via a workflow.
- **Other SQLite bounds**: 2 MB max string, BLOB, or row; 100 columns per table;
  5 terms per compound `SELECT` (`UNION`/`INTERSECT`/`EXCEPT`); 50 bytes max
  `LIKE`/`GLOB` pattern.
- **Concurrency**: no per-call row budget, but all other calls to the app wait
  while one SQL statement executes. Index queries, use `LIMIT`, and batch large
  work through a workflow calling one mutation per batch
  ([workflows.md](workflows.md)).
- **Caller deadlines**: MCP `execute` shares 5 minutes across all calls
  (excluding user wait; local `PLUGIN_ENGINE_MCP_TIMEOUT_MS` overrides it);
  workflow steps default to 10 minutes; webhook handlers have 45 s; account
  checks have 15 s. App cache limits are in [tools.md](tools.md).
