import { CloudComputerStore } from "./store.js";

/** One fixed offer for suites about the rest of the computer lifecycle. */
export const fixturePlans = JSON.stringify({
  tax: false,
  plans: [
    {
      product: "computer",
      id: "fixture",
      name: "Cloud Computer",
      priceId: "price_1",
      currency: "usd",
      amountMinor: 2900,
      onSale: true,
      includes: { memoryGiB: 8, diskGb: 60, sandboxCpuSeconds: 7200, aloneSeconds: 3600 },
    },
  ],
});

export class SinglePlanStore extends CloudComputerStore {
  override async checkout(...args: Parameters<CloudComputerStore["checkout"]>) {
    if (!args[5]) {
      const { plans, version } = await this.choices();
      if (plans.length === 1 && plans[0]?.id === "fixture") args[5] = { id: "fixture", version };
    }
    return super.checkout(...args);
  }
}
