import { expect, it, vi } from "vitest";
import {
  cloudComputerFixture,
  integration,
} from "../cloud-computers/cloud-computers.test-support.js";
import { CloudComputerStore } from "../cloud-computers/store.js";
import { StripePaidCheckoutSchema, type StripeSubscription } from "../cloud-computers/stripe.js";
import { listPlans, confirmation, changesFor } from "./computer-plan-page.js";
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
  type Provider = import("../cloud-computers/workspace-provider.js").WorkspaceProvider;
  const setComputerPlan = vi.fn<NonNullable<Provider["setComputerPlan"]>>(async () => true);
  const allocateWorkspace = vi.fn<Provider["change"]>(async () => {});
  const f = cloudComputerFixture({
    workspaces: { views: async () => new Map(), change: allocateWorkspace, setComputerPlan },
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
    ).rejects.toThrow("plans changed");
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

  it("alerts on a missing or inconsistent plan without inventing limits", async () => {
    const { id } = await buy();
    for (const plan of [null, JSON.stringify(second)]) {
      f.billingAttention.mockClear();
      await f.database
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({ computerPlan: plan })
        .execute();
      await pass();
      expect(f.billingAttention).toHaveBeenCalledWith(expect.stringContaining(id));
    }
  });

  it("applies the selected plan on a completed repurchase of an allocated computer", async () => {
    const { id, account, order } = await buy();
    await f.database
      .updateTable("cloudComputers")
      .where("id", "=", id)
      .set({ workspaceAllocated: true })
      .execute();
    f.subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    await pass();
    const next = f.purchase(account.id);
    f.subscriptions.set(next.subscription, {
      ...next.details,
      items: {
        has_more: false,
        data: [{ quantity: 1, price: { id: second.priceId, currency: "usd" } }],
      },
    });
    await f.cloud.checkout(account.id, next.requestId, false, undefined, false, {
      id: second.id,
      version: (await f.cloud.choices(account.id)).version,
    });
    expect((await f.webhook("checkout.session.completed", next.session)).statusCode).toBe(200);
    const held = await f.database
      .selectFrom("cloudComputers")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(held).toMatchObject({
      computerPlan: second,
      stripePriceId: second.priceId,
      stripeSubscriptionId: next.subscription,
    });
    expect(setComputerPlan).toHaveBeenLastCalledWith(expect.anything(), id, second.includes);
  });

  it.each([true, false])(
    "leaves paid orders to the server on operator runs (stop sales %s)",
    async (stopping) => {
      const account = await f.createAccount();
      const order = f.purchase(account.id);
      await f.cloud.checkout(account.id, order.requestId, false, undefined, false, {
        id: first.id,
        version: (await f.cloud.choices()).version,
      });
      const { workspaces: _provider, ...options } = f.cloudOptions;
      const operator = new CloudComputerStore(f.database, { ...options, operator: true });
      f.stripe.findCheckout.mockResolvedValueOnce({
        id: order.session.id,
        status: "open",
        url: f.checkoutUrl,
        payment: undefined,
      });
      await pass(operator);
      expect(f.stripe.expireCheckout).not.toHaveBeenCalled();
      f.stripe.findCheckout.mockResolvedValue({
        id: order.session.id,
        status: "complete",
        url: null,
        payment: StripePaidCheckoutSchema.parse(order.session),
      });
      if (stopping) await operator.setSales(true);
      else await pass(operator);
      expect(f.stripe.refundCheckout).not.toHaveBeenCalled();
      expect(await f.cloud.listForAccount(account.id)).toEqual([]);
      await pass();
      expect(await f.cloud.listForAccount(account.id)).toHaveLength(1);
    },
  );

  it("never sells a computer from the old settings alone", async () => {
    const store = await withPlans([]);
    expect(store.offer).toBeNull();
    const { id } = await f.createAccount();
    await expect(store.checkout(id, f.purchase(id).requestId)).rejects.toThrow("not available");
    expect(f.checkout).not.toHaveBeenCalled();
  });

  it("keeps stored prices when removed and refuses to reuse a purchased id", async () => {
    const { account, order } = await buy();
    const changed = await withPlans([{ ...first, priceId: "price_new" }]);
    await expect(changed.requirePayments()).rejects.toThrow("new id");
    f.subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    const store = await withPlans([second]);
    await pass(store);
    expect((await store.choices(account.id)).plans).toContainEqual(first);
  });

  it.each(["price_unknown", second.priceId])(
    "reports unexpected %s without freezing renewals",
    async (priceId) => {
      const { order, id } = await buy();
      f.subscriptions.set(order.subscription, {
        ...order.details,
        items: {
          has_more: false,
          data: [{ quantity: 1, price: { id: priceId, currency: "usd" } }],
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
      expect(f.billingAttention).toHaveBeenCalledWith(expect.stringContaining(id));
      for (const status of ["past_due", "active", "canceled"] as const) {
        f.subscriptions.set(order.subscription, {
          ...f.subscriptions.get(order.subscription)!,
          status,
        });
        await pass();
        const held = await f.database
          .selectFrom("cloudComputers")
          .selectAll()
          .where("id", "=", id)
          .executeTakeFirstOrThrow();
        expect(Boolean(held.billingGraceUntil)).toBe(status === "past_due");
        expect(held.billingStatus).toBe(status === "canceled" ? "canceled" : "active");
        expect(held.computerPlan).toEqual(first);
      }
    },
  );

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
    expect(setComputerPlan.mock.calls.at(-1)?.[0]).toBe(allocateWorkspace.mock.calls.at(-1)?.[0]);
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

  const pass = async (store = f.cloud) => {
    await store.reconcileBilling((error) => {
      throw error;
    });
  };

  async function changing() {
    const { account, id, order } = await buy();
    const { subscription } = order;
    const now = Math.floor(+f.now / 1000);
    const end = now + 86400;
    const item = {
      id: "si_1",
      current_period_start: now - 86400,
      current_period_end: end,
      ...order.details.items.data[0]!,
    };
    let remote: StripeSubscription = {
      ...order.details,
      collection_method: "charge_automatically",
      latest_invoice: { ...order.details.latest_invoice, id: "in_first" },
      items: { has_more: false, data: [item] },
    };
    const set = (patch: Partial<StripeSubscription>) => {
      remote = { ...remote, ...patch };
      f.subscriptions.set(subscription, remote);
    };
    set({});
    await f.database
      .updateTable("cloudComputers")
      .where("id", "=", id)
      .set({ workspaceAllocated: true, renewsAt: new Date(end * 1000) })
      .execute();
    const row = () =>
      f.database
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const price = (priceId: string, start = item.current_period_start, until = end) => ({
      has_more: false,
      data: [
        {
          ...item,
          price: { id: priceId, currency: "usd" },
          current_period_start: start,
          current_period_end: until,
        },
      ],
    });
    const invoice = (priceId: string, start = now, until = end) => ({
      id: "in_" + priceId + "_" + start,
      status: "paid" as const,
      attempt_count: 1,
      billing_reason: start === now ? "subscription_update" : "subscription_cycle",
      amount_due: 600,
      currency: "usd",
      lines: {
        has_more: false,
        data: [{ period: { start, end: until }, pricing: { price_details: { price: priceId } } }],
      },
    });
    const paid = () =>
      set({
        items: price(second.priceId),
        pending_update: null,
        latest_invoice: invoice(second.priceId),
      });
    setComputerPlan.mockClear();
    f.stripe.changePlan.mockImplementation(async (input) => {
      if (input.date !== null) paid();
      else set({ items: price(input.price) });
    });
    const quote = (plan = "second") => f.cloud.planChanges.quote(account.id, id, plan);
    const confirm = (key: string) => f.cloud.planChanges.confirm(account.id, id, key);
    const change = async (plan = "second") => confirm((await quote(plan)).key);
    return {
      id,
      account,
      subscription,
      quote,
      confirm,
      change,
      row,
      now,
      end,
      price,
      invoice,
      paid,
      set,
    };
  }

  it("charges once across two tabs, at the preview instant, and ignores a late failure event", async () => {
    const c = await changing();
    const previous = await c.quote();
    const quote = await c.quote();
    expect(confirmation(c.id, quote)).toContain("$6.00");
    await expect(c.confirm(previous.key)).rejects.toThrow("changed");
    const results = await Promise.allSettled([c.confirm(quote.key), c.confirm(quote.key)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(f.stripe.changePlan).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ date: quote.date, key: quote.key }),
    );
    const event = { parent: { subscription_details: { subscription: c.subscription } } };
    await f.webhook("invoice.payment_failed", event, "evt_old");
    await f.webhook("invoice.payment_failed", event, "evt_old");
    expect((await c.row()).computerPlan).toEqual(second);
    expect(setComputerPlan).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      c.id,
      second.includes,
    );
  });

  it("shows current and next resources, credit and recurring tax terms", async () => {
    const c = await changing();
    const usage = vi.spyOn(f.cloud.workspaces!, "computerUsage").mockResolvedValueOnce({
      size: { now: { memoryGiB: 8, processors: 2 }, next: { memoryGiB: 16, processors: 4 } },
      disk: { nowGb: 60, nextGb: 90 },
      alone: { usedSeconds: 0, awakeSeconds: 0, included: 3600, resetsAt: f.now.toISOString() },
      sandbox: { usedCpuSeconds: 0, included: 7200, resetsAt: f.now.toISOString() },
    });
    const html = changesFor(c.id, await f.cloud.planChanges.view(c.account.id, c.id));
    usage.mockRestore();
    expect(html).toContain("Now · 8 GiB memory · 2 processors · 60 GB disk");
    expect(html).toContain("After Shut down and start · 16 GiB memory · 4 processors · 90 GB disk");
    f.stripe.previewPlan.mockResolvedValueOnce({ due: 0, credit: 600 });
    const review = confirmation(c.id, { ...(await c.quote()), tax: "added" });
    expect(review).toContain("Account credit applied · $6.00");
    expect(review).toContain("Tax is added");
    expect(review).toContain("Cancel any time");
    expect(review).toContain(new Date(c.end * 1000).toUTCString());
  });

  it("requires a new confirmation if the amount or period changes", async () => {
    const c = await changing();
    const quote = await c.quote();
    f.stripe.previewPlan.mockResolvedValueOnce({ due: 601, credit: 0 });
    await expect(c.confirm(quote.key)).rejects.toThrow("changed");
    c.set({ items: c.price(first.priceId, c.end, c.end + 86400) });
    await expect(c.confirm(quote.key)).rejects.toThrow("changed");
    expect(f.stripe.changePlan).not.toHaveBeenCalled();
  });

  it("recovers after Stripe changed the price but its reply was lost, even after restart", async () => {
    const c = await changing();
    f.stripe.changePlan.mockImplementationOnce(async () => {
      c.paid();
      throw new Error("lost");
    });
    await expect(c.change()).rejects.toThrow("lost");
    expect((await c.row()).computerPlan).toEqual(first);
    await pass(f.createBillingStore());
    expect((await c.row()).computerPlan).toEqual(second);
    expect(f.stripe.changePlan).toHaveBeenCalledTimes(1);
  });

  it("retries a lost request under the same name before the preview expires", async () => {
    const c = await changing();
    f.stripe.changePlan.mockRejectedValueOnce(new Error("lost"));
    await expect(c.change()).rejects.toThrow("lost");
    f.now = new Date(+f.now + 60_000);
    await pass();
    const calls = f.stripe.changePlan.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
    expect((await c.row()).computerPlan).toEqual(second);
  });

  it.each([true, false])(
    "keeps the old plan until the bank check finishes (paid %s)",
    async (paid) => {
      const c = await changing();
      const bill = c.invoice(second.priceId);
      f.stripe.changePlan.mockImplementationOnce(async () =>
        c.set({
          pending_update: { expires_at: c.end },
          latest_invoice: {
            ...bill,
            status: "open",
            hosted_invoice_url: "https://invoice.example.test/pay",
          },
        }),
      );
      await c.change();
      expect(await c.row()).toMatchObject({ stripePriceId: first.priceId, computerPlan: first });
      expect(changesFor(c.id, await f.cloud.planChanges.view(c.account.id, c.id))).toContain(
        "https://invoice.example.test/pay",
      );
      await expect(c.quote()).rejects.toThrow();
      await pass();
      expect(setComputerPlan).not.toHaveBeenCalled();
      if (paid) {
        c.set({ pending_update: null, latest_invoice: bill });
        await f.webhook("invoice.paid", {
          parent: { subscription_details: { subscription: c.subscription } },
        });
        expect((await c.row()).computerPlan).toEqual(first);
        expect(setComputerPlan).not.toHaveBeenCalled();
        c.paid();
      } else c.set({ pending_update: null, latest_invoice: { ...bill, status: "void" } });
      await f.webhook(
        paid
          ? "customer.subscription.pending_update_applied"
          : "customer.subscription.pending_update_expired",
        { id: c.subscription },
      );
      expect(await c.row()).toMatchObject({
        computerPlan: paid ? second : first,
        stripePriceId: paid ? second.priceId : first.priceId,
        planChange: null,
      });
      expect(f.stripe.changePlan).toHaveBeenCalledTimes(1);
    },
  );

  async function pending(due = 600) {
    const c = await changing();
    const bill = {
      ...c.invoice(second.priceId),
      amount_due: due,
      status: "open" as const,
      hosted_invoice_url: "https://invoice.example.test/pay",
    };
    f.stripe.changePlan.mockImplementationOnce(async () =>
      c.set({ pending_update: { expires_at: c.end - 3600 }, latest_invoice: bill }),
    );
    const quote = await c.quote();
    await c.confirm(quote.key);
    return { ...c, bill, key: quote.key };
  }

  it.each(["cancel", "subscription", "stop", "suspend", "grace", "delete"] as const)(
    "voids only the open upgrade on %s",
    async (action) => {
      const c = await pending();
      const html = changesFor(c.id, await f.cloud.planChanges.view(c.account.id, c.id));
      expect(html).toContain("Cancel this change");
      expect(html).toContain(new Date((c.end - 3600) * 1000).toUTCString());
      if (action === "cancel") await f.cloud.planChanges.cancel(c.account.id, c.id, c.key);
      else if (action === "subscription" || action === "grace") {
        c.set(action === "subscription" ? { cancel_at_period_end: true } : { status: "past_due" });
        await pass();
      } else if (action === "stop") {
        f.cloud.workspaces!.setAccountStopped = async () => {};
        await f.cloud.setAccountStopped(c.account.id, true);
      } else await f.cloud.mutate(c.id, action);
      expect(f.stripe.voidPlanInvoice).toHaveBeenCalledExactlyOnceWith(c.bill.id);
      expect((await c.row()).planChange).toBeNull();
      expect(f.stripe.refundPlanInvoice).not.toHaveBeenCalled();
    },
  );

  it("alerts on a different invoice amount and withholds its payment link", async () => {
    const c = await pending(601);
    expect(f.billingAttention).toHaveBeenCalledWith(expect.stringContaining(c.id));
    expect(changesFor(c.id, await f.cloud.planChanges.view(c.account.id, c.id))).not.toContain(
      c.bill.hosted_invoice_url,
    );
    expect(await f.cloud.operatorShow(c.id)).toMatchObject({
      planChange: { stage: "pending", target: second.id },
    });
  });

  it("keeps an entitled payment racing cancellation", async () => {
    const c = await pending();
    c.paid();
    await f.cloud.planChanges.cancel(c.account.id, c.id, c.key);
    expect((await c.row()).computerPlan).toEqual(second);
    expect(f.stripe.refundPlanInvoice).not.toHaveBeenCalled();
  });

  it("refunds an upgrade paid during suspension, then restores its previous price", async () => {
    const c = await pending();
    f.stripe.voidPlanInvoice.mockImplementationOnce(async () => {
      c.paid();
      throw new Error("already paid");
    });
    await f.cloud.mutate(c.id, "suspend");
    await pass(f.createBillingStore());
    await pass();
    expect(f.stripe.refundPlanInvoice).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: c.bill.id }),
    );
    expect(f.stripe.changePlan.mock.calls.at(-1)?.[0]).toMatchObject({
      date: null,
      price: first.priceId,
    });
    expect(f.billingAttention).toHaveBeenCalledWith(expect.stringContaining(c.id));
    expect(await c.row()).toMatchObject({ planChange: null, computerPlan: first });
  });

  it("recognizes the restored price after the reply was lost", async () => {
    const c = await pending();
    c.paid();
    f.stripe.changePlan.mockImplementationOnce(async () => {
      c.set({ items: c.price(first.priceId) });
      throw new Error("lost");
    });
    await f.cloud.mutate(c.id, "suspend");
    expect((await c.row()).planChange?.stage).toBe("restoring");
    await pass();
    expect((await c.row()).planChange).toBeNull();
    expect(f.stripe.refundPlanInvoice).toHaveBeenCalledTimes(1);
    expect(f.stripe.changePlan).toHaveBeenCalledTimes(2);
  });

  it("remembers the refund when payment is reported before the item changes", async () => {
    const c = await pending();
    c.set({ latest_invoice: c.invoice(second.priceId) });
    await f.cloud.mutate(c.id, "suspend");
    expect((await c.row()).planChange?.stage).toBe("refunded");
    c.paid();
    await pass(f.createBillingStore());
    expect(f.stripe.refundPlanInvoice).toHaveBeenCalledTimes(1);
    expect(f.stripe.changePlan.mock.calls.at(-1)?.[0]).toMatchObject({
      date: null,
      price: first.priceId,
    });
    expect((await c.row()).planChange).toBeNull();
  });

  it("finds the paid upgrade behind a later draft renewal on a reordered failure event", async () => {
    const c = await pending();
    c.paid();
    c.set({
      latest_invoice: { ...c.invoice(second.priceId, c.end, c.end + 86400), status: "draft" },
    });
    f.stripe.planInvoices.mockResolvedValueOnce([c.invoice(second.priceId)]);
    await f.webhook("invoice.payment_failed", {
      parent: { subscription_details: { subscription: c.subscription } },
    });
    expect(f.stripe.planInvoices).toHaveBeenCalledWith(c.subscription, c.now, c.bill.id);
    expect((await c.row()).computerPlan).toEqual(second);
  });

  it("does not retry an expired request, and permits a change after a void renewal", async () => {
    const c = await changing();
    c.set({
      latest_invoice: { ...c.invoice(first.priceId, c.now - 86400, c.end), status: "void" },
    });
    f.stripe.changePlan.mockRejectedValueOnce(new Error("lost"));
    await expect(c.change()).rejects.toThrow("lost");
    f.now = new Date(+f.now + 301000);
    await pass();
    expect((await c.row()).planChange).toBeNull();
    expect(f.stripe.changePlan).toHaveBeenCalledTimes(1);
  });

  it("allows a decrease and undo while sales are stopped, checking for archived prices first", async () => {
    const c = await changing();
    await c.change();
    await f.cloud.setSales(true);
    f.stripe.validateOffer.mockRejectedValueOnce(new Error("archived"));
    await expect(c.quote(first.id)).rejects.toThrow("restore your current price");
    await c.change(first.id);
    await c.change(second.id);
    expect((await c.row()).nextPlan).toBeNull();
    expect(f.stripe.changePlan.mock.calls.map(([v]) => v.date)).toEqual([c.now, null, null]);
  });

  it("requires a free undo before a further upgrade", async () => {
    const c = await changing();
    await c.change();
    await c.change(first.id);
    const third = {
      ...second,
      id: "third",
      priceId: "price_3",
      amountMinor: first.amountMinor + second.amountMinor,
    };
    const store = await withPlans([first, second, third]);
    await expect(store.planChanges.quote(c.account.id, c.id, third.id)).rejects.toThrow("changed");
    await c.change(second.id);
    f.stripe.changePlan.mockImplementationOnce(async () =>
      c.set({ latest_invoice: c.invoice(third.priceId), items: c.price(third.priceId) }),
    );
    const quote = await store.planChanges.quote(c.account.id, c.id, third.id);
    await store.planChanges.confirm(c.account.id, c.id, quote.key);
    expect((await c.row()).computerPlan).toEqual(third);
    expect(f.stripe.changePlan.mock.calls.map(([v]) => v.date)).toEqual([c.now, null, null, c.now]);
  });

  it("keeps the larger allowance until renewal and can undo a decrease for free", async () => {
    const c = await changing();
    await c.change();
    await c.change(first.id);
    expect(await c.row()).toMatchObject({
      computerPlan: second,
      stripePriceId: first.priceId,
      nextPlan: { at: c.end, plan: first },
    });
    await c.change(second.id);
    expect(await c.row()).toMatchObject({
      computerPlan: second,
      stripePriceId: second.priceId,
      nextPlan: null,
    });
    await c.change(first.id);
    expect(f.stripe.changePlan.mock.calls.map(([v]) => v.date)).toEqual([c.now, null, null, null]);
    f.now = new Date(c.end * 1000 - 1);
    await pass();
    expect((await c.row()).computerPlan).toEqual(second);
    f.now = new Date(c.end * 1000);
    c.set({
      items: c.price(first.priceId, c.end, c.end + 86400),
      latest_invoice: c.invoice(first.priceId, c.end, c.end + 86400),
    });
    await pass();
    expect(await c.row()).toMatchObject({ computerPlan: first, nextPlan: null });
    expect(setComputerPlan).toHaveBeenCalledTimes(2);
    expect(setComputerPlan).toHaveBeenLastCalledWith(expect.anything(), c.id, first.includes);
  });

  it("honors the larger price if Stripe renewed it while changing down", async () => {
    const c = await changing();
    await c.change();
    f.stripe.changePlan.mockImplementationOnce(async () => {
      f.now = new Date(c.end * 1000);
      c.set({
        items: c.price(first.priceId, c.end, c.end + 86400),
        latest_invoice: c.invoice(second.priceId, c.end, c.end + 86400),
      });
    });
    await c.change(first.id);
    await pass();
    expect(await c.row()).toMatchObject({ computerPlan: second, nextPlan: { at: c.end + 86400 } });
  });

  it("does not grant a larger plan for a renewal paid at the smaller price during an undo", async () => {
    const c = await changing();
    await c.change();
    await c.change(first.id);
    expect((await f.cloud.planFor(c.account.id)).amountMinor).toBe(first.amountMinor);
    f.stripe.changePlan.mockImplementationOnce(async () => {
      f.now = new Date(c.end * 1000);
      c.set({
        items: c.price(second.priceId, c.end, c.end + 86400),
        latest_invoice: c.invoice(first.priceId, c.end, c.end + 86400),
      });
    });
    await c.change(second.id);
    expect(await c.row()).toMatchObject({
      computerPlan: first,
      nextPlan: { plan: second, at: c.end + 86400 },
    });
    f.now = new Date((c.end + 86400) * 1000);
    await pass();
    expect((await c.row()).computerPlan).toEqual(first);
    c.set({
      items: c.price(second.priceId, c.end + 86400, c.end + 172800),
      latest_invoice: c.invoice(second.priceId, c.end + 86400, c.end + 172800),
    });
    await pass();
    expect((await c.row()).computerPlan).toEqual(second);
  });

  it("keeps a paid change pending if the workspace write rolls back", async () => {
    const c = await changing();
    setComputerPlan.mockResolvedValueOnce(false);
    await expect(c.change()).rejects.toThrow("plan");
    expect((await c.row()).computerPlan).toEqual(first);
    await pass();
    expect((await c.row()).computerPlan).toEqual(second);
    expect(f.stripe.changePlan).toHaveBeenCalledTimes(1);
  });

  it("checks cancellation, pause, grace and deletion before taking payment", async () => {
    const c = await changing();
    const quote = await c.quote();
    c.set({ cancel_at_period_end: true });
    await expect(c.confirm(quote.key)).rejects.toThrow();
    c.set({ cancel_at_period_end: false, pause_collection: { behavior: "void" } });
    await expect(c.confirm(quote.key)).rejects.toThrow();
    c.set({ pause_collection: null });
    const write = f.database.updateTable("cloudComputers").where("id", "=", c.id);
    await write.set({ billingGraceUntil: new Date(c.end * 1000) }).execute();
    await expect(c.confirm(quote.key)).rejects.toThrow();
    await write.set({ billingGraceUntil: null, deletionRequestedAt: f.now }).execute();
    await expect(c.confirm(quote.key)).rejects.toThrow();
    expect(f.stripe.changePlan).not.toHaveBeenCalled();
  });
});
