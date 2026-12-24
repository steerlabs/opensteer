import { randomUUID } from "node:crypto";
import type { Selectable } from "kysely";
import type { StripeSubscription } from "./stripe.js";
import type { CloudComputerTable } from "./tables.js";

/**
 * A Cloud Computer an operator gave to somebody. Its billing ids are made here and are never sent
 * to Stripe: whether it is active is what its own row says, so no billing pass can end it. Only
 * `take-back`, a move away or its deletion does. Stripe's own ids have no second underscore.
 */
const prefix = /^(?:cs|cus|sub)_given_/u;
export const isGiven = (id: string) => prefix.test(id);

export function givenBilling() {
  const id = randomUUID().replaceAll("-", "");
  return {
    stripeCheckoutId: `cs_given_${id}`,
    stripeCustomerId: `cus_given_${id}`,
    stripeSubscriptionId: `sub_given_${id}`,
    stripePriceId: "price_given",
  };
}

/** What Stripe would answer for it. */
export function givenSubscription(
  row: Selectable<CloudComputerTable>,
  ended: boolean,
): StripeSubscription {
  const active =
    !ended && row.billingStatus === "active" && !row.leftAt && !row.deletionRequestedAt;
  return {
    id: row.stripeSubscriptionId,
    customer: row.stripeCustomerId,
    status: active ? "active" : "canceled",
    latest_invoice: null,
    metadata: {},
    items: {
      has_more: false,
      data: [{ quantity: 1, price: { id: row.stripePriceId, currency: row.billingCurrency } }],
    },
  };
}
