import { sql } from "kysely";
import { expect } from "vitest";
import { describeStore } from "./store.integration.test-support.js";
import {
  createNextPersonalTranscriptOrderIndex,
  taskItemsPredicate,
} from "./personal-state-schema.js";

describeStore("what a Run writes, beside a long history", (it) => {
  it("leaves the indexes of a transcript card alone when the card changes", async ({
    storeFixture: { database },
  }) => {
    // PostgreSQL keeps them only while an update changes no column any index names, in its key or
    // in its condition.
    const { rows } = await sql<{ index: string; column: string }>`
      select distinct index.relname as index, attribute.attname as column
      from pg_index
      join pg_class index on index.oid = pg_index.indexrelid
      join pg_depend on pg_depend.classid = 'pg_class'::regclass and pg_depend.objid = index.oid
        and pg_depend.refobjid = pg_index.indrelid and pg_depend.refobjsubid > 0
      join pg_attribute attribute on attribute.attrelid = pg_index.indrelid
        and attribute.attnum = pg_depend.refobjsubid
      where pg_index.indrelid = 'transcript_items'::regclass
        and attribute.attname in ('view', 'revision', 'body', 'refs')
    `.execute(database);
    expect(rows).toEqual([]);
  });

  it("stores one ordered index for both task pages and root pages", async ({
    storeFixture: { database },
  }) => {
    // A Home that stopped after building the old index still has that name as its cursor.
    expect(await createNextPersonalTranscriptOrderIndex(database, "transcript_root")).toBe(
      "transcript_node",
    );
    const { rows } = await sql`select to_regclass('transcript_root') as redundant`.execute(
      database,
    );
    expect(rows).toEqual([{ redundant: null }]);
  });

  it("can find the remaining automation outputs without walking pruned history", async ({
    storeFixture: { database },
  }) => {
    const { rows } = await sql`
      select pg_get_expr(indpred, indrelid) as predicate from pg_index
      where indexrelid = to_regclass('trigger_occurrences_unpruned')
    `.execute(database);
    expect(rows).toEqual([{ predicate: "(output_pruned_at IS NULL)" }]);
  });

  it("reads a task's items and its waiting messages by an index", async ({
    storeFixture: { database },
  }) => {
    const plan = (query: string) =>
      database.transaction().execute(async (tx) => {
        await sql`set local enable_seqscan = off`.execute(tx);
        const { rows } = await sql<{ "QUERY PLAN": string }>`explain ${sql.raw(query)}`.execute(tx);
        return rows.map((row) => row["QUERY PLAN"]).join("\n");
      });
    expect(
      await plan(`select id from transcript_items
        where thread_id = 'thr_x' and visible and ${taskItemsPredicate}
        order by position desc, id desc limit 50`),
    ).toMatch(/Index Scan using transcript_task_items/);
    expect(
      await plan(`select id from transcript_items
        where thread_id = 'thr_x' and visible and node_id is null
        order by position desc, id desc limit 50`),
    ).toMatch(/Index Scan using transcript_task_items/);
    expect(
      await plan(`select message_id from thread_inputs
        where thread_id = 'thr_x' and (state in ('pending', 'claimed') or edit_lease_id is not null)`),
    ).toMatch(/thread_inputs_task/);
  });
});
