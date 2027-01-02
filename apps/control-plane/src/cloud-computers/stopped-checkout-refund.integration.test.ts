import { accountCloudComputerCheckoutPath } from "@opensteer/control-plane-protocol";
import { beforeEach, expect, it, vi } from "vitest";
import type { ControllerRequest } from "./cloud-browser.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";

integration(
  "stopped accounts refund checkout completions instead of provisioning or renewing",
  () => {
    const controller = vi.fn(async (call: ControllerRequest): Promise<unknown> => {
      if (call.path === "/stop") return { stopped: Boolean(call.body.stopped) };
      return { url: "https://r1.h1.browsers.example/source/slot-1/" };
    });
    const f = cloudComputerFixture({
      snapshotCapacity: 2,
      personalLinux: true,
      workspaces: {
        checkPersonalLinuxCapacity: async () => true,
        setupPersonalLinux: async () => true,
        views: async () => new Map(),
        change: async () => {},
        wake: async () => {},
        verifyPermit: async () => true,
        setAccountStopped: async () => {},
        browserController: controller,
        secondBrowserController: controller,
        deviceExit: true,
      },
    });

    beforeEach(() => {
      f.stripe.refundCheckout.mockClear();
      f.stripe.cancel.mockClear();
      controller.mockClear();
    });

    it("refunds a new checkout completed after stop <accountId> without creating a computer", async () => {
      const person = await f.createAccount();
      const order = f.purchase(person.id);
      expect(
        (
          await f.requestAs(person, "POST", accountCloudComputerCheckoutPath, {
            requestId: order.requestId,
            personalLinux: true,
          })
        ).statusCode,
      ).toBe(200);

      await runCloudComputerOperator(f.cloud, ["stop", person.id]);
      expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200);

      const created = await f.database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", person.id)
        .where("tombstonedAt", "is", null)
        .executeTakeFirst();
      const attempt = await f.database
        .selectFrom("cloudComputerCheckouts")
        .select("status")
        .where("accountId", "=", person.id)
        .where("requestId", "=", order.requestId)
        .executeTakeFirstOrThrow();
      expect(created).toBeUndefined();
      expect(attempt.status).toBe("refunded");
      expect(f.stripe.refundCheckout).toHaveBeenCalledTimes(1);
      expect(f.stripe.cancel).toHaveBeenCalledTimes(1);
    });

    it("refunds a new checkout completed after browser-only stop <email> without creating a computer", async () => {
      const person = await f.createAccount();
      const order = f.purchase(person.id);
      expect(
        (
          await f.requestAs(person, "POST", accountCloudComputerCheckoutPath, {
            requestId: order.requestId,
            personalLinux: true,
          })
        ).statusCode,
      ).toBe(200);

      await runCloudComputerOperator(f.cloud, [
        "browser-only",
        "stop",
        `${person.id}@example.test`,
      ]);
      expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200);

      const created = await f.database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", person.id)
        .where("tombstonedAt", "is", null)
        .executeTakeFirst();
      const attempt = await f.database
        .selectFrom("cloudComputerCheckouts")
        .select("status")
        .where("accountId", "=", person.id)
        .where("requestId", "=", order.requestId)
        .executeTakeFirstOrThrow();
      expect(created).toBeUndefined();
      expect(attempt.status).toBe("refunded");
      expect(f.stripe.refundCheckout).toHaveBeenCalledTimes(1);
      expect(f.stripe.cancel).toHaveBeenCalledTimes(1);
    });

    it("refunds a renewal checkout completed after stop <accountId> without reactivating billing", async () => {
      const { account, order: first, id } = await f.buy();
      f.subscriptions.set(first.subscription, { ...first.details, status: "canceled" });
      expect(
        (
          await f.webhook("customer.subscription.deleted", {
            id: first.subscription,
            customer: first.customer,
            status: "canceled",
          })
        ).statusCode,
      ).toBe(200);

      const renewal = f.purchase(account.id);
      expect(
        (
          await f.requestAs(account, "POST", accountCloudComputerCheckoutPath, {
            requestId: renewal.requestId,
            personalLinux: true,
          })
        ).statusCode,
      ).toBe(200);

      await runCloudComputerOperator(f.cloud, ["stop", account.id]);
      f.stripe.refundCheckout.mockClear();
      f.stripe.cancel.mockClear();

      expect((await f.webhook("checkout.session.completed", renewal.session)).statusCode).toBe(200);

      const after = await f.database
        .selectFrom("cloudComputers")
        .select(["state", "accountStopped", "billingStatus", "stripeSubscriptionId"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const attempt = await f.database
        .selectFrom("cloudComputerCheckouts")
        .select("status")
        .where("accountId", "=", account.id)
        .where("requestId", "=", renewal.requestId)
        .executeTakeFirstOrThrow();
      expect(after).toEqual({
        state: "suspended",
        accountStopped: true,
        billingStatus: "canceled",
        stripeSubscriptionId: first.subscription,
      });
      expect(attempt.status).toBe("refunded");
      expect(f.stripe.refundCheckout).toHaveBeenCalledTimes(1);
      expect(f.stripe.cancel).toHaveBeenCalledTimes(1);
    });

    it("refuses new and replayed checkouts while suspended and finishes refunding a late payment", async () => {
      const { account, order, id } = await f.buy();
      const pass = () =>
        f.cloud.reconcileBilling((error) => {
          throw error;
        });
      f.subscriptions.set(order.subscription, { ...order.details, status: "past_due" });
      await pass();
      await f.cloud.mutate(id, "operator-suspend");
      expect(await f.cloud.show(id)).not.toHaveProperty("renewalFailed");
      f.subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
      await pass();
      expect(await f.cloud.show(id)).not.toHaveProperty("canResubscribe");
      const renewal = f.purchase(account.id);
      const checkout = () => f.cloud.checkout(account.id, renewal.requestId, true);
      await expect(checkout()).rejects.toMatchObject({ code: "forbidden" });
      await f.cloud.mutate(id, "operator-unsuspend");
      await pass();
      await checkout();
      await f.cloud.mutate(id, "operator-suspend");
      await expect(checkout()).rejects.toMatchObject({ code: "forbidden" });
      f.stripe.refundCheckout.mockResolvedValueOnce(false);
      expect((await f.webhook("checkout.session.completed", renewal.session)).statusCode).toBe(200);
      expect(f.stripe.cancel).toHaveBeenCalledWith(renewal.subscription);
      await f.cloud.mutate(id, "operator-unsuspend");
      await pass();
      expect(f.stripe.refundCheckout).toHaveBeenCalledTimes(2);
      expect(
        await f.database
          .selectFrom("cloudComputerCheckouts")
          .select("status")
          .where("requestId", "=", renewal.requestId)
          .executeTakeFirst(),
      ).toEqual({ status: "refunded" });
      expect(await f.cloud.show(id)).toMatchObject({ canResubscribe: true, status: "suspended" });
    });

    it("still fulfills a checkout normally for an unstopped account", async () => {
      const { id } = await f.buy();
      const row = await f.database
        .selectFrom("cloudComputers")
        .select(["state", "billingStatus"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(row).toEqual({ state: "active", billingStatus: "active" });
      expect(f.stripe.refundCheckout).not.toHaveBeenCalled();
    });
  },
);
