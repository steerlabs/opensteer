import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { Generated } from "kysely";
import type { BillingProduct } from "./plans.js";

/** The one Stripe customer of an Account, whatever it pays for. */
export interface BillingCustomerTable {
  accountId: ControlPlaneAccountId;
  /** Names the request that makes the customer, so that a repeat makes no second one. */
  requestKey: string;
  requestedAt: Date;
  /** That request failed in a way that may have made the customer. It is looked for first. */
  unsure: Generated<boolean>;
  /** Null until Stripe answered. */
  stripeCustomerId: string | null;
  /** To be deleted at Stripe once no order is open. If a subscription still needs it then, whoever
   * ends that one asks again. */
  deleteWanted: Generated<boolean>;
}

export interface BillingSettingsTable {
  product: BillingProduct;
  /** Nobody new can buy. Whoever pays notices nothing. */
  salesStopped: Generated<boolean>;
  /** How many card pages one Account may ask for. */
  triesPerHour: Generated<number>;
  triesPerDay: Generated<number>;
  /** How many new people may buy in an hour. At half of it an operator is told. */
  salesPerHour: Generated<number>;
}

export interface BillingSaleTable {
  /** Its card page at Stripe, so that none counts twice. */
  id: string;
  product: BillingProduct;
  soldAt: Date;
}

/** An order of a browser; see `BrowserOrders`. A computer has its own table for them. */
export interface BillingOrderTable {
  requestId: string;
  accountId: ControlPlaneAccountId;
  product: "browser";
  priceId: string;
  currency: string;
  /** The version of the terms the person agreed to. */
  terms: string;
  status: "open" | "completed" | "expired" | "refunding" | "refunded";
  stripeSessionId: string | null;
  url: string | null;
  createdAt: Date;
  /** When Stripe was last asked for the card page. */
  askedAt: Date;
  expiresAt: Date;
  paidAt: Date | null;
}
