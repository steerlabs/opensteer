import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  AppEnv,
  AppInvocation,
  SqlTxnCommand,
  SqlTxnOutcome,
} from "@opensteer/plugin-framework/contract";
import { openInvocation } from "../src/worker/app-database.ts";

class ScriptedFeeder {
  readonly outcomes: Array<SqlTxnOutcome | null> = [];
  #index = 0;
  constructor(readonly steps: ReadonlyArray<SqlTxnCommand | (() => Promise<SqlTxnCommand>)>) {}
  async next(previous: SqlTxnOutcome | null): Promise<SqlTxnCommand> {
    this.outcomes.push(previous);
    const step = this.steps[this.#index++];
    if (step === undefined) return new Promise<SqlTxnCommand>(() => {});
    return typeof step === "function" ? step() : step;
  }
}

const errorText = (cause: unknown) =>
  cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause);

// Exercise the bridge against the live facet without adding a test-only host route.
// Local feeders can terminate their own invocation, including in mid-transaction.
export default class BridgeChecks extends WorkerEntrypoint<AppEnv> {
  async serve(_request: Request, db: AppInvocation) {
    const seen: Record<string, unknown> = {};
    await db.exec({ sql: "DROP TABLE IF EXISTS bridge_check" });
    await db.exec({ sql: "CREATE TABLE bridge_check (n INTEGER, v ANY)" });
    const rows = async () =>
      (await db.exec({ sql: "SELECT n FROM bridge_check ORDER BY n" })).rows.map((row) => row[0]);
    const insert = (n: number): SqlTxnCommand => ({
      op: "exec",
      statement: { sql: "INSERT INTO bridge_check (n) VALUES (?)", params: [n] },
    });

    const one = openInvocation(db);
    let guard: string | undefined;
    const savepoints = new ScriptedFeeder([
      insert(1),
      { op: "savepoint" },
      insert(2),
      { op: "rollbackTo" },
      { op: "savepoint" },
      insert(3),
      { op: "savepoint" },
      insert(30),
      { op: "release" },
      { op: "release" },
      async () => {
        guard = await one.bridge.exec({ sql: "SELECT 1" }).then(
          () => "allowed",
          (cause: unknown) => errorText(cause),
        );
        return { op: "exec", statement: { sql: "INSERT INTO no_such_table VALUES (1)" } };
      },
      {
        op: "batch",
        statements: [
          { sql: "INSERT INTO bridge_check (n) VALUES (4)" },
          { sql: "INSERT INTO nope VALUES (1)" },
        ],
      },
      insert(5),
      { op: "commit" },
    ]);
    const started = Date.now();
    seen["savepoints"] = await one.bridge.transact(savepoints);
    seen["savepointsMs"] = Date.now() - started;
    seen["afterSavepoints"] = await rows();
    seen["failedStatement"] = savepoints.outcomes[11];
    seen["failedBatch"] = savepoints.outcomes[12];
    seen["guard"] = guard;
    seen["openAfter"] = one.openTransactions();

    seen["rollback"] = await one.bridge.transact(
      new ScriptedFeeder([insert(6), { op: "savepoint" }, insert(7), { op: "rollback" }]),
    );
    seen["afterRollback"] = await rows();

    const abandoned = one.bridge.transact(new ScriptedFeeder([insert(8)]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    seen["openWhileAbandoned"] = one.openTransactions();
    const ending = Date.now();
    one.end("the check ended it");
    seen["abandoned"] = await abandoned.then(
      (value) => value,
      (cause: unknown) => errorText(cause),
    );
    seen["abandonedEndMs"] = Date.now() - ending;
    seen["afterAbandoned"] = await rows();
    seen["afterEnd"] = await one.bridge.exec({ sql: "SELECT 1" }).then(
      () => "allowed",
      (cause: unknown) => errorText(cause),
    );

    const idle = openInvocation(db, { idleTimeoutMs: 300 });
    const idleStarted = Date.now();
    seen["idle"] = await idle.bridge.transact(new ScriptedFeeder([insert(9)])).then(
      (value) => value,
      (cause: unknown) => errorText(cause),
    );
    seen["idleMs"] = Date.now() - idleStarted;
    seen["afterIdle"] = await rows();
    idle.end("done");

    const values = openInvocation(db);
    const blob = new Uint8Array([0, 1, 2, 254, 255]);
    await values.bridge.exec({
      sql: "INSERT INTO bridge_check (n, v) VALUES (?, ?), (?, ?), (?, ?), (?, ?)",
      params: [100, blob, 101, null, 102, 1.5, 103, "text ✓"],
    });
    const read = await values.bridge.exec({
      sql: "SELECT n, v, typeof(v) FROM bridge_check WHERE n >= 100 ORDER BY n",
    });
    seen["values"] = read.rows.map(([n, v, type]) => [
      n,
      v instanceof Uint8Array ? { bytes: [...v] } : v,
      type,
    ]);
    seen["rowsWritten"] = (
      await values.bridge.exec({ sql: "UPDATE bridge_check SET v = v WHERE n >= 100" })
    ).rowsWritten;
    values.end("done");
    await db.report({
      nextWakeAt: null,
      pagesChanged: true,
      status: { build: this.env.OPENSTEER_APP_BUILD!, failure: null, parked: [] },
      batch: null,
    });
    return Response.json(seen);
  }
}
