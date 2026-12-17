import { createChannelId, type ChannelConversationId } from "@opensteer/channel-core";
import { CompiledQuery, sql, type Kysely } from "kysely";
import { expect } from "vitest";
import { deliveryLeaseDeadline, openDeliveryProbe } from "./delivery-claim-reads.js";
import type { DatabaseSchema } from "./schema.js";
import { describeStore, testMessagingRunnerId } from "./store.integration.test-support.js";

type PlanNode = {
  readonly "Node Type": string;
  readonly "Relation Name"?: string;
  readonly "Index Name"?: string;
  readonly Plans?: readonly PlanNode[];
};

function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

/** A bound value written as a SQL literal, for `execute` of a prepared statement. */
function literal(value: unknown): string {
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  if (value instanceof Date) return `'${value.toISOString()}'::timestamptz`;
  throw new Error(`No literal for ${typeof value}`);
}

/** The plan the database uses for a read as the driver sends it, values bound for this one run. */
async function customPlan(
  database: Kysely<DatabaseSchema>,
  query: CompiledQuery,
): Promise<PlanNode[]> {
  const explained = await database.executeQuery<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
    CompiledQuery.raw(`explain (format json) ${query.sql}`, [...query.parameters]),
  );
  return planNodes(explained.rows[0]!["QUERY PLAN"][0].Plan);
}

/**
 * The plan the database uses for the same read as a named prepared statement on its generic plan,
 * past the fifth run (where a prepared statement may switch to it on its own): the plan a pooler
 * that prepares, or a driver that names its statements, would get.
 */
async function genericPlan(
  database: Kysely<DatabaseSchema>,
  query: CompiledQuery,
): Promise<PlanNode[]> {
  return database.connection().execute(async (connection) => {
    await sql`set plan_cache_mode = force_generic_plan`.execute(connection);
    try {
      await sql.raw(`prepare delivery_read as ${query.sql}`).execute(connection);
      const execute = `execute delivery_read(${query.parameters.map(literal).join(", ")})`;
      for (let run = 0; run < 6; run += 1) await sql.raw(execute).execute(connection);
      const explained = await sql
        .raw<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`explain (format json) ${execute}`)
        .execute(connection);
      const prepared = await sql<{ genericPlans: string }>`
        select generic_plans as "genericPlans" from pg_prepared_statements where name = 'delivery_read'
      `.execute(connection);
      expect(Number(prepared.rows[0]?.genericPlans)).toBeGreaterThan(5);
      return planNodes(explained.rows[0]!["QUERY PLAN"][0].Plan);
    } finally {
      await sql`deallocate all`.execute(connection);
      await sql`reset plan_cache_mode`.execute(connection);
    }
  });
}

function expectClaimableIndex(nodes: PlanNode[]): void {
  expect(nodes.filter((node) => node["Node Type"] === "Seq Scan")).toEqual([]);
  expect(nodes.map((node) => node["Index Name"])).toContain("bridge_deliveries_claimable");
}

describeStore("an empty delivery claim on a Home with a long history", (it) => {
  it("finds no open delivery among 100,000 finished ones through the claimable index, not a scan", async ({
    storeFixture,
  }) => {
    const bridge = await storeFixture.createBridgeFixture("claim-history");
    const { database } = storeFixture;
    const conversationId = createChannelId("conversation") as ChannelConversationId;
    await database
      .insertInto("bridgeConversations")
      .values({
        id: conversationId,
        bridgeId: bridge.bridge.id,
        accountId: bridge.configured.account.id,
        externalScopeId: null,
        externalConversationId: "D-claim-history",
        externalThreadId: null,
        conversationType: "dm",
        displayName: null,
        threadId: null,
      })
      .execute();
    // Every delivery has finished: sent, dead, cancelled, or unknown (kept for the person to see).
    await sql`
      insert into bridge_deliveries
        (id, bridge_id, account_id, conversation_id, kind, content, status, created_at, updated_at)
      select 'history-' || n, ${bridge.bridge.id}, ${bridge.configured.account.id},
        ${conversationId}, 'status', '{}'::jsonb,
        (array['sent', 'dead', 'cancelled', 'unknown'])[1 + n % 4],
        now() - make_interval(secs => n), now() - make_interval(secs => n)
      from generate_series(1, 100000) n
    `.execute(database);
    await sql`analyze bridge_deliveries`.execute(database);

    expect(await bridge.channels.claimDelivery(testMessagingRunnerId)).toBeNull();

    // The read `claimDelivery` makes before it takes the mutation lock probes the claimable index,
    // under a plan for its values and under a generic plan alike.
    const probe = openDeliveryProbe(database).compile();
    expectClaimableIndex(await customPlan(database, probe));
    expectClaimableIndex(await genericPlan(database, probe));

    // The Host's drain asks the same history when the next lease runs out: nothing is open, so
    // nothing is due, and its read probes the same index under both plans too (20 is the attempt
    // ceiling in channel-store.ts).
    expect(await bridge.channels.settleDeliveryLeases(new Date())).toBeNull();
    const deadline = deliveryLeaseDeadline(database, new Date(), 20).compile();
    expectClaimableIndex(await customPlan(database, deadline));
    expectClaimableIndex(await genericPlan(database, deadline));
  });
});
