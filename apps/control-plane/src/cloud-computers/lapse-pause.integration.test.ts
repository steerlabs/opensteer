import { expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { billingLapseKeptMilliseconds, CloudComputerStore } from "./store.js";

integration("a lapse that is over, while lapses delete nothing", () => {
  const f = cloudComputerFixture({ snapshotCapacity: 20 });
  const { buy, database, stripe, subscriptions } = f;
  // As the service opens it.
  const { deletesLapsed: _, ...options } = f.cloudOptions;
  const cloud = new CloudComputerStore(database, options);
  const minute = 60_000;
  const noGrace = () =>
    database
      .updateTable("billingSettings")
      .set({ graceDays: 0 })
      .where("product", "=", "computer")
      .execute();
  const later = (ms: number) => (f.now = new Date(+f.now + ms));
  /** One pass, and what its watch said of lapses. */
  const pass = async () => {
    const onFinding = vi.fn();
    await cloud.reconcileBilling(
      (error) => {
        throw error;
      },
      { onFinding, notReadyAfterMs: 90 * 24 * 60 * minute },
    );
    return onFinding.mock.calls
      .map(([finding]) => finding)
      .filter(({ event }) => event === "account.cloud_computer.deletion_due");
  };
  const row = (id: Awaited<ReturnType<typeof buy>>["id"]) =>
    database
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();

  it.each(["in place", "new"] as const)(
    "ignores the former gift when a computer is bought %s",
    async (replacement) => {
      const account = await f.createAccount();
      const gift = await cloud.give(account.id);
      await cloud.takeBack(gift.id);
      const endsAt = new Date(+f.now + 10 * 86_400_000);
      await database
        .updateTable("admissions")
        .set({ endsAt })
        .where("accountId", "=", account.id)
        .where("what", "=", "computer")
        .returning("accountId")
        .executeTakeFirstOrThrow();
      const giftDate = (await cloud.show(gift.id)).lapseDeletesAt;
      expect(giftDate).toBeTruthy();
      if (replacement === "new") {
        await cloud.mutate(gift.id, "delete", account.id);
        await database
          .updateTable("cloudComputers")
          .set({ tombstonedAt: f.now })
          .where("id", "=", gift.id)
          .execute();
      }
      const { id, order } = await buy(account);
      expect(id === gift.id).toBe(replacement === "in place");
      expect(await cloud.show(id)).not.toHaveProperty("lapseDeletesAt");
      later(minute);
      await noGrace();
      subscriptions.set(order.subscription, { ...order.details, status: "past_due" });
      await pass();
      expect(await cloud.show(id)).not.toHaveProperty("lapseDeletesAt");
      // The fixture also exposes the retention date. It must come from the missed
      // payment, even with a later free day still recorded on the same Account.
      const paidDate = new Date(+f.now + billingLapseKeptMilliseconds).toISOString();
      expect(paidDate).not.toBe(giftDate);
      expect((await f.cloud.show(id)).lapseDeletesAt).toBe(paidDate);
      expect(await cloud.listForAccount(account.id)).toContainEqual(
        expect.objectContaining({ id, renewalFailed: true }),
      );
      later(billingLapseKeptMilliseconds);
      expect(await pass()).toMatchObject([{ computerId: id, minutes: 0 }]);
    },
  );

  it("rechecks the last free day if it changed after the cleanup scan", async () => {
    const { id: accountId } = await f.createAccount();
    const { id } = await cloud.give(accountId);
    await cloud.takeBack(id);
    later(100 * 24 * 60 * minute);
    const scanned = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const cleanup = new CloudComputerStore(
      database.withPlugin({
        transformQuery: ({ node }) => node,
        async transformResult({ result }) {
          // Cleanup has picked a computer and read its deployment but has yet to take locks.
          if (
            result.rows.some(
              (r) => "deploymentId" in r && "bootstrapReceiptAt" in r && !("state" in r),
            )
          ) {
            scanned.resolve();
            await resume.promise;
          }
          return result;
        },
      }),
      f.cloudOptions,
    );
    const running = cleanup.reconcileBilling((error) => {
      throw error;
    });
    try {
      expect(await Promise.race([scanned.promise, running])).toBeUndefined();
      await database
        .updateTable("admissions")
        .set({ endsAt: f.now })
        .where("what", "=", "computer")
        .where("accountId", "=", accountId)
        .execute();
    } finally {
      resume.resolve();
      await running;
    }
    expect((await row(id)).deletionRequestedAt).toBeNull();
  });

  it("is reported each pass and deletes nothing, until it is paid or somebody deletes it", async () => {
    await noGrace();
    const [paysLater, deletes] = [await buy(), await buy()];
    for (const { order } of [paysLater, deletes])
      subscriptions.set(order.subscription, { ...order.details, status: "past_due" });
    await pass();
    const lapsedAt = f.now;
    later(billingLapseKeptMilliseconds - minute);
    expect(await pass()).toEqual([]);
    for (const minutes of [0, 1]) {
      later(minute);
      const due = await pass();
      for (const { id } of [paysLater, deletes]) {
        // Suspended with the lapse and the date it had.
        expect(await row(id)).toMatchObject({
          state: "suspended",
          billingLapsedAt: lapsedAt,
          deletionRequestedAt: null,
        });
        expect(await cloud.show(id)).not.toHaveProperty("lapseDeletesAt");
        expect(due).toContainEqual({
          event: "account.cloud_computer.deletion_due",
          computerId: id,
          minutes,
        });
      }
      expect(due).toHaveLength(2);
    }
    expect(stripe.cancel).toHaveBeenCalledTimes(2);
    expect((await buy(paysLater.account)).id).toBe(paysLater.id);
    await cloud.mutate(deletes.id, "delete", deletes.account.id);
    expect(await pass()).toEqual([]);
    expect(await row(paysLater.id)).toMatchObject({ state: "active", billingLapsedAt: null });
    expect(await row(deletes.id)).toMatchObject({ state: "deleted" });
  });
});
