import { createId } from "@opensteer/core";
import { sql } from "kysely";
import { expect } from "vitest";
import { describeStore } from "./store.integration.test-support.js";
import { jsonValue } from "./store-primitives.js";
import { searchTaskMessages } from "./thread-history.js";

describeStore("searching a word said many times", (it) => {
  it("looks up the newest message only until the page of matching titles fills", async ({
    storeFixture: f,
  }) => {
    const task = await f.startRunFixture("titles");
    // The two most recent matches have nothing published. Keep looking past those two.
    await sql`
      insert into threads (id, lineage_root_thread_id, purpose, title, icon_source, color,
        environment_id, harness_instance_id, model_selection, created_by, created_by_principal_id, asked_at)
      select t.id, t.id, 'task', 'Orchard ' || n, icon_source, color, environment_id, harness_instance_id,
        model_selection, created_by, created_by_principal_id, now() - n * interval '1 minute'
      from threads cross join (
        select n, 'thr_90000000-0000-4000-8000-' || lpad(n::text, 12, '0') as id
        from generate_series(1, 100) n
      ) t
      where threads.id = ${task.threadId}
    `.execute(f.database);
    await sql`
      insert into messages(id,thread_id,sequence,kind,actor_principal_id,author,content,created_at,published)
      select 'msg_' || gen_random_uuid(), t.id, 1, kind, actor_principal_id, author, content, now(),
        t.title not in ('Orchard 1', 'Orchard 2')
      from (select * from messages where thread_id = ${task.threadId} limit 1) m
      cross join threads t where t.title like 'Orchard %'
    `.execute(f.database);
    await sql`analyze messages, threads`.execute(f.database);
    await f.database.transaction().execute(async (tx) => {
      const scans = async () =>
        (
          await sql<{ count: number }>`select (seq_scan + coalesce(idx_scan, 0))::int as count
            from pg_stat_xact_user_tables where relid = 'messages'::regclass`.execute(tx)
        ).rows[0]!.count;
      const before = await scans();
      const results = await searchTaskMessages(tx, task.userId, "orchard");
      expect(results.map((hit) => hit.title)).toEqual(
        Array.from({ length: 20 }, (_, i) => `Orchard ${i + 3}`),
      );
      // Also allow for the date boundary and looking for the word in message bodies.
      expect((await scans()) - before).toBeLessThanOrEqual(30);
    });

    // With every timestamp tied, the id decides both the last place and the order of the page.
    await sql`update threads set asked_at = now() where title like 'Orchard %'`.execute(f.database);
    const tied = await searchTaskMessages(f.database, task.userId, "orchard");
    expect(tied.map((hit) => hit.title)).toEqual(
      Array.from({ length: 20 }, (_, i) => `Orchard ${100 - i}`),
    );
  });

  it("finds the message that said it last", async ({ storeFixture: f }) => {
    const task = await f.startRunFixture("message-search");
    const message = await f.database
      .selectFrom("messages")
      .selectAll()
      .where("threadId", "=", task.threadId)
      .limit(1)
      .executeTakeFirstOrThrow();
    const ids = Array.from({ length: 100 }, () => createId("message"));
    // Where a row lies says nothing about when it was said. The newest lies in the middle here, so
    // that neither end of the table, nor of the task, holds it by chance.
    const newest = ids[50]!;
    const minute = 60_000;
    const start = message.createdAt.getTime() - 1_000 * minute;
    await f.database
      .insertInto("messages")
      .values(
        ids.map((id, index) => ({
          ...message,
          content: jsonValue([{ type: "text", text: `Harvest note ${index}` }]),
          id,
          sequence: String(index + 20),
          createdAt: new Date(start + (id === newest ? 500 : index) * minute),
        })),
      )
      .execute();

    const found = (await searchTaskMessages(f.database, task.userId, "harvest")).map(
      ({ messageId }) => messageId,
    );
    expect(found).toHaveLength(40);
    expect(found).toContain(newest);
  });

  it("fills up with older ones, each once and in order", async ({ storeFixture: f }) => {
    const task = await f.startRunFixture("message-search-fill");
    // One message a minute, back from the task's own, stored in no order. All from the 9,986th back
    // say the word, on both sides of the newest 10,000.
    await sql`
      insert into messages
      select filled.* from (select * from messages where thread_id = ${task.threadId} limit 1) as one
      cross join generate_series(1, 10100) as n
      cross join lateral jsonb_populate_record(null::messages, to_jsonb(one) || jsonb_build_object(
        'id', 'msg_' || gen_random_uuid(),
        'sequence', n + 20,
        'created_at', one.created_at - n * interval '1 minute',
        'content', jsonb_build_array(jsonb_build_object('type', 'text', 'text',
          case when n < 9986 then 'Weather' else 'Harvest' end || ' note ' || n ||
          case when n = 10050 then ' barley' else '' end))
      )) as filled
      order by md5(n::text)`.execute(f.database);
    const stored = await f.database.selectFrom("messages").select(["id", "sequence"]).execute();
    const back = new Map(stored.map(({ id, sequence }) => [id, Number(sequence) - 20]));
    const search = async (words: string) =>
      (await searchTaskMessages(f.database, task.userId, words)).map(
        ({ messageId }) => back.get(messageId) ?? 0,
      );

    const found = await search("harvest");
    expect(found.slice(0, 10)).toEqual(Array.from({ length: 10 }, (_, index) => 9_986 + index));
    expect(new Set(found).size).toBe(40);
    expect(found).toEqual([...found].sort((a, b) => a - b));
    // An older one that isn't among them comes with another of its words.
    expect(await search("harvest barley")).toEqual([10_050]);
  });
});
