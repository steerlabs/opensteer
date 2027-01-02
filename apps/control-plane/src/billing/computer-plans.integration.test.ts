import { expect, it, vi } from "vitest";
import {
  cloudComputerFixture,
  integration,
} from "../cloud-computers/cloud-computers.test-support.js";
import { CloudComputerStore } from "../cloud-computers/store.js";
import { StripePaidCheckoutSchema } from "../cloud-computers/stripe.js";
import { listPlans } from "./computer-plan-page.js";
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

const second = {
  ...first,
  id: "second",
  name: "Second",
  priceId: "price_2",
  amountMinor: 2_900,
  includes: { memoryGiB: 16, diskGb: 90, sandboxCpuSeconds: 10800, aloneSeconds: 7200 },
} satisfies BillingPlan;

integration("computer plans", () => {
  const setComputerPlan = vi.fn(async () => true);
  const f = cloudComputerFixture({
    workspaces: { views: async () => new Map(), change: async () => {}, setComputerPlan },
    billing: { tax: false, plans: [first, second] },
  });

  const buy = async () => {
    const account = await f.createAccount();
    const order = f.purchase(account.id);
    await f.cloud.checkout(account.id, order.requestId, false, undefined, false, {
      id: first.id,
      version: (await f.cloud.choices()).version,
    });
    expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
    const { id } = await f.database
      .selectFrom("cloudComputers")
      .select("id")
      .where("accountId", "=", account.id)
      .executeTakeFirstOrThrow();
    return { account, id, order };
  };
  const withPlans = async (plans: BillingPlan[]) => {
    const store = new CloudComputerStore(f.database, {
      ...f.cloudOptions,
      config: { ...f.config, billing: { tax: false, plans } },
    });
    await store.checkOffer();
    return store;
  };

  it("shows each price, rejects a stale page and buys by id", async () => {
    const account = await f.createAccount();
    const order = f.purchase(account.id);
    const offers = await f.cloud.choices();
    const page = listPlans(offers, true);
    expect(page).toContain("$12.00");
    expect(page).toContain("$29.00");
    expect(page).toContain("90 GB");
    expect(page).not.toContain("price_2");
    const changed = await withPlans([first, { ...second, amountMinor: 1200 }]);
    const choice = { id: second.id, version: offers.version };
    await expect(
      changed.checkout(account.id, order.requestId, false, undefined, false, choice),
    ).rejects.toThrow("plans changed");
    expect(f.checkout).not.toHaveBeenCalled();
    await f.cloud.checkout(account.id, order.requestId, false, undefined, false, choice);
    expect(f.checkout.mock.calls[0]?.[0].priceId).toBe(second.priceId);
  });

  it("keeps the old price and lets only its owner buy it again", async () => {
    const { account, order } = await buy();
    const old = { ...first, onSale: false };
    const replaced = await withPlans([second, old]);
    expect(replaced.offer?.amountMinor).toBe(second.amountMinor);
    expect((await replaced.planFor(account.id)).amountMinor).toBe(first.amountMinor);
    f.subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    const store = await withPlans([old]);
    await store.reconcileBilling((error) => {
      throw error;
    });
    expect(store.offer).toBeNull();
    const offers = await store.choices(account.id);
    expect(offers.plans.map((p) => p.id)).toEqual([first.id]);
    const choice = { id: first.id, version: offers.version };
    const stranger = await f.createAccount();
    await expect(
      store.checkout(
        stranger.id,
        f.purchase(stranger.id).requestId,
        false,
        undefined,
        false,
        choice,
      ),
    ).rejects.toThrow();
    await store.checkout(
      account.id,
      f.purchase(account.id).requestId,
      false,
      undefined,
      false,
      choice,
    );
    expect(f.checkout.mock.calls.at(-1)?.[0].priceId).toBe(first.priceId);
  });

  it("keeps a paid computer active and reports an unknown price", async () => {
    const { order, id } = await buy();
    f.subscriptions.set(order.subscription, {
      ...order.details,
      items: {
        has_more: false,
        data: [{ quantity: 1, price: { id: "price_unknown", currency: "usd" } }],
      },
    });
    await f.cloud.reconcileBilling((error) => {
      throw error;
    });
    expect(f.billingAttention).toHaveBeenCalledWith(expect.stringContaining("price"));
    expect(
      await f.database
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirst(),
    ).toMatchObject({ billingStatus: "active", computerPlan: first });
  });

  it("allocates with the purchased numbers in the same transaction, or rolls back", async () => {
    const { account, id } = await buy();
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
      await f.cloud.checkout(account.id, purchase.requestId, false, undefined, false, {
        id: first.id,
        version: (await f.cloud.choices()).version,
      });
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
