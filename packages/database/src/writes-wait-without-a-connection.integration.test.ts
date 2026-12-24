import { withTimeout } from "@opensteer/shared/withTimeout";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { createDatabase } from "./connection.js";
import { withDatabaseOperationSignal } from "./operation-budget.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { cloneTestDatabase, ownTestDatabaseProducer } from "./test-database.test-support.js";

it("reads while more Personal writes wait for their row than the pool has connections", async () => {
  const clone = await cloneTestDatabase("host");
  const { database } = await ownTestDatabaseProducer(clone.url, async () => {
    // As many connections as a Cloud Computer's Home has.
    const database = createDatabase({ connectionString: clone.url, maxConnections: 8 });
    return { database, close: () => database.destroy() };
  });
  const holder = createDatabase({ connectionString: clone.url, maxConnections: 1 });
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let holding: Promise<void> | undefined;
  const writes: Promise<number>[] = [];
  try {
    await seedPersonalFixture(database, "/tmp/writes-wait-without-a-connection");
    holding = holder.transaction().execute(async (tx) => {
      await tx.selectFrom("clientSyncState").select("deploymentId").forNoKeyUpdate().execute();
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const order: number[] = [];
    for (let index = 0; index < 20; index += 1)
      writes.push(
        commitPersonalMutation(
          database,
          async () => {
            order.push(index);
            return index;
          },
          undefined,
          "run-report",
        ),
      );
    // One whose caller gave up leaves the line and never writes.
    const gone = new AbortController();
    const abandoned = withDatabaseOperationSignal(gone.signal, Date.now() + 60_000, () =>
      commitPersonalMutation(database, async () => {
        order.push(-1);
        return -1;
      }),
    );
    gone.abort(new Error("The caller left"));
    await expect(abandoned).rejects.toThrow("The caller left");

    const reads = await withTimeout(
      Promise.all(
        Array.from({ length: 4 }, () => sql<{ one: number }>`select 1 as one`.execute(database)),
      ),
      5_000,
      { timeoutError: () => new Error("A read found no free connection") },
    );
    expect(reads.flatMap(({ rows }) => rows)).toEqual(
      Array.from({ length: 4 }, () => ({ one: 1 })),
    );
    expect(order).toEqual([]);

    // A person's message comes after 20 reports of Runs and does not wait for them all.
    writes.push(
      commitPersonalMutation(database, async () => {
        order.push(100);
        return 100;
      }),
    );
    release.resolve();
    const reports = Array.from({ length: 20 }, (_, index) => index);
    expect(await Promise.all(writes)).toEqual([...reports, 100]);
    expect(order.filter((index) => index < 100)).toEqual(reports);
    // Two were at the row already, and a report may have had its turn before it.
    expect(order.indexOf(100)).toBeLessThanOrEqual(3);
  } finally {
    release.resolve();
    await holding;
    await Promise.allSettled(writes);
    await holder.destroy();
    await clone.drop();
  }
}, 60_000);
