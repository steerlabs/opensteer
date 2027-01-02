import { randomUUID } from "node:crypto";
import { sql } from "kysely";
import { beforeEach, expect, it } from "vitest";
import { runCloudComputerOperator } from "../cloud-computers/operator.js";
import {
  cloudComputerFixture,
  integration,
} from "../cloud-computers/cloud-computers.test-support.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { billingSql } from "./migration.js";
import { Billing } from "./billing.js";
import type { BillingPlan } from "./plans.js";

const hour = 60 * 60_000;
const failed = (error: unknown) => {
  throw error;
};

integration("what the products share of billing", () => {
  const f = cloudComputerFixture({ maxConnections: 8 });
  const { cloud, database: db, stripe } = f;
  beforeEach(() => {
    stripe.createCustomer.mockClear();
    stripe.customerExists.mockReset().mockResolvedValue(true);
    stripe.findCustomer.mockReset().mockResolvedValue(undefined);
  });
  const later = (ms: number) => {
    f.now = new Date(+f.now + ms);
  };
  const customers = () => db.selectFrom("billingCustomers").selectAll().execute();
  const orders = () =>
    db.selectFrom("cloudComputerCheckouts").selectAll().orderBy("createdAt").execute();
  /** Somebody at the card page, and what they pay with there. */
  const order = async (account?: Awaited<ReturnType<typeof f.createAccount>>) => {
    const buyer = account ?? (await f.createAccount());
    const purchase = f.purchase(buyer.id);
    const { url } = await cloud.checkout(buyer.id, purchase.requestId);
    return { ...purchase, account: buyer, url };
  };

  it("adds its tables once, whoever starts, and leaves what stands in them", async () => {
    await cloud.billing.setSales("browser", true);
    await Promise.all([migrateControlPlaneToLatest(db), sql.raw(billingSql).execute(db)]);
    expect(await cloud.billing.salesStopped("browser")).toBe(true);
    expect(await cloud.billing.salesStopped("computer")).toBe(false);
  });

  it("sells only plans on sale that Stripe knows as they are, and none while sales are stopped", async () => {
    const plan = (id: string, onSale = true): BillingPlan => ({
      product: "browser",
      id,
      name: id,
      priceId: `price_${id}`,
      currency: "usd",
      amountMinor: 1_200,
      interval: "month",
      onSale,
      includes: { trafficGb: 5 },
    });
    const billing = new Billing(db, {
      plans: [
        plan("wrong"),
        plan("good"),
        plan("old", false),
        {
          ...plan("other"),
          product: "computer",
          includes: { memoryGiB: 8, diskGb: 60, sandboxCpuSeconds: 0, aloneSeconds: 0 },
        },
      ],
      stripe,
      now: () => f.now,
    });
    const ids = async () => (await billing.offers("browser")).map(({ id }) => id);
    expect(await ids()).toEqual([]);
    stripe.validateOffer.mockImplementation(async (price) => {
      if (price === "price_wrong") throw new Error("It differs");
    });
    await expect(billing.checkPlans()).rejects.toThrow("It differs");
    expect(stripe.validateOffer).not.toHaveBeenCalledWith("price_old", expect.anything());
    expect(await ids()).toEqual(["good"]);
    await billing.setSales("browser", true);
    expect(await ids()).toEqual([]);
    expect((await billing.offers("computer")).map(({ id }) => id)).toEqual(["other"]);
  });

  it("makes one customer for an Account, also for two orders at once and after a lost answer", async () => {
    const { account } = await order();
    const [made] = await customers();
    expect(made?.stripeCustomerId).toMatch(/^cus_/u);
    expect(f.checkout.mock.calls[0]?.[0]).toMatchObject({ customer: made?.stripeCustomerId });
    const both = await Promise.all([1, 2].map(() => cloud.billing.customer(account.id)));
    expect(both).toEqual([made?.stripeCustomerId, made?.stripeCustomerId]);
    expect(stripe.createCustomer).toHaveBeenCalledTimes(1);

    const second = await f.createAccount();
    const { requestId } = f.purchase(second.id);
    stripe.createCustomer.mockRejectedValueOnce(new Error("The answer was lost"));
    await expect(cloud.checkout(second.id, requestId)).rejects.toThrow("The answer was lost");
    expect(f.checkout).toHaveBeenCalledTimes(1);
    later(60_000);
    await cloud.checkout(second.id, requestId);
    const asked = stripe.createCustomer.mock.calls.slice(1).map(([input]) => input.requestKey);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBe(asked[0]);
  });

  it("looks for the customer before it makes another, once Stripe forgot the request", async () => {
    const account = await f.createAccount();
    await db.transaction().execute((tx) => cloud.billing.reserveCustomer(tx, account.id));
    later(21 * hour);
    stripe.findCustomer.mockResolvedValueOnce("cus_found");
    expect(await cloud.billing.customer(account.id)).toBe("cus_found");
    expect(stripe.createCustomer).not.toHaveBeenCalled();
  });

  it("makes a new customer where Stripe has deleted the old one", async () => {
    const { account } = await order();
    const before = (await customers())[0]!;
    stripe.customerExists.mockResolvedValueOnce(false);
    await cloud.billing.customer(account.id);
    const [first, second] = stripe.createCustomer.mock.calls.map(([input]) => input.requestKey);
    expect(second).not.toBe(first);
    expect((await customers())[0]!.requestKey).not.toBe(before.requestKey);
  });

  it("keeps somebody's customer when they pay for their computer again", async () => {
    const { account, id, order: bought } = await f.buy();
    const { customer, subscription } = bought;
    await db.deleteFrom("billingCustomers").execute();
    f.subscriptions.set(subscription, {
      ...f.subscriptions.get(subscription)!,
      status: "canceled",
    });
    await cloud.reconcileBilling(failed);
    f.checkout.mockClear();
    await order(account);
    expect(f.checkout.mock.calls[0]?.[0]).toMatchObject({ customer });
    expect((await orders()).at(-1)).toMatchObject({ targetComputerId: id });
  });

  it("gives the same card page to whoever comes back to it", async () => {
    const first = await order();
    expect(await cloud.checkout(first.account.id, randomUUID())).toEqual({ url: first.url });
    expect(await orders()).toHaveLength(1);
    expect(f.checkout).toHaveBeenCalledTimes(1);
  });

  it("opens only so many card pages for one Account", async () => {
    await cloud.setSales(false, { perHour: 2, perDay: 3 });
    const account = await f.createAccount();
    const attempt = async () => {
      const { session } = await order(account);
      expect((await f.webhook("checkout.session.expired", session)).statusCode).toBe(200);
    };
    await attempt();
    await attempt();
    await expect(attempt()).rejects.toThrow("too many times");
    await f.webhook("checkout.session.expired", (await order()).session);
    later(hour + 1);
    await attempt();
    later(hour + 1);
    await expect(attempt()).rejects.toThrow("too many times");
    later(24 * hour);
    await attempt();
  });

  it("stops new sales at once and touches nobody who pays", async () => {
    const paying = await f.buy();
    const waiting = await order();
    stripe.findCheckout.mockResolvedValue({
      id: waiting.session.id,
      status: "open",
      url: waiting.url,
      payment: undefined,
    });
    const before = await cloud.show(paying.id);
    const stop = ["sales", "computer", "stopped"];
    expect(await runCloudComputerOperator(cloud, stop)).toMatchObject({
      salesStopped: true,
      stillOpen: 0,
    });
    expect(stripe.expireCheckout).toHaveBeenCalledExactlyOnceWith(waiting.session.id);
    expect((await orders()).at(-1)).toMatchObject({ status: "expired", url: null });
    expect(await cloud.offerFor(waiting.account.id)).toBeNull();
    await expect(order()).rejects.toThrow("not available right now");
    await cloud.reconcileBilling(failed);
    expect(await cloud.show(paying.id)).toEqual(before);
    expect(stripe.cancel).not.toHaveBeenCalled();
    // Their own computer, paid for again, is no new sale.
    const { subscription } = paying.order;
    f.subscriptions.set(subscription, {
      ...f.subscriptions.get(subscription)!,
      status: "canceled",
    });
    await cloud.reconcileBilling(failed);
    expect((await order(paying.account)).url).toBeTruthy();
    await runCloudComputerOperator(cloud, ["sales", "computer", "open"]);
    await order();
  });

  it("closes an order that never got as far as a card page", async () => {
    stripe.createCustomer.mockRejectedValueOnce(new Error("Stripe is down"));
    await expect(order()).rejects.toThrow("Stripe is down");
    expect(await cloud.setSales(true)).toMatchObject({ stillOpen: 0 });
    expect(f.checkout).not.toHaveBeenCalled();
  });

  it("deletes a customer with the last thing that needs it, and never under an open order", async () => {
    const { account, id } = await f.buy();
    const { stripeCustomerId } = (await customers())[0]!;
    const open = await order();
    await db.deleteFrom("users").where("id", "=", open.account.id).execute();
    await cloud.billing.sweepCustomers(db, async (action) => void (await action()));
    expect(stripe.deleteIdleCustomer).not.toHaveBeenCalled();
    await db
      .updateTable("cloudComputerCheckouts")
      .set({ status: "expired" })
      .where("requestId", "=", open.requestId)
      .execute();
    // Somebody who never paid leaves nothing at Stripe either.
    await cloud.billing.sweepCustomers(db, async (action) => void (await action()));
    expect((await customers()).map((one) => one.accountId)).toEqual([account.id]);

    // Another subscription needs it.
    stripe.deleteIdleCustomer.mockClear().mockResolvedValueOnce(false);
    await cloud.billing.deleteIdleCustomer(stripeCustomerId!);
    expect(await customers()).toHaveLength(1);

    // They are paying for it again when they delete it: the customer goes after that order.
    const { subscription } = await f.database
      .selectFrom("cloudComputers")
      .select("stripeSubscriptionId as subscription")
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    f.subscriptions.set(subscription, {
      ...f.subscriptions.get(subscription)!,
      status: "canceled",
    });
    await cloud.reconcileBilling(failed);
    const again = await order(account);
    stripe.deleteIdleCustomer.mockClear();
    await cloud.mutate(id, "delete", account.id);
    await cloud.reconcileBilling(failed);
    expect(stripe.deleteIdleCustomer).not.toHaveBeenCalled();
    expect(await customers()).toMatchObject([{ deleteWanted: true }]);
    await f.webhook("checkout.session.expired", again.session);
    await cloud.reconcileBilling(failed);
    expect(stripe.deleteIdleCustomer).toHaveBeenCalledExactlyOnceWith(stripeCustomerId);
    expect(await customers()).toEqual([]);
  });
});
