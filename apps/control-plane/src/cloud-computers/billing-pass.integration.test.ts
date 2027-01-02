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
    subscriptions.set(order.subscription, { ...order.details, status });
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
    expect(await row(changed.id)).toMatchObject({ billingStatus: "past_due", state: "suspended" });
    says(changed.order, "active");
    await cloud.reconcileBilling(failed);
    expect(await row(changed.id)).toMatchObject({ billingGraceUntil: null, state: "active" });
    says(changed.order, "past_due");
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
      later(8 * 86_400_000);
      await cloud.reconcileBilling(failed);
      says(order, "active");
      await cloud.reconcileBilling(failed);
      expect(await row(id)).toMatchObject({
        state: "suspended",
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
