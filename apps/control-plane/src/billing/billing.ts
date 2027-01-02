import { randomUUID } from "node:crypto";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { Kysely, Transaction } from "kysely";
import type { StripeBilling } from "../cloud-computers/stripe.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import type { BillingPlan, BillingProduct } from "./plans.js";

type Db = Kysely<ControlPlaneDatabaseSchema>;
type Tx = Transaction<ControlPlaneDatabaseSchema>;

const hourMs = 60 * 60_000;
/** Stripe forgets a request's name after a day. Before that, asking again makes nothing twice. */
const requestKeyGoodMs = 20 * hourMs;

/** What the products share: who the customer is, what is sold, and whether anything is. */
export class Billing {
  readonly #db: Db;
  readonly #plans: readonly BillingPlan[];
  readonly #stripe: StripeBilling;
  readonly #now: () => Date;
  #confirmed: ReadonlySet<string> = new Set();

  constructor(
    db: Db,
    options: {
      readonly plans: readonly BillingPlan[];
      readonly stripe: StripeBilling;
      readonly now: () => Date;
    },
  ) {
    this.#db = db;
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
    tries?: { readonly perHour: number; readonly perDay: number },
  ) {
    return this.#db
      .updateTable("billingSettings")
      .set({
        salesStopped,
        ...(tries ? { triesPerHour: tries.perHour, triesPerDay: tries.perDay } : {}),
      })
      .where("product", "=", product)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  /**
   * Before a new order is written, in its transaction. `setSales` waits for that transaction, so an
   * order is either refused or there to be closed. `renews` is somebody's own, which a stop of
   * sales never touches. `asked` are this Account's orders of the last day.
   */
  async admitOrder(
    tx: Tx,
    product: BillingProduct,
    order: { readonly renews: boolean; readonly asked: readonly Date[] },
  ): Promise<"stopped" | "admitted"> {
    const settings = await this.#settings(tx, product).forShare().executeTakeFirstOrThrow();
    if (settings.salesStopped && !order.renews) return "stopped";
    const since = (ms: number) => order.asked.filter((at) => +at > +this.#now() - ms).length;
    if (since(hourMs) >= settings.triesPerHour || since(24 * hourMs) >= settings.triesPerDay)
      throw new ControlPlaneError(
        "conflict",
        "You opened the payment page too many times. You weren’t charged for those. Try again later.",
        { reason: "cloud-computer-checkout-unavailable" },
      );
    return "admitted";
  }

  // ---- The customer ----

  /**
   * Notes, in an order's own transaction, that the Account is to have a customer. `known` is the one
   * it pays as already. Waits for a deletion of the customer that is under way.
   */
  async reserveCustomer(tx: Tx, accountId: ControlPlaneAccountId, known: string | null = null) {
    await tx
      .insertInto("billingCustomers")
      .values({
        accountId,
        requestKey: randomUUID(),
        requestedAt: this.#now(),
        stripeCustomerId: known,
      })
      .onConflict((conflict) =>
        conflict.column("accountId").doUpdateSet((eb) => ({
          requestKey: eb.ref("billingCustomers.requestKey"),
        })),
      )
      .execute();
  }

  async hasCustomer(accountId: ControlPlaneAccountId, db: Db = this.#db) {
    const row = await db
      .selectFrom("billingCustomers")
      .select("stripeCustomerId")
      .where("accountId", "=", accountId)
      .executeTakeFirst();
    return row?.stripeCustomerId != null;
  }

  /**
   * The Account's customer at Stripe, made on first use. The row is held meanwhile, so two orders at
   * once get the same one; and its request has a name, so an answer that was lost does too.
   */
  async customer(accountId: ControlPlaneAccountId, db: Db | Tx = this.#db): Promise<string> {
    const find = async (tx: Db) => {
      const row = await tx
        .selectFrom("billingCustomers")
        .selectAll()
        .where("accountId", "=", accountId)
        .forNoKeyUpdate()
        .executeTakeFirst();
      if (!row) throw new ControlPlaneError("conflict", "This Account changed; try again");
      if (row.stripeCustomerId && (await this.#stripe.customerExists(row.stripeCustomerId)))
        return row.stripeCustomerId;
      const now = this.#now();
      const old = row.stripeCustomerId !== null || +now - +row.requestedAt >= requestKeyGoodMs;
      const found =
        old && row.stripeCustomerId === null
          ? await this.#stripe.findCustomer(accountId)
          : undefined;
      const requestKey = old ? randomUUID() : row.requestKey;
      const account = await tx
        .selectFrom("users")
        .select("email")
        .where("id", "=", accountId)
        .executeTakeFirst();
      const stripeCustomerId =
        found ??
        (await this.#stripe.createCustomer({ accountId, requestKey, email: account?.email }));
      await tx
        .updateTable("billingCustomers")
        .set({ stripeCustomerId, ...(old ? { requestKey, requestedAt: now } : {}) })
        .where("accountId", "=", accountId)
        .execute();
      return stripeCustomerId;
    };
    return db.isTransaction ? find(db) : db.transaction().execute(find);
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
        // One whose answer was lost is found by its Account, once Stripe's search has it.
        const found =
          stripeCustomerId ??
          (+this.#now() - +requestedAt >= hourMs
            ? await this.#stripe.findCustomer(accountId)
            : undefined);
        if (found) {
          if (!stripeCustomerId)
            await db
              .updateTable("billingCustomers")
              .set({ stripeCustomerId: found })
              .where("accountId", "=", accountId)
              .execute();
          await this.deleteIdleCustomer(found, db);
        } else if (+this.#now() - +requestedAt >= hourMs)
          await db.deleteFrom("billingCustomers").where("accountId", "=", accountId).execute();
      });
  }

  async #ordering(db: Db, accountId: ControlPlaneAccountId) {
    const open = await db
      .selectFrom("cloudComputerCheckouts")
      .select("requestId")
      .where("accountId", "=", accountId)
      .where("status", "=", "open")
      .executeTakeFirst();
    return open !== undefined;
  }
}
