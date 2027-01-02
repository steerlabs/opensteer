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
import { StripePaidCheckoutSchema, StripeRefused } from "../cloud-computers/stripe.js";
import { Billing } from "./billing.js";
import type { BillingPlan } from "./plans.js";

const hour = 60 * 60_000;
const failed = (error: unknown) => {
  throw error;
};

integration("what the products share of billing", () => {
  const f = cloudComputerFixture({ maxConnections: 8 });
  const { cloud, database: db, other, stripe } = f;
  beforeEach(() => {
    stripe.createCustomer.mockReset();
    stripe.keepCustomer.mockReset().mockResolvedValue(true);
    stripe.findCustomers.mockReset().mockResolvedValue([]);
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

  /** As Stripe makes them: another name is another customer. */
  const madeBy = (requestKey: string) => `cus_${requestKey.replaceAll("-", "")}`;
  const namedCustomers = () => {
    for (let n = 0; n < 6; n++)
      stripe.createCustomer.mockImplementationOnce(async (input) => madeBy(input.requestKey));
  };

  it("adds its tables once, whoever starts, and leaves what stands in them", async () => {
    await sql`drop table billing_customers, billing_settings`.execute(db);
    await Promise.all([sql.raw(billingSql).execute(db), sql.raw(billingSql).execute(other)]);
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
    const account = await f.createAccount();
    namedCustomers();
    const both = await Promise.all([1, 2, 3].map(() => cloud.billing.customer(account.id)));
    expect(stripe.createCustomer).toHaveBeenCalledTimes(1);
    const [made] = await customers();
    expect(new Set(both)).toEqual(new Set([made?.stripeCustomerId]));
    expect(made?.stripeCustomerId).toBe(madeBy(made!.requestKey));
    expect(stripe.keepCustomer).toHaveBeenLastCalledWith(
      made?.stripeCustomerId,
      `${account.id}@example.test`,
    );
    await order(account);
    expect(f.checkout.mock.calls[0]?.[0]).toMatchObject({ customer: made?.stripeCustomerId });

    const second = await f.createAccount();
    stripe.createCustomer.mockReset();
    stripe.createCustomer.mockRejectedValueOnce(new Error("The answer was lost"));
    namedCustomers();
    await expect(cloud.billing.customer(second.id)).rejects.toThrow("The answer was lost");
    await cloud.billing.customer(second.id);
    const asked = stripe.createCustomer.mock.calls.map(([input]) => input.requestKey);
    expect(asked).toHaveLength(2);
    expect(asked[1]).toBe(asked[0]);
  });

  it("looks for the customer before it makes another, once Stripe forgot the request", async () => {
    const account = await f.createAccount();
    stripe.createCustomer.mockRejectedValueOnce(new Error("The answer was lost"));
    await expect(cloud.billing.customer(account.id)).rejects.toThrow("The answer was lost");
    later(21 * hour);
    stripe.findCustomers.mockResolvedValueOnce(["cus_found"]);
    expect(await cloud.billing.customer(account.id)).toBe("cus_found");
    expect(stripe.createCustomer).toHaveBeenCalledTimes(1);
  });

  it("asks under another name after a failure that Stripe remembers, once it has looked", async () => {
    const account = await f.createAccount();
    stripe.createCustomer.mockRejectedValueOnce(new StripeRefused(500));
    await expect(cloud.billing.customer(account.id)).rejects.toThrow("temporarily unavailable");
    await expect(cloud.billing.customer(account.id)).rejects.toThrow("in a few minutes");
    expect(stripe.createCustomer).toHaveBeenCalledTimes(1);
    later(6 * 60_000);
    await cloud.billing.customer(account.id);
    expect(stripe.findCustomers).toHaveBeenCalledTimes(1);
    const [first, second] = stripe.createCustomer.mock.calls.map(([input]) => input.requestKey);
    expect(second).not.toBe(first);
    // A refusal that says it was not done needs no search.
    const other = await f.createAccount();
    stripe.createCustomer.mockRejectedValueOnce(new StripeRefused(429));
    await expect(cloud.billing.customer(other.id)).rejects.toThrow("temporarily unavailable");
    await cloud.billing.customer(other.id);
    expect(stripe.findCustomers).toHaveBeenCalledTimes(1);
  });

  it("makes one new customer where Stripe has deleted the old one, also if the answer is lost", async () => {
    const account = await f.createAccount();
    namedCustomers();
    const old = await cloud.billing.customer(account.id);
    stripe.keepCustomer.mockImplementation(async (id) => id !== old);
    stripe.createCustomer.mockReset().mockRejectedValueOnce(new Error("The answer was lost"));
    namedCustomers();
    await expect(cloud.billing.customer(account.id)).rejects.toThrow("The answer was lost");
    const made = await cloud.billing.customer(account.id);
    expect(made).not.toBe(old);
    const [first, second] = stripe.createCustomer.mock.calls.map(([input]) => input.requestKey);
    expect(second).toBe(first);
    expect(made).toBe(madeBy(first!));
  });

  it("keeps somebody's customer when they pay for their computer again", async () => {
    const { account, id, order: bought } = await f.buy();
    const { customer, subscription } = bought;
    // From before there was a table of customers.
    await db.deleteFrom("billingCustomers").execute();
    namedCustomers();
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

  it("gives no page with another price to whoever comes back", async () => {
    const { account } = await order();
    await db.updateTable("cloudComputerCheckouts").set({ stripePriceId: "price_old" }).execute();
    await expect(cloud.checkout(account.id, randomUUID())).rejects.toThrow("in progress");
  });

  it("lets go of an order that never got a card page, with its place", async () => {
    const places = () =>
      db
        .selectFrom("cloudComputerBackupTargets")
        .select("id")
        .where("checkoutKey", "is not", null)
        .execute();
    const account = await f.createAccount();
    f.checkout.mockRejectedValueOnce(new StripeRefused(500));
    await expect(order(account)).rejects.toThrow("temporarily unavailable");
    expect(await places()).toHaveLength(1);
    // Stripe says the same to every repeat.
    f.checkout.mockRejectedValueOnce(new StripeRefused(500));
    later(2 * 60_000);
    await expect(cloud.reconcileBilling(failed)).rejects.toThrow("temporarily unavailable");
    expect(await orders()).toMatchObject([{ status: "open" }]);
    later(9 * 60_000);
    await cloud.reconcileBilling(failed);
    expect(await orders()).toMatchObject([{ status: "expired", url: null }]);
    expect(await places()).toEqual([]);
    expect((await order(account)).url).toBeTruthy();
  });

  it("makes the card page of an order from before there were customers", async () => {
    const { requestId, account } = await order();
    await db.deleteFrom("billingCustomers").execute();
    await db
      .updateTable("cloudComputerCheckouts")
      .set({ stripeSessionId: null, url: null })
      .where("requestId", "=", requestId)
      .execute();
    later(2 * 60_000);
    await cloud.reconcileBilling(failed);
    expect(await orders()).toMatchObject([{ status: "open", url: expect.any(String) }]);
    expect(await customers()).toMatchObject([{ accountId: account.id }]);
    // With the address for its receipts.
    expect(stripe.keepCustomer).toHaveBeenLastCalledWith(
      expect.any(String),
      `${account.id}@example.test`,
    );
  });

  it("replaces a known customer deleted at Stripe before recovering a missing card page", async () => {
    namedCustomers();
    const account = await f.createAccount();
    const old = await cloud.billing.customer(account.id);
    f.checkout.mockRejectedValueOnce(new Error("No card page"));
    await expect(order(account)).rejects.toThrow("No card page");
    f.checkout.mockClear();
    stripe.keepCustomer.mockImplementation(async (id) => id !== old);
    later(2 * 60_000);
    await cloud.reconcileBilling(failed);
    const customer = await cloud.billing.knownCustomer(account.id);
    expect(customer).toBeTruthy();
    expect(customer).not.toBe(old);
    expect(f.checkout).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ customer }));
    expect(stripe.keepCustomer).toHaveBeenLastCalledWith(customer, `${account.id}@example.test`);
    expect(await orders()).toMatchObject([{ status: "open", url: expect.any(String) }]);
  });

  it("releases the reservation when the customer row stays locked", async () => {
    const account = await f.createAccount();
    await cloud.billing.customer(account.id);
    await other.transaction().execute(async (tx) => {
      await tx
        .selectFrom("billingCustomers")
        .select("accountId")
        .where("accountId", "=", account.id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      await expect(order(account)).rejects.toMatchObject({
        code: "unavailable",
        message: "Please try again in a moment.",
      });
      expect(await orders()).toEqual([]);
      expect(f.checkout).not.toHaveBeenCalled();
    });
    expect((await order(account)).url).toBeTruthy();
  });

  it.each([false, true])("expires a replay at the half hour, buying again: %s", async (again) => {
    const first = again ? await f.buy() : null;
    if (first) {
      f.subscriptions.set(first.order.subscription, { ...first.order.details, status: "canceled" });
      await cloud.reconcileBilling(failed);
    }
    const { account, requestId, session, url } = await order(first?.account);
    stripe.findCheckout.mockResolvedValue({
      id: session.id,
      status: "open",
      url,
      payment: undefined,
    });
    f.checkout.mockClear();
    later(30 * 60_000);
    await expect(cloud.checkout(account.id, requestId)).rejects.toMatchObject({
      reason: "cloud-computer-checkout-expired",
    });
    expect(stripe.expireCheckout).toHaveBeenCalledExactlyOnceWith(session.id);
    expect(f.checkout).not.toHaveBeenCalled();
    expect((await orders()).find((row) => row.requestId === requestId)).toMatchObject({
      status: "expired",
      url: null,
      targetComputerId: first?.id ?? null,
    });
    if (first)
      expect(await cloud.show(first.id)).toMatchObject({
        canResubscribe: true,
        status: "suspended",
      });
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

  it.each([false, true])(
    "closes the page after half an hour, payment racing expiry: %s",
    async (paid) => {
      const { session, url, account } = await order();
      stripe.findCheckout.mockResolvedValue({
        id: session.id,
        status: "open",
        url,
        payment: undefined,
      });
      later(30 * 60_000 - 1);
      await cloud.reconcileBilling(failed);
      expect(stripe.expireCheckout).not.toHaveBeenCalled();
      later(1);
      stripe.expireCheckout.mockRejectedValueOnce(new Error("No answer"));
      await expect(cloud.reconcileBilling(failed)).rejects.toThrow("No answer");
      expect(await orders()).toMatchObject([{ status: "open" }]);
      if (paid)
        stripe.expireCheckout.mockResolvedValueOnce({
          id: session.id,
          status: "complete",
          url: null,
          payment: StripePaidCheckoutSchema.parse(session),
        });
      await cloud.reconcileBilling(failed);
      expect(await orders()).toMatchObject([{ status: paid ? "completed" : "expired" }]);
      expect(await cloud.listForAccount(account.id)).toHaveLength(paid ? 1 : 0);
      expect(stripe.refundCheckout).not.toHaveBeenCalled();
      expect(
        await db
          .selectFrom("cloudComputerBackupTargets")
          .select("id")
          .where("checkoutKey", "is not", null)
          .execute(),
      ).toEqual([]);
    },
  );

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

  it("counts the first payment for a computer that was given as a new sale", async () => {
    const given = await f.buy();
    await db
      .updateTable("cloudComputers")
      .set({ stripeSubscriptionId: "sub_given_1", billingStatus: "canceled" })
      .where("id", "=", given.id)
      .execute();
    await cloud.setSales(true);
    await expect(order(given.account)).rejects.toThrow("not available right now");
    await cloud.setSales(false);
    await order(given.account);
  });

  it("gives a computer to whoever had paid when sales stopped", async () => {
    const { session, account } = await order();
    stripe.findCheckout.mockResolvedValue({
      id: session.id,
      status: "complete",
      url: null,
      payment: StripePaidCheckoutSchema.parse(session),
    });
    expect(await cloud.setSales(true)).toMatchObject({ stillOpen: 0 });
    expect((await orders()).at(-1)).toMatchObject({ status: "completed" });
    expect(await cloud.listForAccount(account.id)).toHaveLength(1);
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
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
