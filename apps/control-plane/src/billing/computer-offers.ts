import { createHash } from "node:crypto";
import type { StripeTax } from "../cloud-computers/stripe.js";
import type { ComputerOffer } from "./plans.js";

export function publicPrice({ name, amountMinor, currency, interval }: ComputerOffer) {
  return { name, amountMinor, currency, interval };
}

export function offerVersion(plan: ComputerOffer) {
  const { memoryGiB, diskGb, sandboxCpuSeconds, aloneSeconds } = plan.includes;
  return createHash("sha256")
    .update(
      JSON.stringify([
        plan.id,
        plan.priceId,
        publicPrice(plan),
        memoryGiB,
        diskGb,
        sandboxCpuSeconds,
        aloneSeconds,
      ]),
    )
    .digest("hex");
}

export function computerOffers(plans: ComputerOffer[], tax: StripeTax) {
  const version = createHash("sha256")
    .update(JSON.stringify([tax, plans.map(offerVersion)]))
    .digest("hex");
  return { plans, tax, version };
}
export type ComputerOffers = ReturnType<typeof computerOffers>;
