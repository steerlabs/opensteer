import { randomUUID } from "node:crypto";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { Kysely, Transaction } from "kysely";
import { StripeRefused, type StripeBilling } from "../cloud-computers/stripe.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { isGiven } from "../cloud-computers/given.js";
import { ControlPlaneError } from "../server/errors.js";
import type { BillingPlan, BillingProduct } from "./plans.js";

type Db = Kysely<ControlPlaneDatabaseSchema>;
type Tx = Transaction<ControlPlaneDatabaseSchema>;

const hourMs = 60 * 60_000;
/** Stripe forgets a request's name after a day. Before that, asking again makes nothing twice. */
const requestKeyGoodMs = 20 * hourMs;
/** How long Stripe's search is given to show a customer that may have been made. */
const searchLagMs = 5 * 60_000;

/** What the products share: who the customer is, what is sold, and whether anything is. */
export class Billing {
  readonly #db: Db;
  readonly #plans: readonly BillingPlan[];
  readonly #stripe: StripeBilling;
  readonly #now: () => Date;
  readonly #attention: (message: string) => void;
  /** What `watchSales` has told of already: nothing, half of the limit, or all of it. */
  readonly #told = new Map<BillingProduct, number>();
  #confirmed: ReadonlySet<string> = new Set();

  constructor(
    db: Db,
    options: {
      readonly plans: readonly BillingPlan[];
      readonly stripe: StripeBilling;
      readonly now: () => Date;
      /** Tells an operator. */
      readonly attention: (message: string) => void;
    },
  ) {
    this.#db = db;
    this.#attention = options.attention;
    this.#plans = options.plans;
    this.#stripe = options.stripe;
    this.#now = options.now;
  }

  // ---- What is sold ----

  /** Compares every plan on sale with Stripe. One that differs is not sold; the others are. */
  async checkPlans() {
    const confirmed = new Set<string>();
    let failure: unknown;
    for (const plan of this.#plans.filter(({ onSale }) => onSale))
      try {
        await this.#stripe.validateOffer(plan.priceId, plan);
        confirmed.add(plan.priceId);
      } catch (error) {
        failure ??= error;
      }
    this.#confirmed = confirmed;
    if (failure) throw failure;
  }

  /** What somebody new can buy now, in the order of the settings. */
  async offers(product: BillingProduct): Promise<readonly BillingPlan[]> {
    if (await this.salesStopped(product)) return [];
    return this.#plans.filter(
      (plan) => plan.product === product && plan.onSale && this.#confirmed.has(plan.priceId),
    );
  }

  // ---- The switch ----

  #settings(db: Db, product: BillingProduct) {
    return db.selectFrom("billingSettings").selectAll().where("product", "=", product);
  }

  async salesStopped(product: BillingProduct, db: Db = this.#db) {
    return (await this.#settings(db, product).executeTakeFirstOrThrow()).salesStopped;
  }

  /** From its commit on no order of somebody new is taken. Those open already are the caller's. */
  async setSales(
    product: BillingProduct,
    salesStopped: boolean,
    limits?: {
      readonly perHour: number;
      readonly perDay: number;
      readonly salesPerHour?: number | undefined;
    },
  ) {
    return this.#db
      .updateTable("billingSettings")
      .set({
        salesStopped,
        ...(limits ? { triesPerHour: limits.perHour, triesPerDay: limits.perDay } : {}),
        ...(limits?.salesPerHour ? { salesPerHour: limits.salesPerHour } : {}),
      })
      .where("product", "=", product)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /**
   * Before a new order is written, in its transaction. `setSales` waits for that transaction, so an
   * order is either refused or there to be closed. `renews` is somebody's own, which a stop of
   * sales never touches. `asked` are this Account's orders of the last day that it did not pay.
   */
  async admitOrder(
    tx: Tx,
    product: BillingProduct,
    order: { readonly renews: boolean; readonly asked: readonly Date[] },
  ): Promise<"stopped" | "admitted"> {
    const settings = await this.#settings(tx, product).forShare().executeTakeFirstOrThrow();
    if (settings.salesStopped && !order.renews) return "stopped";
    // Counted by what was paid, so that nobody can use the hour up without paying.
    if (!order.renews && (await this.#soldLastHour(tx, product)) >= settings.salesPerHour)
      throw new ControlPlaneError(
        "conflict",
        "Too many people are buying right now. You weren’t charged. Try again in an hour.",
      );
    const since = (ms: number) => order.asked.filter((at) => +at > +this.#now() - ms).length;
    if (since(hourMs) >= settings.triesPerHour || since(24 * hourMs) >= settings.triesPerDay)
      throw new ControlPlaneError(
        "conflict",
        "You opened the payment page too many times. You weren’t charged for those. Try again later.",
      );
    return "admitted";
  }

  async #soldLastHour(db: Db, product: BillingProduct) {
    const { n } = await db
      .selectFrom("billingSales")
      .select((eb) => eb.fn.countAll<string>().as("n"))
      .where("product", "=", product)
      .where("soldAt", ">", new Date(+this.#now() - hourMs))
      .executeTakeFirstOrThrow();
    return Number(n);
  }

  /** In the transaction that gives somebody new what they paid for. */
  async recordSale(tx: Tx, product: BillingProduct, id: string) {
    await tx
      .insertInto("billingSales")
      .values({ id, product, soldAt: this.#now() })
      .onConflict((conflict) => conflict.column("id").doNothing())
      .execute();
  }

  /** Tells once when an hour's sales reach half of their limit, and once when they reach it. */
  async watchSales(db: Db) {
    for (const { product, salesPerHour } of await db
      .selectFrom("billingSettings")
      .select(["product", "salesPerHour"])
      .execute()) {
      const sold = await this.#soldLastHour(db, product);
      const level = sold >= salesPerHour ? 2 : sold * 2 >= salesPerHour ? 1 : 0;
      if (level > (this.#told.get(product) ?? 0))
        this.#attention(
          level === 2
            ? `New ${product} sales reached their limit of ${salesPerHour} an hour. Nobody new can buy until they fall.`
            : `New ${product} sales are at ${sold} in an hour, half of their limit or more.`,
        );
      this.#told.set(product, level);
    }
    const stale = await db
      .selectFrom("billingSales")
      .select("id")
      .where("soldAt", "<", new Date(+this.#now() - 24 * hourMs))
      .orderBy("id")
      .execute();
    for (const { id } of stale)
      await db.deleteFrom("billingSales").where("id", "=", id).execute();
  }

  // ---- The customer ----

  /**
   * Notes, in an order's own transaction, that the Account is to have a customer: the one it pays as
   * already, if it has one. Waits for a deletion of the customer that is under way.
   */
  async reserveCustomer(tx: Tx, accountId: ControlPlaneAccountId) {
    const paying = await tx
      .selectFrom("cloudComputers")
      .select("stripeCustomerId")
      .where("accountId", "=", accountId)
      .where("billingSettledAt", "is", null)
      .orderBy("createdAt", "desc")
      .execute();
    await tx
      .insertInto("billingCustomers")
      .values({
        accountId,
        requestKey: randomUUID(),
        requestedAt: this.#now(),
        stripeCustomerId:
          paying.find(({ stripeCustomerId }) => !isGiven(stripeCustomerId))?.stripeCustomerId ??
          null,
      })
      .onConflict((conflict) =>
        conflict.column("accountId").doUpdateSet((eb) => ({
          requestKey: eb.ref("billingCustomers.requestKey"),
        })),
      )
      .execute();
  }

  async knownCustomer(accountId: ControlPlaneAccountId, db: Db = this.#db) {
    const row = await db
      .selectFrom("billingCustomers")
      .select("stripeCustomerId")
      .where("accountId", "=", accountId)
      .executeTakeFirst();
    return row?.stripeCustomerId ?? undefined;
  }

  /**
   * The Account's customer at Stripe, made on first use. The name of a request is stored before it is
   * used, so that a repeat after a lost answer or a crash makes no second customer. Never inside
   * another transaction, which could take that name back.
   */
  async customer(accountId: ControlPlaneAccountId, db: Db = this.#db): Promise<string> {
    const row = (requestKey: string) =>
      db
        .updateTable("billingCustomers")
        .where("accountId", "=", accountId)
        .where("requestKey", "=", requestKey);
    const another = () => ({
      stripeCustomerId: null,
      requestKey: randomUUID(),
      requestedAt: this.#now(),
      unsure: false,
    });
    for (let step = 0; step < 5; step++) {
      const { email, ...noted } = await db.transaction().execute(async (tx) => {
        await this.reserveCustomer(tx, accountId);
        return tx
          .selectFrom("billingCustomers as c")
          .leftJoin("users as u", "u.id", "c.accountId")
          .selectAll("c")
          .select("u.email")
          .where("c.accountId", "=", accountId)
          .executeTakeFirstOrThrow();
      });
      if (noted.stripeCustomerId) {
        if (await this.#stripe.keepCustomer(noted.stripeCustomerId, email ?? undefined))
          return noted.stripeCustomerId;
        await row(noted.requestKey).set(another()).execute();
        continue;
      }
      const age = +this.#now() - +noted.requestedAt;
      if (noted.unsure && age < searchLagMs)
        throw new ControlPlaneError("unavailable", "Try again in a few minutes");
      if (noted.unsure || age >= requestKeyGoodMs) {
        const [found] = await this.#stripe.findCustomers(accountId);
        await row(noted.requestKey)
          .where("stripeCustomerId", "is", null)
          .set(found ? { stripeCustomerId: found, unsure: false } : another())
          .execute();
        continue;
      }
      try {
        await db.transaction().execute(async (tx) => {
          // Two at once: the second waits here and finds what the first made.
          const held = await tx
            .selectFrom("billingCustomers")
            .select("accountId")
            .where("accountId", "=", accountId)
            .where("requestKey", "=", noted.requestKey)
            .where("stripeCustomerId", "is", null)
            .forNoKeyUpdate()
            .executeTakeFirst();
          if (!held) return;
          const stripeCustomerId = await this.#stripe.createCustomer({
            accountId,
            requestKey: noted.requestKey,
          });
          await tx
            .updateTable("billingCustomers")
            .set({ stripeCustomerId })
            .where("accountId", "=", accountId)
            .execute();
        });
      } catch (error) {
        if (error instanceof StripeRefused && error.unsure)
          await row(noted.requestKey).set({ unsure: true, requestedAt: this.#now() }).execute();
        throw error;
      }
    }
    throw new ControlPlaneError("unavailable", "Stripe billing is temporarily unavailable");
  }

  /**
   * Deletes a customer that nothing needs any more, with its saved card. Another subscription keeps
   * it (`StripeBilling.deleteIdleCustomer`), and an order that is still open puts it off to the
   * pass after that order (`sweepCustomers`).
   */
  async deleteIdleCustomer(stripeCustomerId: string, db: Db = this.#db): Promise<void> {
    await db.transaction().execute(async (tx) => {
      const row = await tx
        .selectFrom("billingCustomers")
        .select("accountId")
        .where("stripeCustomerId", "=", stripeCustomerId)
        // FOR UPDATE: an order that reserves the customer waits until it is gone or stays.
        .forUpdate()
        .executeTakeFirst();
      const note = (deleteWanted: boolean) =>
        tx
          .updateTable("billingCustomers")
          .set({ deleteWanted })
          .where("stripeCustomerId", "=", stripeCustomerId)
          .execute();
      if (row && (await this.#ordering(tx, row.accountId))) {
        await note(true);
        return;
      }
      const deleted = await this.#stripe.deleteIdleCustomer(stripeCustomerId);
      if (!row) return;
      if (deleted)
        await tx
          .deleteFrom("billingCustomers")
          .where("stripeCustomerId", "=", stripeCustomerId)
          .execute();
      else await note(false);
    });
  }

  /** Customers whose deletion was put off, or whose Account is gone: also if it never paid. */
  async sweepCustomers(
    db: Db,
    run: (action: () => Promise<unknown>) => Promise<void>,
  ): Promise<void> {
    const rows = await db
      .selectFrom("billingCustomers as c")
      .selectAll("c")
      .where((eb) =>
        eb.or([
          eb("c.deleteWanted", "=", true),
          eb.not(
            eb.exists(
              eb.selectFrom("users as u").select("u.id").whereRef("u.id", "=", "c.accountId"),
            ),
          ),
        ]),
      )
      .execute();
    for (const { accountId, requestedAt, stripeCustomerId } of rows)
      await run(async () => {
        if (await this.#ordering(db, accountId)) return;
        // The last request for one came within that time, and the search may lag by an hour more.
        if (!stripeCustomerId && +this.#now() - +requestedAt < requestKeyGoodMs + hourMs) return;
        // Also one whose answer was lost: it is found by its Account.
        for (const one of await this.#stripe.findCustomers(accountId))
          if (one !== stripeCustomerId) await this.#stripe.deleteIdleCustomer(one);
        if (stripeCustomerId) await this.deleteIdleCustomer(stripeCustomerId, db);
        else await db.deleteFrom("billingCustomers").where("accountId", "=", accountId).execute();
      });
  }

  async #ordering(db: Db, accountId: ControlPlaneAccountId) {
    const open = await db
      .selectFrom("cloudComputerCheckouts")
      .select("requestId")
      .where("accountId", "=", accountId)
      .where("status", "=", "open")
      .unionAll(
        db
          .selectFrom("billingOrders")
          .select("requestId")
          .where("accountId", "=", accountId)
          .where("status", "in", ["open", "refunding"]),
      )
      .limit(1)
      .executeTakeFirst();
    return open !== undefined;
  }
}
