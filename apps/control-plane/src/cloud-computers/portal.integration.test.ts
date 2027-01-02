import { resetManagedCloudTables } from "./reset.test-support.js";
import { testBackupVault } from "./backup-erasure.test-support.js";
import { createHmac, randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { runInNewContext } from "node:vm";
import {
  cloudComputerStripeWebhookPath,
  CloudComputerIdSchema,
  cloudWords,
  ControlPlaneAccountIdSchema,
  type CloudComputerId,
  type ControlPlaneAccountId,
  type LinuxWorkspace,
} from "@opensteer/control-plane-protocol";
import { escapeHtml } from "@opensteer/shared/browserPage";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import {
  insertMacDeployment,
  publishConnectRoute,
} from "../main-computer/main-computer.test-support.js";
import { ControlPlaneAuthenticator, createControlPlaneAuth } from "../auth/auth.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import { ControlPlaneStore } from "../database/store.js";
import { CloudComputerSecretCipher } from "./secret-cipher.js";
import { portalDeleteAccountPath } from "../portal/portal.js";
import { PortalSessionStore } from "../portal/portal-sessions.js";
import { ControlPlaneError } from "../server/errors.js";
import { createControlPlaneServer } from "../server/server.js";
import { newBrowserOnlyDeployment } from "./browser-fleet.js";
import { loadCloudComputerConfig } from "./config.js";
import { givenBilling } from "./given.js";
import { cloudComputerPreparingRefreshSeconds } from "./portal-routes.js";
import { fixturePlans, SinglePlanStore as CloudComputerStore } from "./purchase.test-support.js";
import type { StripeBilling, StripeSubscription } from "./stripe.js";
import type { WorkspaceProvider } from "./workspace-provider.js";

const answer = vi.hoisted(() => vi.fn<typeof fetch>());
vi.mock("@opensteer/access/host", async (original) => ({
  ...(await original<typeof import("@opensteer/access/host")>()),
  createPublicHttpsFetch: () => answer,
}));

const url = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// The focused integration launcher supplies a disposable Account database.
const integration = url ? describe : describe.skip;
const publicOrigin = new URL("https://account.cloud-computer-pages.example.test");
const portalOrigin = new URL("https://portal.cloud-computer-pages.example.test");
const pagesUrl = new URL("/cloud-computer", portalOrigin);
const authSecret = "test-auth-secret-for-cloud-computer-pages";
const webhookSecret = "whsec_abcdefghijklmno";
const checkoutUrl = "https://checkout.stripe.example.test/pay";
const billingUrl = "https://billing.stripe.example.test/session";
const digest = "a".repeat(64);
const config = loadCloudComputerConfig({
  OPENSTEER_CLOUD_COMPUTER_PROVISIONER_EMAIL: "home@example.iam.gserviceaccount.com",
  OPENSTEER_CLOUD_COMPUTER_DOMAIN: "home.example.test",
  OPENSTEER_CLOUD_COMPUTER_REGION: "us-central1-a",
  OPENSTEER_CLOUD_COMPUTER_SERVER_TYPE: "e2-standard-4",
  OPENSTEER_CLOUD_COMPUTER_RELEASE_JSON: JSON.stringify({
    version: "1.2.3",
    installerUrl: "https://releases.example.test/install.sh",
    installerSha256: digest,
    images: Object.fromEntries(
      ["host", "runner", "browser-runtime", "browser-egress", "channel-runtime", "gateway"].map(
        (service) => [service, `example.test/${service}@sha256:${digest}`],
      ),
    ),
  }),
  OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY: "sk_test_abcdefghijklmno",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_WEBHOOK_SECRET: webhookSecret,
  OPENSTEER_CLOUD_COMPUTER_PLANS_JSON: fixturePlans,
  OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID: "price_1",
  OPENSTEER_CLOUD_COMPUTER_STRIPE_PORTAL_CONFIGURATION_ID: "bpc_cloud",
  OPENSTEER_CLOUD_COMPUTER_SALES: "open",
  OPENSTEER_CLOUD_COMPUTER_BROWSER_WAITING_LIMIT: "1",
  OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: "Cloud Computer",
  OPENSTEER_CLOUD_COMPUTER_CURRENCY: "usd",
  OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: "2900",
})!;

integration("Cloud Computer website pages", () => {
  const database = createControlPlaneDatabase({ connectionString: url!, maxConnections: 4 });
  const subscriptions = new Map<string, StripeSubscription>();
  const stripe = {
    previewPlan: vi.fn<NonNullable<StripeBilling["previewPlan"]>>(async () => ({
      due: 600,
      credit: 0,
    })),
    changePlan: vi.fn<NonNullable<StripeBilling["changePlan"]>>(async () => {}),
    checkout: vi.fn<StripeBilling["checkout"]>(async (input) => ({
      id: `cs_test_${input.requestId.replaceAll("-", "")}`,
      url: checkoutUrl,
    })),
    portal: vi.fn<StripeBilling["portal"]>(async () => ({ url: billingUrl })),
    subscription: vi.fn(async (id: string) => subscriptions.get(id)!),
    validateOffer: vi.fn<StripeBilling["validateOffer"]>(async () => {}),
    validatePortal: vi.fn<StripeBilling["validatePortal"]>(async () => {}),
    expireCheckout: vi.fn<StripeBilling["expireCheckout"]>(async (id) => ({
      id,
      status: "expired",
      url: null,
      payment: undefined,
    })),
    refundCheckout: vi.fn<StripeBilling["refundCheckout"]>(async () => true),
    deleteIdleCustomer: vi.fn<StripeBilling["deleteIdleCustomer"]>(async () => true),
    createCustomer: vi.fn<StripeBilling["createCustomer"]>(
      async ({ accountId }) => `cus_${accountId.replaceAll("-", "")}`,
    ),
    keepCustomer: vi.fn<StripeBilling["keepCustomer"]>(async () => true),
    findCustomers: vi.fn<StripeBilling["findCustomers"]>(async () => []),
    findCheckout: vi.fn<StripeBilling["findCheckout"]>(async () => undefined),
    cancel: vi.fn<StripeBilling["cancel"]>(async () => {}),
  } satisfies StripeBilling;
  const auth = createControlPlaneAuth(database, {
    publicOrigin,
    authSecret,
    googleClientId: "test-client",
    googleClientSecret: "test-secret",
  });
  const workspaces = new Map<CloudComputerId, LinuxWorkspace>();
  const change = vi.fn<WorkspaceProvider["change"]>(async (_tx, id, request) => {
    const current = workspaces.get(id);
    if (!current || current.revision !== request.revision)
      throw new ControlPlaneError("conflict", "private provider detail");
    if (request.change.kind === "worker-day") {
      const { usd } = request.change;
      workspaces.set(id, { ...current, revision: current.revision + 1, workerDayUsd: usd });
      return;
    }
    if (request.change.kind === "connect") {
      workspaces.set(id, { ...current, revision: current.revision + 1, device: "connecting" });
      return;
    }
    const { autoWake: _sleeping, ...workspace } = current;
    workspaces.set(id, {
      ...workspace,
      revision: current.revision + 1,
      state:
        request.change.kind === "start"
          ? "starting"
          : current.state === "stopped"
            ? "stopped"
            : "stopping",
    });
  });
  const offer = { ...config };
  const setupPersonalLinux = vi.fn(async () => true);
  const cloud = new CloudComputerStore(database, {
    workspaces: {
      views: async () => workspaces,
      change,
      verifyPermit: async () => false,
      wake: async () => {},
      setupPersonalLinux,
      setComputerPlan: async () => true,
      computerUsage: async () => undefined,
      secondBrowserController: async () => {
        throw new Error("No browser opens here");
      },
      checkPersonalLinuxCapacity: async () => true,
    },
    backupKeyVault: testBackupVault(),
    purgeBackupStep: async () => true,
    config: offer,
    accountOrigin: publicOrigin,
    cipher: new CloudComputerSecretCipher(Buffer.alloc(32, 5).toString("base64url")),
    stripe,
    returnUrl: pagesUrl,
  });
  const portalSessions = new PortalSessionStore(database);
  let app: Awaited<ReturnType<typeof createControlPlaneServer>>;
  let listener: URL;

  beforeAll(async () => {
    await migrateControlPlaneToLatest(database);
    const unused = async () => {
      throw new Error("Not used");
    };
    app = await createControlPlaneServer({
      auth,
      authenticator: new ControlPlaneAuthenticator(auth, database, publicOrigin),
      connectLifecycle: new ConnectLifecycleService(database, {
        delete: async () => undefined,
        ensure: unused,
        readConnectorToken: unused,
        rotateConnectorToken: unused,
      }),
      cloudComputers: {
        store: cloud,
        websiteOrigin: new URL("https://site.example.test"),
        stripeWebhookSecret: webhookSecret,
        verifyProvisioner: async () => {
          throw new ControlPlaneError("unauthorized", "Not used");
        },
      },
      portalOrigin,
      portalSessions,
      publicOrigin,
      store: new ControlPlaneStore(database, publicOrigin, { portalOrigin }),
    });
    listener = new URL(await app.listen({ host: "127.0.0.1", port: 0 }));
  });

  beforeEach(async () => {
    answer.mockReset().mockImplementation(async () => Response.json({ ok: true }));
    await resetManagedCloudTables(database);
    for (const mock of Object.values(stripe)) mock.mockClear();
    workspaces.clear();
    change.mockClear();
    setupPersonalLinux.mockClear();
    delete offer.personalLinux;
    delete offer.snapshotCapacity;
    await cloud.lease("00000000-0000-4000-8000-000000000001", true);
    await cloud.checkOffer();
    await cloud.addBackupTarget({
      endpoint: "https://s3.example.test",
      bucket: "test-backups",
      prefix: "pages",
      accessKeyId: "access-a",
      secretAccessKey: "secret-a",
    });
  });

  afterAll(async () => {
    await app?.close();
    await database.destroy();
  });

  const requirements = escapeHtml(
    "Requires a Mac with Apple silicon and macOS 26. For now it's for people in the United States, 18 and over.",
  );

  it("offers browser sign-in on the portal and returns there before joining", async () => {
    expect((await page("/browser", { host: publicOrigin.host })).status).toBe(404);
    const start = await page("/browser");
    expect(start.status).toBe(200);
    expect(start.headers.get("cache-control")).toBe("no-store");
    expect(start.body).toContain('href="/auth/sign-in?provider=google&amp;return=%2Fbrowser"');
    expect(start.body.slice(0, start.body.indexOf("Continue with Google"))).toContain(requirements);
    expect(start.body).not.toContain("personal Gmail");
    expect(start.body).not.toContain('value="join"');
    expect((await page("/browser/privacy")).headers.get("location")).toBe(
      "https://site.example.test/cloud/privacy",
    );
    const other = await signIn();
    expect((await page("/browser", other)).body).not.toContain('value="join"');
    for (const session of [other, { cookie: "" }])
      expect((await post("/browser", session, { action: "join", account: other.id })).status).toBe(
        303,
      );
    expect((await cloud.browserOnly.list()).waiting).toEqual([]);
  });

  it("shows the browser address and privacy first, keeps one place and lets the person leave", async () => {
    const person = await signIn("google");
    const email = `${person.id}@example.test`;
    const start = await page("/browser", person);
    const join = start.body.indexOf('value="join"');
    expect(join).toBeGreaterThan(0);
    for (const text of [requirements, email, "Use another account", 'href="/browser/privacy"'])
      expect(start.body.slice(0, join)).toContain(text);
    expect(start.body).toContain(`name="account" value="${person.id}"`);
    expect(start.body).not.toContain('name="terms"');
    const fields = { action: "join", account: person.id };
    for (let i = 0; i < 2; i++) {
      const sent = await post("/browser", person, fields);
      expect(sent.status).toBe(303);
      expect(sent.headers.get("location")).toBe("/browser");
      const joined = await page("/browser", person);
      expect(joined.body).toContain(escapeHtml("You're number 1"));
      expect(joined.body).toContain('value="leave"');
      expect(joined.body).not.toContain('value="join"');
    }
    expect((await cloud.browserOnly.list()).waiting).toEqual([
      { address: email, since: expect.any(Date) },
    ]);
    expect(await cloud.listForAccount(person.id)).toEqual([]);
    await post("/browser", person, { ...fields, action: "leave" });
    expect((await page("/browser", person)).body).toContain('value="join"');
    expect(await database.selectFrom("admissions").selectAll().execute()).toEqual([]);
  });

  it("accepts verified addresses without restricting the email domain", async () => {
    const work = await signIn("google");
    const personal = await signIn("google");
    await database
      .updateTable("users")
      .set({ email: `${personal.id.toLowerCase()}@gmail.com` })
      .where("id", "=", personal.id)
      .execute();
    const notYet = "You can wait in line with this address, but for now";
    for (const person of [work, personal]) {
      const joining = await page("/browser", person);
      expect(joining.body).not.toContain(notYet);
      expect(joining.body).not.toContain("invitations");
      await post("/browser", person, { action: "join", account: person.id });
      const waiting = await page("/browser", person);
      expect(waiting.body).toContain(escapeHtml("You're number 1"));
      expect(waiting.body).not.toContain(notYet);
      await post("/browser", person, { action: "leave", account: person.id });
    }
  });

  it("keeps the browser list limit across the app and the page, even for simultaneous joins", async () => {
    const appUser = await signIn("google");
    const webUser = await signIn("apple");
    await cloud.browserOnly.line(webUser.id, "computer", true);
    const fields = { action: "join", account: webUser.id };
    await Promise.all([
      cloud.browserOnly.wait(appUser.id, true),
      post("/browser", webUser, fields),
    ]);
    const waiting = () => cloud.browserOnly.list().then((result) => result.waiting);
    expect(await waiting()).toHaveLength(1);
    const appFirst = (await cloud.browserOnly.access(appUser.id)).waiting;
    const [first, next] = appFirst ? [appUser, webUser] : [webUser, appUser];
    const full = await page("/browser", next);
    expect(full.body).toContain("The waiting list is full.");
    expect(full.body).not.toContain('value="join"');
    await cloud.browserOnly.wait(next.id, true);
    await post("/browser", next, { action: "join", account: next.id });
    expect(await waiting()).toEqual([
      { address: `${first.id}@example.test`, since: expect.any(Date) },
    ]);
    await post("/browser", first, { action: "leave", account: first.id });
    expect((await page("/browser", next)).body).toContain('value="join"');
    await post("/browser", next, { action: "join", account: next.id });
    expect(await cloud.browserOnly.access(next.id)).toMatchObject({ waiting: true, number: 1 });
    expect(await cloud.browserOnly.place(webUser.id, "computer")).toMatchObject({ number: 1 });
  });

  it("reserves a browser place until an invitation is used or the person leaves", async () => {
    const first = await signIn("google");
    const next = await signIn("apple");
    const list = cloud.browserOnly;
    await list.terms("test");
    await list.set(2, 1, 14);
    expect(await list.wait(first.id, true)).toMatchObject({ waiting: true });
    await list.invite([first.id], 7);
    expect(await list.wait(next.id, true)).toMatchObject({ waiting: false });
    await list.uninvite(first.id);
    expect(await list.access(first.id)).toMatchObject({ number: 1 });
    await list.invite([first.id], 7);
    await list.enter(first.id, "test");
    expect(await list.wait(next.id, true)).toMatchObject({ number: 1 });
  });

  it("keeps browser invitations and places with the account on the page", async () => {
    const guest = await signIn("apple");
    const other = await signIn("google");
    const email = `${guest.id}@example.test`;
    await cloud.browserOnly.terms("test");
    await cloud.browserOnly.set(2, 1, 14);
    await cloud.browserOnly.invite([email], 7);
    const mine = await page("/browser", other);
    expect((await page(`/browser?email=${email}`, other)).body).toBe(mine.body);
    expect(mine.body).not.toContain(email);
    const stale = { action: "join", account: guest.id };
    await post("/browser", other, stale);
    expect((await cloud.browserOnly.list()).waiting).toEqual([]);
    for (const as of [guest, other]) {
      const foreign = await post(
        "/browser",
        as,
        { action: "join", account: as.id },
        { origin: publicOrigin.origin },
      );
      expect(foreign.status).toBe(403);
    }
    expect((await page("/browser", guest)).body).toContain(escapeHtml("Open Browser on your Mac"));
    await post("/browser", guest, stale);
    expect(await cloud.browserOnly.enter(guest.id, "test")).toMatchObject({ access: "ready" });
    const ready = await page("/browser", guest);
    expect(ready.body).toContain("You already have Browser.");
    expect(ready.body).not.toContain('value="join"');
    await post("/browser", guest, stale);
    expect((await cloud.browserOnly.list()).waiting).toEqual([]);
  });

  it("keeps a Cloud Computer owner out of the browser line", async () => {
    const person = await signIn("google");
    await complete(person.id, randomUUID());
    const owner = await page("/browser", person);
    expect(owner.body).toContain("already has an Opensteer Cloud Computer");
    expect(owner.body).not.toContain('value="join"');
    await post("/browser", person, { action: "join", account: person.id });
    expect((await cloud.browserOnly.list()).waiting).toEqual([]);
  });

  it("is served only on the portal host, and shows the price and sign-in when signed out", async () => {
    expect((await page("/cloud-computer", { host: publicOrigin.host })).status).toBe(404);
    const signedOut = await page("/cloud-computer");
    expect(signedOut.status).toBe(200);
    expect(signedOut.headers.get("cache-control")).toBe("no-store");
    expect(signedOut.body).toContain("$29.00 a month");
    expect(signedOut.body).toContain('href="/auth/sign-in?return=%2Fcloud-computer"');
    const checkout = await page("/cloud-computer/checkout");
    expect(checkout.status).toBe(303);
    expect(checkout.headers.get("location")).toBe(
      "/auth/sign-in?return=%2Fcloud-computer%2Fcheckout",
    );
  });

  it("shows the renewal deadline and card link until payment, then clears them", async () => {
    const person = await signIn();
    const request = randomUUID();
    await complete(person.id, request);
    const id = `sub_${request.replaceAll("-", "")}`;
    const current = subscriptions.get(id)!;
    subscriptions.set(id, { ...current, status: "past_due" });
    const pass = () =>
      cloud.reconcileBilling((error) => {
        throw error;
      });
    await pass();
    for (const path of ["/account", "/cloud-computer"]) {
      const { body } = await page(path, person);
      expect(body).toContain("renewal payment failed");
      expect(body).toContain("UTC to avoid a pause");
      expect(body).toContain('href="/cloud-computer/billing">Update card');
    }
    await database
      .updateTable("cloudComputers")
      .set({ billingGraceUntil: new Date(0) })
      .where("accountId", "=", person.id)
      .execute();
    await pass();
    expect((await page("/cloud-computer", person)).body).toContain("Nothing has been deleted");
    subscriptions.set(id, current);
    await pass();
    expect((await page("/account", person)).body).not.toContain("renewal payment failed");
  });

  it("reviews a change by POST and refreshes after an uncertain reply", async () => {
    const owner = await signIn();
    const request = randomUUID();
    await complete(owner.id, request);
    const sub = "sub_" + request.replaceAll("-", "");
    const { id } = await database
      .selectFrom("cloudComputers")
      .select("id")
      .where("accountId", "=", owner.id)
      .executeTakeFirstOrThrow();
    const now = Math.floor(Date.now() / 1000);
    const end = now + 86400;
    const plans: import("../billing/plans.js").BillingPlan[] = offer.billing.plans;
    const original = plans[0]!;
    if (original.product !== "computer") throw new Error("Missing computer plan");
    plans.push({
      ...original,
      id: "smaller",
      name: "Smaller",
      priceId: "price_2",
      amountMinor: 1200,
    });
    try {
      await cloud.checkOffer();
      await database
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({ renewsAt: new Date(end * 1000) })
        .execute();
      const remote = subscriptions.get(sub)!;
      subscriptions.set(sub, {
        ...remote,
        collection_method: "charge_automatically",
        latest_invoice: { id: "in_first", status: "paid", attempt_count: 1 },
        items: {
          has_more: false,
          data: [
            {
              ...remote.items.data[0]!,
              id: "si_1",
              current_period_start: now - 86400,
              current_period_end: end,
            },
          ],
        },
      });
      const path = "/cloud-computer/plan";
      const review = await post(path, owner, { id, plan: "smaller" });
      expect(review.status).toBe(200);
      expect(review.body).toContain("Next payment");
      const confirm = /name="confirm" value="([^"]+)"/u.exec(review.body)![1]!;
      expect((await post(path, await signIn(), { id, confirm })).status).toBe(409);
      expect(stripe.changePlan).not.toHaveBeenCalled();
      stripe.changePlan.mockRejectedValueOnce(new Error("lost"));
      expect((await post(path, owner, { id, confirm })).status).toBe(303);
      const check = await page("/cloud-computer", owner);
      expect(check.body).toContain("confirming this change with Stripe");
      expect(check.body).not.toContain("Nothing was charged");
      expect(check.headers.get("refresh")).toBeTruthy();
      await heardHome(id, owner.id);
      expect((await page("/cloud-computer?manage", owner)).body).toContain(
        "confirming this change with Stripe",
      );
    } finally {
      plans.pop();
      await cloud.checkOffer();
    }
  });

  it("shows no checkout link without both plan methods", async () => {
    const person = await signIn();
    const provider = cloud.workspaces!;
    const usage = provider.computerUsage!;
    delete provider.computerUsage;
    try {
      const landing = await page("/cloud-computer", person);
      expect(landing.body).toContain(escapeHtml(cloudWords("cloud.notForSaleDetail")));
      expect(landing.body).not.toContain('href="/cloud-computer/checkout"');
      const sent = await post("/cloud-computer/checkout", person, { requestId: randomUUID() });
      expect(sent.headers.get("location")).toBe("/cloud-computer");
      expect(stripe.checkout).not.toHaveBeenCalled();
    } finally {
      provider.computerUsage = usage;
    }
  });

  it("shows the new catalog after a changed price and sends only a reviewed choice to Stripe", async () => {
    const person = await signIn();
    const path = "/cloud-computer/checkout";
    const plans: import("../billing/plans.js").BillingPlan[] = offer.billing.plans;
    const first = {
      product: "computer",
      id: "first",
      name: "First",
      priceId: "price_1",
      amountMinor: 1200,
      currency: "usd",
      interval: "month",
      onSale: true,
      includes: { memoryGiB: 8, diskGb: 60, sandboxCpuSeconds: 3600, aloneSeconds: 7200 },
    } as const;
    const original = plans.splice(0);
    plans.push(first, {
      ...first,
      id: "second",
      name: "Second",
      priceId: "price_2",
      amountMinor: 2900,
    });
    try {
      await cloud.checkOffer();
      const form = await page(path, person);
      expect(form.body).toContain('name="plan" value="second"');
      expect(form.body).toContain("$29.00");
      const choose = (body: string) =>
        post(path, person, {
          requestId: /name="requestId" value="([^"]+)"/u.exec(body)![1]!,
          version: /name="version" value="([^"]+)"/u.exec(body)![1]!,
          plan: "second",
        });
      plans[1] = { ...first, id: "second", name: "Second", priceId: "price_replaced" };
      await cloud.checkOffer();
      const changed = await choose(form.body);
      expect(changed.status).toBe(409);
      expect(changed.body).not.toContain("$29.00");
      expect(changed.body).toContain("$12.00");
      expect(stripe.checkout).not.toHaveBeenCalled();
      expect((await choose(changed.body)).headers.get("location")).toBe(checkoutUrl);
      expect(stripe.checkout.mock.calls[0]?.[0].priceId).toBe("price_replaced");
    } finally {
      plans.splice(0, plans.length, ...original);
      await cloud.checkOffer();
    }
  });

  it("buys with one explicit click, returns from Stripe to these pages, and follows setup", async () => {
    const person = await signIn();
    const offer = await page("/cloud-computer", person);
    expect(offer.body).toContain('href="/cloud-computer/checkout"');

    const form = await page("/cloud-computer/checkout", person);
    expect(form.status).toBe(200);
    expect(stripe.checkout).not.toHaveBeenCalled();
    const requestId = /name="requestId" value="([^"]+)"/u.exec(form.body)?.[1];
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/u);

    const foreign = await post(
      "/cloud-computer/checkout",
      person,
      { requestId: requestId! },
      {
        origin: publicOrigin.origin,
      },
    );
    expect(foreign.status).toBe(403);
    expect(stripe.checkout).not.toHaveBeenCalled();

    for (let click = 0; click < 2; click += 1) {
      const sent = await post("/cloud-computer/checkout", person, { requestId: requestId! });
      expect(sent.status).toBe(303);
      expect(sent.headers.get("location")).toBe(checkoutUrl);
    }
    expect(stripe.checkout).toHaveBeenCalledTimes(1);
    expect(stripe.checkout).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: person.id, requestId, returnUrl: pagesUrl }),
    );

    const paidNotice = escapeHtml(cloudWords("cloud.web.checkout.paid"));
    const forged = await page("/cloud-computer?checkout=paid&notice=no-billing", person);
    expect(forged.body).not.toContain(paidNotice);
    expect(forged.body).not.toContain(escapeHtml(cloudWords("cloud.web.noBilling")));
    expect((await page(`/cloud-computer?checkout=${requestId}`, person)).body).not.toContain(
      paidNotice,
    );
    const customer = await complete(person.id, requestId!);
    const preparing = await page(`/cloud-computer?checkout=${requestId}`, person);
    expect(preparing.body).toContain(
      `data-state="done">${escapeHtml(cloudWords("cloud.step.payment"))}</li>`,
    );
    expect(
      (await page(`/cloud-computer?checkout=${requestId}`, await signIn())).body,
    ).not.toContain(paidNotice);
    expect(preparing.status).toBe(200);
    expect(preparing.headers.get("refresh")).toBe(`${cloudComputerPreparingRefreshSeconds}; url=/`);
    expect(preparing.body).toContain("Setting up your Cloud Computer");
    // The website's front door follows the same setup, and opens Opensteer once it's on.
    const front = await page("/", person);
    expect(front.status).toBe(200);
    expect(front.headers.get("refresh")).toBeNull();
    expect(front.body).toContain(escapeHtml(cloudWords("cloud.first.title")));
    expect((await page("/state", person)).body).toContain('"making"');
    const again = await page("/cloud-computer/checkout", person);
    expect(again.status).toBe(303);
    expect(again.headers.get("location")).toBe("/cloud-computer");

    const billing = await page("/cloud-computer/billing", person);
    expect(billing.status).toBe(303);
    expect(billing.headers.get("location")).toBe(billingUrl);
    expect(stripe.portal).toHaveBeenCalledWith(customer, pagesUrl, "bpc_cloud");
    const [computer] = await cloud.listForAccount(person.id);
    expect((await post("/cloud-computer/suspend", person, { id: computer!.id })).status).toBe(303);
    expect((await page(`/cloud-computer?checkout=${requestId}`, person)).body).toContain(
      paidNotice,
    );
  });

  it("follows a return ahead of the webhook only for the person who checked out", async () => {
    const person = await signIn();
    const requestId = randomUUID();
    await cloud.checkout(person.id, requestId);
    const path = `/cloud-computer?checkout=${requestId}`;
    const pending = await page(path, person);
    // Back to the same form and Pay again must reach only that checkout.
    const again = await post("/cloud-computer/checkout", person, { requestId });
    expect(again.headers.get("location")).toBe(checkoutUrl);
    expect(stripe.checkout).toHaveBeenCalledTimes(1);
    expect(pending.headers.get("refresh")).toBe(String(cloudComputerPreparingRefreshSeconds));
    expect(pending.body).toContain("Checking your payment");
    expect(pending.body).not.toContain(cloudWords("cloud.web.checkout.paid"));
    expect(pending.body).not.toContain('href="/cloud-computer/checkout"');
    const foreign = await page(path, await signIn());
    expect(foreign.headers.get("refresh")).toBeNull();
    expect(foreign.body).not.toContain("Checking your payment");
    const cancelled = await page("/cloud-computer", person);
    expect(cancelled.headers.get("refresh")).toBeNull();
    expect(cancelled.body).toContain('href="/cloud-computer/checkout"');
    await database
      .updateTable("cloudComputerCheckouts")
      .set({ status: "expired" })
      .where("requestId", "=", requestId)
      .execute();
    expect((await page(path, person)).headers.get("refresh")).toBeNull();
  });

  it.each([false, true])(
    "only sends a new setup on to Opensteer (moving from a Mac %s)",
    async (moving) => {
      const person = await signIn();
      if (moving) await insertMacDeployment(database, person.id);
      const requestId = randomUUID();
      await complete(person.id, requestId);
      const setup = await page(`/cloud-computer?checkout=${requestId}`, person);
      expect(setup.headers.get("refresh")).toBe(moving ? "5" : "5; url=/");
      expect(setup.body.includes(escapeHtml("Opensteer opens here when it’s ready."))).toBe(
        !moving,
      );
      const settings = await page("/cloud-computer", person);
      expect(settings.headers.get("refresh")).toBe("5");
      expect(settings.body).not.toContain(escapeHtml("Opensteer opens here when it’s ready."));
    },
  );

  it("opens a computer that was set up before its buyer came back, only from its own checkout", async () => {
    const person = await signIn();
    const requestId = randomUUID();
    await complete(person.id, requestId);
    const [computer] = await cloud.listForAccount(person.id);
    await heardHome(computer!.id, person.id);
    expect((await cloud.listForAccount(person.id))[0]?.status).toBe("ready");
    const path = `/cloud-computer?checkout=${requestId}`;
    const back = await page(path, person);
    expect(back.status).toBe(303);
    expect(back.headers.get("location")).toBe("/");
    // Its own page stays, and so does whoever comes with another receipt.
    for (const stays of ["/cloud-computer", `/cloud-computer?checkout=${randomUUID()}`])
      expect((await page(stays, person)).status).toBe(200);
    expect((await page(path, await signIn())).status).toBe(200);
    // Paying again for a computer one has never chooses where one goes.
    await database
      .updateTable("cloudComputerCheckouts")
      .set({ targetComputerId: computer!.id })
      .where("requestId", "=", requestId)
      .execute();
    expect((await page(path, person)).status).toBe(200);
  });

  it("returns a stale checkout to the offer page when new placements close", async () => {
    const person = await signIn();
    const path = "/cloud-computer/checkout";
    const requestId = checkoutRequestId((await page(path, person)).body);
    offer.personalLinux = true;
    offer.snapshotCapacity = 0;
    await cloud.checkOffer();
    for (const response of [await page(path, person), await post(path, person, { requestId })]) {
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe("/cloud-computer");
    }
    expect((await page("/cloud-computer", person)).body).toContain(
      escapeHtml(cloudWords("cloud.notForSaleDetail")),
    );
    expect(stripe.checkout).not.toHaveBeenCalled();
  });

  it("accepts automatic Linux setup only after the current offer has been approved", async () => {
    const person = await signIn();
    const path = "/cloud-computer/checkout";
    const old = await page(path, person);
    const oldId = checkoutRequestId(old.body);
    expect(old.body).not.toContain('name="personalLinux"');
    expect(old.body).not.toContain('name="timeZone"');
    offer.personalLinux = true;
    offer.snapshotCapacity = 2;
    await cloud.checkOffer();
    const checkout = await page(path, person);
    expect(checkout.body).toContain('type="checkbox" name="personalLinux" value="1" required');
    expect(checkout.body).toContain(escapeHtml(cloudWords("cloud.personal.consent")));
    expect(checkout.body).toContain('name="copyAhead" value="1"');
    const requestId = checkoutRequestId(checkout.body);
    expect((await post(path, person, { requestId: oldId })).status).toBe(409);
    expect((await post(path, person, { requestId })).status).toBe(409);
    expect((await post(path, person, { requestId, personalLinux: "0" })).status).toBe(400);
    expect(stripe.checkout).not.toHaveBeenCalled();
    const script = checkout.body.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/u);
    expect(checkout.headers.get("content-security-policy")).toContain(
      `script-src 'nonce-${script?.[1]}'`,
    );
    const field = { value: "UTC" };
    const label = { textContent: "UTC" };
    runInNewContext(script![2]!, {
      document: { getElementById: (id: string) => (id === "checkout-zone" ? field : label) },
      Intl: { DateTimeFormat: () => ({ resolvedOptions: () => ({ timeZone: "Asia/Kathmandu" }) }) },
    });
    expect(field.value).toBe("Asia/Kathmandu");
    expect(label.textContent).toBe(field.value);
    const accepted = await post(path, person, {
      requestId,
      personalLinux: "1",
      copyAhead: "1",
      timeZone: field.value,
    });
    expect(accepted.headers.get("location")).toBe(checkoutUrl);
    expect(stripe.checkout).toHaveBeenCalledTimes(1);
    await complete(person.id, requestId);
    const [computer] = await cloud.listForAccount(person.id);
    expect(computer).toMatchObject({ personalLinux: true, status: "preparing" });
    expect(
      await database
        .selectFrom("cloudComputers")
        .select("timeZone")
        .where("id", "=", computer!.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ timeZone: "Asia/Kathmandu" });
    expect(
      await database
        .selectFrom("cloudComputerCheckouts")
        .select(["timeZone", "copyAhead"])
        .where("requestId", "=", requestId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ timeZone: null, copyAhead: true });
    expect(setupPersonalLinux).not.toHaveBeenCalled();
    const id = computer!.id;
    await heardHome(id, person.id);
    workspaces.set(id, {
      state: "available",
      device: "available",
      keys: [],
      revision: 0,
      alwaysOn: false,
      activeWorkers: 0,
      workerLimit: 0,
    });
    const settingUp = await page("/cloud-computer", person);
    expect(settingUp.headers.get("refresh")).toBe(String(cloudComputerPreparingRefreshSeconds));
    expect(settingUp.body).toContain("Setting up Ubuntu");
    expect(settingUp.body).not.toContain("Cloud Computer is ready");
    expect(settingUp.body).not.toContain("Set up and connect");
    expect(setupPersonalLinux).not.toHaveBeenCalled();
    expect(change).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "retains the original computer on renewal (personal Linux %s)",
    async (personal) => {
      const person = await signIn();
      const path = "/cloud-computer/checkout";
      const original = randomUUID();
      if (personal) {
        offer.personalLinux = true;
        offer.snapshotCapacity = 1;
        await cloud.checkOffer();
        await cloud.checkout(person.id, original, true);
      }
      await complete(person.id, original);
      const { id } = await database
        .updateTable("cloudComputers")
        .set({ state: "suspended", billingStatus: "canceled", billingLapsedAt: new Date() })
        .where("accountId", "=", person.id)
        .returning("id")
        .executeTakeFirstOrThrow();
      // A subsequent product rollout or sales pause must not silently
      // upgrade a retained disk or ask for a second installation.
      if (personal) delete offer.personalLinux;
      else offer.personalLinux = true;
      offer.snapshotCapacity = 0;
      await cloud.checkOffer();
      const status = await page("/cloud-computer", person);
      expect(status.body).toContain(cloudWords("cloud.plan.restart"));
      const checkout = await page(path, person);
      expect(checkout.body).toContain(`name="renew" value="${id}"`);
      expect(checkout.body).toContain(cloudWords("cloud.plan.restartDetail"));
      // One that Opensteer moved off says before the button that it moves back.
      const left = (leftAt: Date | null) =>
        database.updateTable("cloudComputers").set({ leftAt }).where("id", "=", id).execute();
      await left(new Date());
      expect((await page(path, person)).body).toContain(cloudWords("cloud.plan.restartReturns"));
      await left(null);
      expect(checkout.body).not.toContain('type="checkbox"');
      expect(checkout.body).not.toContain('name="timeZone"');
      expect(checkout.body).not.toContain('name="copyAhead"');
      expect(checkout.body.includes('name="personalLinux"')).toBe(personal);
      const requestId = checkoutRequestId(checkout.body);
      const data = { requestId, ...(personal ? { personalLinux: "1" } : {}) };
      expect((await post(path, person, data)).status).toBe(400);
      expect(
        (await post(path, person, { ...data, renew: id, copyAhead: "1" })).headers.get("location"),
      ).toBe(checkoutUrl);
      const recorded = await database
        .selectFrom("cloudComputerCheckouts")
        .select(["personalLinux", "copyAhead"])
        .where("requestId", "=", requestId)
        .executeTakeFirstOrThrow();
      expect(recorded.personalLinux).toBe(personal);
      expect(recorded.copyAhead).toBe(false);
    },
  );

  it("applies only the signed-in owner’s power choice and refreshes without replaying the write", async () => {
    const owner = await signIn();
    const other = await signIn();
    await complete(owner.id, randomUUID());
    const [computer] = await cloud.listForAccount(owner.id);
    const id = computer!.id;
    const path = "/cloud-computer/workspace";
    const stop = { id, revision: "7", action: "stop" };
    const signedOut = await post(path, { cookie: "" }, stop);
    expect(signedOut.status).toBe(303);
    expect(signedOut.headers.get("location")).toBe("/auth/sign-in?return=%2Fcloud-computer");
    expect((await post(path, owner, stop, { origin: publicOrigin.origin })).status).toBe(403);
    expect((await post(path, other, stop)).status).toBe(404);
    expect((await post(path, owner, stop)).status).toBe(409); // Preparing Home.
    const { generation, now } = await heardHome(id, owner.id);
    await database
      .insertInto("cloudComputerHealth")
      .values({ computerId: id, receivedAt: now, workspaceGeneration: generation, report: "{}" })
      .execute();
    workspaces.set(id, {
      state: "stopped",
      autoWake: true,
      revision: 7,
      alwaysOn: false,
      keys: [],
      activeWorkers: 0,
      workerLimit: 1,
    });
    const sleeping = await page("/cloud-computer", owner);
    expect(sleeping.body).toContain("Keep Linux stopped");
    expect(sleeping.body).toContain('name="revision" value="7"');
    for (const invalid of [
      { ...stop, action: "authorize" },
      { ...stop, action: "stop-workers" },
      { ...stop, publicKey: "unused" },
      { ...stop, revision: "" },
      { ...stop, revision: "7.0" },
      { ...stop, revision: "9007199254740992" },
    ])
      expect((await post(path, owner, invalid)).status).toBe(400);
    expect(change).not.toHaveBeenCalled();

    const trafficNotice = "This computer rests until 2027-01-08 00:00 UTC.";
    const original = workspaces.get(id)!;
    workspaces.set(id, { ...original, trafficNotice });
    change.mockRejectedValueOnce(new ControlPlaneError("conflict", trafficNotice));
    const resting = await post(path, owner, { ...stop, action: "start" });
    expect(resting.status).toBe(409);
    expect(resting.body.split(trafficNotice)).toHaveLength(2);
    expect(resting.body).not.toContain("Linux changed or isn’t ready for that request.");
    workspaces.set(id, original);
    change.mockClear();
    const kept = await post(path, owner, stop);
    expect(kept.status).toBe(303);
    expect(kept.headers.get("location")).toBe("/cloud-computer#linux-workspace");
    expect(kept.headers.get("cache-control")).toBe("no-store");
    expect(change).toHaveBeenLastCalledWith(expect.anything(), id, {
      revision: 7,
      change: { kind: "stop" },
    });
    const stopped = await page("/cloud-computer", owner);
    expect(stopped.body).toContain("Linux is stopped");
    expect(stopped.body).not.toContain("Keep Linux stopped");
    expect(change).toHaveBeenCalledTimes(1);
    expect((await post(path, owner, { id, revision: "8", action: "start" })).status).toBe(303);
    expect(change).toHaveBeenLastCalledWith(expect.anything(), id, {
      revision: 8,
      change: { kind: "start" },
    });
    const pending = await page("/cloud-computer", owner);
    expect(pending.body).toContain("Starting Linux");
    expect(pending.body).not.toContain(path);
    expect(pending.headers.get("refresh")).toBeNull();
    expect(change).toHaveBeenCalledTimes(2);

    // A previous tab must not silently stop a workspace someone has since started.
    workspaces.set(id, { ...workspaces.get(id)!, state: "running" });
    const stale = await post(path, owner, stop);
    expect(stale.status).toBe(409);
    expect(stale.body).toContain("Check the latest status");
    expect(stale.body).toContain("Linux is running");
    expect(stale.body).not.toContain("private provider detail");
    expect(change).toHaveBeenCalledTimes(3);
    // A worker can start without changing the revision shown in the confirmation.
    workspaces.set(id, { ...workspaces.get(id)!, activeWorkers: 1 });
    expect((await page("/cloud-computer", owner)).body).toContain(
      "stops and erases all running extra computers",
    );
    expect((await post(path, owner, { ...stop, revision: "9" })).status).toBe(303);
    expect((await page("/cloud-computer", owner)).body).toContain("Stopping Linux");
  });

  it("tries connecting again for its owner alone, and once however often it is pressed", async () => {
    const owner = await signIn();
    const other = await signIn();
    offer.personalLinux = true;
    offer.snapshotCapacity = 1;
    await cloud.checkOffer();
    const requestId = randomUUID();
    await cloud.checkout(owner.id, requestId, true);
    await complete(owner.id, requestId);
    const [computer] = await cloud.listForAccount(owner.id);
    const id = computer!.id;
    const { generation, now } = await heardHome(id, owner.id);
    await database
      .updateTable("cloudComputers")
      .set({ workspaceAllocated: true })
      .where("id", "=", id)
      .execute();
    await database
      .insertInto("cloudComputerHealth")
      .values({ computerId: id, receivedAt: now, workspaceGeneration: generation, report: "{}" })
      .execute();
    workspaces.set(id, {
      state: "running",
      device: "expired",
      revision: 7,
      alwaysOn: false,
      keys: [],
      activeWorkers: 0,
      workerLimit: 0,
    });
    const path = "/cloud-computer/workspace";
    const connect = { id, revision: "7", action: "connect" };
    expect((await page("/cloud-computer", owner)).body).toContain('value="connect"');
    expect((await post(path, { cookie: "" }, connect)).headers.get("location")).toBe(
      "/auth/sign-in?return=%2Fcloud-computer",
    );
    expect((await post(path, owner, connect, { origin: publicOrigin.origin })).status).toBe(403);
    expect((await post(path, other, connect)).status).toBe(404);
    expect(change).not.toHaveBeenCalled();
    expect((await post(path, owner, { ...connect, revision: "6" })).status).toBe(409);
    expect(workspaces.get(id)).toMatchObject({ revision: 7, device: "expired" });

    const pressed = await Promise.all([post(path, owner, connect), post(path, owner, connect)]);
    expect(pressed.map(({ status }) => status).toSorted()).toEqual([303, 409]);
    expect(pressed.find(({ status }) => status === 303)!.headers.get("location")).toBe(
      "/cloud-computer#linux-workspace",
    );
    expect(change).toHaveBeenLastCalledWith(expect.anything(), id, {
      revision: 7,
      change: { kind: "connect" },
    });
    expect(workspaces.get(id)).toMatchObject({ revision: 8, device: "connecting" });
    expect((await page("/cloud-computer", owner)).body).not.toContain('value="connect"');
  });

  it("changes the daily limit for its owner alone, from its own page", async () => {
    const owner = await signIn();
    const other = await signIn();
    await complete(owner.id, randomUUID());
    const [computer] = await cloud.listForAccount(owner.id);
    const id = computer!.id;
    const { generation, now } = await heardHome(id, owner.id);
    await database
      .insertInto("cloudComputerHealth")
      .values({ computerId: id, receivedAt: now, workspaceGeneration: generation, report: "{}" })
      .execute();
    workspaces.set(id, {
      state: "running",
      revision: 7,
      alwaysOn: false,
      keys: [],
      activeWorkers: 0,
      workerLimit: 32,
      workers: [],
      workerAccess: { revision: 3, limit: 32 },
      workersTodayUsd: 0,
      workerDayUsd: 10,
    });
    change.mockClear();
    const path = "/cloud-computer/workspace";
    const twenty = { id, revision: "7", action: "worker-day", usd: "20" };
    const originalWorkspace = workspaces.get(id)!;
    workspaces.set(id, {
      ...originalWorkspace,
      size: { now: { memoryGiB: 8, processors: 2, usdPerHour: 1 }, mayGrowBig: true },
      plan: {
        size: { now: { memoryGiB: 8, processors: 2 }, next: { memoryGiB: 16, processors: 4 } },
        diskGb: 60,
        nextDiskGb: 90,
        sandbox: { usedCpuSeconds: 0, included: 7200, resetsAt: now.toISOString() },
        alone: { usedSeconds: 0, included: 3600, awakeSeconds: 0, resetsAt: now.toISOString() },
      },
    });
    const paid = await cloud.show(id);
    expect(paid).toHaveProperty("workspace.plan.size.next.memoryGiB", 16);
    expect(paid).not.toHaveProperty("workspace.size");
    const plannedPage = await page("/cloud-computer", owner);
    expect(plannedPage.body).toContain("8 GB, 2 processors, 60 GB disk");
    expect(plannedPage.body).toContain("Changes to 16 GB, 4 processors and a 90 GB disk");
    expect(plannedPage.body).not.toContain("an hour while it runs");
    expect(paid).not.toHaveProperty("workspace.workerDayUsd");
    for (const action of [{ kind: "growth", big: true }, { kind: "keep-size" }] as const)
      await expect(
        cloud.changeWorkspace(id, owner.id, { revision: 7, change: action }),
      ).rejects.toThrow("size comes from its plan");
    // Computers without a purchased plan keep their daily settings.
    workspaces.set(id, originalWorkspace);
    await database
      .updateTable("cloudComputers")
      .where("id", "=", id)
      .set({ computerPlan: null })
      .execute();
    expect((await page("/cloud-computer", owner)).body).toContain('value="10" selected');
    expect((await post(path, { cookie: "" }, twenty)).headers.get("location")).toBe(
      "/auth/sign-in?return=%2Fcloud-computer",
    );
    expect((await post(path, owner, twenty, { origin: publicOrigin.origin })).status).toBe(403);
    expect((await post(path, other, twenty)).status).toBe(404);
    for (const usd of ["0", "1001", "10.5", ""])
      expect((await post(path, owner, { ...twenty, usd })).status, usd).toBe(400);
    expect(change).not.toHaveBeenCalled();

    for (const sentence of [
      "Extra computers can cost up to $5 a day here. Choose that or less.",
      "This computer can have up to 32 GB of memory here.",
      "This computer can't be kept running here. It sleeps when nothing is at work and wakes by itself when you need it.",
      "We can't measure anybody's traffic right now. Until we can, nothing new starts.",
    ]) {
      change.mockRejectedValueOnce(new ControlPlaneError("conflict", sentence));
      const refused = await post(path, owner, twenty);
      expect(refused.status).toBe(409);
      expect(refused.body).toContain(escapeHtml(sentence));
    }
    const privateText =
      "Extra computers can cost up to $5 a day here. Choose that or less. Private provider detail.";
    change.mockRejectedValueOnce(new ControlPlaneError("conflict", privateText));
    const unknown = await post(path, owner, twenty);
    expect(unknown.body).not.toContain("Private provider detail");
    expect(unknown.body).toContain("Linux changed or isn’t ready for that request.");
    const changed = await post(path, owner, twenty);
    expect(changed.status).toBe(303);
    expect(changed.headers.get("location")).toBe("/cloud-computer#linux-settings");
    expect(change).toHaveBeenLastCalledWith(expect.anything(), id, {
      revision: 7,
      change: { kind: "worker-day", usd: 20 },
    });
    expect((await page("/cloud-computer", owner)).body).toContain('value="20" selected');
    // An older tab shows a computer that is another by now.
    expect((await post(path, owner, { ...twenty, usd: "50" })).status).toBe(409);
    expect(workspaces.get(id)?.workerDayUsd).toBe(20);
  });

  it("records Resume with the change and stops waiting when suspended", async () => {
    const person = await signIn();
    const other = await signIn();
    await complete(person.id, randomUUID());
    const [computer] = await cloud.listForAccount(person.id);
    const id = computer!.id;
    await heardHome(id, person.id);
    const start = async () =>
      (
        await database
          .selectFrom("cloudComputers")
          .select("startRequestedAt")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).startRequestedAt;
    expect(await start()).toBeNull();
    expect((await post("/cloud-computer/suspend", person, { id })).status).toBe(303);
    expect((await post("/cloud-computer/resume", other, { id })).status).toBe(404);
    expect(await start()).toBeNull();
    const pressed = Date.now();
    expect((await post("/cloud-computer/resume", person, { id })).status).toBe(303);
    expect((await start())?.getTime()).toBeGreaterThanOrEqual(pressed);
    answer.mockImplementation(async () => new Response("error code: 1033", { status: 530 }));
    for (const path of ["/cloud-computer", "/"]) {
      expect((await page(path, person)).body).toContain("Your Cloud Computer is starting");
      expect((await page(path, other)).body).not.toContain("Your Cloud Computer is starting");
    }
    expect((await post("/cloud-computer/suspend", person, { id })).status).toBe(303);
    expect(await start()).toBeNull();
    expect((await page("/cloud-computer", person)).body).toContain(
      "You suspended this Cloud Computer.",
    );
  });

  it("shows a new Home's first minutes as its start, and a press only once it has a Home", async () => {
    const person = await signIn();
    await complete(person.id, randomUUID());
    const [computer] = await cloud.listForAccount(person.id);
    const id = computer!.id;
    // Suspended and resumed before it was made: its own steps say how far it is.
    expect((await post("/cloud-computer/suspend", person, { id })).status).toBe(303);
    expect((await post("/cloud-computer/resume", person, { id })).status).toBe(303);
    expect(await cloud.startRequestedAt(person.id, id)).toBeNull();
    expect((await page("/", person)).body).toContain("What should it do first?");

    await heardHome(id, person.id);
    expect(await cloud.startRequestedAt(person.id, id)).toBeNull();
    answer.mockImplementation(async () => new Response("error code: 1033", { status: 530 }));
    const front = async () => (await page("/", person)).body;
    expect(await front()).toContain("Your Cloud Computer is starting");
    await database
      .updateTable("cloudComputers")
      .set({ bootstrapReceiptAt: new Date(Date.now() - 7 * 60_000) })
      .where("id", "=", id)
      .execute();
    expect(await front()).toContain("Your Cloud Computer isn’t responding");
  });

  it("suspends, resumes and deletes only after the typed word, for its owner alone", async () => {
    const person = await signIn();
    const stranger = await signIn();
    await complete(person.id, randomUUID());
    const [computer] = await cloud.listForAccount(person.id);
    const id = computer!.id;

    const theirs = await post("/cloud-computer/suspend", stranger, { id });
    expect(theirs.status).toBe(404);
    expect((await cloud.listForAccount(person.id))[0]?.status).toBe("preparing");

    expect((await post("/cloud-computer/suspend", person, { id })).headers.get("location")).toBe(
      "/cloud-computer",
    );
    const suspended = await page("/cloud-computer", person);
    expect(suspended.body).toContain("You suspended this Cloud Computer.");
    expect(suspended.body).toContain('action="/cloud-computer/resume"');
    expect(suspended.headers.get("refresh")).toBeNull();

    expect((await post("/cloud-computer/resume", person, { id })).status).toBe(303);
    expect((await cloud.listForAccount(person.id))[0]?.status).toBe("preparing");

    const mistyped = await post("/cloud-computer/delete", person, { id, confirm: "remove" });
    expect(mistyped.status).toBe(400);
    expect(mistyped.body).toContain(escapeHtml(cloudWords("cloud.web.typeWord")));
    expect((await cloud.listForAccount(person.id))[0]?.status).toBe("preparing");

    const deleted = await post("/cloud-computer/delete", person, { id, confirm: " Delete " });
    expect(deleted.status).toBe(303);
    expect(stripe.cancel).toHaveBeenCalledTimes(1);
    const deletionStatus = await page("/cloud-computer", person);
    for (const fact of [
      "cloud.deletion.computer",
      "cloud.deletion.backups",
      "cloud.deletion.storage",
    ] as const)
      expect(deletionStatus.body).toContain(`${escapeHtml(cloudWords(fact))} — Pending since`);
  });

  it("shows the store's refusal with what to do next instead of a blank error", async () => {
    const person = await signIn();
    await complete(person.id, randomUUID());
    const [computer] = await cloud.listForAccount(person.id);
    await database.updateTable("cloudComputers").set({ state: "deleted" }).execute();
    const refused = await post("/cloud-computer/suspend", person, { id: computer!.id });
    expect(refused.status).toBe(409);
    expect(refused.body).toContain(escapeHtml(cloudWords("cloud.reason.deleted")));
    expect(refused.body).toContain(escapeHtml(cloudWords("cloud.web.next.other")));
  });

  it.each([
    { browser: true, computer: false },
    { browser: true, computer: true },
    { browser: false, computer: true },
    { browser: false, computer: false },
  ])("says what an Account's deletion takes from somebody with %o", async (has) => {
    const person = await signIn();
    const neighbor = await signIn();
    // Somebody else's browser is never said.
    await giveOnlyBrowser(neighbor.id);
    if (has.computer) await complete(person.id, randomUUID());
    if (has.browser) await giveOnlyBrowser(person.id);
    const before = await page(portalDeleteAccountPath, person);
    expect(before.status).toBe(200);
    expect(before.body.includes("Your cloud browser is deleted with it")).toBe(has.browser);
    expect(before.body.includes("Your Cloud Computer is deleted with it")).toBe(has.computer);

    const confirm = /name="confirm" value="([^"]+)"/u.exec(before.body)![1]!;
    const after = await post(portalDeleteAccountPath, person, { confirm });
    expect(after.status, after.body).toBe(200);
    expect(after.body).toContain("Your Opensteer account is deleted");
    expect(after.body.includes("Your cloud browser is being deleted too.")).toBe(has.browser);
    expect(after.body.includes("finishing your Cloud Computer")).toBe(has.computer);
    expect(await cloud.browserOnly.has(person.id)).toBe(false);
    expect(await cloud.browserOnly.has(neighbor.id)).toBe(true);
  });

  it("says a stopped browser goes with the Account, and not one already deleted", async () => {
    const person = await signIn();
    const id = await giveOnlyBrowser(person.id);
    const said = async () =>
      (await page(portalDeleteAccountPath, person)).body.includes("Your cloud browser");
    await database
      .updateTable("cloudComputers")
      .set({ state: "suspended", operatorSuspension: "stopped" })
      .where("id", "=", id)
      .execute();
    expect(await said()).toBe(true);
    await cloud.browserOnly.delete(person.id);
    expect(await said()).toBe(false);
  });

  /** Somebody with a browser and no computer, as `BrowserOnly` writes them. */
  async function giveOnlyBrowser(accountId: ControlPlaneAccountId) {
    const id = CloudComputerIdSchema.parse(`cc_${randomUUID()}`);
    const now = new Date();
    await database
      .insertInto("cloudComputers")
      .values({
        ...givenBilling(),
        id,
        accountId,
        browserOnly: true,
        state: "active",
        billingStatus: "active",
        bootstrapReceiptAt: now,
        deploymentId: newBrowserOnlyDeployment(),
        phase: "deleted",
        tombstonedAt: now,
        billingSettledAt: now,
        generation: 1,
        hostname: `${id.replace("_", "-")}.invalid`,
        region: "none",
        serverType: "none",
        release: "{}",
        billingCurrency: "usd",
        readinessStartedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    return id;
  }

  async function signIn(provider?: "apple" | "google") {
    const id = ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`);
    const now = new Date();
    await database
      .insertInto("users")
      .values({
        id,
        displayName: "Cloud page tester",
        email: `${id}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      })
      .execute();
    const session = await (await auth.$context).internalAdapter.createSession(id);
    if (provider)
      await database
        .updateTable("authSessions")
        .set({ signInProvider: provider })
        .where("id", "=", session.id)
        .execute();
    const created = await portalSessions.signIn({ accountId: id, accountSessionId: session.id });
    return { id, cookie: `__Host-opensteer.portal=${encodeURIComponent(created.token)}` };
  }

  /** Stripe reports a paid Checkout for this request, as its webhook does. */
  function checkoutRequestId(html: string) {
    const id = /name="requestId" value="([^"]+)"/u.exec(html)?.[1];
    if (!id) throw new Error("Missing checkout form");
    return id;
  }

  /** The computer's Home booted, took this owner and was heard on its route. */
  async function heardHome(id: CloudComputerId, owner: ControlPlaneAccountId) {
    const now = new Date();
    const { host } = await insertMacDeployment(database, owner);
    await publishConnectRoute(database, host.deploymentId);
    const { generation } = await database
      .updateTable("cloudComputers")
      .set({
        phase: "ready",
        bootstrapReceiptAt: now,
        bootCompletedAt: now,
        deploymentId: host.deploymentId,
        hostKeyFingerprint: host.fingerprint,
      })
      .where("id", "=", id)
      .returning("generation")
      .executeTakeFirstOrThrow();
    return { generation, now };
  }

  async function complete(accountId: ControlPlaneAccountId, requestId: string) {
    if (
      !(await database
        .selectFrom("cloudComputerCheckouts")
        .select("requestId")
        .where("requestId", "=", requestId)
        .executeTakeFirst())
    )
      await cloud.checkout(accountId, requestId);
    const key = requestId.replaceAll("-", "");
    const customer = `cus_${key}`;
    const subscription = `sub_${key}`;
    const metadata = { account_id: accountId, request_id: requestId };
    subscriptions.set(subscription, {
      id: subscription,
      customer,
      status: "active",
      latest_invoice: { status: "paid", attempt_count: 1 },
      metadata,
      items: {
        has_more: false,
        data: [{ quantity: 1, price: { id: "price_1", currency: "usd" } }],
      },
    });
    const body = JSON.stringify({
      id: `evt_${randomUUID().replaceAll("-", "")}`,
      type: "checkout.session.completed",
      data: {
        object: {
          id: `cs_test_${key}`,
          mode: "subscription",
          client_reference_id: accountId,
          metadata,
          subscription,
          customer,
          payment_status: "paid",
          currency: "usd",
        },
      },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", webhookSecret)
      .update(`${timestamp}.${body}`)
      .digest("hex");
    const response = await fetch(new URL(cloudComputerStripeWebhookPath, listener), {
      method: "POST",
      body,
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${timestamp},v1=${signature}`,
      },
    });
    expect(response.status, await response.text()).toBe(200);
    return customer;
  }

  function page(path: string, as?: { readonly cookie: string } | { readonly host: string }) {
    return send("GET", path, {
      host: as && "host" in as ? as.host : portalOrigin.host,
      ...(as && "cookie" in as ? { cookie: as.cookie } : {}),
    });
  }

  function post(
    path: string,
    as: { readonly cookie: string },
    fields: Record<string, string>,
    options: { readonly origin?: string } = {},
  ) {
    return send(
      "POST",
      path,
      {
        host: portalOrigin.host,
        origin: options.origin ?? portalOrigin.origin,
        cookie: as.cookie,
        "content-type": "application/x-www-form-urlencoded",
      },
      new URLSearchParams(fields).toString(),
    );
  }

  /** A browser request to the listener; `fetch` cannot name the portal's Host. */
  function send(method: string, path: string, headers: Record<string, string>, body?: string) {
    return new Promise<{
      status: number;
      headers: { get(name: string): string | null };
      body: string;
    }>((resolve, reject) => {
      const outgoing = httpRequest(
        new URL(path, listener),
        {
          method,
          headers:
            body === undefined
              ? headers
              : { ...headers, "content-length": String(Buffer.byteLength(body)) },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            const value = (name: string) => {
              const found = response.headers[name.toLowerCase()];
              return found === undefined ? null : String(found);
            };
            resolve({
              status: response.statusCode ?? 0,
              headers: { get: value },
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
          response.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  }
});
