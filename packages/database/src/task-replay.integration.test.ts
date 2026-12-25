import {
  createId,
  OpensteerError,
  type ExecutionNodeId,
  type ThreadId,
  type UserId,
} from "@opensteer/core";
import { sql, type RawBuilder } from "kysely";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { withLockOrderMode } from "./lock-order-checker.test-support.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { createPersonalStateFixture } from "./personal-state.test-support.js";
import {
  authorizedDetail,
  authorizedSyncState,
  personalScopeKey,
  withPersonalSyncRead,
  type PersonalReadScope,
  type PersonalResumeCursor,
} from "./personal-sync-store.js";
import { readPersonalDetailSnapshot, readPersonalShellSnapshot } from "./snapshot-store.js";

type Fixture = Awaited<ReturnType<typeof createPersonalStateFixture>>;
type DetailScope = Exclude<PersonalReadScope, { kind: "shell" }>;

/** What reaches the database. Row-lock instrumentation adds queries of its own, so it is off. */
async function statements(action: () => Promise<unknown>) {
  const sent: string[] = [];
  const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
  const trace = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
    this: pg.Client,
    ...args: unknown[]
  ) {
    const first = args[0] as string | { readonly text?: string };
    sent.push(typeof first === "string" ? first : (first.text ?? ""));
    return Reflect.apply(query, this, args) as never;
  });
  try {
    await withLockOrderMode("off", action);
  } finally {
    trace.mockRestore();
  }
  return sent;
}

describe("the replay of a change in a task somebody has open", () => {
  let fixture: Fixture;
  let owner: UserId;
  let other: UserId;
  let threadId: ThreadId;
  let foreignThreadId: ThreadId;
  let removedThreadId: ThreadId;
  let nodeId: ExecutionNodeId;
  let foreignNodeId: ExecutionNodeId;
  let restore: () => Promise<void>;

  beforeAll(async () => {
    fixture = await createPersonalStateFixture("task-replay");
    const { database, run, attemptId } = fixture;
    owner = run.userId;
    threadId = run.threadId;
    other = createId("user");
    await sql`insert into users(id,display_name,email,email_verified)
      values(${other},'Sam','sam@example.invalid',true)`.execute(database);
    const second = await fixture.createRunFixture("task-replay-foreign");
    const third = await fixture.createRunFixture("task-replay-removed");
    foreignThreadId = second.threadId;
    removedThreadId = third.threadId;
    await database
      .updateTable("threads")
      .set({ createdBy: other })
      .where("id", "=", foreignThreadId)
      .execute();
    await database
      .updateTable("threads")
      .set({ removedAt: new Date() })
      .where("id", "=", removedThreadId)
      .execute();
    const node = async (runId: typeof run.runId) => {
      const id = createId("executionNode");
      await sql`insert into execution_nodes(id,run_id,attempt_id,kind,title,status,phases,native_ref)
        values(${id},${runId},${attemptId},'subagent','Subagent','running','[]',${id})`.execute(
        database,
      );
      return id;
    };
    nodeId = await node(run.runId);
    // A Run of another task: its node is no part of this one.
    const { runId } = await fixture.startRunFixture("task-replay-other-run");
    foreignNodeId = await node(runId);
    const settings = await database
      .selectFrom("personalSettings")
      .select(sql<string>`to_jsonb(personal_settings)::text`.as("row"))
      .executeTakeFirstOrThrow();
    restore = async () => {
      for (const statement of [
        sql`insert into personal_settings
          select * from jsonb_populate_record(null::personal_settings, ${settings.row}::jsonb)
          on conflict do nothing`,
        sql`update users set disabled_at = null,
          created_at = case when id = ${owner} then timestamptz '2026-01-01' else '2026-01-02' end`,
        sql`update deployments set lifecycle = 'active', deployment_shape = '{"kind":"personal"}'`,
        sql`update client_sync_state set ready = true`,
      ])
        await statement.execute(database);
    };
    await restore();
  });
  afterAll(() => fixture.close());

  const head = () =>
    fixture.database
      .selectFrom("clientSyncState")
      .select(["sequence", "deploymentId", "epoch"])
      .executeTakeFirstOrThrow();
  const cursorAt = async (scope: PersonalReadScope): Promise<PersonalResumeCursor> => {
    const { sequence, deploymentId, epoch } = await head();
    return {
      deploymentId,
      epoch,
      viewerId: owner,
      scopeKey: personalScopeKey(scope),
      afterSequence: sequence,
    };
  };
  const change = (scope: PersonalReadScope) =>
    commitPersonalMutation(fixture.database, async (_tx, mutation) => {
      mutation.change({
        scopeKey: personalScopeKey(scope),
        entityKind: scope.kind === "shell" ? "visit" : "item",
        entityId: "gone",
        operation: "remove",
      });
      return mutation.sequence;
    });
  /** The active session measures its context in the newest commit, as a Run's report does. */
  const measure = async () => {
    const sequence = await commitPersonalMutation(fixture.database, async (_tx, mutation) => {
      mutation.bumpResource("tab");
      return mutation.sequence;
    });
    await sql`update provider_sessions set context_snapshot = jsonb_build_object(
        'usedTokens', 12000, 'measuredAt', 1000, 'requestStartedAt', 900, 'promptCacheTtlMs', 300000,
        'modelSelection', (select model_selection from runs where id = ${fixture.run.runId}),
        'sourceRunId', ${fixture.run.runId}::text, 'sequence', ${sequence}::text)
      where thread_id = ${threadId} and active`.execute(fixture.database);
  };
  const task = (id: ThreadId): DetailScope => ({ kind: "thread", threadId: id });
  const read = (scope: DetailScope, cursor?: PersonalResumeCursor, viewerId = owner) =>
    readPersonalDetailSnapshot(fixture.database, {
      viewerId,
      scope,
      ...(cursor ? { cursor } : {}),
    });

  it("sends four statements, and what else is read as before", async () => {
    const scope = task(threadId);
    const node: DetailScope = { kind: "node", threadId, nodeId };
    const counted: Record<string, number> = {};
    const count = async (name: string, action: () => Promise<unknown>) => {
      const sent = await statements(action);
      counted[name] = sent.length;
      return sent;
    };

    let cursor = await cursorAt(scope);
    await count("nothing new", () => read(scope, cursor));
    await change(scope);
    // Its session measured nothing yet: that is known too, and not asked again.
    const plain = await count("a change, nothing measured", () => read(scope, cursor));
    expect(plain.filter((text) => text.includes("context_snapshot"))).toHaveLength(1);
    await measure();
    cursor = await cursorAt(scope);
    await change(scope);
    await count("a change", () => read(scope, cursor));

    const nodeCursor = await cursorAt(node);
    await change(node);
    await count("a change in a subagent", () => read(node, nodeCursor));
    const shellCursor = await cursorAt({ kind: "shell" });
    await change({ kind: "shell" });
    await count("a change in the list", () =>
      readPersonalShellSnapshot(fixture.database, { viewerId: owner, cursor: shellCursor }),
    );
    await count("a removed task", async () =>
      expect((await read(task(removedThreadId), cursor)).kind).toBe("removed"),
    );
    await count("another viewer", () =>
      expect(read(scope, cursor, other)).rejects.toMatchObject({ code: "forbidden" }),
    );

    expect(counted).toEqual({
      "nothing new": 3,
      "a change, nothing measured": 4,
      "a change": 4,
      "a change in a subagent": 7,
      "a change in the list": 4,
      "a removed task": 3,
      "another viewer": 3,
    });
  });

  it("tells a reader what the context measures now when only that changed", async () => {
    const scope = task(threadId);
    const cursor = await cursorAt(scope);
    await measure();
    const cut = await read(scope, cursor);
    expect(cut).toMatchObject({
      kind: "replay",
      commits: [
        { changes: [{ entityKind: "thread", entityId: threadId, value: { id: threadId } }] },
      ],
    });
    // A session that ended is not the task's context, whatever it measured last.
    const active = await fixture.database
      .updateTable("providerSessions")
      .set({ active: false })
      .where("threadId", "=", threadId)
      .where("active", "=", true)
      .returning("id")
      .executeTakeFirstOrThrow();
    try {
      expect(await read(scope, cursor)).toMatchObject({
        kind: "replay",
        commits: [{ changes: [] }],
      });
    } finally {
      await fixture.database
        .updateTable("providerSessions")
        .set({ active: true })
        .where("id", "=", active.id)
        .execute();
    }
  });

  const forbidden = "Personal Opensteer is unavailable to this viewer";
  const foreignCursor = "The resume cursor belongs to another viewer or Deployment";
  const cases: {
    readonly name: string;
    readonly expected: string;
    readonly viewer?: () => UserId;
    readonly scope?: () => DetailScope;
    readonly cursor?: () => Partial<PersonalResumeCursor>;
    /** What changed about who may read since the cursor. */
    readonly given?: () => RawBuilder<unknown>[];
  }[] = [
    { name: "the owner", expected: "replay" },
    { name: "another user", viewer: () => other, expected: forbidden },
    { name: "nobody the Home knows", viewer: () => createId("user"), expected: forbidden },
    {
      name: "the owner, disabled",
      given: () => [sql`update users set disabled_at = now() where id = ${owner}`],
      expected: forbidden,
    },
    {
      name: "the owner, who came after another user",
      given: () => [sql`update users set created_at = '2020-01-01' where id = ${other}`],
      expected: "replay",
    },
    {
      name: "a user who came before the owner",
      given: () => [sql`update users set created_at = '2020-01-01' where id = ${other}`],
      viewer: () => other,
      scope: () => task(foreignThreadId),
      cursor: () => ({ viewerId: other }),
      expected: forbidden,
    },
    {
      name: "without an owner, the first user",
      given: () => [sql`delete from personal_settings`],
      expected: "replay",
    },
    {
      name: "without an owner, a later user",
      given: () => [sql`delete from personal_settings`],
      viewer: () => other,
      scope: () => task(foreignThreadId),
      cursor: () => ({ viewerId: other }),
      expected: forbidden,
    },
    {
      name: "without an owner, the second of two users of one moment",
      given: () => [
        sql`delete from personal_settings`,
        sql`update users set created_at = '2020-01-01'`,
      ],
      viewer: () => [owner, other].sort()[1]!,
      cursor: () => ({ viewerId: [owner, other].sort()[1]! }),
      expected: forbidden,
    },
    {
      name: "without an owner, the first user, disabled",
      given: () => [
        sql`delete from personal_settings`,
        sql`update users set disabled_at = now() where id = ${owner}`,
      ],
      expected: forbidden,
    },
    {
      name: "a Home that is not ready",
      given: () => [sql`update client_sync_state set ready = false`],
      expected: forbidden,
    },
    {
      name: "a Home that is not active",
      given: () => [sql`update deployments set lifecycle = 'sealed'`],
      expected: forbidden,
    },
    {
      name: "a Deployment that is no Home",
      given: () => [sql`update deployments set deployment_shape = '{"kind":"team"}'::jsonb`],
      expected: forbidden,
    },
    {
      name: "a cursor of another viewer",
      cursor: () => ({ viewerId: other }),
      expected: foreignCursor,
    },
    {
      name: "a cursor of another Deployment",
      cursor: () => ({ deploymentId: createId("deployment") }),
      expected: foreignCursor,
    },
    {
      name: "a cursor of another viewer, for a task that is gone",
      cursor: () => ({ viewerId: other }),
      scope: () => task(removedThreadId),
      expected: foreignCursor,
    },
    {
      name: "another user, for a task that is gone",
      viewer: () => other,
      scope: () => task(removedThreadId),
      expected: forbidden,
    },
    {
      name: "a removed task",
      scope: () => task(removedThreadId),
      expected: "removed",
    },
    {
      name: "a task that never was",
      scope: () => task(createId("thread")),
      expected: "removed",
    },
    {
      name: "a task of another person",
      scope: () => task(foreignThreadId),
      expected: "removed",
    },
    { name: "a subagent", scope: () => ({ kind: "node", threadId, nodeId }), expected: "replay" },
    {
      name: "a subagent of another task's Run",
      scope: () => ({ kind: "node", threadId, nodeId: foreignNodeId }),
      expected: "removed",
    },
    {
      name: "a subagent of a removed task",
      scope: () => ({ kind: "node", threadId: removedThreadId, nodeId }),
      expected: "removed",
    },
  ];

  /** The same questions one after another, as every other read asks them. */
  const asked = (scope: DetailScope, cursor: PersonalResumeCursor, viewerId: UserId) =>
    withPersonalSyncRead(fixture.database, async (tx) => {
      const state = await authorizedSyncState(tx, viewerId);
      if (cursor.deploymentId !== state.deploymentId || cursor.viewerId !== viewerId)
        throw new OpensteerError({ code: "forbidden", message: foreignCursor });
      const found = await authorizedDetail(tx, viewerId, scope);
      return { kind: found ? "replay" : "removed", state };
    });
  const answer = (reading: Promise<{ readonly kind: string; readonly state: unknown }>) =>
    reading.then(
      ({ kind, state }) => ({ kind, state }),
      ({ code, message }: OpensteerError) => ({ kind: message, code }),
    );

  it.each(cases)("answers $expected to $name", async (each) => {
    const scope = each.scope?.() ?? task(threadId);
    const viewerId = each.viewer?.() ?? owner;
    const cursor = { ...(await cursorAt(scope)), ...each.cursor?.() };
    await change(scope);
    try {
      for (const statement of each.given?.() ?? []) await statement.execute(fixture.database);
      const answered = await answer(read(scope, cursor, viewerId));
      expect(answered.kind).toBe(each.expected);
      // The Home's state is passed on as it is: nothing of the task comes with it.
      expect(answered).toEqual(await answer(asked(scope, cursor, viewerId)));
    } finally {
      await restore();
    }
  });
});
