import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { ControlPlaneAccountIdSchema } from "@opensteer/control-plane-protocol";
import { expect, it, vi } from "vitest";
import { givenBilling } from "./given.js";
import {
  CloudComputerStripe,
  StripePaidCheckoutSchema,
  decodeStripeEvent,
  subscriptionRenewal,
  verifyStripeSignature,
} from "./stripe.js";

const key = "sk_test_fake_secret_never_log";
const webhookSecret = "whsec_test_only";
const timestamp = 1_800_000_000;
const raw = Buffer.from(
  '{"id":"evt_1","type":"invoice.paid","data":{"object":{"parent":{"subscription_details":{"subscription":"sub_1"}}}}}',
);
const digest = createHmac("sha256", webhookSecret)
  .update(`${timestamp}.`)
  .update(raw)
  .digest("hex");

it.each([
  {
    name: "valid",
    header: `t=${timestamp},v1=${digest}`,
    secret: webhookSecret,
    now: timestamp,
    valid: true,
  },
  {
    name: "wrong secret",
    header: `t=${timestamp},v1=${digest}`,
    secret: "other",
    now: timestamp,
    valid: false,
  },
  {
    name: "stale",
    header: `t=${timestamp},v1=${digest}`,
    secret: webhookSecret,
    now: timestamp + 301,
    valid: false,
  },
  {
    name: "future",
    header: `t=${timestamp},v1=${digest}`,
    secret: webhookSecret,
    now: timestamp - 301,
    valid: false,
  },
  {
    name: "rotation",
    header: `t=${timestamp},v1=${"0".repeat(64)},v1=${digest}`,
    secret: webhookSecret,
    now: timestamp,
    valid: true,
  },
])("handles a $name Stripe signature", ({ header, secret, now, valid }) => {
  expect(verifyStripeSignature(raw, header, secret, now * 1000)).toBe(valid);
  expect(
    verifyStripeSignature(Buffer.concat([raw, Buffer.from(" ")]), header, secret, now * 1000),
  ).toBe(false);
});

it("reads the invoice subscription from the current Stripe shape", () => {
  expect(decodeStripeEvent(raw)).toEqual({
    id: "evt_1",
    type: "invoice.paid",
    operation: "billing",
    subscriptionId: "sub_1",
  });
});

it("takes no billing id of a given computer from outside", () => {
  const { stripeSubscriptionId: id } = givenBilling();
  for (const event of [
    { type: "invoice.paid", data: { object: { subscription: id } } },
    { type: "customer.subscription.deleted", data: { object: { id } } },
  ]) {
    const decode = (text: string) => decodeStripeEvent(Buffer.from(text));
    const text = JSON.stringify({ id: "evt_1", ...event });
    expect(() => decode(text)).toThrow("Invalid Stripe event");
    expect(decode(text.replaceAll(id, "sub_1"))).toMatchObject({ subscriptionId: "sub_1" });
  }
});

it("sends form-encoded Checkout and Billing Portal requests and redacts Stripe failures", async () => {
  const accountId = ControlPlaneAccountIdSchema.parse("acct_00000000-0000-4000-8000-000000000001");
  const requestId = "00000000-0000-4000-8000-000000000001";
  const requests: {
    path: string | undefined;
    method: string | undefined;
    authorization: string | undefined;
    contentType: string | undefined;
    idempotency: unknown;
    fields: Record<string, string>;
  }[] = [];
  const stderr = vi.spyOn(console, "error");
  const stdout = vi.spyOn(console, "log");
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of req) chunks.push(chunk);
      requests.push({
        path: req.url,
        method: req.method,
        authorization: req.headers.authorization,
        contentType: req.headers["content-type"],
        idempotency: req.headers["idempotency-key"],
        fields: Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString())),
      });
      res.setHeader("content-type", "application/json");
      if (requests.length === 3) {
        res.writeHead(401).end(JSON.stringify({ error: { message: key } }));
      } else if (requests.length === 4) {
        res.end(JSON.stringify({ url: key }));
      } else {
        res.end(
          JSON.stringify({ id: "cs_test_checkout", url: "https://billing.stripe.test/session" }),
        );
      }
    })().catch((error: unknown) => {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fake Stripe address");
    const stripe = new CloudComputerStripe({
      key,
      baseUrl: new URL(`http://127.0.0.1:${address.port}/v1/`),
      returnUrl: new URL("https://account.example.test"),
    });
    await stripe.checkout({
      accountId,
      requestId,
      customer: "cus_1",
      priceId: "price_1",
    });
    await stripe.portal("cus_1");
    for (const operation of [
      () => stripe.portal("cus_1"),
      () =>
        stripe.checkout({
          accountId,
          requestId,
          customer: "cus_1",
          priceId: "price_1",
        }),
    ]) {
      const error = await operation().catch((err: unknown) => err);
      expect(error).toBeInstanceOf(Error);
      expect(String(error)).not.toContain(key);
      expect(JSON.stringify(error)).not.toContain(key);
    }
    expect(requests[0]).toMatchObject({
      path: "/v1/checkout/sessions",
      method: "POST",
      contentType: expect.stringContaining("application/x-www-form-urlencoded"),
      authorization: `Bearer ${key}`,
      idempotency: `cloud-computer:${accountId}:${requestId}`,
      fields: {
        mode: "subscription",
        "allowed_payment_method_types[0]": "card",
        payment_method_collection: "always",
        billing_address_collection: "required",
        "line_items[0][price]": "price_1",
        "line_items[0][quantity]": "1",
        client_reference_id: accountId,
        "metadata[account_id]": accountId,
        "metadata[request_id]": requestId,
        "subscription_data[metadata][account_id]": accountId,
        "subscription_data[metadata][request_id]": requestId,
        success_url: "https://account.example.test/?checkout=00000000-0000-4000-8000-000000000001",
        cancel_url: "https://account.example.test/",
      },
    });
    expect(requests[0]?.fields).toMatchObject({
      customer: "cus_1",
      "adaptive_pricing[enabled]": "false",
    });
    expect(requests[0]?.fields).not.toHaveProperty("automatic_tax[enabled]");
    expect(requests[0]?.fields).not.toHaveProperty("payment_method_types[0]");
    expect(requests[0]?.fields).not.toHaveProperty("expires_at");
    expect(requests[1]).toMatchObject({
      path: "/v1/billing_portal/sessions",
      method: "POST",
      fields: { customer: "cus_1", return_url: "https://account.example.test/" },
    });
    expect(stderr).not.toHaveBeenCalled();
    expect(stdout).not.toHaveBeenCalled();
  } finally {
    stderr.mockRestore();
    stdout.mockRestore();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

it("returns a Checkout and Billing Portal to the address the call names", async () => {
  const fields: Record<string, string>[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of req) chunks.push(chunk);
      fields.push(Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString())));
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ id: "cs_test_checkout", url: "https://billing.stripe.test/session" }),
      );
    })().catch((error: unknown) => {
      res.destroy(error instanceof Error ? error : new Error(String(error)));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing fake Stripe address");
    const stripe = new CloudComputerStripe({
      key,
      baseUrl: new URL(`http://127.0.0.1:${address.port}/v1/`),
      returnUrl: new URL("https://account.example.test"),
    });
    const pages = new URL("https://opensteer.example.test/cloud-computer");
    await stripe.checkout({
      accountId: ControlPlaneAccountIdSchema.parse("acct_00000000-0000-4000-8000-000000000001"),
      requestId: "00000000-0000-4000-8000-000000000001",
      customer: "cus_1",
      priceId: "price_1",
      returnUrl: pages,
    });
    await stripe.portal("cus_1", pages);
    expect(fields[0]).toMatchObject({
      success_url:
        "https://opensteer.example.test/cloud-computer?checkout=00000000-0000-4000-8000-000000000001",
      cancel_url: "https://opensteer.example.test/cloud-computer",
    });
    expect(fields[1]).toMatchObject({
      return_url: "https://opensteer.example.test/cloud-computer",
    });
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});

it("validates the configured recurring offer and issues an immediate Stripe cancellation", async () => {
  const provider = vi.spyOn(globalThis, "fetch");
  const actual = {
    id: "price_1",
    active: true,
    currency: "usd",
    unit_amount: 2900,
    recurring: { interval: "month", interval_count: 1, usage_type: "licensed" },
  };
  let taxStatus = "pending";
  try {
    provider.mockImplementation(async (input, options) => {
      const url = new URL(String(input));
      if (url.pathname === "/v1/prices/price_1") return Response.json(actual);
      if (url.pathname === "/v1/tax/settings") return Response.json({ status: taxStatus });
      expect(url.pathname).toBe("/v1/subscriptions/sub_1");
      expect(url.searchParams.get("invoice_now")).toBe("false");
      expect(url.searchParams.get("prorate")).toBe("false");
      expect(options?.method).toBe("DELETE");
      return Response.json({ id: "sub_1", status: "canceled" });
    });
    const stripe = new CloudComputerStripe({
      key,
      returnUrl: new URL("https://account.example.test"),
    });
    const wanted = {
      name: "Cloud Computer",
      amountMinor: 2900,
      currency: "usd",
      interval: "month" as const,
    };
    await expect(stripe.validateOffer("price_1", wanted)).resolves.toBeUndefined();
    for (const patch of [{ amountMinor: 1 }, { currency: "cad" }, { interval: "year" as const }])
      await expect(stripe.validateOffer("price_1", { ...wanted, ...patch })).rejects.toThrow(
        "does not match",
      );
    const taxed = (tax: "added" | "included") =>
      new CloudComputerStripe({ key, returnUrl: new URL("https://account.example.test"), tax });
    await expect(taxed("added").validateOffer("price_1", wanted)).rejects.toThrow("how tax");
    Object.assign(actual, { tax_behavior: "inclusive" });
    await expect(taxed("added").validateOffer("price_1", wanted)).rejects.toThrow("how tax");
    await expect(taxed("included").validateOffer("price_1", wanted)).rejects.toThrow("not ready");
    taxStatus = "active";
    await expect(taxed("included").validateOffer("price_1", wanted)).resolves.toBeUndefined();
    await expect(stripe.cancel("sub_1")).resolves.toBeUndefined();
  } finally {
    provider.mockRestore();
  }
});

it("reads renewal from the subscription item and omits scheduled cancellation", async () => {
  const periodEnd = 1_800_000_000;
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({
      id: "sub_renews",
      customer: "cus_renews",
      status: "active",
      latest_invoice: { status: "paid", attempt_count: 1 },
      metadata: {},
      current_period_end: periodEnd - 30,
      items: {
        has_more: false,
        data: [
          {
            id: "si_renews",
            quantity: 1,
            price: { id: "price_1", currency: "usd" },
            current_period_end: periodEnd,
          },
        ],
      },
    }),
  );
  try {
    const stripe = new CloudComputerStripe({
      key,
      returnUrl: new URL("https://account.example.test"),
    });
    const subscription = await stripe.subscription("sub_renews");
    expect(subscriptionRenewal(subscription, "active")).toEqual(new Date(periodEnd * 1000));
    expect(subscriptionRenewal(subscription, "past_due")).toBeNull();
    expect(
      subscriptionRenewal({ ...subscription, cancel_at_period_end: true }, "active"),
    ).toBeNull();
    expect(subscriptionRenewal({ ...subscription, cancel_at: periodEnd - 1 }, "active")).toBeNull();
    expect(
      subscriptionRenewal({ ...subscription, items: { has_more: false, data: [] } }, "active"),
    ).toBeNull();
  } finally {
    provider.mockRestore();
  }
});

it("uses an attempt's fixed Checkout expiry and rereads a Session when expiry loses the race", async () => {
  const id = ControlPlaneAccountIdSchema.parse("acct_00000000-0000-4000-8000-000000000001");
  const requestId = "00000000-0000-4000-8000-000000000001";
  const payment = {
    id: "cs_test_attempt",
    status: "complete",
    url: null,
    mode: "subscription",
    client_reference_id: id,
    metadata: { account_id: id, request_id: requestId },
    payment_status: "paid",
    invoice: "in_attempt",
    currency: "usd",
    subscription: "sub_attempt",
    customer: "cus_attempt",
  };
  const calls: Array<{
    path: string;
    method: string | undefined;
    form: URLSearchParams;
    headers: Headers;
  }> = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push({
      path,
      method: init?.method,
      form: new URLSearchParams(String(init?.body ?? "")),
      headers: new Headers(init?.headers),
    });
    if (path.endsWith("/expire")) return Response.json({}, { status: 400 });
    return path.endsWith("/cs_test_attempt")
      ? Response.json(payment)
      : Response.json({ id: "cs_test_attempt", url: "https://checkout.example.test/session" });
  });
  try {
    const stripe = new CloudComputerStripe({
      key,
      returnUrl: new URL("https://account.example.test"),
    });
    const attempt = {
      accountId: id,
      requestId,
      customer: "cus_1",
      priceId: "price_1",
      expiresAt: new Date(timestamp * 1000),
    };
    await stripe.checkout(attempt);
    await stripe.checkout(attempt);
    expect(calls[0]?.form.get("expires_at")).toBe(String(timestamp));
    expect(calls[0]?.headers.get("idempotency-key")).toBe(`cloud-computer:${id}:${requestId}`);
    expect(calls[1]).toEqual(calls[0]);
    expect(await stripe.expireCheckout("cs_test_attempt")).toMatchObject({
      status: "complete",
      payment: { invoice: "in_attempt" },
    });
    expect(calls.slice(2).map(({ path, method }) => [path, method])).toEqual([
      ["/v1/checkout/sessions/cs_test_attempt/expire", "POST"],
      ["/v1/checkout/sessions/cs_test_attempt", "GET"],
    ]);
  } finally {
    provider.mockRestore();
  }
});

it("refunds the Checkout invoice payment and waits for Stripe's confirmed refund", async () => {
  const refund = {
    id: "re_attempt",
    amount: 2900,
    status: "pending",
    metadata: { opensteer_invoice_payment: "inpay_attempt" },
  };
  let existing: object[] = [];
  const sent = vi.fn();
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/invoice_payments") {
      expect(url.searchParams.get("invoice")).toBe("in_attempt");
      return Response.json({
        has_more: false,
        data: [
          {
            id: "inpay_attempt",
            status: "paid",
            amount_paid: 2900,
            payment: { type: "payment_intent", payment_intent: "pi_attempt" },
          },
        ],
      });
    }
    expect(url.pathname).toBe("/v1/refunds");
    if (init?.method === "GET") {
      expect(url.searchParams.get("payment_intent")).toBe("pi_attempt");
      return Response.json({ has_more: false, data: existing });
    }
    sent(
      Object.fromEntries(new URLSearchParams(String(init?.body))),
      new Headers(init?.headers).get("idempotency-key"),
    );
    existing = [refund];
    return Response.json(refund);
  });
  try {
    const stripe = new CloudComputerStripe({
      key,
      returnUrl: new URL("https://account.example.test"),
    });
    const checkout = StripePaidCheckoutSchema.parse({
      id: "cs_attempt",
      mode: "subscription",
      customer: "cus_attempt",
      subscription: "sub_attempt",
      currency: "usd",
      payment_status: "paid",
      invoice: "in_attempt",
      client_reference_id: "acct_00000000-0000-4000-8000-000000000001",
      metadata: {
        account_id: "acct_00000000-0000-4000-8000-000000000001",
        request_id: "00000000-0000-4000-8000-000000000001",
      },
    });
    await expect(stripe.refundCheckout(checkout)).resolves.toBe(false);
    await expect(stripe.refundCheckout(checkout)).resolves.toBe(false);
    existing = [{ ...refund, status: "succeeded" }];
    await expect(stripe.refundCheckout(checkout)).resolves.toBe(true);
    expect(sent).toHaveBeenCalledExactlyOnceWith(
      {
        payment_intent: "pi_attempt",
        amount: "2900",
        "metadata[opensteer_invoice_payment]": "inpay_attempt",
      },
      expect.stringMatching(/^cloud-computer-refund:inpay_attempt:first:\d{4}-\d\d-\d\dT\d\d$/u),
    );
  } finally {
    provider.mockRestore();
  }
});

it("opens only the validated dedicated portal configuration with the call's return URL", async () => {
  const features = {
    customer_update: { enabled: false },
    invoice_history: { enabled: false },
    subscription_update: { enabled: false },
    payment_method_update: { enabled: true },
    subscription_cancel: { enabled: true },
  };
  const configuration = { id: "bpc_cloud", active: true, is_default: false, features };
  const portal = vi.fn();
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/billing_portal/configurations/bpc_cloud")
      return Response.json(configuration);
    expect(url.pathname).toBe("/v1/billing_portal/sessions");
    portal(Object.fromEntries(new URLSearchParams(String(init?.body))));
    return Response.json({ url: "https://billing.example.test" });
  });
  try {
    const stripe = new CloudComputerStripe({
      key,
      returnUrl: new URL("https://account.example.test"),
    });
    await expect(stripe.validatePortal("bpc_cloud")).resolves.toBeUndefined();
    await stripe.portal(
      "cus_attempt",
      new URL("https://pages.example.test/cloud-computer"),
      "bpc_cloud",
    );
    expect(portal).toHaveBeenCalledExactlyOnceWith({
      customer: "cus_attempt",
      configuration: "bpc_cloud",
      return_url: "https://pages.example.test/cloud-computer",
    });
    features.invoice_history.enabled = true;
    await expect(stripe.validatePortal("bpc_cloud")).rejects.toThrow("unsupported changes");
    features.invoice_history.enabled = false;
    features.subscription_cancel.enabled = false;
    await expect(stripe.validatePortal("bpc_cloud")).rejects.toThrow("unsupported changes");
    features.subscription_cancel.enabled = true;
    configuration.is_default = true;
    await expect(stripe.validatePortal("bpc_cloud")).rejects.toThrow("unsupported changes");
    configuration.is_default = false;
    features.subscription_update.enabled = true;
    await expect(stripe.validatePortal("bpc_cloud")).rejects.toThrow("unsupported changes");
  } finally {
    provider.mockRestore();
  }
});

it("finds an ambiguous Checkout beyond the first twenty pages", async () => {
  const accountId = ControlPlaneAccountIdSchema.parse("acct_00000000-0000-4000-8000-000000000001");
  const requestId = "00000000-0000-4000-8000-000000000001";
  let page = 0;
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    expect(url.searchParams.get("created[lte]")).toBe(String(timestamp + 3600));
    if (page) expect(url.searchParams.get("starting_after")).toBe(`cs_page_${page}`);
    page++;
    return Response.json({
      has_more: page < 21,
      data: [
        {
          id: `cs_page_${page}`,
          status: "open",
          url: "https://checkout.example.test/session",
          metadata: page === 21 ? { account_id: accountId, request_id: requestId } : {},
        },
      ],
    });
  });
  try {
    const stripe = new CloudComputerStripe({
      key,
      returnUrl: new URL("https://account.example.test"),
    });
    await expect(
      stripe.findCheckout({
        accountId,
        requestId,
        sessionId: null,
        createdAt: new Date(timestamp * 1000),
        expiresAt: new Date((timestamp + 3600) * 1000),
      }),
    ).resolves.toMatchObject({ id: "cs_page_21", status: "open" });
    expect(page).toBe(21);
  } finally {
    provider.mockRestore();
  }
});

it("deletes a customer whose only subscriptions are cancelled, once, and keeps one with another", async () => {
  const customers: Record<string, { deleted?: boolean }> = { cus_idle: {}, cus_live: {} };
  // Without a status, Stripe lists the subscriptions on the customer that are not cancelled.
  const live: Record<string, { id: string; status: string }[]> = {
    cus_idle: [{ id: "sub_expired", status: "incomplete_expired" }],
    cus_live: [{ id: "sub_other", status: "past_due" }],
  };
  const calls: string[] = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/v1/subscriptions") {
      const customer = url.searchParams.get("customer")!;
      expect(url.searchParams.has("status")).toBe(false);
      calls.push(`${method} subscriptions ${customer}`);
      return Response.json({ has_more: false, data: live[customer] });
    }
    const id = url.pathname.replace("/v1/customers/", "");
    calls.push(`${method} ${id}`);
    if (method === "DELETE") customers[id]!.deleted = true;
    return Response.json({ id, ...(customers[id]!.deleted ? { deleted: true } : {}) });
  });
  try {
    const stripe = new CloudComputerStripe({
      key,
      returnUrl: new URL("https://account.example.test"),
    });
    await stripe.deleteIdleCustomer("cus_idle");
    await stripe.deleteIdleCustomer("cus_idle");
    await stripe.deleteIdleCustomer("cus_live");
    expect(calls).toEqual([
      "GET cus_idle",
      "GET subscriptions cus_idle",
      "DELETE cus_idle",
      "GET cus_idle",
      "GET cus_live",
      "GET subscriptions cus_live",
    ]);
    expect(customers).toEqual({ cus_idle: { deleted: true }, cus_live: {} });
  } finally {
    provider.mockRestore();
  }
});

it("makes, finds and looks up an Account's customer, and asks for tax where it is set", async () => {
  const accountId = ControlPlaneAccountIdSchema.parse("acct_00000000-0000-4000-8000-000000000001");
  let email: string | null = null;
  let deleted = false;
  const requests: { method: string; path: string; key: string | null; fields: object }[] = [];
  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push({
      method: init?.method ?? "GET",
      path: url.pathname,
      key: new Headers(init?.headers).get("idempotency-key"),
      fields: Object.fromEntries(
        init?.body instanceof URLSearchParams ? init.body : url.searchParams,
      ),
    });
    return Response.json(
      url.pathname.endsWith("/search")
        ? { data: [{ id: "cus_found" }] }
        : url.pathname.endsWith("/sessions")
          ? { id: "cs_1", url: "https://checkout.stripe.test/pay" }
          : { id: "cus_made", email, ...(deleted ? { deleted } : {}) },
    );
  });
  try {
    const stripe = new CloudComputerStripe({
      key,
      returnUrl: new URL("https://account.example.test"),
      tax: "added",
    });
    expect(await stripe.createCustomer({ accountId, requestKey: "r1" })).toBe("cus_made");
    expect(requests[0]).toMatchObject({
      method: "POST",
      path: "/v1/customers",
      key: "account-customer:r1",
      // Nothing that can change before a repeat, which Stripe would then refuse.
      fields: { "metadata[account_id]": accountId },
    });
    expect(await stripe.keepCustomer("cus_made", "a@example.test")).toBe(true);
    expect(requests.at(-1)).toMatchObject({ method: "POST", fields: { email: "a@example.test" } });
    const before = requests.length;
    email = "a@example.test";
    expect(await stripe.keepCustomer("cus_made", email)).toBe(true);
    expect(requests).toHaveLength(before + 1);
    deleted = true;
    expect(await stripe.keepCustomer("cus_made", email)).toBe(false);
    expect(await stripe.findCustomers(accountId)).toEqual(["cus_found"]);
    expect(requests.at(-1)?.fields).toMatchObject({
      query: `metadata['account_id']:'${accountId}'`,
    });
    await stripe.checkout({
      accountId,
      customer: "cus_made",
      priceId: "price_1",
      requestId: "00000000-0000-4000-8000-000000000001",
    });
    expect(requests.at(-1)?.fields).toMatchObject({
      customer: "cus_made",
      "automatic_tax[enabled]": "true",
      billing_address_collection: "required",
      "customer_update[address]": "auto",
    });
  } finally {
    provider.mockRestore();
  }
});

it("previews the same item and instant and sends only pending-update fields for an upgrade", async () => {
  const stripe = new CloudComputerStripe({
    key,
    returnUrl: new URL("https://account.example.test"),
  });
  const input = { subscription: "sub_1", item: "si_1", price: "price_2", date: timestamp };
  const preview = (proration: boolean) =>
    Response.json({
      total: 700,
      starting_balance: -100,
      currency: "usd",
      amount_due: 600,
      lines: {
        has_more: false,
        data: [
          {
            pricing: { price_details: { price: input.price } },
            period: { start: timestamp, end: timestamp + 600 },
            parent: { subscription_item_details: { proration } },
          },
        ],
      },
    });
  const provider = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(preview(true))
    .mockResolvedValueOnce(preview(false))
    .mockImplementation(async () =>
      Response.json({ id: input.item, subscription: input.subscription }),
    );
  try {
    await expect(
      stripe.previewPlan({ ...input, currency: "usd", automaticTax: true }),
    ).resolves.toEqual({ due: 600, credit: 100 });
    await expect(stripe.previewPlan({ ...input, currency: "usd" })).rejects.toThrow("amount");
    await stripe.changePlan({ ...input, key: "up" });
    await stripe.changePlan({ ...input, key: "down", price: "price_1", date: null });
    const requests = provider.mock.calls.map(([url, init]) => ({
      path: new URL(String(url)).pathname,
      fields: Object.fromEntries(new URLSearchParams(String(init?.body))),
      idempotency: new Headers(init?.headers).get("idempotency-key"),
      version: new Headers(init?.headers).get("stripe-version"),
    }));
    expect(requests[0]).toEqual({
      path: "/v1/invoices/create_preview",
      idempotency: null,
      version: "2026-11-18.endive",
      fields: {
        subscription: "sub_1",
        "automatic_tax[enabled]": "true",
        "subscription_details[items][0][id]": "si_1",
        "subscription_details[items][0][price]": "price_2",
        "subscription_details[items][0][quantity]": "1",
        "subscription_details[proration_date]": String(timestamp),
        "subscription_details[proration_behavior]": "always_invoice",
      },
    });
    expect(requests[2]).toEqual({
      path: "/v1/subscription_items/si_1",
      idempotency: "computer-plan:up",
      version: "2026-11-18.endive",
      fields: {
        price: "price_2",
        quantity: "1",
        proration_date: String(timestamp),
        payment_behavior: "pending_if_incomplete",
        proration_behavior: "always_invoice",
      },
    });
    expect(requests[3]?.fields).toEqual({
      price: "price_1",
      quantity: "1",
      proration_behavior: "none",
    });
  } finally {
    provider.mockRestore();
  }
});

it("reads an expanded pending subscription and voids only its update invoice", async () => {
  const stripe = new CloudComputerStripe({
    key,
    returnUrl: new URL("https://account.example.test"),
  });
  const start = timestamp;
  const end = start + 86400;
  const bill = {
    id: "in_update",
    object: "invoice",
    status: "open",
    attempt_count: 1,
    billing_reason: "subscription_update",
    amount_due: 600,
    currency: "usd",
    hosted_invoice_url: "https://invoice.example.test/pay",
    parent: { type: "subscription_details", subscription_details: { subscription: "sub_1" } },
    lines: {
      has_more: false,
      data: ["price_1", "price_2"].map((price) => ({
        pricing: { type: "price_details", price_details: { price, product: "prod_1" } },
        period: { start, end },
        parent: {
          type: "subscription_item_details",
          subscription_item_details: { subscription_item: "si_1", proration: true },
        },
      })),
    },
  };
  const provider = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({
        id: "sub_1",
        object: "subscription",
        status: "active",
        customer: "cus_1",
        metadata: {},
        collection_method: "charge_automatically",
        automatic_tax: { enabled: true },
        pending_update: {
          expires_at: end - 3600,
          subscription_items: [{ id: "si_1", price: "price_2", quantity: 1 }],
        },
        items: {
          has_more: false,
          data: [
            {
              id: "si_1",
              quantity: 1,
              price: { id: "price_1", currency: "usd" },
              current_period_start: start - 86400,
              current_period_end: end,
            },
          ],
        },
        latest_invoice: bill,
      }),
    )
    .mockResolvedValueOnce(Response.json({ ...bill, status: "void" }));
  try {
    const pending = await stripe.subscription("sub_1");
    expect(pending.pending_update).toMatchObject({
      expires_at: end - 3600,
      subscription_items: [{ id: "si_1" }],
    });
    expect(pending.latest_invoice?.lines?.data[1]?.pricing?.price_details?.price).toBe("price_2");
    await stripe.voidPlanInvoice(pending.latest_invoice!.id!);
    expect(String(provider.mock.calls[1]?.[0])).toContain("invoices/in_update/void");
    expect(provider.mock.calls[1]?.[1]?.method).toBe("POST");
  } finally {
    provider.mockRestore();
  }
});

it("returns both parts of a plan payment made with credit and a card", async () => {
  const stripe = new CloudComputerStripe({
    key,
    returnUrl: new URL("https://account.example.test"),
  });
  const provider = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      Response.json({ invoice: "in_update", amount: 700, status: "issued" }),
    );
  try {
    const invoice = {
      id: "in_update",
      attempt_count: 1,
      status: "paid" as const,
      total: 700,
      amount_due: 600,
      starting_balance: -100,
    };
    await expect(stripe.refundPlanInvoice(invoice)).resolves.toBe(true);
    await expect(stripe.refundPlanInvoice(invoice)).resolves.toBe(true);
    for (const [url, init] of provider.mock.calls) {
      expect(String(url)).toContain("/v1/credit_notes");
      expect(new Headers(init?.headers).get("idempotency-key")).toBe(
        "computer-plan-credit:in_update",
      );
      expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
        invoice: "in_update",
        amount: "700",
        credit_amount: "100",
        refund_amount: "600",
      });
    }
  } finally {
    provider.mockRestore();
  }
});
