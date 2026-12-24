import { sql } from "kysely";
import { beforeEach, expect, it, vi } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import { billingLapseKeptMilliseconds, CloudComputerStore } from "./store.js";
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

  it("does what somebody waits for, then reports, before it reads the paid ones", async () => {
    const paid = await buy();
    const [gone, moved, unpaid] = [await buy(), await buy(), await buy()];
    says(unpaid.order, "past_due");
    await cloud.reconcileBilling(failed);
    await set(gone.id, { deletionRequestedAt: f.now });
    await leave(moved.id);
    const order: string[] = [];
    const names = new Map(
      Object.entries({ paid, gone, moved, unpaid }).map(([name, { order }]) => [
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
    expect([...new Set(order)]).toEqual(["offer", "moved", "unpaid", "gone", "finding", "paid"]);
    expect(await row(gone.id)).toMatchObject({ billingSettledAt: expect.any(Date) });
    expect(subscriptions.get(moved.order.subscription)?.status).toBe("canceled");
  });

  it("says which lapse is over, and settles a deletion, while a paid one waits for Stripe", async () => {
    // As the service opens it: a lapse deletes nothing.
    const { deletesLapsed: _, ...options } = f.cloudOptions;
    const service = new CloudComputerStore(database, options);
    const [paid, due, returned, gone] = [await buy(), await buy(), await buy(), await buy()];
    for (const { order } of [due, returned]) says(order, "past_due");
    await service.reconcileBilling(failed);
    later(billingLapseKeptMilliseconds);
    // Paid again, and no event of it arrived.
    says(returned.order, "active");
    await set(gone.id, { deletionRequestedAt: f.now });
    const held = hold(paid.order);
    const onFinding = vi.fn();
    const pass = service.reconcileBilling(failed, { onFinding, notReadyAfterMs: 0 });
    try {
      await held.asked;
      expect(
        onFinding.mock.calls
          .map(([finding]) => finding)
          .filter(({ event }) => event === "account.cloud_computer.deletion_due"),
      ).toEqual([
        { event: "account.cloud_computer.deletion_due", computerId: due.id, minutes: 0 },
      ]);
      expect(await row(returned.id)).toMatchObject({ state: "active", billingLapsedAt: null });
      expect(await row(gone.id)).toMatchObject({ billingSettledAt: expect.any(Date) });
    } finally {
      held.release();
      await pass;
    }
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
    await leave(moved.id);
    const backlog = slowDeletions();
    const pass = cloud.reconcileBilling(failed);
    try {
      await backlog.asked;
      expect(subscriptions.get(moved.order.subscription)?.status).toBe("canceled");
      // One that moves while the backlog goes on does not wait for another pass.
      await leave(meanwhile.id);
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
    expect(await row(paid[1].id)).toMatchObject({ billingStatus: "past_due" });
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
