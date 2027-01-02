import { createHmac, timingSafeEqual } from "node:crypto";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import type {
  ControlPlaneAccountId,
  CloudComputerPlanSchema,
} from "@opensteer/control-plane-protocol";
import { readBoundedResponse } from "@opensteer/shared/boundedJson";
import { z } from "zod";
import { ControlPlaneError } from "../server/errors.js";
import type { BillingStatus } from "./tables.js";

export const stripeApiVersion = "2026-11-18.endive";
// Never one of ours (`given.ts`): nothing from outside can name a computer that was given.
const stripeToken = (prefix: string) =>
  z.string().regex(new RegExp(`^${prefix}_(?!given_)[A-Za-z0-9_]{1,200}$`, "u"));
const customerId = stripeToken("cus");
const subscriptionId = stripeToken("sub");
const sessionId = stripeToken("cs");
const metadata = z.object({
  account_id: ControlPlaneAccountIdSchema,
  request_id: z.uuid(),
});
const objectId = z.object({ id: subscriptionId });
const invoiceSubscription = z.object({
  subscription: subscriptionId.nullish(),
  parent: z
    .object({
      subscription_details: z.object({ subscription: subscriptionId }).nullish(),
    })
    .nullish(),
});
const checkout = z.object({
  id: sessionId,
  mode: z.literal("subscription"),
  client_reference_id: ControlPlaneAccountIdSchema,
  metadata,
});
export const StripePaidCheckoutSchema = checkout.extend({
  customer: customerId,
  subscription: subscriptionId,
  currency: z.string(),
  payment_status: z.enum(["paid", "unpaid", "no_payment_required"]),
  invoice: stripeToken("in").nullish(),
});
const eventSchema = z.object({
  id: stripeToken("evt"),
  type: z.string().min(1).max(120),
  data: z.object({ object: z.unknown() }),
});

export type StripeEvent = { id: string; type: string } & (
  | { operation: "completed"; checkout: z.infer<typeof StripePaidCheckoutSchema> }
  | { operation: "expired"; checkout: z.infer<typeof checkout> }
  | { operation: "billing"; subscriptionId: string }
  | { operation: "ignore" }
);

export function verifyStripeSignature(
  raw: Buffer,
  header: string | undefined,
  secret: string,
  now = Date.now(),
): boolean {
  if (!header || header.length > 4096) return false;
  const values = header.split(",").map((value) => value.trim());
  const timestamps = values.filter((value) => /^t=\d{1,12}$/u.test(value));
  const timestamp = timestamps[0]?.slice(2);
  if (!timestamp || timestamps.length !== 1 || Math.abs(now / 1000 - Number(timestamp)) > 300)
    return false;
  const expected = createHmac("sha256", secret).update(`${timestamp}.`).update(raw).digest();
  return values.some(
    (value) =>
      /^v1=[a-f0-9]{64}$/u.test(value) &&
      timingSafeEqual(Buffer.from(value.slice(3), "hex"), expected),
  );
}

export function decodeStripeEvent(raw: Buffer): StripeEvent {
  try {
    const { id, type, data } = eventSchema.parse(JSON.parse(raw.toString("utf8")));
    const base = { id, type };
    switch (type) {
      case "checkout.session.async_payment_succeeded":
      case "checkout.session.completed": {
        const result = StripePaidCheckoutSchema.safeParse(data.object);
        if (!result.success) {
          const status = z
            .object({ payment_status: z.string().optional(), mode: z.string().optional() })
            .parse(data.object);
          if (
            status.payment_status === "paid" &&
            status.mode !== "payment" &&
            status.mode !== "setup"
          )
            throw new ControlPlaneError(
              "unavailable",
              "Could not interpret a paid Stripe Checkout Session",
            );
          return { ...base, operation: "ignore" };
        }
        if (result.data.payment_status !== "paid") return { ...base, operation: "ignore" };
        return { ...base, operation: "completed", checkout: result.data };
      }
      case "checkout.session.expired": {
        const result = checkout.safeParse(data.object);
        return result.success
          ? { ...base, operation: "expired", checkout: result.data }
          : { ...base, operation: "ignore" };
      }
      case "customer.subscription.pending_update_applied":
      case "customer.subscription.pending_update_expired":
      case "customer.subscription.updated":
      case "customer.subscription.deleted":
        return { ...base, operation: "billing", subscriptionId: objectId.parse(data.object).id };
      case "invoice.paid":
      case "invoice.finalization_failed":
      case "invoice.payment_failed": {
        const invoice = invoiceSubscription.parse(data.object);
        const subscription =
          invoice.parent?.subscription_details?.subscription ?? invoice.subscription;
        if (!subscription) return { ...base, operation: "ignore" };
        return { ...base, operation: "billing", subscriptionId: subscription };
      }
      default:
        return { ...base, operation: "ignore" };
    }
  } catch (error) {
    if (error instanceof ControlPlaneError) throw error;
    throw new ControlPlaneError("bad_request", "Invalid Stripe event");
  }
}

type StripePaidCheckout = z.infer<typeof StripePaidCheckoutSchema>;
const invoicePayments = z.object({
  has_more: z.boolean(),
  data: z.array(
    z.object({
      id: stripeToken("inpay"),
      status: z.string(),
      amount_paid: z
        .number()
        .int()
        .nonnegative()
        .nullable()
        .transform((amount) => amount ?? 0),
      payment: z.object({
        type: z.string(),
        payment_intent: stripeToken("pi").nullish(),
        charge: stripeToken("ch").nullish(),
      }),
    }),
  ),
});
const refundRecord = z.object({
  id: stripeToken("re"),
  amount: z.number().int().positive(),
  status: z.enum(["pending", "requires_action", "succeeded", "failed", "canceled"]),
  metadata: z.record(z.string(), z.string()),
});
const refundList = z.object({ has_more: z.boolean(), data: z.array(refundRecord) });
const customerRecord = z.object({
  id: z.string(),
  deleted: z.boolean().optional(),
  email: z.string().nullish(),
});
const customerSubscriptions = z.object({
  has_more: z.boolean(),
  data: z.array(z.object({ id: subscriptionId, status: z.string() })),
});
const hostedSession = z.object({ url: z.url({ protocol: /^https$/u }) });
const createdSession = hostedSession.extend({ id: sessionId });
const checkoutRecord = z
  .object({
    id: sessionId,
    status: z.enum(["open", "complete", "expired"]),
    url: z.url({ protocol: /^https$/u }).nullable(),
    metadata: z.record(z.string(), z.string()).nullable(),
    payment_status: z.enum(["paid", "unpaid", "no_payment_required"]).optional(),
  })
  .passthrough();
function checkoutResult(record: z.infer<typeof checkoutRecord>) {
  const paid = StripePaidCheckoutSchema.safeParse(record);
  if (record.payment_status === "paid" && !paid.success)
    throw new ControlPlaneError(
      "unavailable",
      "Could not interpret a paid Stripe Checkout Session",
    );
  return {
    id: record.id,
    status: record.status,
    url: record.url,
    payment: paid.success && paid.data.payment_status === "paid" ? paid.data : undefined,
    ...(record.subscription != null
      ? { subscription: subscriptionId.parse(record.subscription) }
      : {}),
  };
}
const checkoutPage = z.object({ has_more: z.boolean(), data: z.array(checkoutRecord) });
const price = z.object({
  id: stripeToken("price"),
  active: z.boolean(),
  currency: z.string(),
  unit_amount: z.number().int().nullable(),
  tax_behavior: z.string().nullish(),
  recurring: z
    .object({
      interval: z.string(),
      interval_count: z.number().int(),
      usage_type: z.literal("licensed"),
    })
    .nullable(),
});
const stripeTimestamp = z.number().int().positive().max(253_402_300_799);
const invoiceLines = z.object({
  has_more: z.boolean(),
  data: z.array(
    z.object({
      pricing: z.object({ price_details: z.object({ price: z.string() }).nullish() }).nullish(),
      parent: z
        .object({ subscription_item_details: z.object({ proration: z.boolean() }).nullish() })
        .nullish(),
      period: z.object({ start: z.number(), end: z.number() }),
    }),
  ),
});
const billingInvoice = z.object({
  total: z.number().int().optional(),
  starting_balance: z.number().int().optional(),
  amount_due: z.number().int().optional(),
  currency: z.string().optional(),
  lines: invoiceLines.optional(),
  id: stripeToken("in").optional(),
  status: z.enum(["draft", "open", "paid", "uncollectible", "void"]),
  attempt_count: z.number().int().nonnegative(),
  billing_reason: z.string().nullish(),
  last_finalization_error: z.object({}).nullish(),
  hosted_invoice_url: z.url({ protocol: /^https$/u }).nullish(),
});
const stripeSubscription = z.object({
  collection_method: z.string().optional(),
  automatic_tax: z.object({ enabled: z.boolean() }).optional(),
  cancel_at: stripeTimestamp.nullish(),
  cancel_at_period_end: z.boolean().optional(),
  pending_update: z
    .object({
      expires_at: z.number().int().positive(),
      subscription_items: z
        .array(
          z.object({
            id: stripeToken("si").optional(),
            quantity: z.number().int().optional(),
          }),
        )
        .nullish(),
    })
    .nullish(),
  pause_collection: z.object({ behavior: z.string() }).nullish(),
  id: subscriptionId,
  customer: customerId,
  status: z.enum([
    "active",
    "canceled",
    "incomplete",
    "incomplete_expired",
    "past_due",
    "paused",
    "trialing",
    "unpaid",
  ]),
  latest_invoice: billingInvoice.nullable(),
  metadata: z.record(z.string(), z.string()),
  items: z.object({
    has_more: z.boolean(),
    data: z.array(
      z.object({
        id: stripeToken("si").optional(),
        current_period_start: stripeTimestamp.optional(),
        current_period_end: stripeTimestamp.optional(),
        price: z.object({ id: stripeToken("price"), currency: z.string() }),
        quantity: z.number().int(),
      }),
    ),
  }),
});

export interface CheckoutInput {
  readonly accountId: ControlPlaneAccountId;
  readonly requestId: string;
  readonly priceId: string;
  /** The Account's one customer. */
  readonly customer: string;
  /** Where Stripe sends the person back; the client's return address when absent. */
  readonly returnUrl?: URL;
  readonly expiresAt?: Date;
}

/**
 * Stripe answered, and not with what was asked for. After a 5xx nobody knows whether it was done, and
 * Stripe says the same again to every repeat under that name.
 */
export class StripeRefused extends ControlPlaneError {
  readonly unsure: boolean;
  constructor(status: number) {
    super("unavailable", "Stripe billing is temporarily unavailable", {
      reason: "cloud-computer-billing-problem",
    });
    this.unsure = status >= 500;
  }
}

/** How Stripe's tax meets a price: added to it, or within it. */
export type StripeTax = false | "added" | "included";

interface StripeOptions {
  readonly key: string;
  readonly returnUrl: URL;
  readonly baseUrl?: URL;
  /** Has Stripe work out tax; the Account must be registered for it there. */
  readonly tax?: StripeTax;
}

export class CloudComputerStripe {
  readonly #options: StripeOptions;

  constructor(options: StripeOptions) {
    this.#options = options;
  }

  checkout(input: CheckoutInput) {
    const returnUrl = input.returnUrl ?? this.#options.returnUrl;
    const success = new URL(returnUrl);
    success.searchParams.set("checkout", input.requestId);
    return this.#request(
      "checkout/sessions",
      createdSession,
      {
        mode: "subscription",
        "allowed_payment_method_types[0]": "card",
        payment_method_collection: "always",
        billing_address_collection: "required",
        customer: customerId.parse(input.customer),
        // The person pays in the currency of the price they saw, which is the one we expect back.
        "adaptive_pricing[enabled]": "false",
        ...(this.#options.tax
          ? {
              "automatic_tax[enabled]": "true",
              "customer_update[address]": "auto",
            }
          : {}),
        ...(input.expiresAt
          ? { expires_at: String(Math.floor(input.expiresAt.getTime() / 1000)) }
          : {}),
        "line_items[0][price]": input.priceId,
        "line_items[0][quantity]": "1",
        client_reference_id: input.accountId,
        "metadata[account_id]": input.accountId,
        "metadata[request_id]": input.requestId,
        "subscription_data[metadata][account_id]": input.accountId,
        "subscription_data[metadata][request_id]": input.requestId,
        success_url: success.toString(),
        cancel_url: returnUrl.toString(),
      },
      `cloud-computer:${input.accountId}:${input.requestId}`,
    );
  }

  portal(customer: string, returnUrl: URL = this.#options.returnUrl, configuration?: string) {
    return this.#request("billing_portal/sessions", hostedSession, {
      customer: customerId.parse(customer),
      return_url: returnUrl.toString(),
      ...(configuration ? { configuration: stripeToken("bpc").parse(configuration) } : {}),
    });
  }

  subscription(id: string) {
    return this.#request(
      `subscriptions/${subscriptionId.parse(id)}?expand%5B%5D=latest_invoice`,
      stripeSubscription,
    );
  }

  async previewPlan(input: {
    subscription: string;
    item: string;
    price: string;
    date: number;
    currency: string;
    automaticTax?: boolean;
  }) {
    const invoice = await this.#request(
      "invoices/create_preview",
      z.object({
        currency: z.string(),
        amount_due: z.number().int().nonnegative(),
        total: z.number().int(),
        starting_balance: z.number().int(),
        lines: invoiceLines,
      }),
      {
        subscription: subscriptionId.parse(input.subscription),
        ...(input.automaticTax ? { "automatic_tax[enabled]": "true" } : {}),
        "subscription_details[items][0][id]": stripeToken("si").parse(input.item),
        "subscription_details[items][0][price]": stripeToken("price").parse(input.price),
        "subscription_details[items][0][quantity]": "1",
        "subscription_details[proration_behavior]": "always_invoice",
        "subscription_details[proration_date]": String(input.date),
      },
    );
    // A renewal or unrelated invoice items would make this a misleading amount for today.
    if (
      invoice.currency !== input.currency ||
      invoice.starting_balance > 0 ||
      invoice.amount_due !== Math.max(0, invoice.total + invoice.starting_balance) ||
      invoice.lines.has_more ||
      !invoice.lines.data.some((line) => line.pricing?.price_details?.price === input.price) ||
      invoice.lines.data.some((line) => !line.parent?.subscription_item_details?.proration)
    )
      throw new ControlPlaneError("conflict", "Could not confirm the amount due today.");
    return {
      due: invoice.amount_due,
      credit: Math.max(0, Math.min(invoice.total, -invoice.starting_balance)),
    };
  }

  async changePlan(input: {
    item: string;
    subscription: string;
    price: string;
    key: string;
    date: number | null;
  }) {
    const result = await this.#request(
      `subscription_items/${stripeToken("si").parse(input.item)}`,
      z.object({ id: stripeToken("si"), subscription: subscriptionId }),
      {
        price: stripeToken("price").parse(input.price),
        quantity: "1",
        ...(input.date === null
          ? { proration_behavior: "none" }
          : {
              payment_behavior: "pending_if_incomplete",
              proration_behavior: "always_invoice",
              proration_date: String(input.date),
            }),
      },
      `computer-plan:${input.key}`,
    );
    if (result.id !== input.item || result.subscription !== input.subscription)
      throw new ControlPlaneError("unavailable", "Stripe returned another subscription item");
  }

  async validateOffer(
    id: string,
    offer: z.infer<typeof CloudComputerPlanSchema> & { interval: string },
  ): Promise<void> {
    const actual = await this.#request(`prices/${stripeToken("price").parse(id)}`, price);
    if (
      actual.id !== id ||
      !actual.active ||
      actual.currency !== offer.currency ||
      actual.unit_amount !== offer.amountMinor ||
      actual.recurring?.interval !== offer.interval ||
      actual.recurring.interval_count !== 1
    ) {
      throw new ControlPlaneError(
        "unavailable",
        "The configured Stripe price does not match the Cloud Computer offer",
      );
    }
    const { tax } = this.#options;
    if (!tax) return;
    // Otherwise every card page would fail after its place was held, or ask for another amount.
    if (actual.tax_behavior !== (tax === "added" ? "exclusive" : "inclusive"))
      throw new ControlPlaneError("unavailable", "The Stripe price does not say how tax is added");
    const settings = await this.#request("tax/settings", z.object({ status: z.string() }));
    if (settings.status !== "active")
      throw new ControlPlaneError("unavailable", "Stripe Tax is not ready");
  }

  async findCheckout(input: {
    accountId: ControlPlaneAccountId;
    requestId: string;
    sessionId: string | null;
    createdAt: Date;
    expiresAt?: Date;
  }) {
    const matches = (record: z.infer<typeof checkoutRecord>) =>
      record.metadata?.request_id === input.requestId &&
      record.metadata.account_id === input.accountId;
    let record: z.infer<typeof checkoutRecord> | undefined;
    if (input.sessionId) {
      record = await this.#request(
        `checkout/sessions/${sessionId.parse(input.sessionId)}`,
        checkoutRecord,
      );
      if (!matches(record))
        throw new ControlPlaneError("unavailable", "Stripe returned another Checkout Session");
    } else {
      const query = new URLSearchParams({
        "created[gte]": String(Math.floor(input.createdAt.getTime() / 1000)),
        ...(input.expiresAt
          ? { "created[lte]": String(Math.floor(input.expiresAt.getTime() / 1000)) }
          : {}),
        limit: "100",
      });
      for (;;) {
        const result = await this.#request(`checkout/sessions?${query}`, checkoutPage);
        record = result.data.find(matches);
        if (record || !result.has_more) break;
        const last = result.data.at(-1);
        if (!last || query.get("starting_after") === last.id)
          throw new ControlPlaneError("unavailable", "Stripe Checkout pagination was incomplete");
        query.set("starting_after", last.id);
      }
    }
    if (!record) return undefined;
    return checkoutResult(record);
  }

  async expireCheckout(id: string) {
    try {
      const record = await this.#request(
        `checkout/sessions/${sessionId.parse(id)}/expire`,
        checkoutRecord,
        {},
      );
      if (record.id !== id || record.status !== "expired")
        throw new ControlPlaneError("unavailable", "Stripe did not confirm Checkout expiry");
      return checkoutResult(record);
    } catch (error) {
      const record = await this.#request(
        `checkout/sessions/${sessionId.parse(id)}`,
        checkoutRecord,
      );
      if (record.id !== id || record.status === "open") throw error;
      return checkoutResult(record);
    }
  }

  async validatePortal(id: string): Promise<void> {
    const enabled = z.object({ enabled: z.boolean() });
    const config = await this.#request(
      `billing_portal/configurations/${stripeToken("bpc").parse(id)}`,
      z.object({
        id: stripeToken("bpc"),
        active: z.boolean(),
        is_default: z.boolean(),
        features: z.object({
          customer_update: enabled,
          invoice_history: enabled,
          subscription_update: enabled,
          payment_method_update: enabled,
          subscription_cancel: enabled,
        }),
      }),
    );
    if (
      config.id !== id ||
      !config.active ||
      config.is_default ||
      !config.features.payment_method_update.enabled ||
      !config.features.subscription_cancel.enabled ||
      config.features.customer_update.enabled ||
      config.features.invoice_history.enabled ||
      config.features.subscription_update.enabled
    ) {
      throw new ControlPlaneError(
        "unavailable",
        "Cloud Computer billing portal allows unsupported changes",
        {
          reason: "cloud-computer-billing-problem",
        },
      );
    }
  }

  async planInvoices(subscription: string, since: number, id?: string) {
    if (id) {
      const invoice = await this.#request(
        `invoices/${stripeToken("in").parse(id)}`,
        billingInvoice,
      );
      if (invoice.id !== id)
        throw new ControlPlaneError("unavailable", "Stripe returned another invoice");
      return [invoice];
    }
    const query = new URLSearchParams({
      subscription: subscriptionId.parse(subscription),
      "created[gte]": String(since),
      limit: "100",
    });
    const invoices = await this.#request(
      `invoices?${query}`,
      z.object({ data: z.array(billingInvoice), has_more: z.boolean() }),
    );
    if (invoices.has_more)
      throw new ControlPlaneError("unavailable", "Could not identify the plan invoice");
    return invoices.data;
  }

  async voidPlanInvoice(id: string) {
    const result = await this.#request(
      `invoices/${stripeToken("in").parse(id)}/void`,
      billingInvoice,
      {},
      `computer-plan-void:${id}`,
    );
    if (result.id !== id || result.status !== "void")
      throw new ControlPlaneError("unavailable", "Could not confirm the invoice was voided");
  }

  async refundPlanInvoice(invoice: NonNullable<StripeSubscription["latest_invoice"]>) {
    const id = stripeToken("in").parse(invoice.id);
    const credit = Math.max(0, Math.min(invoice.total ?? 0, -(invoice.starting_balance ?? 0)));
    if (!credit) return invoice.amount_due === 0 ? true : this.#refundPayments(id);
    // A card refund alone would leave the customer's balance short.
    if (invoice.total === undefined || invoice.total - credit !== invoice.amount_due)
      throw new ControlPlaneError("unavailable", "Could not verify credit on the plan invoice");
    const note = await this.#request(
      "credit_notes",
      z.object({ invoice: z.string(), amount: z.number(), status: z.string() }),
      {
        invoice: id,
        amount: String(invoice.total),
        credit_amount: String(credit),
        ...(invoice.amount_due ? { refund_amount: String(invoice.amount_due) } : {}),
      },
      `computer-plan-credit:${id}`,
    );
    return note.invoice === id && note.amount === invoice.total && note.status === "issued";
  }

  async refundCheckout(checkout: StripePaidCheckout): Promise<boolean> {
    const invoice =
      checkout.invoice ??
      (
        await this.#request(
          `checkout/sessions/${sessionId.parse(checkout.id)}`,
          StripePaidCheckoutSchema,
        )
      ).invoice;
    if (!invoice) throw new ControlPlaneError("unavailable", "Paid Stripe Checkout has no invoice");
    return this.#refundPayments(invoice);
  }
  async #refundPayments(invoice: string): Promise<boolean> {
    const query = new URLSearchParams({ invoice, limit: "100" });
    const payments = await this.#request(`invoice_payments?${query}`, invoicePayments);
    const paid = payments.data.filter((item) => item.status === "paid" && item.amount_paid > 0);
    if (payments.has_more || !paid.length)
      throw new ControlPlaneError(
        "unavailable",
        "Stripe Checkout payments could not be established",
      );

    let settled = true;
    for (const item of paid) {
      const source =
        item.payment.type === "payment_intent" && item.payment.payment_intent
          ? { payment_intent: item.payment.payment_intent }
          : item.payment.type === "charge" && item.payment.charge
            ? { charge: item.payment.charge }
            : undefined;
      if (!source)
        throw new ControlPlaneError(
          "unavailable",
          "Stripe Checkout payment is not refundable by the Account",
        );
      const previous = await this.#request(
        `refunds?${new URLSearchParams({ ...source, limit: "100" })}`,
        refundList,
      );
      if (previous.has_more)
        throw new ControlPlaneError(
          "unavailable",
          "Stripe Checkout refunds could not be established",
        );
      const matching = previous.data.filter(
        (refund) => refund.metadata.opensteer_invoice_payment === item.id,
      );
      if (
        matching.some(
          (refund) => refund.status === "succeeded" && refund.amount === item.amount_paid,
        )
      )
        continue;
      if (
        matching.some(
          (refund) => refund.status === "pending" || refund.status === "requires_action",
        )
      ) {
        settled = false;
        continue;
      }
      const refund = await this.#request(
        "refunds",
        refundRecord,
        {
          ...source,
          amount: String(item.amount_paid),
          "metadata[opensteer_invoice_payment]": item.id,
        },
        // Another name each hour: a failure that Stripe remembers must not hold the money back for a
        // day. It can't be sent twice, as it is all there is.
        `cloud-computer-refund:${item.id}:${matching[0]?.id ?? "first"}:${new Date().toISOString().slice(0, 13)}`,
      );
      settled = refund.status === "succeeded" && refund.amount === item.amount_paid && settled;
    }
    return settled;
  }

  /**
   * Deletes a customer, with the payment details saved on it, unless Stripe shows a
   * subscription on it that is not cancelled. Stripe keeps its own records of past payments.
   * One already deleted is done. At most three requests. Whether it is deleted now.
   */
  async deleteIdleCustomer(id: string): Promise<boolean> {
    const customer = customerId.parse(id);
    const current = await this.#request(`customers/${customer}`, customerRecord);
    if (current.deleted === true) return true;
    // Without a status, Stripe lists the subscriptions that are not cancelled.
    const live = await this.#request(
      `subscriptions?${new URLSearchParams({ customer, limit: "100" })}`,
      customerSubscriptions,
    );
    if (live.has_more || live.data.some(({ status }) => status !== "incomplete_expired"))
      return false;
    const deleted = await this.#request(
      `customers/${customer}`,
      customerRecord,
      undefined,
      undefined,
      "DELETE",
    );
    if (deleted.id !== customer || deleted.deleted !== true)
      throw new ControlPlaneError("unavailable", "Stripe did not delete the customer");
    return true;
  }

  /** Says only what stays the same, as Stripe refuses a repeat under one name that differs. */
  async createCustomer(input: {
    readonly accountId: ControlPlaneAccountId;
    readonly requestKey: string;
  }): Promise<string> {
    const customer = await this.#request(
      "customers",
      z.object({ id: customerId }),
      { "metadata[account_id]": input.accountId },
      `account-customer:${input.requestKey}`,
    );
    return customer.id;
  }

  /** Whether the customer is still there. Its receipts go to the address the Account has now. */
  async keepCustomer(id: string, email: string | undefined): Promise<boolean> {
    const path = `customers/${customerId.parse(id)}`;
    const customer = await this.#request(path, customerRecord);
    if (customer.id !== id)
      throw new ControlPlaneError("unavailable", "Stripe returned another customer");
    if (customer.deleted === true) return false;
    if (email && customer.email !== email) await this.#request(path, customerRecord, { email });
    return true;
  }

  /** The customers made for an Account. Stripe's search can lag by minutes, at worst an hour. */
  async findCustomers(accountId: ControlPlaneAccountId): Promise<string[]> {
    const query = new URLSearchParams({
      query: `metadata['account_id']:'${ControlPlaneAccountIdSchema.parse(accountId)}'`,
      limit: "100",
    });
    const found = await this.#request(
      `customers/search?${query}`,
      z.object({ data: z.array(z.object({ id: customerId })) }),
    );
    return found.data.map(({ id }) => id);
  }

  async cancel(id: string): Promise<void> {
    const canceled = z.object({ id: subscriptionId, status: z.literal("canceled") });
    const result = await this.#request(
      `subscriptions/${subscriptionId.parse(id)}?invoice_now=false&prorate=false`,
      canceled,
      undefined,
      undefined,
      "DELETE",
    );
    if (result.id !== id)
      throw new ControlPlaneError("unavailable", "Stripe returned another subscription");
  }

  async #request<T>(
    path: string,
    schema: z.ZodType<T>,
    form?: Record<string, string>,
    idempotencyKey?: string,
    method = form ? "POST" : "GET",
  ): Promise<T> {
    const signal = AbortSignal.timeout(10_000);
    try {
      const response = await fetch(
        new URL(path, this.#options.baseUrl ?? "https://api.stripe.com/v1/"),
        {
          method,
          headers: {
            authorization: `Bearer ${this.#options.key}`,
            "stripe-version": stripeApiVersion,
            ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
          },
          ...(form ? { body: new URLSearchParams(form) } : {}),
          redirect: "error",
          signal,
        },
      );
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        throw new StripeRefused(response.status);
      }
      const bytes = await readBoundedResponse(response, { maximumBytes: 512 * 1024, signal });
      return schema.parse(JSON.parse(new TextDecoder().decode(bytes)));
    } catch (error) {
      if (error instanceof StripeRefused) throw error;
      throw new ControlPlaneError("unavailable", "Stripe billing is temporarily unavailable", {
        reason: "cloud-computer-billing-problem",
      });
    }
  }
}

export type StripeSubscription = Awaited<ReturnType<CloudComputerStripe["subscription"]>>;
export type StripeBilling = Partial<
  Pick<
    CloudComputerStripe,
    "previewPlan" | "changePlan" | "planInvoices" | "voidPlanInvoice" | "refundPlanInvoice"
  >
> &
  Pick<
    CloudComputerStripe,
    | "checkout"
    | "portal"
    | "subscription"
    | "cancel"
    | "findCheckout"
    | "validateOffer"
    | "expireCheckout"
    | "refundCheckout"
    | "deleteIdleCustomer"
    | "createCustomer"
    | "keepCustomer"
    | "findCustomers"
    | "validatePortal"
  >;

export function billingStatus(subscription: StripeSubscription): BillingStatus {
  switch (subscription.status) {
    case "active":
      return subscription.pause_collection ? "inactive" : "active";
    case "past_due":
    case "unpaid":
    case "canceled":
      return subscription.status;
    case "incomplete_expired":
      return "canceled";
    default:
      return "inactive";
  }
}

export function subscriptionRenewal(
  subscription: StripeSubscription,
  billing: BillingStatus,
): Date | null {
  const end = subscription.items.data[0]?.current_period_end;
  if (
    billing !== "active" ||
    end === undefined ||
    subscription.cancel_at_period_end ||
    (subscription.cancel_at != null && subscription.cancel_at <= end)
  )
    return null;
  return new Date(end * 1000);
}

export function matchesPrice(
  subscription: StripeSubscription,
  priceId: string,
  currency: string,
): boolean {
  const item = subscription.items.data[0];
  return (
    !subscription.items.has_more &&
    subscription.items.data.length === 1 &&
    item?.quantity === 1 &&
    item.price.id === priceId &&
    item.price.currency === currency
  );
}
