import { sql } from "kysely";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import type { StripeSubscription } from "./stripe.js";

integration("the billing pass", () => {
  const f = cloudComputerFixture({ snapshotCapacity: 20 });
  const { cloud, database, other, stripe, subscriptions, buy } = f;
  type Bought = Awaited<ReturnType<typeof buy>>;
  const later = (ms: number) => (f.now = new Date(+f.now + ms));
  const failed = (error: unknown) => {
    throw error;
  };
  /** What Stripe says from now on. It sends no event. */
  const says = (order: Bought["order"], status: StripeSubscription["status"]) =>
    subscriptions.set(order.subscription, {
      ...order.details,
      status,
      latest_invoice:
        status === "past_due"
          ? { ...open, id: `in_${order.subscription}` }
          : status === "active"
            ? { ...open, id: `in_${order.subscription}`, status: "paid", attempt_count: 2 }
            : order.details.latest_invoice,
    });
  const set = (id: Bought["id"], values: { readonly deletionRequestedAt: Date }) =>
    database.updateTable("cloudComputers").set(values).where("id", "=", id).execute();
  const row = (id: Bought["id"]) =>
    database
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const answer = async (id: string) => subscriptions.get(id)!;
  beforeEach(() => {
    stripe.subscription.mockReset().mockImplementation(answer);
    stripe.deleteIdleCustomer.mockReset().mockResolvedValue(true);
  });
  /** Stripe answers for this one only once it is let to, with what it knew when asked. */
  function hold(order: Bought["order"]) {
    const gate = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    stripe.subscription.mockImplementation(async (id) => {
      const known = await answer(id);
      if (id === order.subscription) {
        asked.resolve();
        await gate.promise;
      }
      return known;
    });
    return { asked: asked.promise, release: () => gate.resolve() };
  }
  /** Until as many statements of this database wait for a lock. */
  const waiting = (count: number) =>
    vi.waitFor(
      async () => {
        const { rows } = await sql<{ waiting: string }>`select count(*) as waiting
          from pg_stat_activity where datname=current_database() and wait_event_type='Lock'`.execute(
          other,
        );
        expect(Number(rows[0]!.waiting)).toBe(count);
      },
      { interval: 5, timeout: 5_000 },
    );
  /** Holds the pass's lock, as another replica in the middle of its own does. */
  const elsewhere = (work: () => Promise<void>) =>
    other.connection().execute(async (connection) => {
      const key = sql`hashtextextended('cloud-computer-billing-reconcile',0)`;
      await sql`select pg_advisory_lock(${key})`.execute(connection);
      try {
        await work();
      } finally {
        await sql`select pg_advisory_unlock(${key})`.execute(connection);
      }
    });
  it("reads every live subscription each pass, so the next one mends a change without an event", async () => {
    const [changed, same] = [await buy(), await buy()];
    await cloud.reconcileBilling(failed);
    says(changed.order, "past_due");
    stripe.subscription.mockClear();
    later(60_000);
    await cloud.reconcileBilling(failed);
    expect(stripe.subscription.mock.calls.map(([id]) => id).toSorted()).toEqual(
      [changed.order.subscription, same.order.subscription].toSorted(),
    );
    const deadline = new Date(+f.now + 7 * 86_400_000);
    expect(await row(changed.id)).toMatchObject({ billingGraceUntil: deadline, state: "active" });
    await database
      .updateTable("billingSettings")
      .set({ graceDays: 2 })
      .where("product", "=", "computer")
      .execute();
    f.now = new Date(+deadline - 1);
    expect(
      (await f.webhook("invoice.payment_failed", { subscription: changed.order.subscription }))
        .statusCode,
    ).toBe(200);
    expect(await row(changed.id)).toMatchObject({ billingGraceUntil: deadline, state: "active" });
    later(1);
    await cloud.reconcileBilling(failed);
    expect(await row(changed.id)).toMatchObject({ billingStatus: "canceled", state: "suspended" });
    expect(stripe.cancel).toHaveBeenCalledWith(changed.order.subscription);
    expect(subscriptions.get(changed.order.subscription)?.latest_invoice).toMatchObject({
      id: `in_${changed.order.subscription}`,
      status: "void",
    });
    const again = await buy(changed.account);
    expect(again.id).toBe(changed.id);
    expect(await row(changed.id)).toMatchObject({ billingGraceUntil: null, state: "active" });
    says(again.order, "past_due");
    await cloud.reconcileBilling(failed);
    expect((await row(changed.id)).billingGraceUntil).toEqual(new Date(+f.now + 2 * 86_400_000));
  });

  it.each(["suspend", "operator-suspend"] as const)(
    "keeps %s through a missed renewal and payment",
    async (action) => {
      const { account, id, order } = await buy();
      says(order, "past_due");
      await cloud.reconcileBilling(failed);
      await cloud.mutate(id, action, action === "suspend" ? account.id : undefined);
      later(6 * 86_400_000);
      await cloud.reconcileBilling(failed);
      says(order, "active");
      await cloud.reconcileBilling(failed);
      expect((await row(id)).state).toBe("suspended");
      if (action === "operator-suspend") {
        expect((await row(id)).billingGraceUntil).not.toBeNull();
        await cloud.mutate(id, "operator-unsuspend");
        await cloud.reconcileBilling(failed);
      }
      expect(stripe.cancel).not.toHaveBeenCalled();
      expect(subscriptions.get(order.subscription)?.latest_invoice).toMatchObject({
        id: `in_${order.subscription}`,
        status: "paid",
      });
      expect(await row(id)).toMatchObject({
        state: action === "suspend" ? "suspended" : "active",
        billingGraceUntil: null,
        billingStatus: "active",
      });
    },
  );

  /** Opensteer moves to another computer: what the move writes about the one it leaves. */
  const leave = (id: Bought["id"]) =>
    database
      .updateTable("cloudComputers")
      .set({
        leftAt: f.now,
        billingStatus: "canceled",
        billingLapsedAt: f.now,
        renewsAt: null,
        state: "suspended",
      })
      .where("id", "=", id)
      .execute();

  const open = {
    id: "in_due",
    status: "open",
    billing_reason: "subscription_cycle",
    attempt_count: 1,
  } as const;
  const failRenewal = async () => {
    const purchase = await buy();
    const { order } = purchase;
    subscriptions.set(order.subscription, {
      ...order.details,
      status: "past_due",
      latest_invoice: open,
    });
    await cloud.reconcileBilling(failed);
    return { ...purchase, deadline: (await row(purchase.id)).billingGraceUntil! };
  };

  it.each(["unpaid", "canceled", "first_payment_failure", "final_payment_failure"] as const)(
    "holds the deadline through %s, ends collection, then restarts on the same computer",
    async (outcome) => {
      const { id, account, order, deadline } = await failRenewal();
      const next: StripeSubscription = {
        ...order.details,
        latest_invoice: open,
        ...(outcome === "unpaid" || outcome === "canceled"
          ? { status: outcome, cancellation_details: { reason: "payment_failed" } }
          : { status: "paused", status_details: { paused: { subscription: { type: outcome } } } }),
      };
      subscriptions.set(order.subscription, next);
      f.now = new Date(+deadline - 1);
      await cloud.reconcileBilling(failed);
      expect(await row(id)).toMatchObject({ billingGraceUntil: deadline, state: "active" });
      expect(stripe.cancel).not.toHaveBeenCalled();
      later(1);
      await cloud.reconcileBilling(failed);
      expect(await row(id)).toMatchObject({
        state: "suspended",
        billingStatus: "canceled",
        deletionRequestedAt: null,
      });
      expect(stripe.voidInvoice).toHaveBeenCalledWith(open.id);
      expect(stripe.voidOpenInvoices).toHaveBeenCalledWith(order.subscription, open.id);
      expect(subscriptions.get(order.subscription)?.status).toBe("canceled");
      await cloud.reconcileBilling(failed);
      expect(await cloud.show(id)).toMatchObject({ canResubscribe: true, renewalFailed: true });
      expect((await buy(account)).id).toBe(id);
      expect(await row(id)).toMatchObject({
        state: "active",
        billingGraceUntil: null,
        billingLapsedAt: null,
      });
      expect(await cloud.show(id)).not.toHaveProperty("renewalFailed");
    },
  );

  it.each(["operatorSuspension", "accountStopped"] as const)(
    "leaves a failed renewal alone during %s",
    async (stop) => {
      const { id, account, deadline } = await failRenewal();
      await database
        .updateTable("cloudComputers")
        .set({
          state: "suspended",
          ...(stop === "accountStopped"
            ? { accountStopped: true }
            : { operatorSuspension: "paused" }),
        })
        .where("id", "=", id)
        .execute();
      f.now = deadline;
      await expect(cloud.cancelRenewal(account.id, id, deadline)).rejects.toMatchObject({
        code: "conflict",
      });
      await cloud.reconcileBilling(failed);
      expect(stripe.cancel).not.toHaveBeenCalled();
      expect(stripe.voidInvoice).not.toHaveBeenCalled();
      expect(await row(id)).toMatchObject({ state: "suspended", billingGraceUntil: deadline });
    },
  );

  it("lets the owner buy a fresh period during grace once Stripe has canceled", async () => {
    const { id, order, account, deadline } = await failRenewal();
    expect(await cloud.show(id)).not.toHaveProperty("canResubscribe");
    subscriptions.set(order.subscription, {
      ...order.details,
      status: "canceled",
      cancellation_details: { reason: "payment_failed" },
      latest_invoice: open,
    });
    await cloud.reconcileBilling(failed);
    expect(await cloud.show(id)).toMatchObject({
      canResubscribe: true,
      billingGraceUntil: deadline.toISOString(),
    });
    const next = await buy(account);
    expect(next.id).toBe(id);
    expect(stripe.voidOpenInvoices).toHaveBeenCalledWith(order.subscription, open.id);
    expect(await row(id)).toMatchObject({
      state: "active",
      stripeSubscriptionId: next.order.subscription,
      billingGraceUntil: null,
      billingEndedEarly: false,
    });
    await expect(cloud.cancelRenewal(account.id, id, deadline)).rejects.toMatchObject({
      code: "conflict",
    });
  });

  it("rejects grace long enough to approach the next monthly renewal", async () => {
    await expect(
      database
        .updateTable("billingSettings")
        .set({ graceDays: 21 })
        .where("product", "=", "computer")
        .execute(),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("starts a full grace period on finding an older overdue row", async () => {
    const { id, order } = await buy();
    says(order, "past_due");
    await database
      .updateTable("cloudComputers")
      .set({ billingStatus: "past_due", billingLapsedAt: f.now, state: "suspended" })
      .where("id", "=", id)
      .execute();
    later(10 * 86_400_000);
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({
      state: "active",
      billingGraceUntil: new Date(+f.now + 7 * 86_400_000),
      billingLapsedAt: null,
    });
  });

  it("keeps access through silence at the deadline and a lost cancellation response", async () => {
    const { id, order, deadline } = await failRenewal();
    f.now = deadline;
    stripe.subscription.mockRejectedValueOnce(new Error("No answer"));
    await expect(cloud.reconcileBilling(failed)).rejects.toThrow("No answer");
    expect(await row(id)).toMatchObject({ state: "active", billingGraceUntil: deadline });
    stripe.cancel.mockImplementationOnce(async () => {
      subscriptions.set(order.subscription, {
        ...order.details,
        status: "canceled",
        latest_invoice: { ...open, status: "void" },
      });
      throw new Error("Lost answer");
    });
    await expect(cloud.reconcileBilling(failed)).rejects.toThrow("Lost answer");
    expect(await row(id)).toMatchObject({ state: "active", billingGraceUntil: deadline });
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({ state: "suspended", billingStatus: "canceled" });
    expect(stripe.cancel).toHaveBeenCalledTimes(1);
  });

  it.each(["void", "uncollectible"] as const)(
    "accepts a manual %s when Stripe restores service",
    async (status) => {
      const { id, order, deadline } = await failRenewal();
      subscriptions.set(order.subscription, {
        ...order.details,
        latest_invoice: { ...open, status },
      });
      f.now = deadline;
      await cloud.reconcileBilling(failed);
      expect(await row(id)).toMatchObject({
        state: "active",
        billingGraceUntil: null,
        billingEnding: false,
      });
      expect(stripe.cancel).not.toHaveBeenCalled();
      expect(stripe.voidInvoice).not.toHaveBeenCalled();
    },
  );

  it("commits the deadline decision before a void restores active status", async () => {
    const { id, order, deadline } = await failRenewal();
    f.now = deadline;
    stripe.voidInvoice.mockImplementationOnce(async () => {
      subscriptions.set(order.subscription, {
        ...order.details,
        latest_invoice: { ...open, status: "void" },
      });
      throw new Error("Lost void");
    });
    stripe.cancel.mockRejectedValueOnce(new Error("No answer"));
    await expect(cloud.reconcileBilling(failed)).rejects.toThrow("No answer");
    // The transaction that attempted the void rolled back. The decision
    // must already be visible, even though Stripe now reports active.
    expect((await row(id)).billingEnding).toBe(true);
    expect(subscriptions.get(order.subscription)?.status).toBe("active");
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({ state: "suspended", billingEnding: false });
    expect(subscriptions.get(order.subscription)?.status).toBe("canceled");
    expect(stripe.cancel).toHaveBeenCalledTimes(2);
  });

  it("stops collection even when Stripe repeatedly refuses the void", async () => {
    const { id, order, deadline } = await failRenewal();
    f.now = deadline;
    stripe.voidInvoice
      .mockRejectedValueOnce(new Error("Refused"))
      .mockRejectedValueOnce(new Error("Refused"));
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(cloud.reconcileBilling(failed)).rejects.toThrow("Refused");
      expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
      expect(f.billingAttention).toHaveBeenCalledWith(expect.stringContaining(id));
      expect((await row(id)).billingEnding).toBe(true);
    }
    await cloud.reconcileBilling(failed);
    expect((await stripe.invoice(open.id)).status).toBe("void");
    expect(await row(id)).toMatchObject({ state: "suspended", billingEnding: false });
  });

  it("finishes deletion before retrying a refused void", async () => {
    const { id, order, account } = await failRenewal();
    stripe.voidOpenInvoices.mockRejectedValueOnce(new Error("Refused"));
    await cloud.mutate(id, "delete", account.id);
    expect((await row(id)).state).toBe("deleted");
    await expect(cloud.reconcileBilling(failed)).rejects.toThrow("Refused");
    expect(f.billingAttention).toHaveBeenCalledWith(expect.stringContaining(id));
    expect((await row(id)).billingSettledAt).toBeNull();
    await cloud.reconcileBilling(failed);
    expect(stripe.voidOpenInvoices).toHaveBeenCalledWith(order.subscription, undefined);
    expect(await row(id)).toMatchObject({
      billingSettledAt: expect.any(Date),
      billingGraceUntil: null,
    });
    expect((await stripe.invoice(open.id)).status).toBe("void");
  });

  it("finishes a confirmed cancellation after voiding makes Stripe report active", async () => {
    const { id, order, account, deadline } = await failRenewal();
    stripe.voidInvoice.mockImplementationOnce(async () => {
      subscriptions.set(order.subscription, {
        ...order.details,
        latest_invoice: { ...open, status: "void" },
      });
      throw new Error("Lost void");
    });
    expect(await cloud.cancelRenewal(account.id, id, deadline)).toBe("pending");
    expect(await row(id)).toMatchObject({ state: "active", billingCancelRequested: true });
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({
      state: "suspended",
      billingStatus: "canceled",
      billingCancelRequested: false,
    });
    expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
  });

  it("uses the original invoice when an unpaid subscription has a newer draft", async () => {
    const { id, order, deadline } = await failRenewal();
    subscriptions.set(order.subscription, {
      ...order.details,
      status: "unpaid",
      latest_invoice: { id: "in_later", status: "draft", attempt_count: 0 },
    });
    stripe.invoice.mockResolvedValueOnce(open);
    f.now = deadline;
    await cloud.reconcileBilling(failed);
    expect(stripe.voidInvoice).toHaveBeenCalledExactlyOnceWith(open.id);
    expect(await row(id)).toMatchObject({ state: "suspended", billingStatus: "canceled" });
  });

  it("voids the first invoice when a later payment restores service", async () => {
    const { order, id } = await failRenewal();
    subscriptions.set(order.subscription, {
      ...order.details,
      latest_invoice: { ...open, id: "in_next", status: "paid" },
    });
    await cloud.reconcileBilling(failed);
    expect((await stripe.invoice(open.id)).status).toBe("void");
    expect((await stripe.invoice("in_next")).status).toBe("paid");
    expect(await row(id)).toMatchObject({ state: "active", billingGraceUntil: null });
    expect(stripe.cancel).not.toHaveBeenCalled();
  });

  it.each(["original", "newer", "sweep"] as const)(
    "keeps a payment on the %s invoice while closing multiple invoices",
    async (winner) => {
      const { order, id, deadline } = await failRenewal();
      const end = Math.floor(+deadline / 1000) + 86_400;
      const paid = {
        ...open,
        id: winner === "original" ? open.id : winner === "newer" ? "in_next" : "in_middle",
        status: "paid" as const,
        lines: { data: [{ parent: { type: "subscription_item_details" }, period: { end } }] },
      };
      const next = { ...open, id: "in_next" };
      const current = { ...order.details, status: "past_due" as const, latest_invoice: next };
      subscriptions.set(order.subscription, current);
      if (winner === "sweep") {
        subscriptions.invoices.set(paid.id, {
          subscription: order.subscription,
          invoice: { ...paid, status: "open" },
        });
      }
      const settle = stripe.voidInvoice.getMockImplementation()!;
      stripe.voidInvoice.mockImplementation(async (key) => {
        if (key !== paid.id) return settle(key);
        subscriptions.invoices.set(key, { subscription: order.subscription, invoice: paid });
        if (key === next.id)
          subscriptions.set(order.subscription, { ...current, latest_invoice: paid });
        return paid;
      });
      f.now = deadline;
      try {
        await cloud.reconcileBilling(failed);
      } finally {
        stripe.voidInvoice.mockImplementation(settle);
      }
      expect(await row(id)).toMatchObject({
        state: "active",
        billingGraceUntil: null,
        billingPaidUntil: new Date(end * 1000),
      });
      expect((await stripe.invoice(paid.id)).status).toBe("paid");
      expect((await stripe.invoice(winner === "original" ? next.id : open.id)).status).toBe("void");
      expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
    },
  );

  it("finds an intervening payment on retry after losing a void response", async () => {
    const { id, order, deadline } = await failRenewal();
    const end = Math.floor(+deadline / 1000) + 86400;
    const middle = { ...open, id: "in_middle" };
    subscriptions.set(order.subscription, {
      ...order.details,
      status: "past_due",
      latest_invoice: middle,
    });
    subscriptions.set(order.subscription, {
      ...order.details,
      status: "past_due",
      latest_invoice: { ...open, id: "in_later" },
    });
    f.now = deadline;
    stripe.voidOpenInvoices.mockImplementationOnce(async () => {
      subscriptions.invoices.set(middle.id, {
        subscription: order.subscription,
        invoice: {
          ...middle,
          status: "paid",
          lines: { data: [{ parent: { type: "subscription_item_details" }, period: { end } }] },
        },
      });
      throw new Error("Lost response");
    });
    await expect(cloud.reconcileBilling(failed)).rejects.toThrow("Lost response");
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({
      state: "active",
      billingPaidUntil: new Date(end * 1000),
    });
  });

  it("returns a new purchase when an old invoice was paid at the same time", async () => {
    const { order, id, account } = await failRenewal();
    subscriptions.set(order.subscription, {
      ...order.details,
      status: "canceled",
      cancellation_details: { reason: "payment_failed" },
      latest_invoice: open,
    });
    await cloud.reconcileBilling(failed);
    const end = Math.floor(+f.now / 1000) + 30 * 86400;
    stripe.voidInvoice.mockImplementationOnce(async () => {
      subscriptions.set(order.subscription, {
        ...subscriptions.get(order.subscription)!,
        latest_invoice: {
          ...open,
          status: "paid",
          lines: { data: [{ parent: { type: "subscription_item_details" }, period: { end } }] },
        },
      });
      return subscriptions.get(order.subscription)!.latest_invoice!;
    });
    const next = await buy(account);
    expect(stripe.cancel).toHaveBeenCalledWith(next.order.subscription);
    expect(stripe.refundCheckout).toHaveBeenCalledOnce();
    expect(await row(id)).toMatchObject({
      state: "active",
      billingPaidUntil: new Date(end * 1000),
      stripeSubscriptionId: order.subscription,
      billingGraceUntil: null,
    });
  });

  it("keeps a renewal paid as the deadline passes", async () => {
    const { id, order, deadline } = await failRenewal();
    f.now = deadline;
    stripe.voidInvoice.mockImplementationOnce(async () => {
      subscriptions.set(order.subscription, {
        ...order.details,
        latest_invoice: { ...open, status: "paid" },
      });
      return subscriptions.get(order.subscription)!.latest_invoice!;
    });
    await cloud.reconcileBilling(failed);
    expect(stripe.cancel).not.toHaveBeenCalled();
    expect(stripe.cancelAtPeriodEnd).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ state: "active", billingGraceUntil: null });
  });

  it("measures the form allowance from recovery, not the grace deadline", async () => {
    const { account, id, order, deadline } = await failRenewal();
    subscriptions.set(order.subscription, {
      ...order.details,
      latest_invoice: { ...open, status: "paid" },
    });
    await cloud.reconcileBilling(failed);
    expect((await row(id)).billingRecoveredAt).toEqual(f.now);
    later(5 * 60_000);
    await cloud.reconcileBilling(failed);
    await expect(cloud.cancelRenewal(account.id, id, deadline)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(stripe.cancelAtPeriodEnd).not.toHaveBeenCalled();
  });

  it("lets Stripe resume a paid subscription before the deadline", async () => {
    const { id, order, deadline } = await failRenewal();
    const paid = { ...open, status: "paid" as const };
    subscriptions.set(order.subscription, {
      ...order.details,
      status: "past_due",
      latest_invoice: paid,
    });
    await cloud.reconcileBilling(failed);
    expect((await row(id)).billingGraceUntil).toEqual(deadline);
    subscriptions.set(order.subscription, { ...order.details, latest_invoice: paid });
    f.now = deadline;
    await cloud.reconcileBilling(failed);
    expect(stripe.cancel).not.toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ billingGraceUntil: null, state: "active" });
  });

  it("honors the paid invoice period even when Stripe leaves the subscription paused", async () => {
    const { id, order, deadline } = await failRenewal();
    const end = Math.floor(+f.now / 1000) + 30 * 86400;
    subscriptions.set(order.subscription, {
      ...order.details,
      status: "paused",
      status_details: { paused: { subscription: { type: "final_payment_failure" } } },
      latest_invoice: {
        ...open,
        status: "paid",
        lines: { data: [{ parent: { type: "subscription_item_details" }, period: { end } }] },
      },
    });
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({ state: "active", billingGraceUntil: deadline });
    expect(stripe.cancel).not.toHaveBeenCalled();
    f.now = deadline;
    await cloud.reconcileBilling(failed);
    expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
    expect(await row(id)).toMatchObject({
      state: "active",
      billingGraceUntil: null,
      billingPaidUntil: new Date(end * 1000),
    });
    f.now = new Date(end * 1000);
    await cloud.reconcileBilling(failed);
    expect(await cloud.show(id)).toMatchObject({ status: "suspended", canResubscribe: true });
  });

  it.each(["price", "collection", "manual pause"] as const)(
    "does not override %s during grace",
    async (change) => {
      const { id, order } = await failRenewal();
      const current = subscriptions.get(order.subscription)!;
      subscriptions.set(
        order.subscription,
        change === "price"
          ? {
              ...current,
              items: {
                has_more: false,
                data: [{ quantity: 1, price: { id: "price_other", currency: "usd" } }],
              },
            }
          : change === "collection"
            ? { ...current, pause_collection: { behavior: "void" } }
            : { ...current, status: "paused" },
      );
      await cloud.reconcileBilling(failed);
      expect(await row(id)).toMatchObject({ state: "suspended", billingStatus: "inactive" });
      expect(await cloud.show(id)).not.toHaveProperty("billingGraceUntil");
      expect(stripe.cancel).not.toHaveBeenCalled();
    },
  );

  it.each(["delete", "move"] as const)("ends billing on %s during grace", async (change) => {
    const { id, order, account } = await failRenewal();
    if (change === "delete") await cloud.mutate(id, "delete", account.id);
    else await leave(id);
    await cloud.reconcileBilling(failed);
    expect(stripe.cancel).toHaveBeenCalledWith(order.subscription);
    expect(stripe.voidOpenInvoices).toHaveBeenCalledWith(order.subscription, undefined);
    expect(await row(id)).toMatchObject({
      state: change === "delete" ? "deleted" : "suspended",
      billingGraceUntil: null,
    });
  });

  it("keeps the old subscription attached until its invoices have been closed", async () => {
    const { id, account, order } = await buy();
    says(order, "canceled");
    await cloud.reconcileBilling(failed);
    stripe.voidOpenInvoices.mockRejectedValueOnce(new Error("No answer"));
    const next = await buy(account);
    expect(stripe.voidOpenInvoices).toHaveBeenCalledExactlyOnceWith(order.subscription, null);
    expect(await row(id)).toMatchObject({
      state: "suspended",
      stripeSubscriptionId: order.subscription,
    });
    await cloud.reconcileBilling(failed);
    expect(stripe.voidOpenInvoices).toHaveBeenCalledTimes(2);
    expect(await row(id)).toMatchObject({
      state: "active",
      stripeSubscriptionId: next.order.subscription,
    });
  });

  it("resumes an owner-suspended computer only when the owner buys again", async () => {
    const { id, account, deadline } = await failRenewal();
    await cloud.mutate(id, "suspend", account.id);
    f.now = deadline;
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({ ownerSuspended: true, state: "suspended" });
    expect((await buy(account)).id).toBe(id);
    expect(await row(id)).toMatchObject({ ownerSuspended: false, state: "active" });
  });

  it("goes on past each one Stripe fails for", async () => {
    const pair = async () => [await buy(), await buy()] as const;
    const [gone, moved, paid] = [await pair(), await pair(), await pair()];
    for (const { id } of gone) await set(id, { deletionRequestedAt: f.now });
    for (const { id } of moved) await leave(id);
    says(paid[1].order, "past_due");
    const broken = new Set([gone, moved, paid].map(([first]) => first.order.subscription));
    stripe.subscription.mockImplementation(async (id) => {
      if (broken.has(id)) throw new Error("Stripe is down");
      return answer(id);
    });
    const errors = vi.fn();
    await cloud.reconcileBilling(errors);
    expect(errors).toHaveBeenCalledTimes(3);
    expect(await row(gone[1].id)).toMatchObject({ billingSettledAt: expect.any(Date) });
    expect(subscriptions.get(moved[1].order.subscription)?.status).toBe("canceled");
    expect(await row(paid[1].id)).toMatchObject({
      state: "active",
      billingGraceUntil: expect.any(Date),
    });
  });

  it("never lets an answer from before a deletion undo it", async () => {
    const { id, account, order } = await buy();
    const held = hold(order);
    const pass = cloud.reconcileBilling(failed);
    await held.asked;
    const deleting = cloud.mutate(id, "delete", account.id);
    await waiting(1);
    held.release();
    await Promise.all([pass, deleting]);
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({ state: "deleted", billingStatus: "canceled" });
    expect(subscriptions.get(order.subscription)?.status).toBe("canceled");
  });

  it("changes nothing for the operator while another replica runs the pass", async () => {
    const { id, order } = await buy();
    await cloud.reconcileBilling(failed);
    says(order, "canceled");
    const before = await row(id);
    stripe.subscription.mockClear();
    await elsewhere(async () => {
      expect(await runCloudComputerOperator(cloud, ["billing-reconcile"])).toEqual({
        ran: false,
        errors: [],
      });
    });
    expect(stripe.subscription).not.toHaveBeenCalled();
    expect(await row(id)).toEqual(before);
    expect(await runCloudComputerOperator(cloud, ["billing-reconcile"])).toMatchObject({
      ran: true,
    });
    expect(await row(id)).toMatchObject({ billingStatus: "canceled" });
  });
});
