import { randomUUID } from "node:crypto";
import type { CloudComputerId, ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { Kysely, Selectable, Transaction } from "kysely";
import {
  matchesPrice,
  type StripeBilling,
  type StripeSubscription,
} from "../cloud-computers/stripe.js";
import type { CloudComputerTable } from "../cloud-computers/tables.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import { ControlPlaneError } from "../server/errors.js";
import { offerVersion } from "./computer-offers.js";
import type { ComputerOffer } from "./plans.js";

type Db = Kysely<ControlPlaneDatabaseSchema>;
type Tx = Transaction<ControlPlaneDatabaseSchema>;
type Computer = Selectable<CloudComputerTable>;
export interface NextPlan {
  plan: ComputerOffer;
  at: number;
}

export interface PlanChange {
  key: string;
  target: ComputerOffer;
  kind: "up" | "down" | "restore";
  item: string;
  invoice: string;
  from: string;
  date: number;
  end: number;
  due: number;
  automaticTax: boolean;
  stage: "quoted" | "sending" | "pending";
  retryAt: number;
  pay?: string;
}

const refresh = () =>
  new ControlPlaneError(
    "conflict",
    "This plan or payment changed. Review your computer and try again.",
  );
const unavailable = () =>
  new ControlPlaneError("conflict", "You can’t change your plan right now.");
const lifetime = 5 * 60;
const beforeRenewal = 120;
const retryDelay = 45;

function active(row: Computer) {
  return (
    row.computerPlan &&
    row.accountId &&
    row.state === "active" &&
    row.billingStatus === "active" &&
    !row.billingGraceUntil &&
    !row.deletionRequestedAt &&
    !row.tombstonedAt &&
    !row.leftAt &&
    !row.accountStopped &&
    !row.ownerSuspended &&
    !row.operatorSuspension &&
    !row.browserOnly
  );
}

function eligible(row: Computer, sub: StripeSubscription, now: number) {
  const item = sub.items.data[0];
  const invoice = sub.latest_invoice;
  if (
    !active(row) ||
    sub.status !== "active" ||
    sub.pause_collection ||
    sub.pending_update ||
    sub.cancel_at_period_end ||
    sub.cancel_at ||
    sub.collection_method !== "charge_automatically" ||
    !matchesPrice(sub, row.stripePriceId, row.billingCurrency) ||
    !item?.id ||
    !item.current_period_start ||
    item.current_period_start > now ||
    !item.current_period_end ||
    item.current_period_end <= now + beforeRenewal ||
    (row.nextPlan && row.nextPlan.at !== item.current_period_end) ||
    !invoice?.id ||
    (invoice.status !== "paid" &&
      !(invoice.status === "void" && invoice.billing_reason === "subscription_update"))
  )
    return;
  return { item: item.id, invoice: invoice.id, end: item.current_period_end };
}

function samePurchase(a: Computer, b: Computer) {
  return (
    a.accountId === b.accountId &&
    a.stripeSubscriptionId === b.stripeSubscriptionId &&
    a.stripePriceId === b.stripePriceId &&
    a.nextPlan?.at === b.nextPlan?.at &&
    a.computerPlan?.priceId === b.computerPlan?.priceId &&
    a.planChange?.key === b.planChange?.key &&
    a.planChange?.stage === b.planChange?.stage &&
    a.planChange?.retryAt === b.planChange?.retryAt
  );
}

interface Options {
  stripe: StripeBilling;
  now: () => Date;
  offers: (db: Db) => Promise<ComputerOffer[] | null>;
  lock: (tx: Tx, id: CloudComputerId) => Promise<Computer>;
  apply: (tx: Tx, id: CloudComputerId, plan: ComputerOffer) => Promise<void>;
  attention: (message: string) => void;
}

/** All network requests run between transactions. The Home row owns the quote and the
 * stable request key. A changed row makes a late response harmless. */
export class PlanChanges {
  readonly #db: Db;
  readonly #options: Options;
  constructor(db: Db, options: Options) {
    this.#db = db;
    this.#options = options;
  }

  #now() {
    return Math.floor(+this.#options.now() / 1000);
  }

  async #owned(account: ControlPlaneAccountId, id: CloudComputerId) {
    const row = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .where("accountId", "=", account)
      .where("browserOnly", "=", false)
      .executeTakeFirst();
    if (!row || !active(row)) throw unavailable();
    return row;
  }

  async #subscription(row: Computer) {
    const sub = await this.#options.stripe.subscription(row.stripeSubscriptionId);
    if (sub.id !== row.stripeSubscriptionId || sub.customer !== row.stripeCustomerId)
      throw unavailable();
    return sub;
  }

  async #targets(row: Computer, db = this.#db) {
    const current = row.computerPlan;
    const stripe = this.#options.stripe;
    if (!current || !active(row) || !stripe.previewPlan || !stripe.changePlan) return [];
    const offers = await this.#options.offers(db);
    if (!offers) return [];
    if (row.nextPlan) return [current];
    return offers.filter(
      (p) =>
        p.interval === current.interval &&
        p.currency === current.currency &&
        p.amountMinor !== current.amountMinor &&
        p.priceId !== current.priceId,
    );
  }

  async view(account: ControlPlaneAccountId, id: CloudComputerId) {
    const row = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .where("accountId", "=", account)
      .executeTakeFirst();
    if (!row?.computerPlan || row.deletionRequestedAt || row.tombstonedAt) return;
    const change = row.planChange;
    const waiting = active(row) && change && change.stage !== "quoted" ? change : null;
    return {
      current: row.computerPlan,
      next: row.nextPlan,
      waiting,
      targets: waiting || !row.renewsAt ? [] : await this.#targets(row),
    };
  }

  async #amount(row: Computer, change: PlanChange) {
    if (change.kind !== "up") return 0;
    const stripe = this.#options.stripe;
    if (!stripe.previewPlan) throw unavailable();
    return stripe.previewPlan({
      subscription: row.stripeSubscriptionId,
      item: change.item,
      price: change.target.priceId,
      currency: row.billingCurrency,
      date: change.date,
      automaticTax: change.automaticTax,
    });
  }

  async quote(account: ControlPlaneAccountId, id: CloudComputerId, targetId: string) {
    const row = await this.#owned(account, id);
    if (row.planChange && row.planChange.stage !== "quoted") throw unavailable();
    const target = (await this.#targets(row)).find((p) => p.id === targetId);
    if (!target || !row.computerPlan) throw refresh();
    const sub = await this.#subscription(row);
    const date = this.#now();
    const period = eligible(row, sub, date);
    if (!period || row.renewsAt?.getTime() !== period.end * 1000) throw unavailable();
    const change: PlanChange = {
      ...period,
      date,
      key: randomUUID(),
      target,
      from: row.stripePriceId,
      due: 0,
      automaticTax: sub.automatic_tax?.enabled ?? false,
      stage: "quoted",
      retryAt: 0,
      kind: row.nextPlan
        ? "restore"
        : target.amountMinor > row.computerPlan.amountMinor
          ? "up"
          : "down",
    };
    change.due = await this.#amount(row, change);
    await this.#db.transaction().execute(async (tx) => {
      const held = await this.#options.lock(tx, id);
      if (!active(held) || !samePurchase(row, held)) throw refresh();
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({ planChange: JSON.stringify(change) })
        .execute();
    });
    return change;
  }

  async confirm(account: ControlPlaneAccountId, id: CloudComputerId, key: string) {
    const row = await this.#owned(account, id);
    if (row.planChange?.key !== key || row.planChange.stage !== "quoted") throw refresh();
    await this.#send(this.#db, row, row.planChange);
  }

  async #send(db: Db, row: Computer, change: PlanChange) {
    const stripe = this.#options.stripe;
    if (!stripe.changePlan) throw unavailable();
    const current = (await this.#targets(row, db)).find(
      (p) => offerVersion(p) === offerVersion(change.target),
    );
    if (
      !current ||
      this.#now() >= change.date + lifetime ||
      (await this.#amount(row, change)) !== change.due
    )
      throw refresh();
    if (change.kind === "restore") await stripe.validateOffer(current.priceId, current);
    const sub = await this.#subscription(row);
    const period = eligible(row, sub, this.#now());
    if (
      !period ||
      (sub.automatic_tax?.enabled ?? false) !== change.automaticTax ||
      period.item !== change.item ||
      period.end !== change.end ||
      period.invoice !== change.invoice ||
      row.stripePriceId !== change.from ||
      (sub.items.data[0]?.current_period_start ?? Infinity) > change.date
    )
      throw refresh();
    await db.transaction().execute(async (tx) => {
      const held = await this.#options.lock(tx, row.id);
      const now = this.#now();
      if (
        !samePurchase(row, held) ||
        !active(held) ||
        held.renewsAt?.getTime() !== change.end * 1000 ||
        now >= change.date + lifetime ||
        now + beforeRenewal >= change.end
      )
        throw refresh();
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", row.id)
        .set({
          planChange: JSON.stringify({ ...change, stage: "sending", retryAt: now + retryDelay }),
        })
        .execute();
    });
    await stripe.changePlan({
      subscription: row.stripeSubscriptionId,
      item: change.item,
      price: change.target.priceId,
      key: change.key,
      date: change.kind === "up" ? change.date : null,
    });
    await this.reconcile(db, row.stripeSubscriptionId, false);
  }

  async reconcile(db: Db, subscription: string, retry: boolean) {
    const row = await db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("stripeSubscriptionId", "=", subscription)
      .where("tombstonedAt", "is", null)
      .where("deletionRequestedAt", "is", null)
      .where((eb) => eb.or([eb("planChange", "is not", null), eb("nextPlan", "is not", null)]))
      .executeTakeFirst();
    if (!row?.computerPlan || row.leftAt) return;
    const change = row.planChange;
    const now = this.#now();
    if ((!change || change.stage === "quoted") && (!row.nextPlan || now < row.nextPlan.at)) return;
    const sub = await this.#subscription(row);
    const invoice = sub.latest_invoice;
    const item = sub.items.data[0];
    const matches = (plan: ComputerOffer) => matchesPrice(sub, plan.priceId, plan.currency);
    if (
      change?.stage === "sending" &&
      retry &&
      now >= change.retryAt &&
      now < change.date + lifetime &&
      now + beforeRenewal < change.end &&
      invoice?.id === change.invoice &&
      eligible(row, sub, now)
    ) {
      await this.#send(db, row, change);
      return;
    }
    await db.transaction().execute(async (tx) => {
      const held = await this.#options.lock(tx, row.id);
      if (!samePurchase(row, held) || held.deletionRequestedAt || held.tombstonedAt || held.leftAt)
        return;
      const write = tx.updateTable("cloudComputers").where("id", "=", row.id);
      const apply = async (plan: ComputerOffer) => {
        if (held.workspaceAllocated) await this.#options.apply(tx, row.id, plan);
        await write
          .set({
            computerPlan: JSON.stringify(plan),
            stripePriceId: plan.priceId,
            nextPlan: null,
            planChange: null,
          })
          .execute();
      };
      if (
        change &&
        change.stage !== "quoted" &&
        matches(change.target) &&
        item?.id === change.item &&
        !sub.pending_update
      ) {
        const target = change.target;
        if (change.kind === "up") {
          if (
            !invoice?.id ||
            invoice.id === change.invoice ||
            invoice.status !== "paid" ||
            invoice.currency !== target.currency ||
            !invoice.lines?.data.some(
              (line) => line.pricing?.price_details?.price === target.priceId,
            )
          )
            return;
          if (invoice.billing_reason === "subscription_update" && invoice.amount_due !== change.due)
            this.#options.attention(
              "A paid plan change differs from the confirmed invoice preview.",
            );
          await apply(target);
        } else if (change.kind === "restore") {
          // Stripe might have renewed at the lower price just before the restore.
          // Keep exactly that paid period small, then require a paid renewal at the larger price.
          if (
            held.nextPlan &&
            item.current_period_end &&
            item.current_period_end > change.end &&
            invoice?.lines?.data.some(
              (line) =>
                line.pricing?.price_details?.price === change.from &&
                line.period.end === item.current_period_end,
            )
          ) {
            const smaller = held.nextPlan.plan;
            if (held.workspaceAllocated) await this.#options.apply(tx, row.id, smaller);
            await write
              .set({
                computerPlan: JSON.stringify(smaller),
                stripePriceId: target.priceId,
                nextPlan: JSON.stringify({ plan: target, at: item.current_period_end }),
                planChange: null,
              })
              .execute();
            return;
          }
          await write
            .set({ stripePriceId: target.priceId, nextPlan: null, planChange: null })
            .execute();
        } else {
          // A renewal could have billed the old price between the read and Stripe's update.
          const renewedAtOldPrice =
            item.current_period_end &&
            item.current_period_end > change.end &&
            invoice?.lines?.data.some(
              (line) =>
                line.pricing?.price_details?.price === change.from &&
                line.period.end === item.current_period_end,
            );
          const at = renewedAtOldPrice ? item.current_period_end! : change.end;
          if (now >= at) await apply(target);
          else
            await write
              .set({
                stripePriceId: target.priceId,
                nextPlan: JSON.stringify({ plan: target, at }),
                planChange: null,
              })
              .execute();
        }
        return;
      }
      if (row.nextPlan && matches(row.nextPlan.plan) && now >= row.nextPlan.at) {
        if (
          row.nextPlan.plan.amountMinor > held.computerPlan!.amountMinor &&
          (invoice?.status !== "paid" ||
            !invoice.lines?.data.some(
              (line) =>
                line.pricing?.price_details?.price === row.nextPlan!.plan.priceId &&
                line.period.start >= row.nextPlan!.at,
            ))
        )
          return;
        await apply(row.nextPlan.plan);
        return;
      }
      if (!change || !matchesPrice(sub, change.from, row.billingCurrency)) return;
      // Invoice payment and application of a pending update can be observed separately.
      // Keep the intent until the item agrees. Never retry an invoice that was already paid.
      const paidBeforeApplication =
        change.kind === "up" &&
        invoice?.status === "paid" &&
        invoice.id !== change.invoice &&
        invoice.billing_reason === "subscription_update" &&
        invoice.lines?.data.some(
          (line) => line.pricing?.price_details?.price === change.target.priceId,
        );
      if (sub.pending_update || paidBeforeApplication) {
        const pay =
          invoice?.status === "open" &&
          invoice.billing_reason === "subscription_update" &&
          invoice.id !== change.invoice &&
          invoice.amount_due === change.due &&
          invoice.currency === change.target.currency &&
          invoice.lines?.data.some(
            (line) => line.pricing?.price_details?.price === change.target.priceId,
          )
            ? invoice.hosted_invoice_url
            : null;
        await write
          .set({
            planChange: JSON.stringify({ ...change, stage: "pending", pay: pay ?? undefined }),
          })
          .execute();
      } else if (
        change.stage === "pending" ||
        now >= change.date + lifetime ||
        (invoice?.status === "void" && invoice.id !== change.invoice) ||
        (item?.current_period_start ?? 0) >= change.end
      ) {
        await write.set({ planChange: null }).execute();
      }
    });
  }
}
