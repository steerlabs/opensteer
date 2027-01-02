import { randomUUID } from "node:crypto";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { AccountSignInProvider } from "@opensteer/core";
import type { Kysely, Selectable } from "kysely";
import type { Billing } from "../billing/billing.js";
import type { BillingOrderTable } from "../billing/tables.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import type { BrowserConsent, BrowserOnly } from "./browser-only.js";
import { cancelAndRefundCheckout } from "./checkout-compensation.js";
import {
  billingStatus,
  matchesPrice,
  subscriptionRenewal,
  type StripeBilling,
  type StripeEvent,
  type StripeSubscription,
} from "./stripe.js";

type Db = Kysely<ControlPlaneDatabaseSchema>;
type Order = Selectable<BillingOrderTable>;
type Session = NonNullable<Awaited<ReturnType<StripeBilling["findCheckout"]>>>;
type Payment = NonNullable<Session["payment"]>;

const minuteMs = 60_000;
/** How long a place is held before we close its card page at Stripe and free it. */
const orderLifetimeMs = 30 * minuteMs;
/**
 * Stripe requires `expires_at` to be at least 30 minutes ahead, plus room to make the page.
 * Fixed from `order.expiresAt` so retries send the same parameters under one request key.
 */
const stripePageExtraMs = 5 * minuteMs;
/** With less left on Stripe's `expires_at` than this, Stripe may refuse to make the page. */
const pageNeedsMs = 31 * minuteMs;
/** Longer than any request to Stripe lasts. */
const requestOverMs = 2 * minuteMs;
/** Whoever paid and has nothing by then gets the money back. */
const deliveredWithinMs = 15 * minuteMs;
/** How long the page tells somebody that their money is on its way back. */
const refundShownMs = 14 * 24 * 60 * minuteMs;

const stripeExpiresAt = (expiresAt: Date) => new Date(+expiresAt + stripePageExtraMs);

/** What an order says to its person, besides the browser itself. */
export type BrowserOrderView =
  | { readonly state: "open"; readonly url: string | null }
  | { readonly state: "paid" | "refunding" | "refunded" };

/**
 * Buying a browser. An order holds a place before its person sees a card page, so nobody pays for
 * what isn't there. An event from Stripe only says that there is something to look at: `settle` asks
 * Stripe and acts on what stands there, so an event may come twice, late, in any order or not at all.
 * An order ends as `completed`, with the browser in the same transaction, as `expired`, or as
 * `refunded`. What is paid and can't be given is first written down as `refunding`, so that nothing
 * can give it any more.
 */
export class BrowserOrders {
  readonly #db: Db;
  readonly #billing: Billing;
  readonly #stripe: StripeBilling;
  readonly #door: BrowserOnly;
  readonly #page: URL | undefined;
  readonly #now: () => Date;
  readonly #attention: (message: string) => void;

  constructor(
    db: Db,
    options: {
      readonly billing: Billing;
      readonly stripe: StripeBilling;
      readonly door: BrowserOnly;
      /** Where Stripe sends people back to. */
      readonly page: URL | undefined;
      readonly now: () => Date;
      readonly attention: (message: string) => void;
    },
  ) {
    this.#db = db;
    this.#billing = options.billing;
    this.#stripe = options.stripe;
    this.#door = options.door;
    this.#page = options.page;
    this.#now = options.now;
    this.#attention = options.attention;
  }

  /** What can be bought now, and whether there is a place. Asking holds nothing. */
  async offer() {
    const plans = (await this.#door.selling()) ? await this.#billing.offers("browser") : [];
    return { plans, room: plans.length > 0 && (await this.#door.hasRoom()) };
  }

  /** Their open order, or the last one if its money went back. */
  async view(accountId: ControlPlaneAccountId): Promise<BrowserOrderView | undefined> {
    const order = await this.#db
      .selectFrom("billingOrders")
      .selectAll()
      .where("accountId", "=", accountId)
      .orderBy("createdAt", "desc")
      .limit(1)
      .executeTakeFirst();
    if (order?.status === "open")
      return order.paidAt ? { state: "paid" } : { state: "open", url: order.url };
    if (order?.status === "refunding") return { state: "refunding" };
    if (order?.status === "refunded" && +this.#now() - +order.createdAt < refundShownMs)
      return { state: "refunded" };
    return undefined;
  }

  /**
   * The card page for one plan: the same one for a second tab or click. `shown` is the price the
   * person agreed to. Answers why not instead, and then nobody can have paid.
   */
  async buy(
    accountId: ControlPlaneAccountId,
    provider: AccountSignInProvider,
    consent: BrowserConsent,
    shown: { readonly plan: string; readonly amountMinor: number },
  ): Promise<{ readonly url: string } | { readonly refused: "changed" | "closed" | "full" }> {
    const plan = (await this.#billing.offers("browser")).find(
      ({ id, amountMinor }) => id === shown.plan && amountMinor === shown.amountMinor,
    );
    if (!plan) return { refused: "changed" };
    const usable = (order: Order) =>
      order.priceId === plan.priceId &&
      order.terms === consent.terms &&
      (order.url
        ? order.expiresAt > this.#now()
        : +stripeExpiresAt(order.expiresAt) - +this.#now() >= pageNeedsMs);
    const before = await this.#open(this.#db, accountId);
    if (before && !usable(before)) await this.settle(before.requestId, { close: true });

    const outcome = await this.#door.inTurn(async (tx) => {
      if (!(await this.#door.mayBuy(tx, accountId, provider, consent)))
        return { refused: "closed" as const };
      const open = await this.#open(tx, accountId, true);
      if (open) {
        if (open.paidAt || !usable(open))
          throw new ControlPlaneError("conflict", "Your last order isn’t finished. Try again.");
        if (!open.url)
          await tx
            .updateTable("billingOrders")
            .set({ askedAt: this.#now() })
            .where("requestId", "=", open.requestId)
            .execute();
        return open;
      }
      if (!(await this.#door.hasRoom(tx))) return { refused: "full" as const };
      const now = this.#now();
      const asked = await tx
        .selectFrom("billingOrders")
        .select("createdAt")
        .where("accountId", "=", accountId)
        .where("createdAt", ">", new Date(+now - 24 * 60 * minuteMs))
        .where("paidAt", "is", null)
        .execute();
      const admitted = await this.#billing.admitOrder(tx, "browser", {
        renews: false,
        asked: asked.map(({ createdAt }) => createdAt),
      });
      if (admitted === "stopped") return { refused: "closed" as const };
      const order = await tx
        .insertInto("billingOrders")
        .values({
          accountId,
          requestId: randomUUID(),
          product: "browser",
          priceId: plan.priceId,
          currency: plan.currency,
          terms: consent.terms,
          status: "open",
          createdAt: now,
          askedAt: now,
          expiresAt: new Date(+now + orderLifetimeMs),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.#billing.reserveCustomer(tx, accountId);
      return order;
    });
    if ("refused" in outcome) return outcome;
    return { url: outcome.url ?? (await this.#cardPage(outcome)) };
  }

  /** The order is stored by now, so a page whose answer is lost is found and closed. */
  async #cardPage({ accountId, requestId, priceId, expiresAt }: Order) {
    const session = await this.#stripe.checkout({
      accountId,
      requestId,
      product: "browser",
      customer: await this.#billing.customer(accountId),
      priceId,
      expiresAt: stripeExpiresAt(expiresAt),
      ...(this.#page ? { returnUrl: this.#page } : {}),
    });
    const stored = await this.#db
      .updateTable("billingOrders")
      .set({ stripeSessionId: session.id, url: session.url })
      .where("requestId", "=", requestId)
      .where("status", "=", "open")
      .where("paidAt", "is", null)
      .where((eb) =>
        eb.or([eb("stripeSessionId", "is", null), eb("stripeSessionId", "=", session.id)]),
      )
      .executeTakeFirst();
    if (stored.numUpdatedRows !== 1n)
      throw new ControlPlaneError("conflict", "This order is closed. You weren’t charged.");
    return session.url;
  }

  #open(db: Db, accountId: ControlPlaneAccountId, lock = false) {
    return db
      .selectFrom("billingOrders")
      .selectAll()
      .where("accountId", "=", accountId)
      .where("product", "=", "browser")
      .where("status", "=", "open")
      .$if(lock, (query) => query.forNoKeyUpdate())
      .executeTakeFirst();
  }

  /** The person changed their mind, or came back from the card page. */
  async look(accountId: ControlPlaneAccountId, close = false) {
    const open = await this.#open(this.#db, accountId);
    if (open) await this.settle(open.requestId, { close });
  }

  /** Brings one order in line with what stands at Stripe. Any number of times, by anybody. */
  async settle(
    requestId: string,
    {
      close = false,
      sessionId = null,
      db = this.#db,
    }: { readonly close?: boolean; readonly sessionId?: string | null; readonly db?: Db } = {},
  ): Promise<void> {
    const order = await db
      .selectFrom("billingOrders")
      .selectAll()
      .where("requestId", "=", requestId)
      .executeTakeFirst();
    if (!order || (order.status !== "open" && order.status !== "refunding")) return;
    const now = this.#now();
    const find = (id = order.stripeSessionId ?? sessionId) =>
      this.#stripe.findCheckout({
        accountId: order.accountId,
        requestId,
        sessionId: id,
        createdAt: order.createdAt,
        expiresAt: order.expiresAt,
      });
    let session = await find();
    if (order.status === "refunding") {
      if (!session?.payment)
        throw new ControlPlaneError("unavailable", "The payment to refund was not found");
      return this.#refund(db, order, session.payment);
    }
    if (!session) {
      // Its card page may be on its way. Otherwise there is none, or one whose address nobody has.
      if (close || order.expiresAt <= now || +now - +order.askedAt >= requestOverMs)
        await this.#end(db, order);
      return;
    }
    const over =
      close ||
      order.expiresAt <= now ||
      !(await this.#door.selling(db)) ||
      (await this.#billing.salesStopped("browser", db)) ||
      !(await this.#there(db, order));
    if (over && session.status === "open") session = await this.#stripe.expireCheckout(session.id);
    if (session.status === "open") {
      await db
        .updateTable("billingOrders")
        .set({ stripeSessionId: session.id, url: session.url })
        .where("requestId", "=", requestId)
        .where("status", "=", "open")
        .where("stripeSessionId", "is", null)
        .execute();
      return;
    }
    if (session.status === "complete" && !session.payment) {
      // Finished without being paid: what it started must not be charged later.
      if (!session.subscription)
        throw new ControlPlaneError("unavailable", "An unpaid order has no subscription to cancel");
      if (billingStatus(await this.#stripe.subscription(session.subscription)) !== "canceled")
        await this.#stripe.cancel(session.subscription);
      session = await find(session.id);
      if (session?.status !== "complete")
        throw new ControlPlaneError("unavailable", "Stripe did not confirm the unpaid order");
    }
    if (session.payment) await this.#give(db, order, session.payment);
    else await this.#end(db, order, session.id);
  }

  #there(db: Db, { accountId }: Order) {
    return db.selectFrom("users").select("id").where("id", "=", accountId).executeTakeFirst();
  }

  async #end(db: Db, { requestId }: Order, sessionId?: string) {
    await db
      .updateTable("billingOrders")
      .set({ status: "expired", url: null, ...(sessionId ? { stripeSessionId: sessionId } : {}) })
      .where("requestId", "=", requestId)
      .where("status", "=", "open")
      .where("paidAt", "is", null)
      .$if(!sessionId, (query) => query.where("stripeSessionId", "is", null))
      .execute();
  }

  async #give(db: Db, order: Order, payment: Payment) {
    const { accountId, requestId } = order;
    const paidAt = order.paidAt ?? this.#now();
    await db
      .updateTable("billingOrders")
      .set({ paidAt, stripeSessionId: payment.id, url: null })
      .where("requestId", "=", requestId)
      .where("status", "=", "open")
      .where("paidAt", "is", null)
      .execute();
    const subscription = await this.#stripe.subscription(payment.subscription);
    const good =
      this.#isOf(order, payment, subscription) &&
      billingStatus(subscription) === "active" &&
      matchesPrice(subscription, order.priceId, order.currency) &&
      payment.currency === order.currency &&
      +this.#now() - +paidAt < deliveredWithinMs;
    const given = await db.transaction().execute(async (tx) => {
      const account = await this.#door.mayReceive(tx, accountId);
      const held = await tx
        .selectFrom("billingOrders")
        .select("requestId")
        .where("requestId", "=", requestId)
        .where("status", "=", "open")
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!held) return true;
      const gets = good && account;
      if (gets) {
        await this.#door.admitPaid(tx, account, order.terms, {
          stripeCheckoutId: payment.id,
          stripeCustomerId: payment.customer,
          stripeSubscriptionId: payment.subscription,
          stripePriceId: order.priceId,
          billingCurrency: order.currency,
          renewsAt: subscriptionRenewal(subscription, "active"),
        });
        await this.#billing.recordSale(tx, "browser", payment.id);
      }
      await tx
        .updateTable("billingOrders")
        .set({ status: gets ? "completed" : "refunding" })
        .where("requestId", "=", requestId)
        .execute();
      return Boolean(gets);
    });
    if (given) return;
    this.#attention("A paid browser could not be given. Cancelling and refunding it.");
    await this.#refund(db, order, payment);
  }

  #isOf(order: Order, payment: Payment, subscription: StripeSubscription) {
    return (
      subscription.id === payment.subscription &&
      subscription.customer === payment.customer &&
      subscription.metadata["account_id"] === order.accountId &&
      subscription.metadata["request_id"] === order.requestId
    );
  }

  async #refund(db: Db, { requestId }: Order, payment: Payment) {
    // False while the money is on its way: the pass looks again.
    if (!(await cancelAndRefundCheckout(this.#stripe, payment))) return;
    await db
      .updateTable("billingOrders")
      .set({ status: "refunded" })
      .where("requestId", "=", requestId)
      .where("status", "=", "refunding")
      .execute();
  }

  /** A card page was paid or ran out. Throws until it is settled, so that Stripe tells again. */
  async apply(event: Extract<StripeEvent, { operation: "completed" | "expired" }>) {
    const { account_id: accountId, request_id: requestId } = event.checkout.metadata;
    const order = await this.#db
      .selectFrom("billingOrders")
      .selectAll()
      .where("requestId", "=", requestId)
      .where("accountId", "=", accountId)
      .executeTakeFirst();
    const paid = event.operation === "completed" ? event.checkout : undefined;
    if (paid) {
      const known = order?.stripeSessionId ?? paid.id;
      if (!order || known !== paid.id || paid.client_reference_id !== accountId) {
        this.#attention("A paid browser order could not be matched. Cancelling and refunding it.");
        if (!(await cancelAndRefundCheckout(this.#stripe, paid)))
          throw new ControlPlaneError("unavailable", "The refund is not finished");
        return;
      }
      // Paid on a page that was taken for closed.
      if (order.status === "expired")
        await this.#db
          .updateTable("billingOrders")
          .set({ status: "refunding", paidAt: this.#now(), stripeSessionId: paid.id })
          .where("requestId", "=", requestId)
          .where("status", "=", "expired")
          .execute();
    }
    if (order) await this.settle(requestId, { sessionId: event.checkout.id });
  }

  /** The switch for new sales. Stopping them closes the card pages that are open. */
  async setSales(stopped: boolean, limits?: Parameters<Billing["setSales"]>[2]) {
    const settings = await this.#billing.setSales("browser", stopped, limits);
    const unpaid = async () =>
      (await this.#unsettled(this.#db)).filter((order) => order.status === "open" && !order.paidAt);
    if (stopped)
      for (const { requestId } of await unpaid())
        await this.settle(requestId, { close: true }).catch(() =>
          this.#attention("A card page is still open. The billing pass closes it."),
        );
    return { ...settings, stillOpen: stopped ? (await unpaid()).length : undefined };
  }

  #unsettled(db: Db) {
    return db
      .selectFrom("billingOrders")
      .select(["requestId", "status", "paidAt"])
      .where("status", "in", ["open", "refunding"])
      .orderBy("createdAt")
      .execute();
  }

  /** Every order that isn't finished, and every browser that is paid for. */
  async pass(db: Db, run: (action: () => Promise<unknown>) => Promise<void>) {
    for (const { requestId } of await this.#unsettled(db))
      await run(() => this.settle(requestId, { db }));
    for (const id of await this.#door.paidSubscriptions(db))
      await run(() => this.refresh(db, id));
    // Nothing is kept of a deleted Account's orders once they are finished.
    await run(async () => {
      const stale = await db
        .selectFrom("billingOrders as o")
        .select("o.requestId")
        .where("o.status", "in", ["completed", "expired", "refunded"])
        .where((eb) =>
          eb.not(
            eb.exists(
              eb.selectFrom("users as u").select("u.id").whereRef("u.id", "=", "o.accountId"),
            ),
          ),
        )
        .orderBy("o.requestId")
        .execute();
      for (const { requestId } of stale)
        await db.deleteFrom("billingOrders").where("requestId", "=", requestId).execute();
    });
  }

  /** Brings a browser in line with its subscription. The row is held meanwhile, so what was read
   * last is written last. */
  async refresh(db: Db, subscriptionId: string) {
    await db.transaction().execute(async (tx) => {
      const row = await this.#door.paidFor(tx, subscriptionId);
      if (!row) return;
      const subscription = await this.#stripe.subscription(subscriptionId);
      if (subscription.id !== subscriptionId || subscription.customer !== row.stripeCustomerId)
        throw new ControlPlaneError("unavailable", "Stripe returned a different subscription");
      const status = billingStatus(subscription);
      await this.#door.billed(tx, row, status, subscriptionRenewal(subscription, status));
    });
  }
}
