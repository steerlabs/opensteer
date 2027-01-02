import { expect, it, vi } from "vitest";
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
  const setComputerPlan = vi.fn(async () => true);
  const f = cloudComputerFixture({
    workspaces: { views: async () => new Map(), change: async () => {}, setComputerPlan },
    billing: { tax: false, plans: [first] },
  });

  it("allocates with the purchased numbers in the same transaction, or rolls back", async () => {
    const { account, id } = await f.buy();
    const row = () =>
      f.database
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    expect((await row()).computerPlan).toEqual(first);
    expect(
      (await f.database.selectFrom("cloudComputerCheckouts").selectAll().executeTakeFirstOrThrow())
        .computerPlan,
    ).toEqual(first);
    const computer = (await f.getDesired(id))!;
    const boot = await f.bootable(computer);
    await f.complete(computer);
    await f.report((await f.getDesired(id))!);
    await f.fakeHome({ hostname: computer.hostname, boot }).claim();
    const allocate = () =>
      f.cloud.changeWorkspace(id, account.id, {
        revision: 0,
        change: {
          kind: "authorize",
          publicKey: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI" + "A".repeat(43),
        },
      });
    setComputerPlan.mockResolvedValueOnce(false);
    await expect(allocate()).rejects.toThrow("plan");
    expect((await row()).workspaceAllocated).toBe(false);
    await allocate();
    expect((await row()).workspaceAllocated).toBe(true);
    expect(setComputerPlan).toHaveBeenLastCalledWith(expect.anything(), id, first.includes);
  });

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
