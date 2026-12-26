import { readFileSync } from "node:fs";
import { Kysely, PostgresDialect, sql } from "kysely";
import { Migrator } from "kysely/migration";
import { Client, Pool } from "pg";
import { createId } from "@opensteer/core";
import { checkoutSession, createDatabase, withDatabaseTransaction } from "./connection.js";
import * as checker from "./lock-order-checker.test-support.js";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as lockOrder from "./lock-order.js";
import { endAttempt } from "./run-attempts.js";
const integration = process.env.OPENSTEER_TEST_DATABASE_URL ? describe : describe.skip;
integration("PostgreSQL global lock order checker", () => {
  const client = new Client({
    connectionString: process.env.OPENSTEER_TEST_DATABASE_URL,
  });
  const inheritedMode = process.env.OPENSTEER_LOCK_ORDER_MODE;
  beforeAll(async () => {
    process.env.OPENSTEER_LOCK_ORDER_MODE = "enforce";
    await client.connect();
    await client.query("create temporary table client_sync_state (id text primary key, name text)");
    await client.query("create temporary table threads (id text primary key, name text)");
    await client.query("create temporary table commands (id text primary key, name text)");
    await client.query("insert into commands values ('a', 'A')");
    await client.query("insert into client_sync_state values ('a', 'A'), ('b', 'B')");
    await client.query("insert into threads values ('a', 'A'), ('b', 'B')");
  });
  afterAll(async () => {
    await client.end();
    if (inheritedMode === undefined) delete process.env.OPENSTEER_LOCK_ORDER_MODE;
    else process.env.OPENSTEER_LOCK_ORDER_MODE = inheritedMode;
  });
  it("rejects placement acquired before the canonical version", async () => {
    await client.query("create temporary table plugin_versions (id text primary key)");
    await client.query("create temporary table plugin_servers (id text primary key)");
    await client.query("insert into plugin_versions values ('a')");
    await client.query("insert into plugin_servers values ('a')");
    await client.query("begin");
    try {
      await client.query("select * from plugin_servers where id='a' for no key update");
      await expect(
        client.query("select * from plugin_versions where id='a' for no key update"),
      ).rejects.toThrow(/lock order.*plugin_servers.*plugin_versions/is);
    } finally {
      await client.query("rollback");
    }
  });

  it("ranks canonical identity, version and placement before plugin payload data", () => {
    const resources = [
      "agent_connections",
      "plugins",
      "plugin_versions",
      "plugin_servers",
      "plugin_server_secrets",
      "plugin_schedule_authority",
      "plugin_server_tools",
      "plugin_server_tool_definitions",
    ];
    const ranks = resources.map(lockOrder.databaseLockRank);
    expect(ranks).not.toContain(-1);
    expect(ranks).toEqual([...new Set(ranks)].sort((left, right) => left - right));
  });

  describe("nested pool checkouts", () => {
    const connectionString = process.env.OPENSTEER_TEST_DATABASE_URL!;
    const pool = new Pool({ connectionString, max: 2 });
    const otherPool = new Pool({ connectionString, max: 2 });
    const db = new Kysely({ dialect: new PostgresDialect({ pool }) });
    const database = createDatabase({ connectionString }, pool);
    const nestedCheckout = "nested checkout from a pool this call already holds";

    afterAll(async () => {
      await Promise.all([pool.end(), otherPool.end()]);
    });

    const nested = [
      {
        name: "a pool query from a transaction",
        run: () => db.transaction().execute(() => pool.query("select 1")),
      },
      {
        name: "a session checkout from a budget-wrapped executor",
        run: () =>
          withDatabaseTransaction(database, async () => {
            const session = await checkoutSession(database);
            session.release();
          }),
      },
      {
        name: "a pool query from a reserved connection",
        run: () => db.connection().execute(() => pool.query("select 1")),
      },
    ];

    it.each(nested)("rejects $name and traces both checkout sites", async ({ run }) => {
      await expect(run()).rejects.toThrow(/nested checkout/u);
      expect(checker.recordedLockOrderViolations).toEqual([nestedCheckout]);
      const trace = readFileSync(process.env.OPENSTEER_LOCK_ORDER_TRACE!, "utf8");
      const record = JSON.parse(trace.trimEnd().split("\n").at(-1)!);
      expect(record).toMatchObject({
        type: "violation",
        message: nestedCheckout,
        prior: { stack: expect.any(String) },
        current: { stack: expect.any(String) },
      });
      expect(checker.isLockOrderFixture(record)).toBe(true);
    });

    it.each(nested)("records $name and allows it to finish", async ({ run }) => {
      await checker.withLockOrderMode("record", async () => {
        await run();
      });
      expect(checker.recordedLockOrderViolations).toEqual([nestedCheckout]);
    });

    it("accepts a query on a different pool from a transaction", async () => {
      await db.transaction().execute(() => otherPool.query("select 1"));
      expect(checker.recordedLockOrderViolations).toEqual([]);
    });

    it("accepts queries on the transaction handle", async () => {
      await db.transaction().execute(async (tx) => {
        await sql`select 1`.execute(tx);
        await sql`select 2`.execute(tx);
      });
      expect(checker.recordedLockOrderViolations).toEqual([]);
    });

    it("accepts transactions while an independently checked-out session remains held", async () => {
      const session = await checkoutSession(database);
      try {
        await withDatabaseTransaction(database, (tx) => sql`select 1`.execute(tx));
        await withDatabaseTransaction(database, (tx) => sql`select 2`.execute(tx));
      } finally {
        session.release();
      }
      expect(checker.recordedLockOrderViolations).toEqual([]);
    });

    it("accepts concurrent pool queries started at the top level", async () => {
      await Promise.all([pool.query("select 1"), pool.query("select 2")]);
      expect(checker.recordedLockOrderViolations).toEqual([]);
    });

    it("accepts a continuation registered inside a transaction and executed after commit", async () => {
      const afterCommit = Promise.withResolvers<void>();
      const { later } = await db.transaction().execute(async () => ({
        later: afterCommit.promise.then(() => pool.query("select 1")),
      }));
      afterCommit.resolve();
      await later;
      expect(checker.recordedLockOrderViolations).toEqual([]);
    });

    it("does not check nested checkouts in off mode", async () => {
      await db
        .transaction()
        .execute(() => checker.withLockOrderMode("off", () => pool.query("select 1")));
      expect(checker.recordedLockOrderViolations).toEqual([]);
    });
  });
  it.each([
    "select * from client_sync_state for update",
    "select * from client_sync_state for no key update",
    "select * from client_sync_state order by id for share",
    "select w.id from client_sync_state as w join threads as t on w.id=t.id for share of w",
    "update client_sync_state set name = 'changed' where id = 'a'",
    "delete from client_sync_state where id = 'a'",
    "insert into client_sync_state values ('a', 'changed') on conflict (id) do update set name=excluded.name",
    "select * from client_sync_state FOR /* a fence */ UPDATE",
  ])("rejects Thread then Deployment: %s", async (statement) => {
    await client.query("begin");
    try {
      await client.query("select * from threads where id='a' for no key update");
      await expect(client.query(statement)).rejects.toThrow(
        /lock order.*threads.*client_sync_state/is,
      );
    } finally {
      await client.query("rollback");
    }
  });
  it.each([
    ["KEY SHARE", "KEY SHARE", false],
    ["KEY SHARE", "SHARE", false],
    ["KEY SHARE", "NO KEY UPDATE", false],
    ["KEY SHARE", "UPDATE", true],
    ["SHARE", "KEY SHARE", false],
    ["SHARE", "SHARE", false],
    ["SHARE", "NO KEY UPDATE", true],
    ["SHARE", "UPDATE", true],
    ["NO KEY UPDATE", "KEY SHARE", false],
    ["NO KEY UPDATE", "SHARE", true],
    ["NO KEY UPDATE", "NO KEY UPDATE", true],
    ["NO KEY UPDATE", "UPDATE", true],
    ["UPDATE", "KEY SHARE", true],
    ["UPDATE", "SHARE", true],
    ["UPDATE", "NO KEY UPDATE", true],
    ["UPDATE", "UPDATE", true],
  ] as const)(
    "enforces a reversed %s -> %s edge only when modes conflict (%s)",
    async (held, requested, conflicts) => {
      await client.query("begin");
      try {
        await client.query(`select * from threads where id='a' for ${held}`);
        const acquisition = client.query(
          `select * from client_sync_state where id='a' for ${requested}`,
        );
        if (conflicts)
          await expect(acquisition).rejects.toThrow(/lock order.*threads.*client_sync_state/is);
        else
          await expect(acquisition).resolves.toMatchObject({
            rowCount: 1,
          });
      } finally {
        await client.query("rollback");
      }
    },
  );
  it.each([
    {
      name: "compatible readers",
      expected: false,
      paths: [
        ["client_sync_state", "threads", "SHARE", "SHARE"],
        ["threads", "client_sync_state", "SHARE", "SHARE"],
      ],
    },
    {
      name: "opposite readers and writers",
      expected: true,
      paths: [
        ["client_sync_state", "threads", "SHARE", "SHARE"],
        ["threads", "client_sync_state", "UPDATE", "UPDATE"],
      ],
    },
    {
      name: "three transaction cycle",
      expected: true,
      paths: [
        ["client_sync_state", "threads", "NO KEY UPDATE", "SHARE"],
        ["threads", "commands", "NO KEY UPDATE", "SHARE"],
        ["commands", "client_sync_state", "NO KEY UPDATE", "SHARE"],
      ],
    },
    {
      name: "compatible junction",
      expected: false,
      paths: [
        ["client_sync_state", "threads", "UPDATE", "KEY SHARE"],
        ["threads", "client_sync_state", "KEY SHARE", "UPDATE"],
      ],
    },
    {
      name: "separate databases",
      expected: false,
      separateDatabases: true,
      paths: [
        ["client_sync_state", "threads", "UPDATE", "UPDATE"],
        ["threads", "client_sync_state", "UPDATE", "UPDATE"],
      ],
    },
    {
      name: "mixed three transaction cycle",
      expected: true,
      paths: [
        ["client_sync_state", "threads", "NO KEY UPDATE", "NO KEY UPDATE"],
        ["threads", "commands", "SHARE", "KEY SHARE"],
        ["commands", "client_sync_state", "UPDATE", "SHARE"],
      ],
    },
    {
      name: "same Host paths in different test databases",
      expected: true,
      separateDatabases: true,
      applicationGraph: true,
      paths: [
        ["client_sync_state", "threads", "NO KEY UPDATE", "NO KEY UPDATE"],
        ["threads", "client_sync_state", "SHARE", "SHARE"],
      ],
    },
    {
      name: "Host and Account schema paths remain separate",
      expected: false,
      separateDatabases: true,
      applicationGraph: true,
      accountSchema: true,
      paths: [
        ["client_sync_state", "threads", "NO KEY UPDATE", "NO KEY UPDATE"],
        ["threads", "client_sync_state", "SHARE", "SHARE"],
      ],
    },
  ])(
    "finds all-length conflicting cycles: $name",
    async ({ expected, paths, separateDatabases, applicationGraph, accountSchema }) => {
      await checker.withLockOrderMode("record", async () => {
        const start = checker.recordedLockOrderEdges.length;
        try {
          for (const [from, to, held, requested] of paths) {
            await client.query("begin");
            await client.query(`select * from ${from} where id='a' for ${held}`);
            await client.query(`select * from ${to} where id='a' for ${requested}`);
            await client.query("commit");
          }
          const analyze = Reflect.get(
            checker,
            applicationGraph ? "findConflictingApplicationLockCycles" : "findConflictingLockCycles",
          );
          expect(analyze).toBeTypeOf("function");
          expect(
            analyze(
              checker.recordedLockOrderEdges.slice(start).map((edge, index) => ({
                ...edge,
                ...(separateDatabases
                  ? {
                      database: `database-${index}`,
                    }
                  : {}),
                ...(accountSchema && index === 1
                  ? {
                      from: `control-plane:${edge.from}`,
                      to: `control-plane:${edge.to}`,
                    }
                  : {}),
              })),
            ).length > 0,
          ).toBe(expected);
        } finally {
          await client.query("rollback");
        }
      });
    },
  );
  it("commits a read-only transaction on a Device while fixture truncation waits for it", async () => {
    const blocker = new Client({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL });
    await blocker.connect();
    const pid = (await blocker.query("select pg_backend_pid() as pid")).rows[0]!.pid as number;
    let truncating: Promise<PromiseSettledResult<unknown>[]> | undefined;
    try {
      await client.query("begin");
      await client.query("set local lock_timeout = '5s'");
      await client.query("select * from public.devices");
      await blocker.query("begin");
      await blocker.query("set local lock_timeout = '5s'");
      truncating = Promise.allSettled([
        blocker.query(
          "truncate table credential_vault_canaries, deployments,users,runners restart identity cascade",
        ),
      ]);
      await vi.waitFor(async () => {
        const waiting = await client.query(
          "select exists(select 1 from pg_stat_activity where pid=$1 and wait_event_type='Lock') as waiting",
          [pid],
        );
        expect(
          waiting.rows[0]!.waiting,
          "Fixture truncation never waited on the Device reader",
        ).toBe(true);
      });
      const results = [
        ...(await Promise.allSettled([client.query("commit")])),
        ...(await truncating),
      ];
      for (const result of results) expect(result).toMatchObject({ status: "fulfilled" });
    } finally {
      await client.query("rollback");
      await truncating;
      await blocker.query("rollback");
      await blocker.end();
    }
  });
  it.each([
    "update threads set name='deferred' where id='a'",
    "select pg_temp.phase3m_queue_deferred()",
    "do $$ begin perform pg_temp.phase3m_queue_deferred(); end $$",
  ])("checks deferred trigger acquisitions before COMMIT: %s", async (statement) => {
    await client.query(
      "create function pg_temp.phase3m_deferred_deployment() returns trigger language plpgsql as $$ begin perform id from pg_temp.client_sync_state where id='a' for share; return new; end $$",
    );
    await client.query(
      "create constraint trigger phase3m_deferred_deployment after update on threads deferrable initially deferred for each row execute function pg_temp.phase3m_deferred_deployment()",
    );
    await client.query(
      "create function pg_temp.phase3m_queue_deferred() returns void language plpgsql as $$ begin update pg_temp.threads set name='deferred' where id='a'; end $$",
    );
    try {
      await client.query("begin");
      await client.query("select * from threads where id='a' for no key update");
      await client.query(statement);
      await expect(client.query("commit")).rejects.toThrow(
        /lock order.*threads.*client_sync_state/is,
      );
    } finally {
      await client.query("rollback");
      await client.query("drop function pg_temp.phase3m_queue_deferred()");
      await client.query("drop trigger phase3m_deferred_deployment on threads");
      await client.query("drop function pg_temp.phase3m_deferred_deployment()");
    }
  });
  it("accepts ordered acquisition and already held rows", async () => {
    await client.query("begin");
    try {
      await client.query("select * from client_sync_state where id='a' for no key update");
      await client.query("select * from threads where id='a' for no key update");
      await client.query("update client_sync_state set name='changed' where id='a'");
    } finally {
      await client.query("rollback");
    }
  });
  it("checks a large ordered batch in linear work and records one edge per statement and mode", async () => {
    const start = checker.recordedLockOrderEdges.length;
    await client.query(
      "insert into threads select 'bulk-' || lpad(i::text, 4, '0'), 'Bulk' from generate_series(1, 1000) i",
    );
    await client.query("begin");
    try {
      await client.query("select * from client_sync_state order by id for no key update");
      const ranks = vi.spyOn(lockOrder, "databaseLockRank");
      const batch = await client.query("select * from threads order by id for no key update");
      expect(batch.rowCount).toBe(1002);
      expect(ranks.mock.calls.length).toBeLessThan(4 * batch.rowCount!);
      ranks.mockRestore();
      expect(checker.recordedLockOrderEdges.slice(start)).toHaveLength(1);
      await expect(
        client.query("select * from commands where id='a' for no key update"),
      ).resolves.toMatchObject({ rowCount: 1 });
      await expect(client.query("select * from threads where id='a' for update")).rejects.toThrow(
        /lock order.*commands.*threads/is,
      );
    } finally {
      vi.restoreAllMocks();
      await client.query("rollback");
      await client.query("delete from threads where id like 'bulk-%'");
    }
  });
  it("retains separate acquisitions with identical SQL and different bound row IDs", async () => {
    const start = checker.recordedLockOrderEdges.length;
    await client.query("begin");
    try {
      for (const id of ["a", "b"])
        await client.query("select * from client_sync_state where id=$1 for no key update", [id]);
      await client.query("select * from threads order by id for no key update");
      const edges = checker.recordedLockOrderEdges.slice(start);
      expect(edges).toHaveLength(2);
      expect(new Set(edges.map((edge) => edge.heldKey)).size).toBe(2);
    } finally {
      await client.query("rollback");
    }
  });
  it("does not mistake a previously held table for a previously held row", async () => {
    await client.query("begin");
    try {
      await client.query("select * from client_sync_state where id='a' for no key update");
      await client.query("select * from threads where id='a' for no key update");
      await expect(
        client.query("select * from client_sync_state where id='b' for no key update"),
      ).rejects.toThrow(/lock order/is);
    } finally {
      await client.query("rollback");
    }
  });
  it("isolates successive transactions and ignores empty locks and new private rows", async () => {
    await client.query("begin");
    await client.query("select * from threads order by id for share");
    await client.query("commit");
    await client.query("begin");
    try {
      await client.query("select * from client_sync_state order by id for share");
      await client.query("select * from threads order by id for share");
      await client.query("update client_sync_state set name='empty' where id='missing'");
      await client.query("insert into client_sync_state values ('private', 'new')");
      await client.query("update client_sync_state set name='private' where id='private'");
    } finally {
      await client.query("rollback");
    }
  });
  it("does not treat a subquery ORDER BY as ordering a multi-row UPDATE", async () => {
    await client.query("begin");
    try {
      await expect(
        client.query(
          "update client_sync_state set name='changed' where id in (select id from client_sync_state order by id)",
        ),
      ).rejects.toThrow(/unordered multi-row/is);
    } finally {
      await client.query("rollback");
    }
  });
  it("accepts a multi-row feed prune only under the deployment fence", async () => {
    await client.query("create temporary table client_changes (id text primary key)");
    await client.query("insert into client_changes values ('a'), ('b')");
    try {
      await client.query("begin");
      try {
        await expect(client.query("delete from client_changes where id <= 'b'")).rejects.toThrow(
          /unordered multi-row client_changes/is,
        );
      } finally {
        await client.query("rollback");
      }
      await client.query("begin");
      try {
        await client.query("select * from client_sync_state where id='a' for no key update");
        await client.query("delete from client_changes where id <= 'b'");
      } finally {
        await client.query("rollback");
      }
    } finally {
      await client.query("drop table pg_temp.client_changes");
    }
  });
  it("accepts a multi-row UPDATE of rows an ordered read already fenced", async () => {
    await client.query("begin");
    try {
      await client.query("select * from client_sync_state order by id for no key update");
      await client.query("update client_sync_state set name='changed' where id in ('a', 'b')");
    } finally {
      await client.query("rollback");
    }
  });
  it("checks a lone statement of product code as a transaction of its own", async () => {
    const product = (text: string) =>
      // The statement's own frames are this test's, so its origin is given.
      checker.issuedByProduct(() => client.query(text));
    const names = async () =>
      (await client.query("select name from threads order by id")).rows.map(({ name }) => name);
    const before = await names();
    await expect(product("update threads set name='lone'")).rejects.toThrow(
      /unordered multi-row threads/isu,
    );
    // Refused, it is undone, and leaves no transaction open behind it.
    expect(await names()).toEqual(before);
    expect((await client.query("select pg_current_xact_id_if_assigned() as id")).rows).toEqual([
      { id: null },
    ]);
    await product("update threads set name='lone' where id='a'");
    expect(await names()).toEqual(["lone", ...before.slice(1)]);
    await product("select id from threads order by id for no key update");
    await expect(product("select id from threads for no key update")).rejects.toThrow(
      /unordered multi-row threads/isu,
    );
    // A test arranging its rows is not product code.
    await client.query("update threads set name=upper(id)");
  });
  describe("a write to run_attempts", () => {
    const unlocked = /run_attempts written without the client_sync_state lock/u;
    const end = "update run_attempts set status = 'superseded' where id = 'a'";
    const seen = `update run_attempts as attempt set contact_lost_at = null,
      terminal_evidence_at = coalesce(attempt.ended_at, now()) where id = 'a'`;
    const share = "select id from client_sync_state where id = 'a' for share";
    const lock = "select id from client_sync_state where id = 'a' for no key update";
    const back = "rollback to savepoint s";
    /** Product code sends these over one connection, and the last writes one attempt. */
    const product = async (...statements: string[]) => {
      try {
        let rows: number | null = null;
        for (const text of statements)
          rows = (await checker.issuedByProduct(() => client.query(text))).rowCount;
        expect(rows).toBe(1);
      } finally {
        if (client.getTransactionStatus() !== "I") await client.query("rollback");
      }
    };

    beforeAll(async () => {
      await client.query(`create temporary table run_attempts (id text primary key, status text,
        ended_at timestamptz, terminal_evidence_at timestamptz, contact_lost_at timestamptz)`);
      await client.query("insert into run_attempts values ('a', 'current')");
    });

    it.each<[string, string[]]>([
      ["nothing", []],
      ["the row shared", [share]],
      ["a lock given up with its savepoint", ["savepoint s", lock, "rollback to s"]],
      [
        "a lock given up with an outer savepoint",
        ["savepoint s", "savepoint i", lock, "release i", back],
      ],
      ["a lock given up by going back again", ["savepoint s", back, lock, back]],
      ["a lock that is only shared again", [share, "savepoint s", lock, back]],
    ])("is refused holding %s", async (_held, before) => {
      await expect(product("begin", ...before, end)).rejects.toThrow(unlocked);
    });

    it.each<[string, string[]]>([
      ["the sync row", [lock]],
      ["a change of it", ["update client_sync_state set name = 'A' where id = 'a'"]],
      ["it from a savepoint released", ["savepoint s", lock, "release savepoint s"]],
      ["it from before a savepoint given up", [lock, "savepoint s", back]],
    ])("is accepted holding %s", async (_held, before) => {
      await product("begin", ...before, end);
    });

    it.each([
      ["an insert", "insert into run_attempts (id) values ('b')"],
      [
        "an upsert",
        "insert into run_attempts values ('a') on conflict (id) do update set status = null",
      ],
      ["a delete", "delete from run_attempts where id = 'a'"],
      ["an end beside what was seen of it", end.replace("set", "set contact_lost_at = now(),")],
      ["a write inside a WITH", `with ended as (${end} returning id) select id from ended`],
    ])("is recognized in %s", async (_form, text) => {
      await expect(product(text)).rejects.toThrow(unlocked);
    });

    it("may say without the lock what was seen of its end", async () => {
      await product(seen);
    });

    it("is recognized in product code itself, and a test's own is not", async () => {
      const database = createDatabase({
        connectionString: process.env.OPENSTEER_TEST_DATABASE_URL!,
        maxConnections: 1,
      });
      const id = createId("runAttempt");
      try {
        await sql`create temporary table run_attempts (id text primary key, ended_at timestamptz,
          outcome text)`.execute(database);
        await sql`insert into run_attempts values (${id})`.execute(database);
        await expect(
          withDatabaseTransaction(database, (tx) => endAttempt(tx, id, "failed")),
        ).rejects.toThrow(unlocked);
        const ended = database.updateTable("runAttempts").set({ outcome: "failed" });
        expect((await ended.executeTakeFirst()).numUpdatedRows).toBe(1n);
      } finally {
        await database.destroy();
      }
    });
  });
  it("orders locks by what a transaction still holds after going back to a savepoint", async () => {
    const lock = (table: string) => `select id from ${table} where id='a' for no key update`;
    await client.query("begin");
    try {
      await client.query("savepoint s");
      await client.query(lock("commands"));
      await client.query("rollback to savepoint s");
      await client.query(lock("threads"));
      await client.query("savepoint s");
      await client.query(lock("commands"));
      await client.query("release savepoint s");
      await expect(client.query(lock("client_sync_state"))).rejects.toThrow(
        /lock order.*client_sync_state/isu,
      );
      // The newer of the two went; the older one still knows a transaction that holds nothing.
      await client.query("rollback to savepoint s");
      await client.query(lock("client_sync_state"));
    } finally {
      await client.query("rollback");
    }
  });
  it("keeps a session's advisory lock as it is when going back to a savepoint", async () => {
    const advisory = (act: string) =>
      `select pg_advisory_${act}(hashtextextended('opensteer-connect:dep_checker', 0))`;
    const sync = "select id from client_sync_state where id='a' for no key update";
    try {
      await client.query("begin");
      await client.query("savepoint s");
      await client.query(advisory("lock"));
      await client.query("rollback to savepoint s");
      await expect(client.query(sync)).rejects.toThrow(/lock order.*client_sync_state/isu);
      await client.query("rollback to savepoint s");
      await client.query("savepoint held");
      await client.query(advisory("unlock"));
      await client.query("rollback to savepoint held");
      await client.query(sync);
    } finally {
      await client.query("rollback");
      await client.query("select pg_advisory_unlock_all()");
    }
  });
  it("rolls back a lone statement when checker setup fails after BEGIN", async () => {
    // A connection of its own: on one that planned the read before, the plan keeps the real catalog.
    const shadowed = new Client({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL });
    await shadowed.connect();
    try {
      // Shadow the catalog for this session so the checker's first read after BEGIN fails.
      await shadowed.query("create temporary table pg_attribute (dummy int)");
      await expect(
        checker.issuedByProduct(() => shadowed.query("update threads set name='x' where id='a'")),
      ).rejects.toMatchObject({ code: "42703", message: expect.stringContaining("attrelid") });
      expect(shadowed.getTransactionStatus()).toBe("I");
    } finally {
      await shadowed.end();
    }
  });
  it("checks the table a name means now, after a temporary one took it", async () => {
    const lock = (id: string) => `select * from attachments where id='${id}' for no key update`;
    const shadowing = new Client({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL });
    await shadowing.connect();
    try {
      await shadowing.query("create temporary table unrelated (id text)");
      // The checker plans its reads of the public table on this connection.
      await shadowing.query("begin");
      await shadowing.query(lock("b"));
      await shadowing.query("rollback");
      await shadowing.query("create temporary table attachments (id text primary key)");
      await shadowing.query("insert into attachments values ('a'), ('b')");
      await shadowing.query("begin");
      await shadowing.query(lock("b"));
      await expect(shadowing.query(lock("a"))).rejects.toThrow(/descending attachments IDs/u);
    } finally {
      await shadowing.end();
    }
  });
  describe("a table whose key or name changes meaning", () => {
    const connect = async () => {
      const own = new Client({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL });
      await own.connect();
      return own;
    };
    const lock = (own: Client, column: string, value: string) =>
      own.query(`select * from attachments where ${column}='${value}' for no key update`);
    /** Rows ('a','z') and ('b','y'): ascending by id is descending by position. */
    const withTable = async (own: Client, name: string) => {
      await own.query(`create table ${name} (id text primary key, position text not null)`);
      await own.query(`insert into ${name} values ('a', 'z'), ('b', 'y')`);
    };
    const warm = async (own: Client) => {
      await own.query("begin");
      await lock(own, "id", "b");
      await own.query("rollback");
    };
    const changeKey = (table: string) =>
      `alter table ${table} drop constraint attachments_pkey, add primary key (position)`;

    it("follows a key column whose name another column took", async () => {
      const own = await connect();
      try {
        await withTable(own, "pg_temp.attachments");
        await warm(own);
        await own.query("alter table attachments rename column id to swap");
        await own.query("alter table attachments rename column position to id");
        await own.query("alter table attachments rename column swap to position");
        await own.query("begin");
        await lock(own, "position", "b");
        await expect(lock(own, "position", "a")).rejects.toThrow(/descending attachments IDs/u);
      } finally {
        await own.end();
      }
    });
    it("follows a key another session, or a function of this one, changes after BEGIN", async () => {
      const own = await connect();
      const other = await connect();
      const schema = `lock_order_keys_${process.pid}`;
      try {
        await other.query(`create schema ${schema}`);
        await withTable(other, `${schema}.attachments`);
        await own.query(`set search_path = ${schema}, public`);
        await warm(own);
        await own.query("begin");
        await other.query(changeKey(`${schema}.attachments`));
        await lock(own, "id", "a");
        // By its new key this row comes first.
        await expect(lock(own, "id", "b")).rejects.toThrow(/descending attachments IDs/u);
        await own.query("rollback");

        await withTable(own, "pg_temp.attachments");
        await own.query(
          `create function pg_temp.change_key() returns void language plpgsql as $$ begin ${changeKey("pg_temp.attachments")}; end $$`,
        );
        await warm(own);
        await own.query("begin");
        await own.query("select pg_temp.change_key()");
        await lock(own, "id", "a");
        await expect(lock(own, "id", "b")).rejects.toThrow(/descending attachments IDs/u);
        await own.query("rollback");
      } finally {
        await own.end();
        await other.query(`drop schema if exists ${schema} cascade`);
        await other.end();
      }
    });
  });
  describe("functions two sessions see differently", () => {
    const schema = `lock_order_functions_${process.pid}`;
    const body = `returns void language plpgsql as $$ begin perform id from attachments where id='a' for no key update; end $$`;
    /** Both read `attachments` in a permanent schema: no temporary table tells the sessions apart. */
    const sessions = async (run: (one: Client, two: Client) => Promise<void>) => {
      const connectionString = process.env.OPENSTEER_TEST_DATABASE_URL;
      const [one, two] = [new Client({ connectionString }), new Client({ connectionString })];
      await Promise.all([one.connect(), two.connect()]);
      try {
        await one.query(`create schema ${schema}`);
        await one.query(`create table ${schema}.attachments (id text primary key)`);
        await one.query(`insert into ${schema}.attachments values ('a'), ('b')`);
        for (const session of [one, two])
          await session.query(`set search_path = ${schema}, public`);
        await run(one, two);
      } finally {
        await one.end();
        await two.query("rollback");
        await two.query(`drop schema if exists ${schema} cascade`);
        await two.query("drop function if exists public.lock_order_replaced()");
        await two.end();
      }
    };
    it("keeps one session's temporary functions from another's", () =>
      sessions(async (one, two) => {
        await one.query(`create function pg_temp.lock_lower() ${body}`);
        await two.query("begin");
        await two.query("rollback");
        await one.query("begin");
        await one.query("select * from attachments where id='b' for no key update");
        await expect(one.query("select pg_temp.lock_lower()")).rejects.toThrow(
          /descending attachments IDs/u,
        );
      }));
    it("reads a function another session replaced until BEGIN", () =>
      sessions(async (one, two) => {
        await two.query(
          "create function public.lock_order_replaced() returns void language plpgsql as $$ begin end $$",
        );
        await one.query("begin");
        await one.query("rollback");
        await two.query("begin");
        await two.query(`create or replace function public.lock_order_replaced() ${body}`);
        // The other session commits after all the checker asks before BEGIN, and before BEGIN is sent.
        const wire = (one as unknown as { connection: { query(text: string): void } }).connection;
        const send = wire.query.bind(wire);
        wire.query = (text) => {
          if (text !== "begin") return send(text);
          wire.query = send;
          void two.query("commit").then(() => send(text));
        };
        await one.query("begin");
        await one.query("select * from attachments where id='b' for no key update");
        await expect(one.query("select public.lock_order_replaced()")).rejects.toThrow(
          /descending attachments IDs/u,
        );
      }));
  });
  it("plans its reads once for a connection, whatever else is prepared or discarded", async () => {
    const own = new Client({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL });
    await own.connect();
    const planned = async () => {
      await own.query("begin");
      await own.query("select * from attachments where id='b' for no key update");
      await own.query("rollback");
      const { rows } = await own.query(
        "select count(*)::int as plans from pg_prepared_statements where name like 'lock_order_%'",
      );
      return rows[0]!.plans as number;
    };
    try {
      const first = await planned();
      for (const between of [
        "discard plans",
        "select 'discard all'",
        "prepare own_read as select 1; deallocate own_read",
      ])
        await own.query(between);
      expect(await planned()).toBe(first);
    } finally {
      await own.end();
    }
  });
  it("sees what a function it never read writes inside a locking read", async () => {
    const own = new Client({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL });
    await own.connect();
    try {
      await own.query("create temporary table commands (id text primary key, name text)");
      await own.query("insert into commands values ('a', 'A'), ('b', 'B')");
      await own.query("begin");
      // Created inside the transaction, so it is in no list the checker made at BEGIN.
      await own.query(
        "create function pg_temp.bump() returns int language plpgsql as $$ begin update pg_temp.commands set name='x' where id='a'; return 1; end $$",
      );
      await own.query("select * from commands where id='b' for no key update");
      await expect(
        own.query("select pg_temp.bump() from commands where id='b' for no key update"),
      ).rejects.toThrow(/descending commands IDs/u);
    } finally {
      await own.end();
    }
  });
  it("sees the rows a function writes inside a locking read", async () => {
    await client.query(
      "create function pg_temp.parity_adds_thread() returns text language plpgsql as $$ begin insert into pg_temp.threads values ('0', 'new'); update pg_temp.client_sync_state set name='written' where id='a'; return 'b'; end $$",
    );
    try {
      await client.query("begin");
      // The new row is private to the transaction; the changed one is a lock taken out of order.
      await expect(
        client.query(
          "select * from threads where id=(select pg_temp.parity_adds_thread()) for no key update",
        ),
      ).rejects.toThrow(/lock order.*threads.*client_sync_state/is);
    } finally {
      await client.query("rollback");
      await client.query("drop function pg_temp.parity_adds_thread()");
    }
  });
  it.each([
    "deallocate all",
    "select 1; deallocate /* pool reset */ prepare all",
    "discard plans",
    "discard -- pool reset\n all",
  ])("checks on after %s dropped its prepared reads", async (drop) => {
    const own = new Client({ connectionString: process.env.OPENSTEER_TEST_DATABASE_URL });
    await own.connect();
    const descend = async () => {
      await own.query("create temporary table if not exists attachments (id text primary key)");
      await own.query("insert into attachments values ('a'), ('b') on conflict do nothing");
      await own.query("begin");
      await own.query("select * from attachments where id='b' for no key update");
      await expect(
        own.query("select * from attachments where id='a' for no key update"),
      ).rejects.toThrow(/descending attachments IDs/u);
      await own.query("rollback");
    };
    try {
      await descend();
      await own.query(drop);
      await descend();
      await checker.withLockOrderMode("off", () => own.query(drop));
      await descend();
      if (!drop.endsWith("\n all")) {
        // DISCARD ALL cannot run inside a transaction.
        await own.query("begin");
        await own.query(drop);
        await own.query("select * from attachments where id='b' for no key update");
        await expect(
          own.query("select * from attachments where id='a' for no key update"),
        ).rejects.toThrow(/descending attachments IDs/u);
        await own.query("rollback");
      }
    } finally {
      await own.end();
    }
  });
  it("checks the engine's qualified table both alone and inside a transaction", async () => {
    await client.query("create schema plugin_engine");
    try {
      await client.query(
        "create table plugin_engine.plugin_engine_workflow_runs (id text primary key, status text)",
      );
      await client.query(
        "insert into plugin_engine.plugin_engine_workflow_runs values ('b'), ('a')",
      );
      const update = "update plugin_engine.plugin_engine_workflow_runs set status='errored'";
      await expect(checker.issuedByProduct(() => client.query(update))).rejects.toThrow(
        /unordered multi-row plugin_engine\.plugin_engine_workflow_runs/u,
      );
      await client.query("begin");
      try {
        await client.query(
          'select id from "plugin_engine"."plugin_engine_workflow_runs" as runs order by id for no key update of runs',
        );
        expect((await client.query(update)).rowCount).toBe(2);
      } finally {
        await client.query("rollback");
      }
    } finally {
      await client.query("drop schema plugin_engine cascade");
    }
  });
  it("recognizes test cleanup through the Host database operation budget", async () => {
    const database = createDatabase({
      connectionString: process.env.OPENSTEER_TEST_DATABASE_URL!,
      maxConnections: 1,
    });
    try {
      await sql`create temporary table threads (id text primary key)`.execute(database);
      await sql`insert into threads values ('a'), ('b')`.execute(database);
      await database.deleteFrom("threads").execute();
    } finally {
      await database.destroy();
    }
  });
  it("refuses data-modifying statements whose row locks it cannot see", async () => {
    await client.query("begin");
    try {
      await expect(
        client.query(
          "with changed as (update client_sync_state set name='changed' where id='a' returning id) select * from changed",
        ),
      ).rejects.toThrow(/cannot classify/is);
    } finally {
      await client.query("rollback");
    }
  });
  it("rejects descending new row IDs in a table", async () => {
    await client.query("begin");
    try {
      await client.query("select * from client_sync_state where id='b' for no key update");
      await expect(
        client.query("select * from client_sync_state where id='a' for no key update"),
      ).rejects.toThrow(/lock order/is);
    } finally {
      await client.query("rollback");
    }
  });
  it("orders publishers before internal plugin connections and orders child IDs", async () => {
    await client.query(
      "create temporary table agent_connections (id text primary key, plugin_id text)",
    );
    await client.query(
      "insert into agent_connections values ('z', null), ('a', 'plugin'), ('b', 'plugin')",
    );
    const lock = (id: string) =>
      client.query("select id from agent_connections where id=$1 for no key update", [id]);
    await client.query("begin");
    try {
      await lock("z");
      await lock("a");
      await lock("b");
    } finally {
      await client.query("rollback");
    }
    for (const [first, second] of [
      ["a", "z"],
      ["b", "a"],
    ] as const) {
      await client.query("begin");
      try {
        await lock(first);
        await expect(lock(second)).rejects.toThrow(/descending agent_connections IDs/u);
      } finally {
        await client.query("rollback");
      }
    }
  });
  it("checks row locks acquired inside installed functions and triggers", async () => {
    await client.query(
      "create function pg_temp.phase3m_lock_deployment() returns void language plpgsql as $$ begin perform id from pg_temp.client_sync_state where id='a' for share; end $$",
    );
    await client.query(
      "create function pg_temp.phase3m_lock_deployment_trigger() returns trigger language plpgsql as $$ begin perform pg_temp.phase3m_lock_deployment(); return new; end $$",
    );
    await client.query(
      "create trigger phase3m_lock_deployment before update on threads for each row execute function pg_temp.phase3m_lock_deployment_trigger()",
    );
    try {
      for (const statement of [
        "select pg_temp.phase3m_lock_deployment()",
        "update threads set name='trigger' where id='a'",
      ]) {
        await client.query("begin");
        try {
          await client.query("select * from threads where id='a' for no key update");
          await expect(client.query(statement)).rejects.toThrow(
            /lock order.*threads.*client_sync_state/is,
          );
        } finally {
          await client.query("rollback");
        }
      }
    } finally {
      await client.query("drop trigger phase3m_lock_deployment on threads");
      await client.query("drop function pg_temp.phase3m_lock_deployment_trigger()");
      await client.query("drop function pg_temp.phase3m_lock_deployment()");
    }
  });
  it("accepts rows a trigger locks in key order before it writes them, for one changed row", async () => {
    const update = "update client_sync_state set name='trigger'";
    const run = async (body: string, statement: string) => {
      await client.query(
        `create or replace function pg_temp.parity_ordered_trigger() returns trigger language plpgsql as $$ begin ${body} return null; end $$`,
      );
      await client.query(
        "create or replace trigger parity_ordered_trigger after update on client_sync_state for each row execute function pg_temp.parity_ordered_trigger()",
      );
      await client.query("begin");
      try {
        await client.query(statement);
      } finally {
        await client.query("rollback");
      }
    };
    const write = "update threads set name='trigger';";
    const lock = "perform 1 from threads order by id for no key update;";
    const refused = /unordered multi-row threads/isu;
    try {
      await run(lock + write, `${update} where id='a'`);
      await expect(run(write, `${update} where id='a'`)).rejects.toThrow(refused);
      // Taken after the write, or with no order, the lock proves nothing.
      await expect(run(write + lock, `${update} where id='a'`)).rejects.toThrow(refused);
      await expect(
        run("perform 1 from threads for no key update;" + write, `${update} where id='a'`),
      ).rejects.toThrow(refused);
      // Two changed rows fire it twice, so its order is not the order of the whole statement.
      await expect(run(lock + write, update)).rejects.toThrow(/unordered multi-row/isu);
    } finally {
      await client.query("drop trigger parity_ordered_trigger on client_sync_state");
      await client.query("drop function pg_temp.parity_ordered_trigger()");
    }
  });
  it("checks a trigger's remaining targets after another target is dropped mid-transaction", async () => {
    await client.query("create temporary table parity_gone (id text primary key)");
    await client.query(
      "create function pg_temp.parity_two_targets() returns trigger language plpgsql as $$ begin if false then perform id from pg_temp.parity_gone; end if; perform id from pg_temp.client_sync_state where id='a' for share; return new; end $$",
    );
    await client.query(
      "create trigger parity_two_targets after update on threads for each row execute function pg_temp.parity_two_targets()",
    );
    try {
      await client.query("begin");
      try {
        await client.query("drop table pg_temp.parity_gone");
        await expect(client.query("update threads set name='gone' where id='a'")).rejects.toThrow(
          /lock order.*threads.*client_sync_state/is,
        );
      } finally {
        await client.query("rollback");
      }
    } finally {
      await client.query("drop trigger parity_two_targets on threads");
      await client.query("drop function pg_temp.parity_two_targets()");
      await client.query("drop table if exists pg_temp.parity_gone");
    }
  });
  it("rejects a trigger that takes the Deployment fence after writing settings", async () => {
    await client.query("create temporary table personal_settings (id text primary key, name text)");
    await client.query("insert into personal_settings values ('a', 'A')");
    await client.query(
      "create function pg_temp.parity_settings_deployment() returns trigger language plpgsql as $$ begin perform id from pg_temp.client_sync_state where id='a' for share; return new; end $$",
    );
    await client.query(
      "create trigger parity_settings_deployment after update on personal_settings for each row execute function pg_temp.parity_settings_deployment()",
    );
    try {
      await client.query("begin");
      try {
        await expect(
          client.query("update personal_settings set name='changed' where id='a'"),
        ).rejects.toThrow(/lock order.*personal_settings.*client_sync_state/is);
      } finally {
        await client.query("rollback");
      }
    } finally {
      await client.query("drop table pg_temp.personal_settings");
      await client.query("drop function pg_temp.parity_settings_deployment()");
    }
  });
  it("keys rows of a table without a primary key by their position", async () => {
    await client.query("create temporary table messages (name text)");
    await client.query("insert into messages values ('a'), ('b')");
    try {
      await client.query("begin");
      try {
        await client.query("select * from messages where name='b' for no key update");
        await expect(
          client.query("select * from messages where name='a' for no key update"),
        ).rejects.toThrow(/descending messages IDs/is);
      } finally {
        await client.query("rollback");
      }
    } finally {
      await client.query("drop table pg_temp.messages");
    }
  });
  it("attributes each locked row to its own table when one statement locks several", async () => {
    const start = checker.recordedLockOrderEdges.length;
    await client.query("begin");
    try {
      await client.query("select * from client_sync_state where id='b' for no key update");
      await client.query(
        "select t.id from threads t join commands c on c.id='a' where t.id='b' for share of t, c",
      );
      const edges = checker.recordedLockOrderEdges
        .slice(start)
        .map(({ from, to, heldKey, requestedKey }) => ({
          from,
          to,
          heldKey,
          requestedKey,
        }));
      expect(edges).toEqual(
        expect.arrayContaining([
          {
            from: "client_sync_state",
            to: "threads",
            heldKey: '["b"]',
            requestedKey: '["b"]',
          },
          {
            from: "client_sync_state",
            to: "commands",
            heldKey: '["b"]',
            requestedKey: '["a"]',
          },
          {
            from: "threads",
            to: "commands",
            heldKey: '["b"]',
            requestedKey: '["a"]',
          },
        ]),
      );
      expect(edges).toHaveLength(3);
    } finally {
      await client.query("rollback");
    }
  });
  it("rereads a function whose body was replaced between transactions", async () => {
    await client.query(
      "create function pg_temp.parity_replaced() returns void language plpgsql as $$ begin perform id from pg_temp.client_sync_state where id='a' for share; end $$",
    );
    try {
      await client.query("begin");
      try {
        await client.query("select * from threads where id='a' for no key update");
        await expect(client.query("select pg_temp.parity_replaced()")).rejects.toThrow(
          /lock order.*threads.*client_sync_state/is,
        );
      } finally {
        await client.query("rollback");
      }
      await client.query(
        "create or replace function pg_temp.parity_replaced() returns void language plpgsql as $$ begin perform id from pg_temp.commands where id='a' for share; end $$",
      );
      const start = checker.recordedLockOrderEdges.length;
      await client.query("begin");
      try {
        await client.query("select * from threads where id='a' for no key update");
        await client.query("select pg_temp.parity_replaced()");
        expect(checker.recordedLockOrderEdges.slice(start)).toEqual([
          expect.objectContaining({
            from: "threads",
            to: "commands",
            heldMode: "NO KEY UPDATE",
            requestedMode: "SHARE",
          }),
        ]);
      } finally {
        await client.query("rollback");
      }
    } finally {
      await client.query("drop function pg_temp.parity_replaced()");
    }
  });
  it("reads a table's key again once it changed, inside a transaction and between two", async () => {
    await client.query("create temporary table attachments (id text, position text not null)");
    await client.query("insert into attachments values ('a', 'z'), ('b', 'y')");
    // Ascending by id, descending by position.
    const lockBoth = async () => {
      await client.query("select * from attachments where id='a' for no key update");
      await client.query("select * from attachments where id='b' for no key update");
    };
    const change =
      "alter table attachments drop constraint attachments_pkey, add primary key (position)";
    try {
      await client.query("alter table attachments add primary key (id)");
      await client.query("begin");
      await lockBoth();
      await client.query("rollback");

      await client.query("begin");
      await client.query(change);
      await expect(lockBoth()).rejects.toThrow(/descending attachments IDs/u);
      await client.query("rollback");

      await client.query("begin");
      await lockBoth();
      await client.query("rollback");

      await client.query(change);
      await client.query("begin");
      await expect(lockBoth()).rejects.toThrow(/descending attachments IDs/u);
      await client.query("rollback");
    } finally {
      await client.query("drop table attachments");
    }
  });
  it("follows a function to a table that did not exist when it was read", async () => {
    // No table may have the name while the function is read, so the public one steps aside.
    await client.query("alter table public.attachments rename to attachments_aside");
    await client.query(
      "create function pg_temp.parity_later() returns void language plpgsql as $$ begin perform id from pg_temp.attachments where id='a' for no key update; end $$",
    );
    try {
      await client.query("begin");
      await client.query("rollback");
      await client.query("create temporary table attachments (id text primary key)");
      await client.query("insert into attachments values ('a'), ('b')");
      await client.query("begin");
      await client.query("select * from attachments where id='b' for no key update");
      await expect(client.query("select pg_temp.parity_later()")).rejects.toThrow(
        /descending attachments IDs/u,
      );
    } finally {
      await client.query("rollback");
      await client.query("drop function pg_temp.parity_later()");
      await client.query("drop table if exists pg_temp.attachments");
      await client.query("alter table public.attachments_aside rename to attachments");
    }
  });
  it("rereads the triggers of a table that already had one", async () => {
    await client.query(
      "create function pg_temp.parity_quiet() returns trigger language plpgsql as $$ begin return new; end $$; create function pg_temp.parity_locks() returns trigger language plpgsql as $$ begin perform id from pg_temp.client_sync_state where id='a' for share; return new; end $$",
    );
    const rename = "update threads set name='renamed' where id='a'";
    try {
      await client.query(
        "create trigger parity_first after update on threads for each row execute function pg_temp.parity_quiet()",
      );
      await client.query("begin");
      await client.query(rename);
      await client.query("rollback");
      await client.query(
        "create trigger parity_second after update on threads for each row execute function pg_temp.parity_locks()",
      );
      await client.query("begin");
      await expect(client.query(rename)).rejects.toThrow(
        /lock order.*threads.*client_sync_state/is,
      );
      await client.query("rollback");
    } finally {
      if (client.getTransactionStatus() !== "I") await client.query("rollback");
      await client.query("drop function pg_temp.parity_quiet() cascade");
      await client.query("drop function pg_temp.parity_locks() cascade");
    }
  });
  it("leaves a migration's batches unchecked and checks the next transaction", async () => {
    // One connection, so the migration's temporary tables are the ones checked afterwards.
    const database = new Kysely<unknown>({
      dialect: new PostgresDialect({
        pool: new Pool({
          connectionString: process.env.OPENSTEER_TEST_DATABASE_URL,
          max: 1,
        }),
      }),
    });
    const schema = "lock_order_checker_migration";
    try {
      const migrator = new Migrator({
        db: database,
        migrationTableSchema: schema,
        provider: {
          getMigrations: async () => ({
            "0001_reversed_locks": {
              up: async (transaction) => {
                await sql
                  .raw(
                    "create temporary table client_sync_state (id text primary key, name text); create temporary table threads (id text primary key, name text); insert into client_sync_state values ('a', 'A'), ('b', 'B'); insert into threads values ('a', 'A'); select id from threads where id='a' for no key update; update client_sync_state set name='migrated' where id in ('a', 'b')",
                  )
                  .execute(transaction);
              },
            },
          }),
        },
      });
      const { error, results } = await migrator.migrateToLatest();
      expect(error).toBeUndefined();
      expect(results).toEqual([
        expect.objectContaining({
          status: "Success",
        }),
      ]);
      await expect(
        database.transaction().execute(async (transaction) => {
          await sql`select * from threads where id='a' for no key update`.execute(transaction);
          await sql`select * from client_sync_state where id='a' for share`.execute(transaction);
        }),
      ).rejects.toThrow(/lock order.*threads.*client_sync_state/is);
    } finally {
      await sql`drop schema if exists ${sql.id(schema)} cascade`.execute(database);
      await database.destroy();
    }
  });
  it("checks every OF target, including the second alias", async () => {
    await client.query("begin");
    try {
      await client.query("select * from threads where id='a' for no key update");
      await expect(
        client.query(
          "select t.id from threads t join client_sync_state w using(id) where t.id='a' for share of t, w",
        ),
      ).rejects.toThrow(/lock order.*threads.*client_sync_state/is);
    } finally {
      await client.query("rollback");
    }
  });
  it.each([
    "select t.id from threads t, client_sync_state w where t.id='a' and w.id='a' for share of t, w",
    "select t.id from threads as t, pg_temp.client_sync_state as w where t.id='a' and w.id='a' for share",
    "select t.id from threads t join commands c on c.id='a', client_sync_state w where t.id='a' and w.id='a' for share of w",
  ])("checks a comma-separated FROM relation: %s", async (statement) => {
    await client.query("begin");
    try {
      await client.query("select * from threads where id='a' for no key update");
      await expect(client.query(statement)).rejects.toThrow(
        /lock order.*threads.*client_sync_state/is,
      );
    } finally {
      await client.query("rollback");
    }
  });
  it.each([
    "select t.id from threads t, unnest(array['a']) as u(id) where t.id=u.id for share of t",
    "select t.id from threads t, lateral (select t.id as id) x where t.id='a' for share of t",
    "select t.id from threads t, (select 'a' as id) x where t.id=x.id for share of t",
    "with picked as (select 'a' as id) select t.id from threads t, picked where t.id=picked.id for share of t",
    "with picked as materialized (select 'a' as id) select t.id from threads t, picked where t.id=picked.id for share",
    "select t.id from threads t where t.id in ('a', 'b') order by t.id for share",
  ])("does not take a comma-separated non-relation for a lock target: %s", async (statement) => {
    await client.query("begin");
    try {
      await expect(client.query(statement)).resolves.toMatchObject({
        rowCount: expect.any(Number),
      });
    } finally {
      await client.query("rollback");
    }
  });
  it("does not let an ordered batch extend backwards from a held row", async () => {
    await client.query("begin");
    try {
      await client.query("select * from client_sync_state where id='b' for no key update");
      await expect(
        client.query("select * from client_sync_state order by id for no key update"),
      ).rejects.toThrow(/lock order/is);
    } finally {
      await client.query("rollback");
    }
  });
  it("separates Main Runner admission from enrollment idempotency", async () => {
    await client.query("begin");
    try {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        "deployment-main-runner-enrollment",
      ]);
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        JSON.stringify(["user", "runner-enrollment-idempotency", "request"]),
      ]);
    } finally {
      await client.query("rollback");
    }
  });
  it("rejects Main Runner admission after enrollment idempotency", async () => {
    await client.query("begin");
    try {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
        JSON.stringify(["user", "runner-enrollment-idempotency", "request"]),
      ]);
      await expect(
        client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
          "deployment-main-runner-enrollment",
        ]),
      ).rejects.toThrow(/lock order/is);
    } finally {
      await client.query("rollback");
    }
  });
  it("resolves advisory key expressions rather than treating parameters as the key", async () => {
    await client.query("begin");
    try {
      await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", ["dep_a"]);
      await expect(
        client.query(
          "select pg_advisory_xact_lock(hashtextextended('opensteer:account-deployment-quota:' || $1, 0))",
          ["user_a"],
        ),
      ).rejects.toThrow(/lock order/is);
    } finally {
      await client.query("rollback");
    }
  });
  it("record mode preserves every requested mode and continues beyond a reversal", async () => {
    await checker.withLockOrderMode("record", async () => {
      try {
        await client.query("begin");
        await client.query("select * from threads where id='a' for share");
        await client.query("update client_sync_state set name='mode' where id='a'");
        await client.query("select * from client_sync_state where id='b' for key share");
        await client.query("delete from threads where id='b'");
        const edges = Reflect.get(checker, "recordedLockOrderEdges");
        expect(edges).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              from: "threads",
              to: "client_sync_state",
              heldMode: "SHARE",
              requestedMode: "NO KEY UPDATE",
            }),
            expect.objectContaining({
              from: "threads",
              to: "client_sync_state",
              heldMode: "SHARE",
              requestedMode: "KEY SHARE",
            }),
            expect.objectContaining({
              from: "client_sync_state",
              to: "threads",
              heldMode: "NO KEY UPDATE",
              requestedMode: "UPDATE",
            }),
          ]),
        );
      } finally {
        await client.query("rollback");
      }
    });
  });
  it("records an upgrade of an already held row instead of silently reusing its old mode", async () => {
    await checker.withLockOrderMode("record", async () => {
      try {
        await client.query("begin");
        await client.query("select * from client_sync_state where id='a' for share");
        await client.query("select * from threads where id='a' for no key update");
        await client.query("update client_sync_state set name='upgrade' where id='a'");
        expect(Reflect.get(checker, "recordedLockOrderEdges")).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              from: "threads",
              to: "client_sync_state",
              heldMode: "NO KEY UPDATE",
              requestedMode: "NO KEY UPDATE",
            }),
          ]),
        );
      } finally {
        await client.query("rollback");
      }
    });
  });
  it("records no lock order in off mode but still every deadlock and serialization failure", async () => {
    const pool = new Pool({
      connectionString: process.env.OPENSTEER_TEST_DATABASE_URL,
      max: 2,
    });
    try {
      await checker.withLockOrderMode("off", async () => {
        const edges = checker.recordedLockOrderEdges.length;
        const violations = checker.recordedLockOrderViolations.length;
        await client.query("begin");
        try {
          await client.query("select * from threads where id='a' for no key update");
          await expect(
            client.query("select * from client_sync_state where id='a' for no key update"),
          ).resolves.toMatchObject({
            rowCount: 1,
          });
        } finally {
          await client.query("rollback");
        }
        expect(checker.recordedLockOrderEdges.slice(edges)).toEqual([]);
        expect(checker.recordedLockOrderViolations.slice(violations)).toEqual([]);
        checker.takeTransactionConflicts();
        await pool.query("create table lock_order_off_conflicts (id text primary key, n int)");
        const [first, second] = [await pool.connect(), await pool.connect()];
        try {
          await first.query("insert into lock_order_off_conflicts values ('a', 0), ('b', 0)");
          await first.query("begin isolation level repeatable read");
          await first.query("select * from lock_order_off_conflicts");
          await second.query("update lock_order_off_conflicts set n = 1 where id = 'a'");
          await expect(
            first.query("update lock_order_off_conflicts set n = 2 where id = 'a'"),
          ).rejects.toMatchObject({
            code: "40001",
          });
          await first.query("rollback");
          for (const connection of [first, second]) await connection.query("begin");
          await first.query("update lock_order_off_conflicts set n = 3 where id = 'a'");
          await second.query("update lock_order_off_conflicts set n = 3 where id = 'b'");
          const crossed = await Promise.allSettled([
            first.query("update lock_order_off_conflicts set n = 4 where id = 'b'"),
            second.query("update lock_order_off_conflicts set n = 4 where id = 'a'"),
          ]);
          expect(crossed.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
          for (const connection of [first, second]) await connection.query("rollback");
          expect(
            checker
              .takeTransactionConflicts()
              .map(({ code }) => code)
              .sort(),
          ).toEqual(["40001", "40P01"]);
        } finally {
          first.release();
          second.release();
          await pool.query("drop table lock_order_off_conflicts");
        }
      });
    } finally {
      await pool.end();
    }
  });
  it("observes a scope opened before its transaction, under any inherited mode", async () => {
    const start = checker.recordedLockOrderEdges.length;
    await checker.withLockOrderMode("off", () =>
      checker.withLockOrderMode("enforce", async () => {
        await client.query("begin");
        try {
          await client.query("select * from client_sync_state where id='a' for no key update");
          await client.query("select * from threads where id='a' for no key update");
        } finally {
          await client.query("rollback");
        }
      }),
    );
    expect(checker.recordedLockOrderEdges.slice(start)).toEqual([
      expect.objectContaining({
        from: "client_sync_state",
        to: "threads",
      }),
    ]);
  });
  it("repairs pgrowlocks after schema recreation on the same client", async () => {
    await client.query("begin");
    await client.query("rollback");
    await client.query("create schema phase3m_checker_extension");
    await client.query("alter extension pgrowlocks set schema phase3m_checker_extension");
    await client.query("drop schema phase3m_checker_extension cascade");
    try {
      await client.query("begin");
      await expect(
        client.query("select * from client_sync_state where id='a' for share"),
      ).resolves.toMatchObject({
        rowCount: 1,
      });
    } finally {
      await client.query("rollback");
      await client.query("create extension if not exists pgrowlocks");
    }
  });
  it("keeps disjoint advisory key domains out of one shared identity vertex", async () => {
    await checker.withLockOrderMode("record", async () => {
      try {
        await client.query("begin");
        for (const key of [
          "browser-source-pairing:owner",
          "browser-sources-owner:owner",
          "browser-profile:owner",
          "browser-grants:owner",
        ]) {
          await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
        }
        await client.query("select * from threads where id='a' for share");
        const edges = Reflect.get(checker, "recordedLockOrderEdges");
        expect(edges).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              from: "advisory:browser-source-pairing",
              to: "advisory:browser-sources-owner",
            }),
            expect.objectContaining({
              from: "advisory:browser-profile",
              to: "advisory:browser-grants",
            }),
          ]),
        );
      } finally {
        await client.query("rollback");
      }
    });
  });
  it("preserves transaction batches while checking each mutation target", async () => {
    await checker.withLockOrderMode("record", async () => {
      try {
        await client.query("begin");
        await expect(
          client.query(
            "insert into threads values ('batch', 'new'); update client_sync_state set name='batch' where id='a'; update threads set name='batch' where id='a';",
          ),
        ).resolves.toMatchObject([
          {
            rowCount: 1,
          },
          {
            rowCount: 1,
          },
          {
            rowCount: 1,
          },
        ]);
        expect(Reflect.get(checker, "recordedLockOrderEdges")).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              from: "client_sync_state",
              to: "threads",
              heldMode: "NO KEY UPDATE",
              requestedMode: "NO KEY UPDATE",
            }),
          ]),
        );
      } finally {
        await client.query("rollback");
      }
    });
  });
  it("tracks a pinned session advisory across transaction boundaries until unlock", async () => {
    await checker.withLockOrderMode("record", async () => {
      try {
        await client.query(
          "select pg_advisory_lock(hashtextextended('opensteer-connect:dep_checker', 0))",
        );
        await client.query("begin");
        await client.query("select * from client_sync_state where id='a' for no key update");
        await client.query("commit");
        expect(Reflect.get(checker, "recordedLockOrderEdges")).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              from: "advisory:connect",
              to: "client_sync_state",
              heldMode: "UPDATE",
              requestedMode: "NO KEY UPDATE",
            }),
          ]),
        );
        await client.query(
          "select pg_advisory_unlock(hashtextextended('opensteer-connect:dep_checker', 0))",
        );
        checker.recordedLockOrderEdges.splice(0);
        await client.query("begin");
        await client.query("select * from client_sync_state where id='a' for no key update");
        expect(checker.recordedLockOrderEdges).toEqual([]);
      } finally {
        await client.query("rollback");
        await client.query("select pg_advisory_unlock_all()");
      }
    });
  });
});
