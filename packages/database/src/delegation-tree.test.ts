import { createId, type ThreadId } from "@opensteer/core";
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from "kysely";
import { describe, expect, it, vi } from "vitest";
import { admittedDelegationTree, collectDelegationTree } from "./delegation-tree.js";
import type { DatabaseSchema } from "./schema.js";

const edge = (parentThreadId: ThreadId, childThreadId: ThreadId) => ({
  id: createId("delegation"),
  parentThreadId,
  childThreadId,
});

describe("collectDelegationTree", () => {
  it("binds the root and follows outstanding edges and live result Runs in one cycle-safe query", async () => {
    const root = createId("thread");
    const queries: { sql: string; parameters: readonly unknown[] }[] = [];
    const database = new Kysely<DatabaseSchema>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      log: (event) => {
        if (event.level === "query")
          queries.push({ sql: event.query.sql, parameters: event.query.parameters });
      },
    });

    await collectDelegationTree(database, root);
    expect(queries).toEqual([
      {
        sql: expect.stringMatching(
          /with recursive tree.*d.parent_thread_id = \$1.*result_status = 'pending'.*result_run.id = d.result_run_id.*union\s+select.*d.parent_thread_id = parent.child_thread_id.*result_status = 'pending'.*result_run.id = d.result_run_id/s,
        ),
        parameters: [root],
      },
    ]);
  });
});

describe("delegation tree admission", () => {
  it("visits each worker once through diamonds, repeated edges and cycles", async () => {
    const root = createId("thread");
    const one = createId("thread");
    const two = createId("thread");
    const shared = createId("thread");
    const edges = [
      edge(root, one),
      edge(root, two),
      edge(root, two),
      edge(one, shared),
      edge(two, shared),
      edge(shared, root),
    ];
    const admit = vi.fn(async (_id: ThreadId) => true);

    expect(await admittedDelegationTree(root, edges, admit)).toEqual({
      threadIds: [root, one, two, shared].sort(),
      edges,
    });
    expect(admit.mock.calls).toEqual([[one], [two], [shared]]);
  });

  it("prunes the branch of a hidden child before admitting any of its workers", async () => {
    const root = createId("thread");
    const hidden = createId("thread");
    const grandchild = createId("thread");
    const admit = vi.fn(async (id: ThreadId) => id !== hidden);

    expect(
      await admittedDelegationTree(root, [edge(root, hidden), edge(hidden, grandchild)], admit),
    ).toEqual({ threadIds: [root], edges: [] });
    expect(admit.mock.calls).toEqual([[hidden]]);
  });
});
