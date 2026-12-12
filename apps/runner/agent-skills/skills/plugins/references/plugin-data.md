# SQLite and files

Each installed plugin has its own SQLite database and file system. Both survive code updates and activation of older versions. A path here is private to the plugin. For per-person data, scope rows and paths by the caller from `Session.current`.

## Migrations

The [notes sample](../samples/notes/index.ts) creates its table in [migrations/0001_notes.sql](../samples/notes/migrations/0001_notes.sql).

<!-- sample: notes/migrations/0001_notes.sql -->

```sql
CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL, archived INTEGER DEFAULT 0);
```

Numbers are positive and unique. Add a higher number for each change. A `.sql` file contains SQL statements. A `.ts` migration default-exports an Effect. Keep applied files unchanged. The host can commit a migration even if a later migration or publication fails. An older version can run against the resulting schema, so add columns with defaults and keep columns older versions read.

## Write after a question

`SqlClient.SqlClient` from `effect/sql` binds values in tagged templates. Use `sql.withTransaction` for statements that must commit together and let failures escape the transaction. `FileSystem.FileSystem` from `effect` supports paths, bytes, text and streams. File writes and external requests are separate from the SQL transaction.

<!-- sample: notes/index.ts -->

```ts
const live = tools.toLayer(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const files = yield* FileSystem.FileSystem;
    return {
      add: ({ body }) =>
        Effect.gen(function* () {
          const { confirm } = yield* Ask.ask({
            message: "Save this note?",
            schema: Schema.Struct({ confirm: Schema.Boolean }),
          });
          if (!confirm) return "Skipped";
          yield* sql`INSERT INTO notes (body) VALUES (${body})`.pipe(Effect.orDie);
          yield* files.writeFileString("/latest.txt", body).pipe(Effect.orDie);
          return "Saved";
        }).pipe(Effect.catchTag("ElicitationDeclined", () => Effect.succeed("Skipped"))),
      start_report: ({ day }) => Report.execute({ day }, { discard: true }).pipe(Effect.orDie),
    };
  }),
);
```

Here `files.writeFileString` overwrites the latest note. Use `files.readFileString` to read it or `files.stream` and `files.sink` for larger values. A failure after the insert can leave the row saved. Give retried writes a stable key if duplicates matter. [The test](../samples/notes/check.ts) supplies the migration directory and inspects the rows before and after an answer.
