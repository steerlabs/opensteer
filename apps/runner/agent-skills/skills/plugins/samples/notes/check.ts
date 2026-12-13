import assert from "node:assert/strict";
import { test } from "node:test";
import * as Testing from "apps/testing";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { app } from "./index.ts";

await test("notes ask before writing, archive at nine and run a report", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const notes = yield* Testing.make(app, {
          migrations: new URL("./migrations/", import.meta.url),
          now: new Date("2026-12-01T08:59:00Z"),
        });
        const caller = { as: "ann" };
        assert.equal((yield* notes.listSkills(caller))[0]?.uri, "skill://notes/SKILL.md");
        const input = { body: "milk" };
        const ask = yield* notes.callTool("add", input, caller);
        assert.equal(ask.questions.q0?.message, "Save this note?");
        assert.deepEqual(yield* notes.sql`SELECT body FROM notes`, []);
        const answer = yield* notes.callTool("add", input, {
          ...caller,
          requestState: ask.requestState,
          answers: { q0: { action: "accept", content: { confirm: true } } },
        });
        assert.equal(answer.structured, "Saved");
        const run = yield* notes.callTool("start_report", { day: "Tuesday" }, caller);
        assert.equal(typeof run.structured, "string");
        yield* notes.advance("2 minutes");
        assert.equal((yield* notes.sql`SELECT archived FROM notes`)[0]?.archived, 1);
        yield* notes.advance("1 hour");
        assert.match(JSON.stringify(yield* notes.logs), /Tuesday/u);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  ));
