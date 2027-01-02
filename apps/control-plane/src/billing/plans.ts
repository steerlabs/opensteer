import { CloudComputerPlanSchema } from "@opensteer/control-plane-protocol";
import { z } from "zod";

/** What somebody can pay for. Each has at most one subscription for each Account. */
export const billingProducts = ["browser", "computer"] as const;
export type BillingProduct = (typeof billingProducts)[number];

const shared = {
  /** Ours, and lasting: a subscription is told by its price, and its price leads here. */
  id: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/u),
  name: CloudComputerPlanSchema.shape.name,
  priceId: z.string().regex(/^price_[A-Za-z0-9]{1,128}$/u),
  currency: CloudComputerPlanSchema.shape.currency,
  amountMinor: CloudComputerPlanSchema.shape.amountMinor.positive(),
  interval: z.enum(["day", "week", "month", "year"]).default("month"),
  /** False keeps the plan for those who have it, and sells it to nobody else. */
  onSale: z.boolean(),
};
/** What is in a plan. Past it things get slower, sleep or wait; nothing more is ever charged. */
const PlanSchema = z.discriminatedUnion("product", [
  z.strictObject({
    product: z.literal("browser"),
    ...shared,
    /** Traffic at full speed in each paid period. */
    includes: z.strictObject({ trafficGb: z.number().int().positive().max(1_000_000) }),
  }),
  z.strictObject({
    product: z.literal("computer"),
    ...shared,
    includes: z.strictObject({
      memoryGiB: z.literal([8, 16, 32]),
      diskGb: z.number().int().min(50).max(2048),
      /** Processor time of the computers its agents start, each week. */
      sandboxCpuSeconds: z.number().int().nonnegative().max(1_000_000_000),
      /** How long it stays awake with nobody there, each month. Using it has no limit. */
      aloneSeconds: z.number().int().nonnegative().max(2_678_400),
    }),
  }),
]);
export type BillingPlan = z.infer<typeof PlanSchema>;

const different = (values: readonly string[]) => new Set(values).size === values.length;
export const BillingOfferSchema = z.strictObject({
  /** Whether Stripe works out tax, added to the prices or within them. Its page then asks for an
   * address. */
  tax: z.union([z.literal(false), z.enum(["added", "included"])]),
  /** What can be paid for, also what is no longer sold. */
  plans: z
    .array(PlanSchema)
    .min(1)
    .max(40)
    .refine(
      (plans) => different(plans.map(({ product, id }) => `${product}:${id}`)),
      "Two plans of one product have the same id",
    )
    .refine((plans) => different(plans.map(({ priceId }) => priceId)), "Two plans have one price")
    // One customer can't pay two subscriptions in different currencies at Stripe.
    .refine(
      (plans) => new Set(plans.map(({ currency }) => currency)).size === 1,
      "Two plans have different currencies",
    ),
});

export type ComputerOffer = Extract<BillingPlan, { product: "computer" }>;
