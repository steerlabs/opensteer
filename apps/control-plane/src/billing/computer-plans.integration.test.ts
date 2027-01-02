import { expect, it } from "vitest";
import {
  cloudComputerFixture,
  integration,
} from "../cloud-computers/cloud-computers.test-support.js";
import { CloudComputerStore } from "../cloud-computers/store.js";
import { StripePaidCheckoutSchema } from "../cloud-computers/stripe.js";
import type { BillingPlan } from "./plans.js";

const first = {
  product: "computer",
  id: "first",
  name: "First",
  priceId: "price_1",
  amountMinor: 1_200,
  currency: "usd",
  interval: "month",
  onSale: true,
  includes: { memoryGiB: 8, diskGb: 60, sandboxCpuSeconds: 7200, aloneSeconds: 3600 },
} satisfies BillingPlan;

integration("computer plans", () => {
  const f = cloudComputerFixture({ billing: { tax: false, plans: [first] } });

  it.each(["setComputerPlan", "computerUsage"] as const)(
    "closes sales without %s and refunds a payment already made",
    async (method) => {
      const workspaces = { ...f.cloudOptions.workspaces! };
      delete workspaces[method];
      const older = new CloudComputerStore(f.database, { ...f.cloudOptions, workspaces });
      await older.checkOffer();
      const account = await f.createAccount();
      const purchase = f.purchase(account.id);
      expect(older.offer).toBeNull();
      expect(await older.offerFor(account.id)).toBeNull();
      await expect(older.checkout(account.id, purchase.requestId)).rejects.toThrow();
      expect(f.checkout).not.toHaveBeenCalled();
      await f.cloud.checkout(account.id, purchase.requestId);
      await older.applyStripeEvent({
        id: "evt_paid",
        type: "checkout.session.completed",
        operation: "completed",
        checkout: StripePaidCheckoutSchema.parse(purchase.session),
      });
      expect(f.stripe.refundCheckout).toHaveBeenCalledTimes(1);
      expect(await older.listForAccount(account.id)).toEqual([]);
    },
  );
});
