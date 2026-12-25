import { ChannelStore } from "@opensteer/database";
import { createStoreFixture } from "@opensteer/database/test-support/store";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ChannelService } from "./channel-service.js";

/**
 * A send that started and whose runtime stopped answering may have happened: once its lease runs
 * out it becomes `unknown`. The Home does that itself, so it happens even while no messaging
 * runtime holds a chat account and so none is asking for work.
 */
describe("ChannelService settling interrupted sends", () => {
  let storeFixture: Awaited<ReturnType<typeof createStoreFixture>>;
  let service: ChannelService;
  const errors: unknown[] = [];

  beforeAll(async () => {
    storeFixture = await createStoreFixture();
  }, 120_000);

  afterAll(async () => {
    await service?.close();
    await storeFixture?.close();
    expect(errors).toEqual([]);
  }, 60_000);

  it("turns a send whose lease ran out into unknown with no runtime asking for work", async () => {
    const { configured, conversationId } =
      await storeFixture.createChannelDeliveryFixture("settle");
    const { database, insertChannelDelivery } = storeFixture;
    const expired = await insertChannelDelivery({
      accountId: configured.account.id,
      conversationId,
      status: "attempt-started",
    });
    await database
      .updateTable("bridgeDeliveries")
      .set({ claimExpiresAt: new Date(Date.now() - 1_000) })
      .where("id", "=", expired)
      .execute();
    service = new ChannelService({
      channels: new ChannelStore(database),
      credentials: {} as never,
      relay: { connectedRunnerIds: () => [], deliveriesAvailable: () => undefined } as never,
      store: storeFixture.store,
      bridgeTools: () => ({}) as never,
      onError: (error) => errors.push(error),
    });
    service.start();
    const status = (id: string) =>
      database
        .selectFrom("bridgeDeliveries")
        .select(["status", "lastError", "updatedAt"])
        .where("id", "=", id as never)
        .executeTakeFirstOrThrow();
    await vi.waitFor(async () => expect((await status(expired)).status).toBe("unknown"), {
      timeout: 10_000,
      interval: 50,
    });

    // One still within its lease when the Home looks is settled when that lease runs out.
    const later = await insertChannelDelivery({
      accountId: configured.account.id,
      conversationId,
      status: "attempt-started",
    });
    const expiresAt = new Date(Date.now() + 1_500);
    await database
      .updateTable("bridgeDeliveries")
      .set({ claimExpiresAt: expiresAt })
      .where("id", "=", later)
      .execute();
    service.wake();
    await vi.waitFor(async () => expect((await status(later)).status).toBe("unknown"), {
      timeout: 10_000,
      interval: 50,
    });
    const settled = await status(later);
    expect(settled.lastError).toBe("The send's outcome is unknown: its runtime stopped answering");
    // Not before its lease ran out, and not long after: the drain keeps the lease as a deadline.
    expect(settled.updatedAt.getTime()).toBeGreaterThan(expiresAt.getTime());
    expect(settled.updatedAt.getTime() - expiresAt.getTime()).toBeLessThan(2_000);

    // A lease that ran out before its send started goes back to wait, as at a claim.
    const leased = await insertChannelDelivery({
      accountId: configured.account.id,
      conversationId,
      status: "leased",
    });
    const leaseEnds = new Date(Date.now() + 1_500);
    await database
      .updateTable("bridgeDeliveries")
      .set({ claimExpiresAt: leaseEnds, claimOwner: "gone-runtime", claimTokenHash: "gone" })
      .where("id", "=", leased)
      .execute();
    service.wake();
    await vi.waitFor(async () => expect((await status(leased)).status).toBe("pending"), {
      timeout: 10_000,
      interval: 50,
    });
    const returned = await database
      .selectFrom("bridgeDeliveries")
      .select(["claimExpiresAt", "claimOwner", "claimTokenHash", "updatedAt"])
      .where("id", "=", leased)
      .executeTakeFirstOrThrow();
    expect(returned).toMatchObject({
      claimExpiresAt: null,
      claimOwner: null,
      claimTokenHash: null,
    });
    expect(returned.updatedAt.getTime()).toBeGreaterThan(leaseEnds.getTime());
    expect(returned.updatedAt.getTime() - leaseEnds.getTime()).toBeLessThan(2_000);
  }, 60_000);

  it("settles nothing while this Home may not start work, as a claim does, and settles it after", async () => {
    const { configured, conversationId } =
      await storeFixture.createChannelDeliveryFixture("settle-held");
    const { database, insertChannelDelivery } = storeFixture;
    const channels = new ChannelStore(database);
    const now = new Date();
    // Sealed for a move: nothing leaves this Home until it is unsealed.
    await database
      .insertInto("mainComputer")
      .values({
        singletonKey: "primary",
        leaseUntil: new Date(now.getTime() + 60 * 60_000),
        sealedAt: now,
        sealedTransferId: "trf_settle_held",
        change: null,
      })
      .execute();
    const held = await insertChannelDelivery({
      accountId: configured.account.id,
      conversationId,
      status: "attempt-started",
    });
    await database
      .updateTable("bridgeDeliveries")
      .set({ claimExpiresAt: new Date(now.getTime() - 1_000) })
      .where("id", "=", held)
      .execute();
    const status = async () =>
      (
        await database
          .selectFrom("bridgeDeliveries")
          .select("status")
          .where("id", "=", held)
          .executeTakeFirstOrThrow()
      ).status;
    // The same hold a claim reads: neither settles while sealed.
    expect(await channels.claimDelivery("held-runtime")).toBeNull();
    await channels.settleDeliveryLeases(new Date());
    expect(await status()).toBe("attempt-started");
    // Unsealed, the drain settles it when it is woken, as when the Home may start work again.
    await database
      .updateTable("mainComputer")
      .set({ sealedAt: null, sealedTransferId: null })
      .execute();
    service.wake();
    await vi.waitFor(async () => expect(await status()).toBe("unknown"), {
      timeout: 10_000,
      interval: 50,
    });
  }, 60_000);
});
