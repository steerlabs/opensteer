import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { Generated } from "kysely";
import type { BillingProduct } from "./plans.js";

/** The one Stripe customer of an Account, whatever it pays for. */
export interface BillingCustomerTable {
  accountId: ControlPlaneAccountId;
  /** Names the request that makes the customer, so that a repeat makes no second one. */
  requestKey: string;
  requestedAt: Date;
  /** Null until Stripe answered. */
  stripeCustomerId: string | null;
  /** To be deleted at Stripe as soon as no order is open and no subscription needs it. */
  deleteWanted: Generated<boolean>;
}

export interface BillingSettingsTable {
  product: BillingProduct;
  /** Nobody new can buy. Whoever pays notices nothing. */
  salesStopped: Generated<boolean>;
  /** How many card pages one Account may ask for. */
  triesPerHour: Generated<number>;
  triesPerDay: Generated<number>;
}
