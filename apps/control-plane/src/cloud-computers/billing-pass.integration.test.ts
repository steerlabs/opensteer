import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import { billingLapseKeptMilliseconds } from "./store.js";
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
    subscriptions.set(order.subscription, { ...order.details, status });
  const set = (id: Bought["id"], values: Parameters<typeof change>[1]) => change(id, values);
  const change = (
    id: Bought["id"],
    values: Partial<Record<"deletionRequestedAt" | "leftAt", Date>>,
  ) => database.updateTable("cloudComputers").set(values).where("id", "=", id).execute();
  const row = (id: Bought["id"]) =>
    database
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
  const answer = async (id: string) => subscriptions.get(id)!;
  beforeEach(() => {
    stripe.subscription.mockReset().mockImplementation(answer);
    stripe.deleteIdleCustomer.mockReset().mockImplementation(async () => {});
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
  /** Pays again for a cancelled Cloud Computer, with a subscription in this state. */
  async function payAgain({ account }: Bought, status: StripeSubscription["status"]) {
    const order = f.purchase(account.id);
    says(order, status);
    await cloud.checkout(account.id, order.requestId);
    return {
      order,
      complete: async () =>
        expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200),
    };
  }
  /** Cancelled, and kept for as long as a lapse is. */
  async function lapsed() {
    const bought = await buy();
    says(bought.order, "canceled");
    await cloud.reconcileBilling(failed);
    expect(await row(bought.id)).toMatchObject({ billingStatus: "canceled" });
    return bought;
  }

  it("reads every live subscription each pass, so a change without an event lasts one minute", async () => {
    const [changed, same] = [await buy(), await buy()];
    await cloud.reconcileBilling(failed);
    says(changed.order, "past_due");
    stripe.subscription.mockClear();
    later(60_000);
    await cloud.reconcileBilling(failed);
    expect(stripe.subscription.mock.calls.map(([id]) => id).toSorted()).toEqual(
      [changed.order.subscription, same.order.subscription].toSorted(),
    );
    expect(await row(changed.id)).toMatchObject({ billingStatus: "past_due", state: "suspended" });
  });

  it("does what somebody waits for before it reads the paid ones", async () => {
    const paid = await buy();
    const [gone, moved, unpaid, ended] = [await buy(), await buy(), await buy(), await lapsed()];
    says(unpaid.order, "past_due");
    await cloud.reconcileBilling(failed);
    later(billingLapseKeptMilliseconds);
    await set(gone.id, { deletionRequestedAt: f.now });
    await set(moved.id, { leftAt: f.now });
    await database
      .updateTable("cloudComputers")
      .set({ billingStatus: "canceled", billingLapsedAt: f.now, state: "suspended" })
      .where("id", "=", moved.id)
      .execute();
    // The one unpaid for longest is another's to delete.
    await database
      .updateTable("cloudComputers")
      .set({ billingLapsedAt: f.now })
      .where("id", "=", unpaid.id)
      .execute();
    const order: string[] = [];
    const names = new Map(
      Object.entries({ paid, gone, moved, unpaid, ended }).map(([name, { order }]) => [
        order.subscription,
        name,
      ]),
    );
    stripe.validateOffer.mockImplementationOnce(async () => void order.push("offer"));
    stripe.subscription.mockImplementation(async (id) => {
      order.push(names.get(id)!);
      return answer(id);
    });
    await cloud.reconcileBilling(failed, {
      notReadyAfterMs: 0,
      onFinding: (finding) => {
        if ("computerId" in finding && finding.computerId === paid.id) order.push("finding");
      },
    });
    expect([...new Set(order)].slice(0, 2)).toEqual(["finding", "offer"]);
    expect(new Set(order)).toEqual(
      new Set(["finding", "offer", "ended", "gone", "moved", "unpaid", "paid"]),
    );
    expect(order.indexOf("paid")).toBe(order.length - 1);
    expect(await row(gone.id)).toMatchObject({ billingSettledAt: expect.any(Date) });
    expect(await row(ended.id)).toMatchObject({ state: "deleted" });
    expect(subscriptions.get(moved.order.subscription)?.status).toBe("canceled");
  });

  /** Stripe takes until it is let to over each customer it is asked to delete. */
  function slowDeletions() {
    const gate = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    stripe.deleteIdleCustomer.mockImplementation(async () => {
      asked.resolve();
      await gate.promise;
    });
    return { asked: asked.promise, release: () => gate.resolve() };
  }

  it("cancels what a move left owed before a slow backlog of deletions", async () => {
    const gone = [await buy(), await buy(), await buy()];
    const [moved, meanwhile] = [await buy(), await buy()];
    for (const { id } of gone) await set(id, { deletionRequestedAt: f.now });
    await set(moved.id, { leftAt: f.now });
    const backlog = slowDeletions();
    const pass = cloud.reconcileBilling(failed);
    try {
      await backlog.asked;
      expect(subscriptions.get(moved.order.subscription)?.status).toBe("canceled");
      // One that moves while the backlog goes on does not wait for another pass.
      await set(meanwhile.id, { leftAt: f.now });
    } finally {
      backlog.release();
      await pass;
    }
    expect(subscriptions.get(meanwhile.order.subscription)?.status).toBe("canceled");
    for (const { id } of gone)
      expect(await row(id)).toMatchObject({ billingSettledAt: expect.any(Date) });
    // Asked about once a pass, wherever it comes in it.
    stripe.subscription.mockClear();
    await cloud.reconcileBilling(failed);
    expect(stripe.subscription.mock.calls.map(([id]) => id).toSorted()).toEqual(
      [moved.order.subscription, meanwhile.order.subscription].toSorted(),
    );
  });

  it("cancels for a deletion before it settles those already cancelled", async () => {
    const [first, second, last] = [await buy(), await buy(), await buy()].toSorted((a, b) =>
      a.id < b.id ? -1 : 1,
    ) as [Bought, Bought, Bought];
    for (const { id } of [first, second]) await set(id, { deletionRequestedAt: f.now });
    stripe.deleteIdleCustomer.mockRejectedValue(new Error("Stripe is down"));
    await cloud.reconcileBilling(vi.fn());
    for (const { id } of [first, second])
      expect(await row(id)).toMatchObject({ state: "deleted", billingSettledAt: null });
    await set(last.id, { deletionRequestedAt: f.now });
    const backlog = slowDeletions();
    const pass = cloud.reconcileBilling(failed);
    try {
      await backlog.asked;
      expect(subscriptions.get(last.order.subscription)?.status).toBe("canceled");
    } finally {
      backlog.release();
      await pass;
    }
  });

  it("goes on past each one Stripe fails for", async () => {
    const pair = async () => [await buy(), await buy()] as const;
    const [gone, moved, paid] = [await pair(), await pair(), await pair()];
    for (const { id } of gone) await set(id, { deletionRequestedAt: f.now });
    for (const { id } of moved) await set(id, { leftAt: f.now });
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
    expect(await row(paid[1].id)).toMatchObject({ billingStatus: "past_due" });
  });

  it("waits only so long for a row somebody else keeps, says so, and does the rest", async () => {
    const [held, free] = [await buy(), await buy()];
    says(free.order, "past_due");
    const errors = vi.fn();
    await other.transaction().execute(async (tx) => {
      await sql`select from cloud_computers where id=${held.id} for no key update`.execute(tx);
      expect(await cloud.reconcileBilling(errors)).toBe(true);
    });
    expect(errors).toHaveBeenCalledOnce();
    expect(await row(free.id)).toMatchObject({ billingStatus: "past_due" });
    // Its connection goes back as it came.
    const { rows } = await sql<{ wait: string }>`select current_setting('lock_timeout') as wait
      from generate_series(1, 4)`.execute(database);
    expect(new Set(rows.map(({ wait }) => wait))).toEqual(new Set(["0"]));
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

  it("deletes nothing at the end of a lapse while Stripe cannot say, or says it is paid", async () => {
    const { id, order } = await buy();
    says(order, "past_due");
    await cloud.reconcileBilling(failed);
    // Paid again, and the event never came.
    says(order, "active");
    later(billingLapseKeptMilliseconds);
    stripe.subscription.mockRejectedValue(new Error("Stripe is down"));
    const errors = vi.fn();
    await cloud.reconcileBilling(errors);
    expect(errors).toHaveBeenCalled();
    expect(await row(id)).toMatchObject({ deletionRequestedAt: null });
    stripe.subscription.mockImplementation(answer);
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({
      deletionRequestedAt: null,
      billingStatus: "active",
      state: "active",
    });
  });

  it("deletes nothing Stripe still charges for, though at another price", async () => {
    const { id, order } = await buy();
    subscriptions.set(order.subscription, {
      ...order.details,
      items: {
        has_more: false,
        data: [{ quantity: 1, price: { id: "price_other", currency: "usd" } }],
      },
    });
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({ billingStatus: "inactive", state: "suspended" });
    later(billingLapseKeptMilliseconds);
    await cloud.reconcileBilling(failed);
    expect(await row(id)).toMatchObject({ deletionRequestedAt: null });
  });

  it("gives a subscription that replaced a lapsed one a lapse of its own", async () => {
    const bought = await lapsed();
    later(billingLapseKeptMilliseconds - 60_000);
    // Paid for, and not active yet.
    const again = await payAgain(bought, "paused");
    await again.complete();
    later(60_000);
    await cloud.reconcileBilling(failed);
    expect(await row(bought.id)).toMatchObject({
      stripeSubscriptionId: again.order.subscription,
      deletionRequestedAt: null,
      billingLapsedAt: new Date(+f.now - 60_000),
    });
    expect(subscriptions.get(again.order.subscription)?.status).toBe("paused");
    later(billingLapseKeptMilliseconds - 60_000);
    await cloud.reconcileBilling(failed);
    expect(await row(bought.id)).toMatchObject({ state: "deleted" });
  });

  it("does not end the lapse of a subscription replaced after the pass listed it", async () => {
    const [first, second] = [await lapsed(), await lapsed()].toSorted((a, b) =>
      a.id < b.id ? -1 : 1,
    ) as [Bought, Bought];
    later(billingLapseKeptMilliseconds);
    const again = await payAgain(second, "paused");
    const held = hold(first.order);
    const pass = cloud.reconcileBilling(failed);
    // Both are listed; the first one's answer is waited for.
    await held.asked;
    await again.complete();
    held.release();
    await pass;
    expect(await row(first.id)).toMatchObject({ state: "deleted" });
    expect(await row(second.id)).toMatchObject({
      stripeSubscriptionId: again.order.subscription,
      deletionRequestedAt: null,
    });
    expect(subscriptions.get(again.order.subscription)?.status).toBe("paused");
  });

  it("deletes only the subscription Stripe confirmed, not one that took its place since", async () => {
    const bought = await lapsed();
    later(billingLapseKeptMilliseconds);
    const taken = "sub_" + randomUUID().replaceAll("-", "");
    subscriptions.set(taken, { ...bought.order.details, id: taken, status: "paused" });
    const held = hold(bought.order);
    const pass = cloud.reconcileBilling(failed);
    await held.asked;
    // Next in line for the row, with the old lapse, as an Account of before writes it.
    const replacing = database
      .updateTable("cloudComputers")
      .set({ stripeSubscriptionId: taken, billingStatus: "inactive" })
      .where("id", "=", bought.id)
      .execute();
    await waiting(1);
    held.release();
    await Promise.all([pass, replacing]);
    expect(await row(bought.id)).toMatchObject({
      stripeSubscriptionId: taken,
      deletionRequestedAt: null,
    });
  });

  it("counts a lapse an earlier Account handed on from the payment that replaced it", async () => {
    const bought = await lapsed();
    const { billingLapsedAt } = await row(bought.id);
    later(billingLapseKeptMilliseconds - 60_000);
    await (await payAgain(bought, "paused")).complete();
    await database
      .updateTable("cloudComputers")
      .set({ billingLapsedAt })
      .where("id", "=", bought.id)
      .execute();
    later(60_000);
    await cloud.reconcileBilling(failed);
    expect(await row(bought.id)).toMatchObject({ deletionRequestedAt: null });
    later(billingLapseKeptMilliseconds - 60_000);
    await cloud.reconcileBilling(failed);
    expect(await row(bought.id)).toMatchObject({ state: "deleted" });
  });
});
