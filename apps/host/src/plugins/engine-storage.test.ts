import * as PgClient from "@effect/sql-pg/PgClient";
import { afterEach, expect, test, vi } from "vitest";
import { Effect, Stream, Schedule } from "effect";
import { Statement, type SqlClient } from "effect/sql";
import type { ReactiveStore } from "@opensteer/plugin-engine-reactivity";
import { accountName, backgroundResourceChanges, readEngineLinks } from "./engine-storage.js";

afterEach(() => vi.useRealTimers());
test("continuous committed changes notify within the coalescing window", async () => {
  vi.useFakeTimers();
  const notify = vi.fn();
  let started = false;
  const stream = Stream.fromSchedule(Schedule.spaced("10 millis")).pipe(
    Stream.tap(() =>
      Effect.sync(() => {
        started = true;
      }),
    ),
  );
  const database = {
    reactivity: {
      changes: stream.pipe(
        Stream.map((revision) => ({ namespace: "fixture", revision, tables: ["workflowRuns"] })),
      ),
      read: (_tables: string[], value: unknown) => value,
      subscribe: () =>
        stream.pipe(Stream.map((revision) => ({ value: [{ signature: String(revision) }] }))),
    } as unknown as ReactiveStore,
  };
  const controller = new AbortController();
  const running = Effect.runPromise(backgroundResourceChanges(database, notify), {
    signal: controller.signal,
  }).catch(() => undefined);
  try {
    await vi.advanceTimersByTimeAsync(10);
    expect(started, "Committed-change stream never registered").toBe(true);
    await vi.advanceTimersByTimeAsync(150);
    expect(notify).toHaveBeenCalledWith(["workflowRuns"]);
  } finally {
    controller.abort();
    await running;
  }
});

test("an account nobody named goes by who it is, then by its service, and a name stays", () => {
  const name = (label: string, identity: string | null, service: string | null = "Gmail") =>
    accountName({ label, identity, service });
  expect(name("Default", "me@example.com")).toBe("me@example.com");
  expect(name("Default 2", null)).toBe("Gmail 2");
  expect(name("Default", null)).toBe("Gmail");
  expect(name("Default", null, null)).toBe("Default");
  expect(name("Work", "me@example.com")).toBe("Work");
});

test("a plugin call looks for no account a company provides while there is no company", () => {
  const sql = Statement.make(Effect.die("Nothing is run"), PgClient.makeCompiler(), [], undefined);
  const read = (company: boolean) => {
    const [text, values] = readEngineLinks(sql as SqlClient.SqlClient, "app", company).compile();
    expect(values).toEqual(["app"]);
    return text.replace(/\s+/gu, " ");
  };
  expect(read(false)).toMatch(
    / from opensteer_account_links link where app = \$1 order by [^()]+$/u,
  );
  expect(read(true)).toMatch(
    / where app = \$1 and \(provided or not exists \(.+ order by [^()]+$/u,
  );
});
