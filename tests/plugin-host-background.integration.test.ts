import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import type { CallbackInput } from "../packages/plugin-host/src/protocol.js";
import { hostFixture } from "./plugin-host.test-support.js";

let f: Awaited<ReturnType<typeof hostFixture>>;
let plugin: string;
type Message = CallbackInput<"/report">;
const fixture = (path: string) =>
  readFile(
    new URL("../packages/plugin-host/test/fixtures/stateless/" + path, import.meta.url),
    "utf8",
  );

beforeAll(async () => {
  const source = await fixture("index.ts");
  f = await hostFixture({
    keepForMs: 0,
    files: {
      "index.ts": source.replace(
        "export const app = Layer.mergeAll(",
        `
      import {Cron} from "effect";
      import {ClusterCron} from "effect/cluster";
      const log = (name) => Effect.flatMap(Effect.service(SqlClient.SqlClient),
        sql => sql.unsafe("INSERT INTO steps (run, step, at) VALUES (?, 'tick', ?)", [name,Date.now()])).pipe(Effect.orDie);
      const tick = ClusterCron.make({ name:"tick",cron:Cron.parseUnsafe("*/3 * * * * *","UTC"), execute:log("tick") });
      const fail = ClusterCron.make({ name:"fail",cron:Cron.parseUnsafe("0 0 0 1 1 *","UTC"), execute:Effect.andThen(log("failure"),Effect.die("job failed")) });
      export const app = Layer.mergeAll(tick,fail,`,
      ),
      "migrations/0001_init.sql": await fixture("migrations/0001_init.sql"),
    },
  });
  plugin = await f.publish("clock");
}, 120_000);
afterAll(async () => {
  await f?.close();
});
afterEach(() => expect(f.errors.splice(0)).toEqual([]));

function report(matches: (message: Message) => boolean, id = plugin) {
  const result = Promise.withResolvers<Message>();
  const check = (event: Message) => {
    if (event.plugin === id && matches(event)) {
      f.events.off("report", check);
      result.resolve(event);
    }
  };
  f.events.on("report", check);
  return result.promise;
}
const tick = () =>
  report(
    (event) =>
      !!event.report.batch?.runs?.some(
        (r) => r.run.kind === "scheduled" && r.run.job === "tick" && r.status === "completed",
      ),
  );
async function steps(name: string, id = plugin) {
  const response = await f.home.client.query(id, {
    sql: "SELECT step FROM steps WHERE run=? ORDER BY id",
    params: [name],
    maxRows: 100,
    maxCellChars: 100,
    maxBytes: 10000,
  });
  if (!response.ok) throw new Error(response.error.message);
  return response.value.rows.map((row) => row[0]);
}
async function startNap(ms: number) {
  const id = randomUUID();
  const issued = f.home.invocations.issue({ plugin, build: f.build, links: [], caller: f.owner });
  try {
    const res = await f.home.client.serve(
      plugin,
      {
        caller: f.owner,
        build: f.build,
        context: {
          invocation: issued.invocation.id,
          via: "request",
          reference: null,
          kind: "request",
          name: "nap",
        },
      },
      {
        path: "/nap",
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id, ms }),
      },
    );
    const executionId = await res.json();
    expect(res.status).toBe(200);
    return { id, executionId };
  } finally {
    issued.release();
  }
}

test("runs a schedule without traffic and recovers the mirrored wake after Home restart", async () => {
  await tick();
  expect((await steps("tick")).length).toBeGreaterThan(0);
  const first = await f.storage.runs(plugin, { kind: "scheduled", limit: 1 });
  expect(first.items[0]).toMatchObject({ name: "tick", status: "completed" });
  await f.restart();
  const next = await tick();
  expect(next.report.nextWakeAt).toBeGreaterThan(Date.now());
  expect((await f.storage.runs(plugin, { kind: "scheduled", limit: 1 })).items[0]?.runKey).not.toBe(
    first.items[0]?.runKey,
  );
}, 30_000);

test("a sleeping workflow resumes from its own state when Home restarts an idle worker", async () => {
  const sleeping = report((e) => !!e.report.batch?.runs?.some((r) => r.status === "sleeping"));
  const { id } = await startNap(3500);
  await sleeping;
  expect(await steps(id)).toEqual(["before"]);
  const generation = f.home.process.state().generation;
  const done = report(
    (e) =>
      !!e.report.batch?.runs?.some((r) => r.run.kind === "workflow" && r.status === "completed"),
  );
  // Join any queued runner before asking the supervisor to release its last lease.
  await f.home.client.wake(plugin);
  expect(await f.home.process.stopIfIdle()).toBe(true);
  await done;
  expect(f.home.process.state().generation).toBeGreaterThan(generation);
  expect(await steps(id)).toEqual(["before", "after"]);
}, 30_000);
