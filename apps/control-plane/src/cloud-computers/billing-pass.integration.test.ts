import { expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import {
  billingCheckMs,
  billingLapseKeptMilliseconds,
  billingPassMs,
  CloudComputerStore,
} from "./store.js";

integration("the billing passes", () => {
  const f = cloudComputerFixture({ snapshotCapacity: 10 });
  const { cloud, database, stripe, subscriptions, buy } = f;
  type Order = Awaited<ReturnType<typeof buy>>["order"];
  const later = (ms: number) => (f.now = new Date(+f.now + ms));
  const failed = (error: unknown) => {
    throw error;
  };
  const status = (order: Order, value: "active" | "past_due" | "canceled") =>
    subscriptions.set(order.subscription, { ...order.details, status: value });
  const row = (id: Awaited<ReturnType<typeof buy>>["id"]) =>
    database
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const reads = (order: Order) =>
    stripe.subscription.mock.calls.filter(([id]) => id === order.subscription).length;
  /** Stripe answers for this one only once it is let to, with what it knew when asked. */
  function hold(order: Order) {
    const gate = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    stripe.subscription.mockImplementation(async (id) => {
      const answer = subscriptions.get(id)!;
      if (id === order.subscription) {
        asked.resolve();
        await gate.promise;
      }
      return answer;
    });
    return { asked: asked.promise, release: () => gate.resolve() };
  }

  it("finds a change whose event never arrived within the bound, and reads nothing sooner", async () => {
    const { id, order } = await buy();
    await f.billingMinute(failed);
    stripe.subscription.mockClear();
    status(order, "past_due");
    for (let passed = billingPassMs; passed < billingCheckMs; passed += billingPassMs) {
      later(billingPassMs);
      await f.billingMinute(failed);
    }
    expect(stripe.subscription).not.toHaveBeenCalled();
    later(billingPassMs);
    await f.billingMinute(failed);
    expect(await row(id)).toMatchObject({ billingStatus: "past_due", state: "suspended" });
    // Not paid for: a person may be waiting, so every pass asks again.
    stripe.subscription.mockClear();
    status(order, "active");
    later(billingPassMs);
    await f.billingMinute(failed);
    expect(await row(id)).toMatchObject({ billingStatus: "active", billingLapsedAt: null });
  });

  it("counts an event as the check, and leaves what the read did not change alone", async () => {
    const { id, order } = await buy();
    await f.billingMinute(failed);
    later(billingCheckMs - billingPassMs);
    await f.webhook("customer.subscription.updated", { id: order.subscription });
    stripe.subscription.mockClear();
    later(billingPassMs);
    await cloud.verifySubscriptions(failed);
    expect(stripe.subscription).not.toHaveBeenCalled();
    const before = await row(id);
    later(billingCheckMs);
    await cloud.verifySubscriptions(failed);
    expect(reads(order)).toBe(1);
    expect(await row(id)).toEqual({ ...before, billingCheckAt: new Date(+f.now + billingCheckMs) });
  });

  it("reports, deletes and follows an unpaid one while the reads wait for Stripe", async () => {
    const [slow, gone, lapsed] = [await buy(), await buy(), await buy()];
    await f.billingMinute(failed);
    status(lapsed.order, "past_due");
    await f.webhook("customer.subscription.updated", { id: lapsed.order.subscription });
    later(billingCheckMs);
    const held = hold(slow.order);
    const verifying = cloud.verifySubscriptions(failed);
    await held.asked;
    await database
      .updateTable("cloudComputers")
      .set({ deletionRequestedAt: f.now })
      .where("id", "=", gone.id)
      .execute();
    status(lapsed.order, "active");
    const onFinding = vi.fn();
    expect(await cloud.reconcileBilling(failed, { onFinding, notReadyAfterMs: 0 })).toBe(true);
    expect(onFinding).toHaveBeenCalledWith(
      expect.objectContaining({ event: "account.cloud_computer.not_ready", computerId: slow.id }),
    );
    expect(await row(gone.id)).toMatchObject({
      state: "deleted",
      billingSettledAt: expect.any(Date),
    });
    expect(await row(lapsed.id)).toMatchObject({ billingStatus: "active" });
    held.release();
    await verifying;
  });

  it("reports its findings before it asks Stripe anything", async () => {
    const { id } = await buy();
    const order: string[] = [];
    stripe.validateOffer.mockImplementationOnce(async () => void order.push("stripe"));
    await cloud.reconcileBilling(failed, {
      notReadyAfterMs: 0,
      onFinding: (finding) => {
        if ("computerId" in finding && finding.computerId === id) order.push("finding");
      },
    });
    expect(order).toEqual(["finding", "stripe"]);
  });

  it("shares the due reads between two replicas, each read once", async () => {
    const bought = [];
    // Each due a second after the one before, so the first is the one both start with.
    for (let n = 0; n < 5; n++) {
      bought.push(await buy());
      await f.billingMinute(failed);
      later(1000);
    }
    later(billingCheckMs);
    stripe.subscription.mockClear();
    const held = hold(bought[0]!.order);
    const first = cloud.verifySubscriptions(failed);
    await held.asked;
    // The other replica passes the one being read, and does the rest.
    await f.createBillingStore().verifySubscriptions(failed);
    expect(bought.map(({ order }) => reads(order))).toEqual([1, 1, 1, 1, 1]);
    held.release();
    await first;
    expect(bought.map(({ order }) => reads(order))).toEqual([1, 1, 1, 1, 1]);
    for (const { id } of bought)
      expect((await row(id)).billingCheckAt).toEqual(new Date(+f.now + billingCheckMs));
  });

  it("leaves a failed read due for the next pass of any replica, and holds up no other", async () => {
    const [bad, good] = [await buy(), await buy()];
    await f.billingMinute(failed);
    later(billingCheckMs);
    status(good.order, "past_due");
    stripe.subscription.mockImplementation(async (id) => {
      if (id === bad.order.subscription) throw new Error("Stripe is down");
      return subscriptions.get(id)!;
    });
    const errors = vi.fn();
    await cloud.verifySubscriptions(errors);
    expect(errors).toHaveBeenCalledOnce();
    expect(await row(good.id)).toMatchObject({ billingStatus: "past_due" });
    stripe.subscription.mockImplementation(async (id) => subscriptions.get(id)!);
    status(bad.order, "past_due");
    later(billingPassMs);
    await f.createBillingStore().verifySubscriptions(failed);
    expect(await row(bad.id)).toMatchObject({ billingStatus: "past_due" });
  });

  it("never lets an answer from before a deletion undo it", async () => {
    const { id, account, order } = await buy();
    await f.billingMinute(failed);
    later(billingCheckMs);
    const held = hold(order);
    const verifying = cloud.verifySubscriptions(failed);
    await held.asked;
    const deleting = cloud.mutate(id, "delete", account.id);
    held.release();
    await Promise.all([verifying, deleting]);
    await f.billingMinute(failed);
    expect(await row(id)).toMatchObject({ state: "deleted", billingStatus: "canceled" });
    expect(subscriptions.get(order.subscription)?.status).toBe("canceled");
  });

  it("asks Stripe before a lapse ends in deletion, and deletes nothing while it cannot", async () => {
    const { id, order } = await buy();
    status(order, "past_due");
    await f.billingMinute(failed);
    // Paid again, and the event never came.
    status(order, "active");
    later(billingLapseKeptMilliseconds);
    stripe.subscription.mockRejectedValue(new Error("Stripe is down"));
    const errors = vi.fn();
    await cloud.reconcileBilling(errors);
    expect(errors).toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ deletionRequestedAt: null });
    stripe.subscription.mockImplementation(async (name) => subscriptions.get(name)!);
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({
      deletionRequestedAt: null,
      billingStatus: "active",
      state: "active",
    });
  });

  it("reads every live subscription when the operator asks, due or not", async () => {
    const [paid, ended] = [await buy(), await buy()];
    status(ended.order, "canceled");
    await f.billingMinute(failed);
    stripe.subscription.mockClear();
    await f.billingMinute(failed);
    expect(stripe.subscription).not.toHaveBeenCalled();
    status(paid.order, "past_due");
    expect(await runCloudComputerOperator(cloud, ["billing-reconcile"])).toEqual({
      ran: true,
      errors: [],
    });
    expect([reads(paid.order), reads(ended.order)]).toEqual([1, 1]);
    expect(await row(paid.id)).toMatchObject({ billingStatus: "past_due" });
  });

  it("finds what is due after a restart", async () => {
    const { id, order } = await buy();
    await f.billingMinute(failed);
    status(order, "past_due");
    later(billingCheckMs);
    await new CloudComputerStore(database, f.cloudOptions).verifySubscriptions(failed);
    expect(await row(id)).toMatchObject({ billingStatus: "past_due" });
  });
});
