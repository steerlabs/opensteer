import { withTimeout } from "@opensteer/shared/withTimeout";
import { sql } from "kysely";
import { expect, it } from "vitest";
import { ofNoCompany } from "./company.test-support.js";
import { createDatabase } from "./connection.js";
import { withDatabaseOperationSignal } from "./operation-budget.js";
import { seedPersonalFixture } from "./personal-fixture.test-support.js";
import { personFirst } from "./person-first.js";
import { commitPersonalMutation } from "./personal-mutation.js";
import { cloneTestDatabase, ownTestDatabaseProducer } from "./test-database.test-support.js";

it("reads while more Personal writes wait for their row than the pool has connections", async () => {
  const clone = await cloneTestDatabase("host");
  const { database } = await ownTestDatabaseProducer(clone.url, async () => {
    // As many connections as a Cloud Computer's Home has.
    const database = ofNoCompany(
      createDatabase({ connectionString: clone.url, maxConnections: 8 }),
    );
    return { database, close: () => database.destroy() };
  });
  const holder = ofNoCompany(createDatabase({ connectionString: clone.url, maxConnections: 1 }));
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
    // Thirty automations start, and then the person sends something themselves.
    const automations = Array.from({ length: 30 }, (_, index) => 200 + index);
    for (const index of [...automations, 300])
      writes.push(
        personFirst(index === 300, () =>
          commitPersonalMutation(database, async () => {
            order.push(index);
            return index;
          }),
        ),
      );
    release.resolve();
    const reports = Array.from({ length: 20 }, (_, index) => index);
    expect(await Promise.all(writes)).toEqual([...reports, 100, ...automations, 300]);
    // Only the two that were at the row already are before it.
    expect(order.indexOf(300)).toBeLessThanOrEqual(3);
    // Each is made once. Two are at the row at a time, so one may pass its neighbour there; reports
    // of one Run never do, because its lane hands over the next only after the commit.
    expect(order.toSorted((left, right) => left - right)).toEqual([
      ...reports,
      100,
      ...automations,
      300,
    ]);
    // Behind all the reports it would come last.
    expect(order.indexOf(100)).toBeLessThan(10);
  } finally {
    release.resolve();
    await holding;
    await Promise.allSettled(writes);
    await holder.destroy();
    await clone.drop();
  }
}, 60_000);
