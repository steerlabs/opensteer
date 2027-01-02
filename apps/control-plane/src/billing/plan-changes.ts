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
  credit: number;
  tax: Options["tax"];
  upgradeInvoice?: string;
  expiresAt?: number | undefined;
  automaticTax: boolean;
  stage: "quoted" | "sending" | "pending" | "canceling" | "refunding" | "refunded" | "restoring";
  retryAt: number;
  pay?: string | undefined;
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

function entitled(row: Computer) {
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

function active(
  row: Computer & { billingCancelRequested?: boolean; billingPaidUntil?: Date | null },
) {
  return entitled(row) && !row.billingCancelRequested && !row.billingPaidUntil && row.renewsAt;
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
    (invoice.status !== "paid" && invoice.status !== "void")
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
    a.planChange?.expiresAt === b.planChange?.expiresAt &&
    a.planChange?.upgradeInvoice === b.planChange?.upgradeInvoice &&
    a.planChange?.retryAt === b.planChange?.retryAt
  );
}

interface Options {
  stripe: StripeBilling;
  now: () => Date;
  usage: NonNullable<
    import("../cloud-computers/workspace-provider.js").WorkspaceProvider["computerUsage"]
  >;
  tax: import("../cloud-computers/stripe.js").StripeTax;
  offers: (db: Db, current: ComputerOffer) => Promise<ComputerOffer[] | null>;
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
    const offers = await this.#options.offers(db, current);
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

  async view(
    account: ControlPlaneAccountId,
    id: CloudComputerId,
    plan?: import("@opensteer/control-plane-protocol").LinuxPlan,
  ) {
    const row = await this.#db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .where("accountId", "=", account)
      .executeTakeFirst();
    if (!row?.computerPlan || row.deletionRequestedAt || row.tombstonedAt) return;
    const change = row.planChange;
    const waiting = change && change.stage !== "quoted" ? change : null;
    return {
      current: row.computerPlan,
      next: row.nextPlan,
      waiting,
      payable: Boolean(
        active(row) &&
        waiting?.stage === "pending" &&
        waiting.expiresAt &&
        waiting.expiresAt > this.#now(),
      ),
      tax: this.#options.tax,
      // The workspace settings already show plan.size and the disk on this page.
      usage: plan?.size ? undefined : await this.#options.usage(id).catch(() => undefined),
      targets: waiting || !row.renewsAt ? [] : await this.#targets(row),
    };
  }

  async #amount(row: Computer, change: PlanChange) {
    if (change.kind !== "up") return { due: 0, credit: 0 };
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
      credit: 0,
      tax: this.#options.tax,
      automaticTax: sub.automatic_tax?.enabled ?? false,
      stage: "quoted",
      retryAt: 0,
      kind: row.nextPlan
        ? "restore"
        : target.amountMinor > row.computerPlan.amountMinor
          ? "up"
          : "down",
    };
    if (change.kind === "down") await this.#restorable(row.computerPlan);
    Object.assign(change, await this.#amount(row, change));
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

  async #restorable(plan: ComputerOffer) {
    try {
      await this.#options.stripe.validateOffer(plan.priceId, plan);
    } catch {
      throw new ControlPlaneError(
        "conflict",
        "We can’t confirm that you could restore your current price. Please keep your current plan for now.",
      );
    }
  }

  async cancel(account: ControlPlaneAccountId, id: CloudComputerId, key: string) {
    const subscription = await this.#db.transaction().execute(async (tx) => {
      const held = await this.#options.lock(tx, id);
      const change = held.planChange;
      if (
        held.accountId !== account ||
        change?.key !== key ||
        change.stage !== "pending" ||
        !change.expiresAt
      )
        throw refresh();
      await tx
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({ planChange: JSON.stringify({ ...change, stage: "canceling", pay: undefined }) })
        .execute();
      return held.stripeSubscriptionId;
    });
    await this.reconcile(this.#db, subscription, false);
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
    if (!current || this.#now() >= change.date + lifetime || change.tax !== this.#options.tax)
      throw refresh();
    const amount = await this.#amount(row, change);
    if (amount.due !== change.due || amount.credit !== change.credit) {
      this.#options.attention(`The plan preview amount changed for ${row.id}.`);
      throw refresh();
    }
    if (change.kind === "down") await this.#restorable(row.computerPlan!);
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
    try {
      await stripe.changePlan({
        subscription: row.stripeSubscriptionId,
        item: change.item,
        price: change.target.priceId,
        key: change.key,
        date: change.kind === "up" ? change.date : null,
      });
    } catch (error) {
      this.#options.attention(`Waiting for Stripe to confirm the plan change for ${row.id}.`);
      throw error;
    }
    await this.reconcile(db, row.stripeSubscriptionId, false);
  }

  async reconcile(db: Db, subscription: string, retry: boolean) {
    const row = await db
      .selectFrom("cloudComputers")
      .selectAll()
      .where("stripeSubscriptionId", "=", subscription)
      .where((eb) => eb.or([eb("planChange", "is not", null), eb("nextPlan", "is not", null)]))
      .executeTakeFirst();
    if (!row?.computerPlan) return;
    try {
      await this.#finish(db, row, retry);
    } catch (error) {
      this.#options.attention(`Could not finish the plan change for ${row.id}.`);
      throw error;
    }
  }

  async #finish(db: Db, row: Computer, retry: boolean) {
    const change = row.planChange;
    const now = this.#now();
    if ((!change || change.stage === "quoted") && (!row.nextPlan || now < row.nextPlan.at)) return;
    const upgrading = change?.kind === "up" && change.stage !== "quoted";
    if (!upgrading && (row.leftAt || row.deletionRequestedAt || row.tombstonedAt)) return;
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
    if (upgrading) return this.#upgrade(db, row, change, sub);
    if (change && !matches(change.target) && !matchesPrice(sub, change.from, row.billingCurrency))
      this.#options.attention(`Unexpected price during plan change for ${row.id}.`);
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
        if (change.kind === "restore") {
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
      if (now >= change.date + lifetime || (item?.current_period_start ?? 0) >= change.end)
        await write.set({ planChange: null }).execute();
    });
  }

  async #upgrade(db: Db, row: Computer, change: PlanChange, sub: StripeSubscription) {
    const { stripe, attention } = this.#options;
    const now = this.#now();
    const target = change.target;
    const changed =
      matchesPrice(sub, target.priceId, target.currency) && sub.items.data[0]?.id === change.item;
    const previous = matchesPrice(sub, change.from, row.billingCurrency);
    const belongs = (invoice: NonNullable<StripeSubscription["latest_invoice"]>) =>
      invoice.id &&
      invoice.id !== change.invoice &&
      (!change.upgradeInvoice || invoice.id === change.upgradeInvoice) &&
      invoice.billing_reason === "subscription_update" &&
      invoice.currency === target.currency &&
      invoice.lines?.data.some(
        (line) =>
          line.pricing?.price_details?.price === target.priceId &&
          line.period.start === change.date &&
          line.period.end === change.end,
      );
    const latest = sub.latest_invoice;
    let bill = latest && belongs(latest) ? latest : undefined;
    if (
      !bill &&
      (latest?.id !== change.invoice || change.upgradeInvoice || changed || sub.pending_update)
    ) {
      if (!stripe.planInvoices) throw unavailable();
      const found = (await stripe.planInvoices(sub.id, change.date, change.upgradeInvoice)).filter(
        belongs,
      );
      if (found.length > 1) throw unavailable();
      bill = found[0];
    }
    // A different reconciler may already have applied this payment, or the
    // owner may have cancelled while we read Stripe. Decide under the Home lock.
    const save = async (next: PlanChange | null, apply = false) =>
      db.transaction().execute(async (tx) => {
        const held = await this.#options.lock(tx, row.id);
        if (
          !samePurchase(row, held) ||
          Boolean(entitled(held)) !== Boolean(entitled(row)) ||
          Boolean(active(held)) !== Boolean(active(row))
        )
          return false;
        if (apply && held.workspaceAllocated) await this.#options.apply(tx, row.id, target);
        await tx
          .updateTable("cloudComputers")
          .where("id", "=", row.id)
          .set({
            planChange: next ? JSON.stringify(next) : null,
            ...(apply
              ? { computerPlan: JSON.stringify(target), stripePriceId: target.priceId }
              : {}),
          })
          .execute();
        return true;
      });
    if (!bill?.id) {
      if (changed || !previous || sub.pending_update || change.upgradeInvoice) {
        attention(`Could not identify the upgrade invoice for ${row.id}.`);
        return;
      }
      if (now >= change.date + lifetime || now >= change.end) await save(null);
      else if (
        change.stage === "sending" &&
        (!active(row) ||
          sub.cancel_at ||
          sub.cancel_at_period_end ||
          sub.status !== "active" ||
          sub.pause_collection)
      )
        await save({ ...change, stage: "canceling" });
      return;
    }
    const amountMatches =
      bill.amount_due === change.due &&
      Math.max(0, Math.min(bill.total ?? 0, -(bill.starting_balance ?? 0))) === change.credit;
    if (!amountMatches)
      attention(`The plan invoice differs from the confirmed amount for ${row.id}.`);
    const tracked = { ...change, upgradeInvoice: bill.id, pay: undefined, expiresAt: undefined };
    if (bill.status === "void") {
      await save(null);
      return;
    }
    const current = sub.status === "active" && !sub.pause_collection;
    if (bill.status === "paid") {
      if (change.stage === "refunded" || change.stage === "restoring") {
        if (sub.status !== "canceled" && !row.deletionRequestedAt) {
          if (change.stage === "restoring" && previous && !sub.pending_update) {
            await save(null);
            return;
          }
          // A payment can precede the item update. Record that we saw the new
          // price before restoring the old one, in case that reply is lost.
          if (!changed || sub.pending_update) {
            attention(`Waiting to restore the previous price for ${row.id}.`);
            return;
          }
          if (change.stage === "refunded") {
            if (await save({ ...tracked, stage: "restoring" }))
              await this.reconcile(db, sub.id, false);
            return;
          }
          if (!stripe.changePlan) throw unavailable();
          await stripe.changePlan({
            item: change.item,
            subscription: sub.id,
            price: change.from,
            date: null,
            key: "restore-" + change.key,
          });
        }
        await save(null);
        return;
      }
      if (change.stage === "refunding") {
        if (!stripe.refundPlanInvoice || !(await stripe.refundPlanInvoice(bill)))
          throw unavailable();
        if (
          await save({
            ...tracked,
            stage: changed && !sub.pending_update ? "restoring" : "refunded",
          })
        )
          await this.reconcile(db, sub.id, false);
        return;
      }
      if (!entitled(row) || !current) {
        attention(`Refunding a paid plan change that cannot be applied to ${row.id}.`);
        if (await save({ ...tracked, stage: "refunding" })) await this.reconcile(db, sub.id, false);
        return;
      }
      if (changed && !sub.pending_update) await save(null, true);
      else {
        if (!previous || now >= change.date + lifetime)
          attention(`Paid plan change awaiting the Stripe price for ${row.id}.`);
        await save({ ...tracked, stage: "pending" });
      }
      return;
    }
    if (bill.status !== "open") throw unavailable();
    if (
      !active(row) ||
      !current ||
      sub.cancel_at ||
      sub.cancel_at_period_end ||
      change.stage === "canceling" ||
      (sub.pending_update?.expires_at ?? change.end) <= now
    ) {
      if (!stripe.voidPlanInvoice) throw unavailable();
      await stripe.voidPlanInvoice(bill.id);
      await save(null);
      return;
    }
    await save({
      ...tracked,
      stage: "pending",
      expiresAt: sub.pending_update?.expires_at,
      ...(sub.pending_update && amountMatches && bill.hosted_invoice_url
        ? { pay: bill.hosted_invoice_url }
        : {}),
    });
  }
}
