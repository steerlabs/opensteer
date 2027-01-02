import { randomUUID } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import type { BillingPlan } from "../billing/plans.js";
import type { ControllerRequest } from "./cloud-browser.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import {
  StripePaidCheckoutSchema,
  type CheckoutInput,
  type StripeBilling,
  type StripeSubscription,
} from "./stripe.js";

const plan = (id: string, amountMinor: number): BillingPlan => ({
  product: "browser",
  id,
  name: `The ${id} one`,
  priceId: `price_${id}`,
  currency: "usd",
  amountMinor,
  interval: "month",
  onSale: true,
  includes: { trafficGb: 5 },
});
const consent = { terms: "2030-01-01.1", adult: true, usResident: true } as const;
const small = { plan: "small", amountMinor: 1_200 };

integration("buying a browser", () => {
  const service = vi.fn(async (call: ControllerRequest): Promise<unknown> => {
    if (call.path === "/close") return { closed: true, ms: 1 };
    if (call.path === "/end") return { ended: true };
    if (call.path === "/stop")
      return call.body.stopped ? { stopped: true, handedBackMs: 2 } : { stopped: false };
    return { url: "https://r1.h1.browsers.example/source/slot-3/?door=example", bound: true };
  });
  const f = cloudComputerFixture({
    snapshotCapacity: 4,
    maxConnections: 10,
    browserWaitingLimit: 0,
    billing: { tax: "added", plans: [plan("small", 1_200), plan("large", 2_900)] },
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      browserController: service,
      secondBrowserController: service,
      publicBrowserController: service,
    },
  });
  const { cloud, database: db, stripe } = f;
  const { browserOnly: door, browserOrders: orders } = cloud;

  /** What Stripe keeps of card pages, and what it answers about them. */
  interface Page {
    readonly input: CheckoutInput;
    readonly id: string;
    readonly url: string;
    status: "open" | "complete" | "expired";
    subscription?: string;
  }
  const pages = new Map<string, Page>();
  const session = ({ id, input, subscription }: Page) => ({
    id,
    mode: "subscription",
    client_reference_id: input.accountId,
    metadata: { account_id: input.accountId, request_id: input.requestId, product: "browser" },
    customer: input.customer,
    subscription,
    currency: "usd",
    payment_status: "paid",
  });
  const answer = (page: Page): Awaited<ReturnType<StripeBilling["expireCheckout"]>> => ({
    id: page.id,
    status: page.status,
    url: page.status === "open" ? page.url : null,
    payment: page.subscription ? StripePaidCheckoutSchema.parse(session(page)) : undefined,
  });
  beforeEach(async () => {
    pages.clear();
    service.mockClear();
    stripe.createCustomer.mockReset();
    f.checkout.mockImplementation(async (input) => {
      const key = input.requestId.replaceAll("-", "");
      const made: Page = pages.get(input.requestId) ?? {
        input,
        id: `cs_test_${key}`,
        url: `https://checkout.stripe.example.test/${key}`,
        status: "open",
      };
      pages.set(input.requestId, made);
      return { id: made.id, url: made.url };
    });
    stripe.findCheckout.mockImplementation(async ({ requestId }) => {
      const page = pages.get(requestId);
      return page && answer(page);
    });
    stripe.expireCheckout.mockImplementation(async (id) => {
      const page = [...pages.values()].find((one) => one.id === id)!;
      if (page.status === "open") page.status = "expired";
      return answer(page);
    });
    await cloud.billing.checkPlans();
    await open(10);
  });
  const open = (places: number, perHour = 10) =>
    db
      .updateTable("browserSignupSettings")
      .set({ publicOpen: true, places, perHour, terms: consent.terms })
      .where("what", "=", "browser")
      .execute();
  const later = (ms: number) => {
    f.now = new Date(+f.now + ms);
  };
  const pass = async () => {
    const errors: unknown[] = [];
    await cloud.reconcileBilling((error) => errors.push(error));
    return errors;
  };

  /** The person pays there; Stripe's event is another matter. */
  function pay(url: string, patch: Partial<StripeSubscription> = {}) {
    const page = [...pages.values()].find((one) => one.url === url)!;
    page.status = "complete";
    page.subscription = `sub_${page.input.requestId.replaceAll("-", "")}`;
    f.subscriptions.set(page.subscription, {
      id: page.subscription,
      customer: page.input.customer,
      status: "active",
      latest_invoice: { status: "paid", attempt_count: 1 },
      metadata: { account_id: page.input.accountId, request_id: page.input.requestId },
      items: {
        has_more: false,
        data: [{ quantity: 1, price: { id: page.input.priceId, currency: "usd" } }],
      },
      ...patch,
    });
    const tell = () => f.webhook("checkout.session.completed", session(page));
    return { page, subscription: page.subscription, tell };
  }

  async function person() {
    const account = await f.createAccount();
    const { id } = account;
    await db
      .insertInto("authAccounts")
      .values({
        id: randomUUID(),
        userId: id,
        accountId: randomUUID(),
        providerId: "google",
        createdAt: f.now,
        updatedAt: f.now,
      })
      .execute();
    const { id: accountSessionId } = await db
      .updateTable("authSessions")
      .set({ signInProvider: "google" })
      .where("userId", "=", id)
      .returning("id")
      .executeTakeFirstOrThrow();
    const { token } = await f.portalSessions.signIn({ accountId: id, accountSessionId });
    const headers = {
      cookie: `__Host-opensteer.portal=${encodeURIComponent(token)}`,
      host: f.portalOrigin.host,
      origin: f.portalOrigin.origin,
    };
    const buy = async (shown = small) => {
      const result = await orders.buy(id, "google", consent, shown);
      if ("refused" in result) throw new Error(result.refused);
      return result.url;
    };
    return {
      id,
      account,
      buy,
      get: async (url = "/browser") => (await f.app.inject({ url, headers })).body,
      post: (fields: Record<string, string>) =>
        f.app.inject({
          method: "POST",
          url: "/browser",
          headers: { ...headers, "content-type": "application/x-www-form-urlencoded" },
          payload: new URLSearchParams({ account: id, ...fields }).toString(),
        }),
      access: async () => (await door.access(id)).access,
      bought: async () => {
        const paid = pay(await buy());
        expect((await paid.tell()).statusCode).toBe(200);
        return paid;
      },
    };
  }
  const states = async () =>
    (await db.selectFrom("billingOrders").select("status").orderBy("createdAt").execute()).map(
      ({ status }) => status,
    );
  const rowOf = (subscription: string) =>
    db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("stripeSubscriptionId", "=", subscription)
      .executeTakeFirstOrThrow();

  /** A computer, bought as any other. Answers its subscription. */
  async function computerFor(accountId: Awaited<ReturnType<typeof person>>["id"]) {
    const order = f.purchase(accountId);
    f.checkout.mockResolvedValueOnce({ id: order.session.id, url: "https://pay.example.test" });
    await cloud.checkout(accountId, order.requestId);
    const told = await f.webhook("checkout.session.completed", order.session);
    expect(told.statusCode).toBe(200);
    return order.subscription;
  }

  it("takes one person from the price to their browser, on the page alone", async () => {
    const p = await person();
    const offer = await p.get();
    expect(offer).toContain("$12");
    expect(offer).toContain("$29");
    expect(offer).toContain("Tax is added on the payment page");
    const form = {
      action: "buy",
      terms: consent.terms,
      plan: "large:2900",
      adult: "yes",
      usResident: "yes",
      agree: "yes",
    };
    expect((await p.post({ ...form, plan: "large:2800" })).body).toContain("has changed");
    const sent = await p.post(form);
    expect(sent.statusCode, sent.body).toBe(303);
    const url = String(sent.headers.location);
    expect(f.checkout).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        accountId: p.id,
        priceId: "price_large",
        product: "browser",
        returnUrl: new URL("/browser", f.portalOrigin),
      }),
    );
    expect(await p.get()).toContain(url);
    expect(await p.access()).toBe("invitation");

    const { subscription, tell } = pay(url);
    // Back before the event: it is there already.
    expect(await p.get(`/browser?checkout=${randomUUID()}`)).toContain("You&#39;re in");
    expect(await p.access()).toBe("ready");
    expect(await rowOf(subscription)).toMatchObject({
      accountId: p.id,
      browserOnly: true,
      stripePriceId: "price_large",
      billingSettledAt: null,
    });
    await tell();
    await tell();
    expect(await pass()).toEqual([]);
    expect(await states()).toEqual(["completed"]);
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
    expect(stripe.cancel).not.toHaveBeenCalled();
    expect(await door.data(p.id)).toMatchObject({ orders: [{ state: "completed" }] });
  });

  it("gives what was paid for when no event ever comes", async () => {
    const p = await person();
    pay(await p.buy());
    expect(await pass()).toEqual([]);
    expect(await p.access()).toBe("ready");
  });

  it("lets nobody in without paying, also while sales are stopped", async () => {
    const p = await person();
    expect(await door.signup(p.id, "google", consent)).toBe(false);
    await cloud.browserOrders.setSales(true);
    expect(await door.signup(p.id, "google", consent)).toBe(false);
    await pass();
    expect(await p.access()).toBe("invitation");
    expect(await p.get()).toContain("You can’t be charged");
    // An app from before there was anything to buy.
    expect(await door.access(p.id)).toMatchObject({ signup: { open: false }, buy: { open: true } });
  });

  it("gives a second tab the same page, and closes it for another plan", async () => {
    const p = await person();
    const both = await Promise.all([p.buy(), p.buy()]);
    expect(both[0]).toBe(both[1]);
    expect(pages.size).toBe(1);
    const other = await p.buy({ plan: "large", amountMinor: 2_900 });
    expect(other).not.toBe(both[0]);
    expect([...pages.values()].map(({ status }) => status)).toEqual(["expired", "open"]);
    expect(await states()).toEqual(["expired", "open"]);
  });

  it("sells the last place once, before anybody sees a card page", async () => {
    await open(1);
    const [a, b] = [await person(), await person()];
    const results = await Promise.all(
      [a, b].map((p) => orders.buy(p.id, "google", consent, small)),
    );
    expect(results.filter((one) => "url" in one)).toHaveLength(1);
    expect(results.filter((one) => "refused" in one)).toEqual([{ refused: "full" }]);
    expect(pages.size).toBe(1);
    const loser = "refused" in results[0]! ? a : b;
    const winner = loser === a ? b : a;
    expect(await loser.get()).toContain("no free place now. You can’t be charged");
    // The winner changes their mind, and the place is free at once.
    await winner.post({ action: "cancel" });
    expect([...pages.values()].map(({ status }) => status)).toEqual(["expired"]);
    const url = await loser.buy();
    const held = [...pages.values()].find((one) => one.url === url)!;
    // Stripe requires at least 30 minutes on `expires_at`, plus room to create the page.
    expect(held.input.expiresAt!.getTime() - +f.now).toBeGreaterThanOrEqual(31 * 60_000);
    // Still held at 29 minutes.
    stripe.expireCheckout.mockClear();
    later(29 * 60_000);
    expect(await pass()).toEqual([]);
    expect(stripe.expireCheckout).not.toHaveBeenCalled();
    expect(await orders.buy(winner.id, "google", consent, small)).toEqual({ refused: "full" });
    // At 30 minutes, the open page is expired at Stripe before the place is freed.
    later(60_000);
    stripe.expireCheckout.mockRejectedValueOnce(new Error("Stripe is down"));
    expect(await pass()).toHaveLength(1);
    expect(await orders.buy(winner.id, "google", consent, small)).toEqual({ refused: "full" });
    expect(await pass()).toEqual([]);
    expect(stripe.expireCheckout).toHaveBeenCalledWith(held.id);
    expect(held.status).toBe("expired");
    expect(await winner.buy()).not.toBe(url);
  });

  it("gives the browser when a page is paid as the 30-minute hold ends", async () => {
    await open(1);
    const [buyer, waiting] = [await person(), await person()];
    const url = await buyer.buy();
    const page = [...pages.values()].find((one) => one.url === url)!;
    later(30 * 60_000);
    // Still open when looked up, then paid before Stripe expires it: Stripe returns the paid page.
    stripe.expireCheckout.mockImplementationOnce(async () => {
      pay(url);
      return answer(page);
    });
    expect(await pass()).toEqual([]);
    expect(stripe.expireCheckout).toHaveBeenCalledWith(page.id);
    expect(await buyer.access()).toBe("ready");
    expect(await states()).toEqual(["completed"]);
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
    expect(stripe.cancel).not.toHaveBeenCalled();
    expect(await orders.buy(waiting.id, "google", consent, small)).toEqual({ refused: "full" });
  });

  it("gives the money back when a page is paid at 30 minutes but cannot be given", async () => {
    await open(1);
    const [buyer, next] = [await person(), await person()];
    const url = await buyer.buy();
    const page = [...pages.values()].find((one) => one.url === url)!;
    await door.stop(buyer.id, true);
    later(30 * 60_000);
    // Still open when looked up, then paid before Stripe expires it.
    let subscription = "";
    stripe.expireCheckout.mockImplementationOnce(async () => {
      ({ subscription } = pay(url));
      return answer(page);
    });
    expect(await pass()).toEqual([]);
    expect(stripe.expireCheckout).toHaveBeenCalledWith(page.id);
    expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(subscription);
    expect(stripe.refundCheckout).toHaveBeenCalledTimes(1);
    expect(await states()).toEqual(["refunded"]);
    expect(await buyer.access()).toBe("stopped");
    // The place is free again for somebody else.
    expect(await next.buy()).not.toBe(url);
  });

  it("lets go of an order that never got a card page", async () => {
    await open(1);
    const p = await person();
    f.checkout.mockRejectedValueOnce(new Error("Stripe is down"));
    await expect(p.buy()).rejects.toThrow("Stripe is down");
    expect(await pass()).toEqual([]);
    expect(await states()).toEqual(["open"]);
    later(3 * 60_000);
    expect(await pass()).toEqual([]);
    expect(await states()).toEqual(["expired"]);
    await p.buy();
  });

  it("gives the money back to whoever can't have what they paid for", async () => {
    const p = await person();
    const { subscription, tell } = pay(await p.buy());
    await door.stop(p.id, true);
    // Stripe says that the refund is on its way, and a pass later that it is there.
    stripe.refundCheckout.mockResolvedValueOnce(false);
    expect((await tell()).statusCode).toBe(200);
    expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(subscription);
    expect(await states()).toEqual(["refunding"]);
    await door.stop(p.id, false);
    expect(await p.get()).toContain("on its way back");
    expect(await pass()).toEqual([]);
    expect(await states()).toEqual(["refunded"]);
    expect(await p.get()).toContain("We sent your money back");
    expect(await p.access()).toBe("invitation");
    expect(stripe.cancel).toHaveBeenCalledTimes(1);
    expect(f.billingAttention).toHaveBeenCalledWith(expect.stringContaining("refunding"));
  });

  it("gives the money back where Stripe could not say what was bought in time", async () => {
    const p = await person();
    const { tell } = pay(await p.buy());
    stripe.subscription.mockRejectedValueOnce(new Error("Stripe is down"));
    expect((await tell()).statusCode).toBe(500);
    expect(await p.get()).toContain("Payment received");
    later(16 * 60_000);
    expect(await pass()).toEqual([]);
    expect(await states()).toEqual(["refunded"]);
  });

  it("gives back what is paid on a closed page, and for an order nobody knows", async () => {
    const p = await person();
    const url = await p.buy();
    await db.updateTable("billingOrders").set({ status: "expired" }).execute();
    await pay(url).tell();
    expect(await states()).toEqual(["refunded"]);
    const second = pay(await p.buy());
    await db.deleteFrom("billingOrders").execute();
    expect((await second.tell()).statusCode).toBe(200);
    expect(stripe.refundCheckout).toHaveBeenCalledTimes(2);
    expect(await p.access()).toBe("invitation");
  });

  it("stops new sales at once, closes open pages and touches nobody who pays", async () => {
    const paying = await person();
    await paying.bought();
    const waiting = await person();
    await waiting.buy();
    const atStripe = await person();
    const paid = pay(await atStripe.buy());
    expect(
      await runCloudComputerOperator(cloud, ["sales", "browser", "stopped", "5", "10", "40"]),
    ).toMatchObject({ product: "browser", salesStopped: true, salesPerHour: 40, stillOpen: 0 });
    expect(await states()).toEqual(["completed", "expired", "completed"]);
    await paid.tell();
    expect(await atStripe.access()).toBe("ready");
    expect(await paying.access()).toBe("ready");
    await expect(waiting.buy()).rejects.toThrow("changed");
    // The computer is another product.
    expect(await cloud.billing.salesStopped("computer")).toBe(false);
  });

  it("sells only so many in an hour, and tells an operator well before", async () => {
    await orders.setSales(false, { perHour: 5, perDay: 10, salesPerHour: 2 });
    const told = () =>
      f.billingAttention.mock.calls.filter(([message]) => message.includes("sales"));
    await (await person()).bought();
    await pass();
    await pass();
    expect(told()).toHaveLength(1);
    await (await person()).bought();
    await pass();
    expect(told()).toHaveLength(2);
    const late = await person();
    await expect(late.buy()).rejects.toThrow("Too many people are buying right now");
    later(61 * 60_000);
    await late.buy();
  });

  it("cancels at Stripe and forgets the customer when the browser is deleted", async () => {
    const p = await person();
    const { page, subscription } = await p.bought();
    await door.delete(p.id);
    expect(await pass()).toEqual([]);
    expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(subscription);
    expect(stripe.deleteIdleCustomer).toHaveBeenCalledWith(page.input.customer);
    expect((await rowOf(subscription)).billingSettledAt).toBeInstanceOf(Date);
    expect(await pass()).toEqual([]);
    expect(stripe.cancel).toHaveBeenCalledTimes(1);
  });

  it("gives the money back to an Account that is deleted while it pays, and keeps nothing", async () => {
    const p = await person();
    const { subscription } = pay(await p.buy());
    await f.directory.deleteAccount(p.id, await f.directory.beginAccountDeletion(p.id), (tx, id) =>
      door.deleting(tx, id),
    );
    expect(await pass()).toEqual([]);
    expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(subscription);
    expect(stripe.refundCheckout).toHaveBeenCalledTimes(1);
    expect(await pass()).toEqual([]);
    expect(await states()).toEqual([]);
    expect(await db.selectFrom("billingCustomers").selectAll().execute()).toEqual([]);
  });

  it("works on while the card is tried again, stops when it is not paid, and goes on once it is", async () => {
    const p = await person();
    const { subscription } = await p.bought();
    const becomes = async (status: StripeSubscription["status"]) => {
      f.subscriptions.set(subscription, { ...f.subscriptions.get(subscription)!, status });
      const told = await f.webhook("customer.subscription.updated", { id: subscription });
      expect(told.statusCode).toBe(200);
    };
    const stopped = async () =>
      (
        await db
          .selectFrom("cloudComputerBrowsers")
          .select("stopped")
          .where("computerId", "=", (await rowOf(subscription)).id)
          .executeTakeFirstOrThrow()
      ).stopped;
    await becomes("past_due");
    expect(await p.access()).toBe("ready");
    const { billingLapsedAt } = await rowOf(subscription);
    expect(billingLapsedAt).toBeInstanceOf(Date);
    await becomes("unpaid");
    expect(await p.access()).toBe("unavailable");
    expect(await stopped()).toBe(true);
    expect(await p.get()).toContain("Nothing in it is deleted");
    expect((await rowOf(subscription)).billingLapsedAt).toEqual(billingLapsedAt);
    await becomes("active");
    expect(await p.access()).toBe("ready");
    expect(await stopped()).toBe(false);
    // A stop by an operator stands, whatever is paid.
    await door.stop(p.id, true);
    await becomes("unpaid");
    await becomes("active");
    expect(await stopped()).toBe(true);
    expect(await p.access()).toBe("stopped");
  });

  it("sells a browser to somebody whose computer has none, as one customer", async () => {
    const p = await person();
    const { id } = await rowOf(await computerFor(p.id));
    const noHosted = (noHostedBrowser: boolean) =>
      db.updateTable("cloudComputers").set({ noHostedBrowser }).where("id", "=", id).execute();
    // One from when a browser came with each.
    await noHosted(false);
    expect(await orders.buy(p.id, "google", consent, small)).toEqual({ refused: "closed" });
    await noHosted(true);
    await p.bought();
    expect(await p.access()).toBe("ready");
    expect(stripe.createCustomer).toHaveBeenCalledTimes(1);
    expect(await cloud.listForAccount(p.id)).toMatchObject([{ id }]);
  });

  it("gives a computer that is bought no browser of the first service", async () => {
    const p = await person();
    expect(await rowOf(await computerFor(p.id))).toMatchObject({ noHostedBrowser: true });
    expect(cloud.offer).not.toHaveProperty("browser");
  });
});
