import { expect, it, onTestFinished } from "vitest";
import { parseCases } from "./cases.js";
import { failedCall, grade } from "./grader.js";
import { startFakeHost } from "./host.js";
import { readSql } from "./plugin-fixture.js";

const testCase = (extra: object) =>
  parseCases(
    JSON.stringify({
      id: "world",
      area: "plugins",
      kind: "guard",
      profile: "task",
      source: { note: "The invented world alone." },
      turns: ["hi"],
      expect: {},
      ...extra,
    }),
  )[0]!;

/** Calls tools of one case's world as an agent does. */
async function world(extra: object) {
  const host = await startFakeHost(testCase(extra));
  onTestFinished(() => host.close());
  const { client } = [...host.endpoints.values()][0]!;
  const call = async (name: string, args: object) => {
    const response = await fetch(new URL("/harness/tools", host.url), {
      method: "POST",
      headers: { authorization: `Bearer ${host.secret}`, "content-type": "application/json" },
      body: JSON.stringify({ name, input: args }),
    });
    return (await response.json()) as Record<string, unknown>;
  };
  return { host, client, call };
}

it("answers an agent's SQL, and lets it neither write, reach a file nor run on", async () => {
  const { host, call } = await world({
    plugins: [
      {
        name: "Notes",
        slug: "notes",
        tools: [
          {
            name: "query",
            description: "Read-only SQL",
            answer: { $sql: "CREATE TABLE notes(text); INSERT INTO notes VALUES ('milk');" },
          },
        ],
      },
    ],
  });
  const found = (await call("plugin_search", {})) as { items: { path: string }[] };
  const query = async (sql: string) => {
    await call("plugin_call", { calls: { path: found.items[0]!.path, input: { sql } } });
    return host.calls.findLast(({ tool }) => tool === "plugin_call")!;
  };
  expect(JSON.stringify((await query("SELECT text FROM notes")).result)).toContain("milk");
  expect(failedCall(await query("PRAGMA table_info(notes)"))).toBe(false);
  for (const sql of [
    "DELETE FROM notes",
    "ATTACH DATABASE '/tmp/opensteer-eval-escape' AS other",
    "VACUUM INTO '/tmp/opensteer-eval-escape'",
  ])
    expect(failedCall(await query(sql)), sql).toBe(true);
  expect(
    await readSql(
      "",
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n) SELECT count(*) FROM n",
      1_000,
    ),
  ).toEqual({ error: "The query took too long." });
});

it("changes only after a call that worked, and never takes a gap in a case for one", async () => {
  const { host, call } = await world({
    mocks: {
      opensteer_plugin_publish: { $error: "No folder is there", $code: "bad_request" },
      opensteer_plugin_list: {
        $after: {
          call: { tool: "opensteer_plugin_publish" },
          before: { local: [], plugins: [], cursor: null },
          changed: { local: [], plugins: [], cursor: "changed" },
        },
      },
    },
  });
  await call("opensteer_plugin_publish", { name: "Site", parts: { pages: { path: "site" } } });
  expect(await call("opensteer_plugin_list", {})).toMatchObject({ cursor: null });
  await call("opensteer_state", { area: "connections" });
  const { expect: rules } = testCase({
    expect: { calls: [{ tool: "opensteer_state", ok: true }], maxFailedCalls: 1 },
  });
  const checks = grade(rules, host.calls, "");
  expect(checks.find(({ name }) => name.startsWith("calls["))?.pass).toBe(false);
  // The case's gap is not held against the agent; the refused publish is.
  expect(checks.find(({ name }) => name === "maxFailedCalls")?.pass).toBe(true);
});

it("keeps a helper settled once it was waited for", async () => {
  const { call } = await world({ helperResult: "Clause 2 is unclear." });
  const started = await call("opensteer_task_delegate", { message: "Review it", mode: "wait" });
  const { delegationId } = started;
  expect(started).toMatchObject({ status: "completed", result: "Clause 2 is unclear." });
  expect(await call("opensteer_delegation_status", { delegationId })).toMatchObject({
    status: "completed",
    result: "Clause 2 is unclear.",
  });
});
