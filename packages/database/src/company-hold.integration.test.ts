import { sql } from "kysely";
import { expect, vi } from "vitest";
import { writeCompanyConnection } from "./company-connection-store.js";
import { companyOf } from "./company.js";
import { putCompanyInForce } from "./company.test-support.js";
import {
  ensureMainComputerRow,
  homeWaitingReason,
  recordLeaseRenewed,
} from "./main-computer-store.js";
import { assertHomeMayStartWork, homeWorkHeldAtClaim, homeWorkWaiting } from "./resource-access.js";
import { describeStore } from "./store.integration.test-support.js";

const hour = 60 * 60 * 1_000;
const server = "https://opensteer.acme.com";

describeStore("A company that holds new work", (it) => {
  it("holds queued Runs and names, never fails them, and lets them go after", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const fixture = await createRunFixture("company-hold");
    const { command, run } = await enqueueHumanTrigger({
      content: [{ type: "text", text: "Held for the company" }],
      idempotencyKey: "company-hold",
      requestedBy: fixture.userId,
      threadId: fixture.threadId,
    });
    await database
      .updateTable("threads")
      .set({ titleSource: "provisional" })
      .where("id", "=", fixture.threadId)
      .execute();
    const held = async () => {
      const claim = await database.transaction().execute(homeWorkHeldAtClaim);
      const waiting = await homeWorkWaiting(database);
      const listed = (await store.listPendingCommands()).some(({ id }) => id === command.id);
      const named = await store.getThreadNamingInput(fixture.threadId);
      // Every way to ask says the same.
      expect(claim).toBe(waiting !== undefined);
      expect(listed).toBe(!claim);
      expect(named === null).toBe(claim);
      expect((await store.listThreadNamingCandidates()).length === 0).toBe(claim);
      return waiting?.message ?? null;
    };
    const write = (change: Parameters<typeof writeCompanyConnection>[1]) =>
      writeCompanyConnection(database, change, new Date());

    // Without a company nothing is held, and with one that says nothing neither.
    expect(await held()).toBeNull();
    await write({ server, name: "Acme" });
    expect(await held()).toBeNull();

    const because = "Acme has sent no rules yet, so new work waits.";
    await write({ heldBecause: because });
    expect(await held()).toBe(because);
    expect(await store.claimCommand(command.id, "held")).toBeNull();
    await expect(assertHomeMayStartWork(database)).rejects.toMatchObject({
      reason: homeWaitingReason,
      standing: "company",
      message: because,
      retryable: true,
    });
    await write({ heldBecause: null, freshUntil: new Date(Date.now() + hour) });
    expect(await held()).toBeNull();
    // The clock alone ends it: nobody has to write anything.
    await write({ freshUntil: new Date(Date.now() - 1) });
    expect(await held()).toMatch(/^Acme hasn't answered for too long/u);
    await write({ freshUntil: null });
    expect(await held()).toBeNull();
    expect(await store.claimCommand(command.id, "free")).not.toBeNull();
    expect(run.status).toBe("queued");
    await write({ heldBecause: because });
    await write(null);
    expect(await homeWorkWaiting(database)).toBeUndefined();
  });

  it("keeps a name on hold after lease renewal until the company releases it", async ({
    storeFixture,
  }) => {
    const { database, store, createRunFixture, enqueueHumanTrigger } = storeFixture;
    const { threadId, userId } = await createRunFixture("name-without-lease");
    await enqueueHumanTrigger({
      content: [{ type: "text", text: "Plan the summer" }],
      idempotencyKey: "name-without-lease",
      requestedBy: userId,
      threadId,
    });
    await database
      .updateTable("threads")
      .set({ titleSource: "provisional" })
      .where("id", "=", threadId)
      .execute();
    const expectHeld = async (standing: "waiting-to-confirm" | "company") => {
      expect((await homeWorkWaiting(database))?.standing).toBe(standing);
      expect(await store.getThreadNamingInput(threadId)).toBeNull();
      expect(await store.listThreadNamingCandidates()).toEqual([]);
    };

    await ensureMainComputerRow(database);
    await expectHeld("waiting-to-confirm");
    await writeCompanyConnection(database, { server, heldBecause: "New work waits." }, new Date());
    await recordLeaseRenewed(database, {
      leaseUntil: new Date(Date.now() + hour),
      renewedAt: new Date(),
    });
    await expectHeld("company");

    await writeCompanyConnection(database, { heldBecause: null }, new Date());
    expect(await store.getThreadNamingInput(threadId)).toMatchObject({
      request: "Plan the summer",
    });
    expect(await store.listThreadNamingCandidates()).toEqual([{ id: threadId }]);
  });

  it("holds from the moment its reason is in force, also before the row says so", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    const because = "This computer belongs to Acme. Join it, and new work goes on.";
    const told: (string | null)[] = [];
    const waiting = async () => (await homeWorkWaiting(database))?.message ?? null;
    // Whoever hears that a plugin is refused at the gate asks this next, while the row still waits
    // to be committed. Told that nothing holds it, a workflow would end for good.
    putCompanyInForce(database, null, { closed: because });
    told.push(await waiting());
    await expect(assertHomeMayStartWork(database)).rejects.toMatchObject({ standing: "company" });
    // The other way round the row counts until its commit, and so does it alone.
    await writeCompanyConnection(database, { server, heldBecause: because }, new Date(), () =>
      putCompanyInForce(database, null),
    );
    told.push(await waiting());
    await writeCompanyConnection(database, { heldBecause: null }, new Date());
    told.push(await waiting());
    expect(told).toEqual([because, because, null]);
    // A hold that is no gate, and what the main computer says comes first.
    putCompanyInForce(database, null, { held: "Acme has sent no rules yet." });
    expect(await waiting()).toBe("Acme has sent no rules yet.");
    await database
      .insertInto("mainComputer")
      .values({ singletonKey: "primary", leaseUntil: null } as never)
      .execute();
    expect((await homeWorkWaiting(database))?.standing).toBe("waiting-to-confirm");
  });

  it("puts new rules in force before a claim that waited for them goes on", async ({
    storeFixture,
  }) => {
    const { database } = storeFixture;
    await writeCompanyConnection(database, { server }, new Date());
    const claiming = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const claim = database.transaction().execute(async (tx) => {
      await homeWorkHeldAtClaim(tx);
      claiming.resolve();
      await goOn.promise;
      return companyOf(tx).policy?.access ?? null;
    });
    await claiming.promise;
    const written = writeCompanyConnection(database, { rules: "{}" }, new Date(), () =>
      putCompanyInForce(database, { limits: { access: "approval-required" } }),
    );
    // It waits for the claim before it, which runs by the old rules, whole.
    await vi.waitFor(async () => {
      const { rows } = await sql`select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`.execute(database);
      expect(rows).toHaveLength(1);
    });
    goOn.resolve();
    expect(await claim).toBeNull();
    await written;
    expect(companyOf(database).policy?.access).toBe("approval-required");
  });
});
