import { accountDeploymentAbandonPath } from "@opensteer/control-plane-protocol/main-computer-completion";
import { resetManagedCloudTables } from "./reset.test-support.js";
import { ControlPlaneError } from "../server/errors.js";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import {
  accountCloudComputerBillingPortalPath,
  accountCloudComputerCheckoutPath,
  accountCloudComputerPath,
  accountCloudComputersPath,
  accountPathWithUnderstanding,
  accountTransferClaimPath,
  CloudComputerBootResponseSchema,
  type CloudComputerCheck,
  CloudComputerDesiredResponseSchema,
  CloudComputerIdSchema,
  type CloudComputerId,
  cloudComputerBootPath,
  cloudComputerCheckPath,
  cloudComputerReleaseFeedPath,
  CloudComputerReleaseFeedResponseSchema,
  cloudComputerLeasePath,
  cloudComputerDeleteConfirmation,
  cloudComputerReadinessDeadline,
  cloudComputerStripeWebhookPath,
  cloudComputerTransferClaimPath,
  cloudComputerTransferNotHoldingPath,
  cloudComputerTransferStatusPath,
  cloudComputersDesiredPath,
  GoogleComputeServerRefSchema,
  hostLeasePath,
  hostOffersCloudComputerHeader,
  hostTransferArchivePath,
  hostTransferCompletePath,
  hostTransferPath,
  hostTransfersPath,
  PersonalHostAccountAuthoritySchema,
  PersonalHostAccountLinkOperationIdSchema,
  type CloudComputerDesired,
  type ControlPlaneAccountId,
} from "@opensteer/control-plane-protocol";
import {
  HostDiscoveryEnvelopeSchema,
  hostDiscoverySigningBytes,
} from "@opensteer/deployment-authority";
import { digestSecret } from "@opensteer/shared/secretDigest";
import { createLocalJWKSet, jwtVerify } from "jose";
import {
  sql,
  type KyselyPlugin,
  type PluginTransformQueryArgs,
  type PluginTransformResultArgs,
  type QueryResult,
  type RootOperationNode,
  type UnknownRow,
} from "kysely";
import { describe, expect, it, vi } from "vitest";
import { accountOpensteerSlots } from "../account/account-deployment-capacity.js";
import { PersonalAccountLinkOperationCipher } from "../account/personal-account-link-operation-crypto.js";
import { PersonalRemoteAccountService } from "../account/personal-remote-account.js";
import { createId, DeploymentIdSchema, HostKeyFingerprintSchema } from "@opensteer/core";
import { createControlPlaneAuth } from "../auth/auth.js";
import { statementsSent } from "../database/statements.test-support.js";
import {
  billingLapseKeptMilliseconds,
  CloudComputerStore,
  type CloudComputerFinding,
} from "./store.js";
import {
  bearer,
  completionRequest,
  insertMacDeployment,
  publishConnectRoute,
  sourceArchive,
  testHost,
} from "../main-computer/main-computer.test-support.js";
import * as homeReleases from "./home-releases.js";
import { billingErrorDetails } from "./billing-error.js";
import { cloudComputerBillingSettledMigration } from "./migration.js";
import { cloudComputerOperatorUsage, runCloudComputerOperator } from "./operator.js";
import {
  cloudComputerHealthPath,
  reportTime,
  type HomeHealthReport,
} from "@opensteer/protocol/problems";

import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";

integration("Cloud Computer Account service", () => {
  const fixture = cloudComputerFixture();
  const {
    billingAttention,
    boot,
    bootable,
    buy,
    checkout,
    checkoutUrl,
    cipher,
    cloud,
    createBillingStore,
    complete,
    config,
    connectLifecycle,
    connectProvider,
    createAccount,
    database,
    digest,
    directory,
    eraseKey,
    fakeHome,
    getDesired,
    http,
    identity,
    kickBilling,
    lease,
    leaseHeaders,
    logs,
    other,
    portalOrigin,
    portalUrl,
    publicOrigin,
    purchase,
    purge,
    report,
    requestAs,
    stripe,
    subscriptions,
    vault,
    webhook,
    workloadToken,
  } = fixture;
  it("reports only observed preparation, location, Home identity, egress and Stripe renewal facts", async () => {
    const { id, account, order } = await buy();
    const path = accountCloudComputerPath(id);
    const read = async () => {
      const response = await requestAs(account, "GET", path);
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    };
    const steps = (machine: string, opensteer: string, claim: string) => [
      { id: "payment", state: "done" },
      { id: "machine", state: machine },
      { id: "opensteer", state: opensteer },
      { id: "claim", state: claim },
    ];
    const initial = await read();
    expect(initial).toMatchObject({
      status: "preparing",
      region: { id: "us-central1-a", label: "Council Bluffs, IA" },
      steps: steps("current", "pending", "pending"),
    });
    for (const key of ["deploymentId", "egressAddress", "renewsAt", "lastBackupAt"])
      expect(initial).not.toHaveProperty(key);

    const { id: endpoint } = await cloud.fleetEgress.import({
      endpointId: randomUUID(),
      country: "GB",
      requiresCleartextAuth: false,
      username: "user",
      password: "test-password",
    });
    const preparing = (await getDesired(id))!;
    const install = await bootable(preparing);
    const booted = await read();
    // Its browser's exit is the browser service's to ask for, not its Home's boot.
    expect(booted).toMatchObject({
      status: "preparing",
      egress: "pending",
      steps: steps("done", "current", "pending"),
    });
    expect(booted).not.toHaveProperty("deploymentId");
    expect(booted).not.toHaveProperty("egressAddress");

    expect((await complete(preparing)).statusCode).toBe(200);
    expect(await cloud.fleetEgress.assign(id, endpoint)).toEqual({ exitId: endpoint });
    expect(await read()).toMatchObject({ egress: "assigned" });
    expect(await read()).not.toHaveProperty("egressAddress");
    expect(await read()).toMatchObject({
      status: "preparing",
      deploymentId: identity.deploymentId,
      steps: steps("done", "current", "pending"),
    });
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    expect(await read()).toMatchObject({
      status: "preparing",
      steps: steps("done", "done", "current"),
    });
    const home = fakeHome({ hostname: preparing.hostname, boot: install });
    expect(await home.claim()).toBe(true);

    const period = Math.floor(fixture.now.getTime() / 1000) + 3600;
    const stripePeriod = (current_period_end: number) => ({
      ...order.details,
      items: { has_more: false, data: [{ ...order.details.items.data[0]!, current_period_end }] },
    });
    subscriptions.set(order.subscription, stripePeriod(period));
    expect(
      (await webhook("customer.subscription.updated", { id: order.subscription })).statusCode,
    ).toBe(200);
    const ready = await read();
    expect(ready).toMatchObject({
      status: "ready",
      deploymentId: identity.deploymentId,
      renewsAt: new Date(period * 1000).toISOString(),
    });
    expect(ready).not.toHaveProperty("steps");

    subscriptions.set(order.subscription, stripePeriod(period + 3600));
    const billingErrors = vi.fn();
    await cloud.reconcileBilling(billingErrors);
    expect(billingErrors).not.toHaveBeenCalled();
    const listed = await requestAs(account, "GET", accountCloudComputersPath);
    expect(listed.json().computers).toMatchObject([
      {
        id,
        deploymentId: identity.deploymentId,
        renewsAt: new Date((period + 3600) * 1000).toISOString(),
      },
    ]);
    subscriptions.set(order.subscription, {
      ...stripePeriod(period + 3600),
      cancel_at_period_end: true,
    });
    expect(
      (await webhook("customer.subscription.updated", { id: order.subscription })).statusCode,
    ).toBe(200);
    expect(await read()).not.toHaveProperty("renewsAt");
  });

  it("returns distinct client reasons for purchase refusals and billing trouble", async () => {
    const { id, account, order } = await buy();
    const checkoutFor = (buyer: typeof account) =>
      requestAs(buyer, "POST", accountCloudComputerCheckoutPath, { requestId: randomUUID() });
    const duplicate = await checkoutFor(account);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({
      error: {
        reason: "cloud-computer-already-exists",
        message: "You already have a Cloud Computer subscription.",
      },
    });

    await buy();
    const buyer = await createAccount();
    const atCapacity = await checkoutFor(buyer);
    expect(atCapacity.statusCode).toBe(503);
    expect(atCapacity.json()).toMatchObject({
      error: {
        reason: "cloud-computer-no-capacity",
        message: "Cloud Computer checkout is not available right now",
      },
    });
    stripe.validateOffer.mockRejectedValueOnce(new Error("Invalid offer"));
    await expect(cloud.checkOffer()).rejects.toThrow("Invalid offer");
    const salesClosed = await checkoutFor(buyer);
    expect(salesClosed.statusCode).toBe(503);
    expect(salesClosed.json()).toMatchObject({
      error: {
        reason: "cloud-computer-sales-not-open",
        message: "Cloud Computer checkout is not available right now",
      },
    });

    subscriptions.set(order.subscription, { ...order.details, status: "past_due" });
    expect(
      (await webhook("invoice.payment_failed", { subscription: order.subscription })).statusCode,
    ).toBe(200);
    const grace = await requestAs(account, "GET", accountCloudComputerPath(id));
    expect(grace.json()).toMatchObject({
      renewalFailed: true,
      billingGraceUntil: new Date(+fixture.now + 7 * 86_400_000).toISOString(),
    });
    fixture.now = new Date(+fixture.now + 7 * 86_400_000);
    await cloud.reconcileBilling((error) => {
      throw error;
    });
    const billed = await requestAs(account, "GET", accountCloudComputerPath(id));
    expect(billed.json()).toMatchObject({
      status: "suspended",
      reason: "Your subscription ended.",
      canResubscribe: true,
      reasonCode: "cloud-computer-billing-problem",
    });
  });

  it("mounts every Cloud Computer route in the production Fastify composition", async () => {
    const prefix = "/v1/cloud-computers";
    const account = accountCloudComputersPath;
    for (const [method, url] of [
      ["GET", `${prefix}/desired`],
      ["POST", `${prefix}/lease`],
      ["POST", `${prefix}/:id/check`],
      ["POST", `${prefix}/:id/status`],
      ["POST", `${prefix}/:id/boot`],
      ["POST", `${prefix}/:id/boot-complete`],
      ["POST", cloudComputerStripeWebhookPath],
      ["GET", account],
      ["GET", `${account}/:id`],
      ["DELETE", `${account}/:id`],
      ["POST", `${account}/:id/suspend`],
      ["POST", `${account}/:id/resume`],
      ["POST", accountCloudComputerCheckoutPath],
      ["POST", accountCloudComputerBillingPortalPath],
    ] as const)
      expect(fixture.app.hasRoute({ method, url }), `${method} ${url}`).toBe(true);
    expect(fixture.app.hasRoute({ method: "POST", url: `${prefix}/:id/bootstrap` })).toBe(false);
    const denied = await http({ method: "GET", url: cloudComputersDesiredPath });
    expect(denied.statusCode).toBe(401);
    const competing = await http({
      method: "POST",
      url: cloudComputerLeasePath,
      headers: leaseHeaders(),
      payload: { holder: randomUUID() },
    });
    expect(competing.statusCode).toBe(409);
  });

  it("replays checkout requests and events, fences one live computer and honors billing without undoing manual suspension", async () => {
    const { account, order, id } = await buy();
    const start = (requestId: string) =>
      http({
        method: "POST",
        url: accountCloudComputerCheckoutPath,
        headers: account.headers,
        payload: { requestId },
      });
    expect((await start(order.requestId)).json()).toEqual({ url: checkoutUrl });
    expect(checkout).toHaveBeenCalledOnce();
    expect((await start(randomUUID())).statusCode).toBe(409);
    expect(
      (await webhook("checkout.session.completed", order.session, "evt_replay")).statusCode,
    ).toBe(200);
    expect(
      (await webhook("checkout.session.completed", order.session, "evt_replay")).statusCode,
    ).toBe(200);
    const list = await http({
      method: "GET",
      url: accountCloudComputersPath,
      headers: account.headers,
    });
    expect(list.json()).toMatchObject({ computers: [{ id }], plan: config.plan });
    expect(
      await database
        .selectFrom("cloudComputerStripeEvents")
        .selectAll()
        .where("id", "=", "evt_replay")
        .execute(),
    ).toHaveLength(1);
    expect(stripe.subscription).toHaveBeenCalledOnce();

    const invoice = { parent: { subscription_details: { subscription: order.subscription } } };
    subscriptions.set(order.subscription, { ...order.details, status: "past_due" });
    expect((await webhook("invoice.payment_failed", invoice, "evt_failed")).statusCode).toBe(200);
    expect((await webhook("invoice.payment_failed", invoice, "evt_failed")).statusCode).toBe(200);
    expect(stripe.subscription).toHaveBeenCalledTimes(2);
    expect(await cloud.show(id)).toMatchObject({ renewalFailed: true });
    subscriptions.set(order.subscription, order.details);
    expect((await webhook("invoice.paid", invoice)).statusCode).toBe(200);
    expect(await cloud.show(id)).not.toHaveProperty("billingGraceUntil");
    expect(await cloud.show(id)).not.toHaveProperty("renewalFailed");
    expect((await getDesired(id))?.state).toBe("active");
    await cloud.mutate(id, "suspend", account.id);
    expect((await webhook("invoice.paid", invoice)).statusCode).toBe(200);
    expect((await getDesired(id))?.state).toBe("suspended");
    await cloud.mutate(id, "resume", account.id);
    subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    expect(
      (await webhook("customer.subscription.deleted", { id: order.subscription })).statusCode,
    ).toBe(200);
    expect((await webhook("invoice.paid", invoice)).statusCode).toBe(200);
    expect((await getDesired(id))?.state).toBe("suspended");
    expect(await cloud.show(id)).toMatchObject({ reason: "Your subscription ended." });
  });

  it("reads the record of addresses at a first boot", async () => {
    const original = await createAccount();
    const { host } = await insertMacDeployment(database, original.id);
    await database.deleteFrom("deployments").where("id", "=", host.deploymentId).execute();
    const { id } = await buy();
    const computer = (await getDesired(id))!;
    await bootable(computer);
    const refused = await complete(computer, { ...identity, deploymentId: host.deploymentId });
    expect(refused.statusCode).toBe(409);
    expect((await getDesired(id))?.observedIdentity).toBeUndefined();
    expect((await complete(computer)).statusCode).toBe(200);
  });

  it("starts boot expiry on server creation, fences revisions, and pins only boot-complete", async () => {
    const { id } = await buy();
    expect(
      (
        await http({
          method: "GET",
          url: cloudComputersDesiredPath,
          headers: {
            authorization: `Bearer ${await workloadToken("team@example.iam.gserviceaccount.com")}`,
          },
        })
      ).statusCode,
    ).toBe(403);
    const initial = (await getDesired(id))!;
    expect(initial.bootstrapToken).toBeTruthy();
    const denied = await boot(
      initial,
      initial.bootstrapToken,
      CloudComputerIdSchema.parse(`cc_${randomUUID()}`),
    );
    expect(denied.statusCode).toBe(401);
    expect(denied.body).not.toContain(initial.bootstrapToken!);
    expect((await boot(initial)).statusCode).toBe(401);
    expect((await report(initial)).json()).toEqual({ recorded: false });
    fixture.now = new Date(fixture.now.getTime() + 21 * 60_000);
    expect(await cloud.lease(lease, true)).toBe(true);
    expect((await getDesired(id))?.bootstrapToken).toBe(initial.bootstrapToken);
    await cloud.mutate(id, "reissue");
    const first = (await getDesired(id))!;
    expect(first.generation).toBe(initial.generation);
    expect(first.bootstrapToken).not.toBe(initial.bootstrapToken);
    expect(
      (await report(initial, { phase: "provisioning", observedIdentity: null })).json(),
    ).toEqual({ recorded: false });

    const config = await bootable(first);
    expect((await boot(first)).json()).toEqual(config);
    expect((await getDesired(id))?.observedIdentity).toBeUndefined();
    expect((await report(first)).json()).toEqual({ recorded: false });
    expect((await complete(first)).json()).toEqual({ completed: true });
    expect((await complete(first)).json()).toEqual({ completed: true });
    expect(
      (await complete(first, { ...identity, hostKeyFingerprint: `sha256:${"b".repeat(43)}` }))
        .statusCode,
    ).toBe(401);
    expect((await boot(first)).statusCode).toBe(401);
    const pinned = (await getDesired(id))!;
    expect(pinned.observedIdentity).toEqual(identity);
    expect((await report(pinned)).json()).toEqual({ recorded: true });
    expect(
      (
        await report(pinned, {
          observedIdentity: { ...identity, hostKeyFingerprint: `sha256:${"b".repeat(43)}` },
        })
      ).statusCode,
    ).toBe(409);
    const offered = (await fakeHome({ hostname: pinned.hostname, boot: config }).ask()).json();
    const setup: string = offered.claim.setupCode;
    expect(digestSecret(setup)).toBe(config.setupCodeDigest);
    expect(JSON.stringify(config)).not.toContain(setup);
    expect(logs.join("")).not.toContain(first.bootstrapToken!);

    // Down again 50 ms after it became ready: the provisioner's deadline clock starts again with
    // this outage, never kept from the attempt before it. The watch's outage starts now; its run
    // of outages is the one the reissue began, 50 ms ago, since it was ready only 50 ms between.
    const reissuedAt = fixture.now;
    fixture.now = new Date(fixture.now.getTime() + 50);
    expect((await report(pinned, { phase: "booting" })).json()).toEqual({ recorded: true });
    expect((await getDesired(id))?.readinessStartedAt).toBe(fixture.now.toISOString());
    expect(
      await database
        .selectFrom("cloudComputers")
        .select(["downAt", "unstableSince"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ downAt: fixture.now, unstableSince: reissuedAt });
    expect((await getDesired(id))?.observedIdentity).toEqual(identity);

    await expect(cloud.mutate(id, "reissue")).rejects.toThrow("still working cannot be reissued");
  });

  it("recovers a claim the Home committed from the Home's own receipt", async () => {
    const { account, id } = await buy();
    const computer = (await getDesired(id))!;
    const booted = await bootable(computer);
    expect((await complete(computer)).statusCode).toBe(200);
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    const home = fakeHome({ hostname: computer.hostname, boot: booted });
    // The Home took its owner, and its receipt never reached Account.
    const first = await home.take((await home.ask()).json().claim);
    expect(home.state.owner).toBe(account.id);
    expect((await cloud.show(id, account.id)).status).toBe("preparing");
    // It asks again, answers the same claim with its first receipt, and may say so twice.
    expect(await home.claim()).toBe(true);
    expect(home.state.claims).toBe(2);
    expect(home.state.receipt).toBe(first);
    expect((await home.send(first!)).json()).toEqual({ recorded: true });
    expect((await home.ask()).json()).toEqual({ claim: null });
    expect(
      (
        await database
          .selectFrom("cloudComputers")
          .select("bootstrapReceipt")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).bootstrapReceipt,
    ).toEqual(first);
    expect((await cloud.show(id, account.id)).status).toBe("ready");
    await expect(directory.listDeployments(account.id)).resolves.toHaveLength(1);
  });

  it("never claims a Home whose identity differs from the one Account pinned", async () => {
    const { account, id } = await buy();
    const computer = (await getDesired(id))!;
    const booted = await bootable(computer);
    expect((await complete(computer)).statusCode).toBe(200);
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    const impostor = fakeHome({
      hostname: computer.hostname,
      boot: booted,
      deploymentId: "dep_00000000-0000-4000-8000-000000000099",
    });
    expect((await impostor.ask()).statusCode).toBe(409);
    expect(await impostor.claim()).toBe(false);
    expect(impostor.state.claims).toBe(0);
    await expect(directory.listDeployments(account.id)).resolves.toEqual([]);
    const home = fakeHome({ hostname: computer.hostname, boot: booted });
    // A receipt for another claim, or changed on the way, gives nobody this Home.
    const receipt = (await home.take((await home.ask()).json().claim))!;
    for (const forged of [
      { ...receipt, document: { ...receipt.document, linkGeneration: "x".repeat(43) } },
      { ...receipt, signature: "A".repeat(86) },
    ])
      expect((await home.send(forged)).statusCode).toBe(409);
    await expect(directory.listDeployments(account.id)).resolves.toEqual([]);

    // Unclaimed for an hour, it needs a person; its Home goes on asking and still gets its owner.
    expect((await cloud.show(id, account.id)).status).toBe("preparing");
    await database
      .updateTable("cloudComputers")
      .set({ readinessStartedAt: new Date(fixture.now.getTime() - 61 * 60_000) })
      .where("id", "=", id)
      .executeTakeFirstOrThrow();
    expect(await cloud.show(id, account.id)).toMatchObject({
      status: "needs_attention",
      reason: "Your Cloud Computer took too long to set up. Contact support.",
    });
    expect(await home.claim()).toBe(true);
    expect(home.state.owner).toBe(account.id);
    expect((await cloud.show(id, account.id)).status).toBe("ready");
    await expect(runCloudComputerOperator(cloud, ["claim-retry", id])).rejects.toThrow(
      "no eligible failed claim",
    );
  });

  it("diagnoses a Home with operator list and show without printing boot secrets", async () => {
    const { account, id } = await buy();
    const computer = (await getDesired(id))!;
    const booted = await bootable(computer);
    expect(booted.release.images.host).toMatch(/@sha256:/u);
    const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
    expect(await run("show", id)).toMatchObject({
      id,
      accountId: account.id,
      state: "active",
      phase: "provisioning",
      generation: computer.generation,
      revision: computer.revision,
      hostname: computer.hostname,
      providerServerId: "7",
      ipv4: "192.0.2.7",
      bootstrapExpiresAt: expect.any(Date),
      deletionRequestedAt: null,
    });
    expect((await complete(computer)).statusCode).toBe(200);
    const pinned = (await getDesired(id))!;
    expect((await report(pinned)).statusCode).toBe(200);
    const view = await run("show", id);
    expect(view).toMatchObject({
      phase: "ready",
      deploymentId: identity.deploymentId,
      hostKeyFingerprint: identity.hostKeyFingerprint,
      bootCompletedAt: expect.any(Date),
      claim: { error: null, receiptAt: null },
      lastError: null,
    });
    expect(await run("list")).toEqual([view]);
    const output = JSON.stringify(view);
    for (const secret of [
      computer.bootstrapToken,
      booted.managedHome?.oidc.clientSecret,
      booted.setupCodeDigest,
      booted.backup.password,
      booted.backup.secretAccessKey,
    ])
      expect(output).not.toContain(secret!);
    // Disk snapshots, not stored archives, rebuild a lost Cloud Computer: no `replace` command.
    expect(cloudComputerOperatorUsage).not.toContain("replace <computer-id>");
    stripe.cancel.mockRejectedValueOnce(new Error("Stripe is unreachable"));
    await run("delete", id);
    expect(await run("show", id)).toMatchObject({ deletionRequestedAt: expect.any(Date) });
  });

  it("lists reserved backup targets and removes released targets without permitting old prefixes", async () => {
    const account = await createAccount();
    const order = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: order.requestId,
        })
      ).statusCode,
    ).toBe(200);
    const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
    const pool = await cloud.listBackupTargets();
    const reserved = pool.find((target) => target.reserved)!;
    expect(await run("backup-list")).toContainEqual(
      expect.objectContaining({
        id: reserved.id,
        computerId: null,
        reservation: {
          accountId: account.id,
          requestId: order.requestId,
          stripeSessionId: order.session.id,
          expiresAt: expect.any(Date),
          paidAt: null,
        },
      }),
    );
    expect(JSON.stringify(pool)).not.toMatch(/secret-[ab]|access-[ab]|checkout\.stripe/u);
    await expect(run("backup-remove", reserved.id)).rejects.toThrow("reserved");
    expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
    const id = (await cloud.listForAccount(account.id))[0]!.id;
    await expect(run("backup-remove", reserved.id)).rejects.toThrow("assigned");
    await run("delete", id);
    const deleting = (await getDesired(id))!;
    await report(deleting, {
      phase: "deleted",
      providerServerId: null,
      ipv4: null,
      observedIdentity: null,
    });
    expect(await run("backup-list")).toContainEqual(
      expect.objectContaining({
        id: reserved.id,
        needsRotation: true,
        reserved: false,
      }),
    );
    await expect(run("backup-remove", reserved.id)).rejects.toThrow("reserved");
    await cloud.reconcileBackupErasure(() => {
      throw new Error("Purge failed");
    });
    expect(await run("backup-remove", reserved.id)).toEqual({ removed: true });
    expect(await run("backup-list")).not.toContainEqual(
      expect.objectContaining({ id: reserved.id }),
    );
    await expect(
      cloud.addBackupTarget({
        endpoint: reserved.endpoint,
        bucket: reserved.bucket,
        prefix: reserved.prefix,
        accessKeyId: "new-key",
        secretAccessKey: "new-secret",
      }),
    ).rejects.toThrow();
  });

  it("sends no lastBackupAt and watches no backups of a Cloud Computer", async () => {
    const { account, id } = await buy();
    const current = (await getDesired(id))!;
    const booted = await bootable(current);
    expect((await complete(current)).statusCode).toBe(200);
    expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
    expect(await fakeHome({ hostname: current.hostname, boot: booted }).claim()).toBe(true);
    const depId = DeploymentIdSchema.parse(identity.deploymentId);
    const read = () => requestAs(account, "GET", accountCloudComputerPath(id));
    expect((await read()).json()).not.toHaveProperty("lastBackupAt");
    // The legacy restic backup report route is retired.
    expect(
      (await http({ method: "POST", url: `/v1/cloud-computers/${id}/backup`, payload: {} }))
        .statusCode,
    ).toBe(404);
    // A stale cloud_computers.last_backup_at value is ignored by both views and watch.
    const staleLegacy = new Date(fixture.now.getTime() - 10_000);
    await sql`update public.cloud_computers set last_backup_at = ${staleLegacy} where id = ${id}`.execute(
      database,
    );
    expect((await read()).json()).not.toHaveProperty("lastBackupAt");

    // A backup an earlier release kept for this Opensteer is never read: no view says when it was
    // made, and no watch counts how long ago.
    const backupId = `dbk_${randomUUID()}`;
    await sql`
      insert into deployment_backups (
        id, deployment_id, account_id, epoch, archive_id, quiesced, state, object_key, upload_id,
        wrapped_key, manifest, size_bytes, created_at, completed_at
      ) values (
        ${backupId}, ${depId}, ${account.id}, 1, ${randomUUID()}, false, 'completed',
        ${`backups/${backupId}`}, null, 'wrapped-test-key', '{}'::jsonb, 64, ${fixture.now}, ${fixture.now}
      )
    `.execute(database);
    expect((await read()).json()).not.toHaveProperty("lastBackupAt");
    expect(
      JSON.stringify((await requestAs(account, "GET", accountCloudComputersPath)).json()),
    ).not.toContain("lastBackupAt");
    fixture.now = new Date(fixture.now.getTime() + 37 * 60 * 60_000);
    expect(JSON.stringify(await cloud.watch(30 * 60_000))).not.toContain("backup_overdue");
  });

  it("tells a booted Home the release it is to run now, and nobody else", async () => {
    const { id } = await buy();
    const computer = (await getDesired(id))!;
    const booted = await bootable(computer);
    const oidc = booted.managedHome!.oidc;
    const credentials = (secret: string) =>
      `Basic ${Buffer.from(`${oidc.clientId}:${secret}`).toString("base64")}`;
    const read = (authorization?: string) =>
      http({
        method: "GET",
        url: cloudComputerReleaseFeedPath(id),
        ...(authorization ? { headers: { authorization } } : {}),
      });
    // Not before its boot completed.
    expect((await read(credentials(oidc.clientSecret))).statusCode).toBe(401);
    expect((await complete(computer)).statusCode).toBe(200);
    const answer = await read(credentials(oidc.clientSecret));
    expect(answer.statusCode).toBe(200);
    expect(answer.headers["cache-control"]).toBe("no-store");
    // The whole release as the account's own config names it now: version, digests and recipe.
    expect(CloudComputerReleaseFeedResponseSchema.parse(answer.json())).toEqual({
      release: { version: config.release.version, images: config.release.images },
      portalOrigin: portalOrigin.origin,
      appHostSuffix: null,
      recipe: { url: "https://releases.example.test/install.sh", sha256: digest },
    });
    expect((await read()).statusCode).toBe(401);
    expect((await read(credentials("ocs_" + "A".repeat(43)))).statusCode).toBe(401);
    expect((await read(`Bearer ${computer.bootstrapToken}`)).statusCode).toBe(401);
  });

  it("answers unchanged only for the booted Home and never uses that answer for a full check", async () => {
    const { id } = await buy();
    const computer = (await getDesired(id))!;
    const { clientId, clientSecret } = (await bootable(computer)).managedHome!.oidc;
    const authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    expect((await complete(computer)).statusCode).toBe(200);
    const read = (tag?: string, credential = authorization) =>
      http({
        method: "GET",
        url: cloudComputerReleaseFeedPath(id),
        headers: { authorization: credential, ...(tag && { "if-none-match": tag }) },
      });
    const opens = vi.spyOn(cipher, "open");
    const first = await read();
    expect(opens).toHaveBeenCalledOnce();
    const tag = first.headers.etag!;
    expect(tag).toMatch(/^"[a-f0-9]{64}"$/u);
    expect(await read(tag, "Basic invalid")).toMatchObject({ statusCode: 401 });
    expect(await read('"different"')).toMatchObject({ statusCode: 200, body: first.body });
    expect(await read(tag)).toMatchObject({ statusCode: 304, body: "", headers: { etag: tag } });
    await cloud.holdHomeRelease(config.release.version, "stop");
    expect((await read()).statusCode).toBe(503);
    fixture.now = new Date(fixture.now.getTime() + 1_001);
    expect((await read(tag)).statusCode).toBe(503);
  });

  it("immediately retries a failed shared decision on the next conditional check", async () => {
    const { id } = await buy();
    const computer = (await getDesired(id))!;
    const { clientId, clientSecret } = (await bootable(computer)).managedHome!.oidc;
    const authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    expect((await complete(computer)).statusCode).toBe(200);
    const store = new CloudComputerStore(database, fixture.cloudOptions);
    const look = vi
      .spyOn(homeReleases, "findHomeRelease")
      .mockRejectedValueOnce(new Error("offline"));
    await expect(store.releaseFeedUnchanged(id, authorization, '"old"')).rejects.toThrow("offline");
    expect(await store.releaseFeedUnchanged(id, authorization, '"old"')).toBe(false);
    expect(await store.releaseFeedUnchanged(id, authorization, '"old"')).toBe(false);
    expect(look).toHaveBeenCalledTimes(2);
  });

  it("counts authenticated feed checks separately from failed attempts at the same address", async () => {
    const { id } = await buy();
    const computer = (await getDesired(id))!;
    const { clientId, clientSecret } = (await bootable(computer)).managedHome!.oidc;
    const authorization = `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`;
    expect((await complete(computer)).statusCode).toBe(200);
    const read = (credential: string) =>
      http({
        method: "GET",
        url: cloudComputerReleaseFeedPath(id),
        headers: { authorization: credential },
      });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let attempt = 0; attempt < 20; attempt++)
        expect((await read("Basic invalid")).statusCode).toBe(401);
      for (let attempt = 0; attempt < 20; attempt++)
        expect((await read(authorization)).statusCode).toBe(200);
      const opens = vi.spyOn(cipher, "open");
      expect((await read(authorization)).statusCode).toBe(429);
      expect(opens).not.toHaveBeenCalled();
      vi.setSystemTime(Date.now() + 60_000);
      // A Home still spends its own quota when all releases are held.
      await cloud.holdHomeRelease(config.release.version, "stop");
      for (let attempt = 0; attempt < 20; attempt++)
        expect((await read(authorization)).statusCode).toBe(503);
      expect((await read(authorization)).statusCode).toBe(429);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends an explicit null appHostSuffix on boot/release-feed when no apps domain is configured, and emits <cc-label>.<appsDomain> when configured (M1, S5)", async () => {
    const { id } = await buy();
    const desiredDefault = (await getDesired(id))!;
    const bootedDefault = await bootable(desiredDefault);
    expect(bootedDefault.appHostSuffix).toBeNull();

    // With OPENSTEER_CLOUD_COMPUTER_APPS_DOMAIN configured, the same stored Home derives
    // <cc-label>.<appsDomain> in boot and release-feed without any DB migration.
    const separateConfig = { ...config, appsDomain: "home-apps.example.net" };
    const separateStore = new CloudComputerStore(database, {
      config: separateConfig,
      accountOrigin: publicOrigin,
      portalOrigin,
      cipher,
      stripe,
      now: () => fixture.now,
      backupKeyVault: vault,
      purgeBackupStep: purge,
    });
    const expectedSuffix = `${id.replace("_", "-")}.home-apps.example.net`;
    const separateBoot = await separateStore.boot(id, {
      hostname: desiredDefault.hostname,
      bootstrapToken: desiredDefault.bootstrapToken!,
    });
    expect(CloudComputerBootResponseSchema.parse(separateBoot).appHostSuffix).toBe(expectedSuffix);

    expect((await complete(desiredDefault)).statusCode).toBe(200);
    const oidc = bootedDefault.managedHome!.oidc;
    const auth = `Basic ${Buffer.from(`${oidc.clientId}:${oidc.clientSecret}`).toString("base64")}`;
    const feedDefault = await http({
      method: "GET",
      url: cloudComputerReleaseFeedPath(id),
      headers: { authorization: auth },
    });
    expect(feedDefault.statusCode).toBe(200);
    expect(
      CloudComputerReleaseFeedResponseSchema.parse(feedDefault.json()).appHostSuffix,
    ).toBeNull();
    expect((await separateStore.releaseFeedForHome(id, auth)).appHostSuffix).toBe(expectedSuffix);
  });

  it("keeps each Cloud Computer's latest health report for its operator, and takes no report from anyone else", async () => {
    const { id } = await buy();
    const current = (await getDesired(id))!;
    const oidc = (await bootable(current)).managedHome!.oidc;
    const report: HomeHealthReport = {
      schema: 1,
      home: "cloud-computer",
      version: "1.4.0",
      disk: "70-85",
      services: { host: "healthy", runner: "unhealthy" },
      problems: [
        {
          code: "stop.unconfirmed",
          count: 2,
          firstSeenAt: reportTime(fixture.now),
          lastSeenAt: reportTime(fixture.now),
          fields: {},
        },
      ],
    };
    const send = (payload: unknown, credentials = oidc, source = "198.51.100.1") =>
      http({
        method: "POST",
        url: cloudComputerHealthPath(id),
        headers: {
          "x-forwarded-for": source,
          authorization: `Basic ${Buffer.from(`${credentials.clientId}:${credentials.clientSecret}`).toString("base64")}`,
        },
        payload,
      });
    const show = async () =>
      ((await runCloudComputerOperator(cloud, ["show", id])) as { health: unknown }).health;
    // Only a booted Home, with its own credentials, and only the fixed schema.
    expect((await send(report)).statusCode).toBe(401);
    expect((await complete(current)).statusCode).toBe(200);
    const transactions = vi.spyOn(database, "transaction");
    const wrong = { ...oidc, clientSecret: `ocs_${"x".repeat(43)}` };
    try {
      for (let n = 0; n < 20; n++)
        expect((await send(report, wrong, "198.51.100.2")).statusCode).toBe(401);
      expect((await send(report, wrong, "198.51.100.2")).statusCode).toBe(429);
      expect(transactions).not.toHaveBeenCalled();
    } finally {
      transactions.mockRestore();
    }
    for (const bad of [
      { ...report, note: "https://example.com/a-private-page" },
      { ...report, home: "server" },
      { ...report, version: "1.0.0-person.example.com" },
      { ...report, problems: [{ ...report.problems[0], firstSeenAt: fixture.now.toISOString() }] },
      { ...report, problems: [{ ...report.problems[0], fields: { detail: "Bearer TOKEN" } }] },
    ])
      expect((await send(bad)).statusCode).toBe(400);
    expect(await show()).toBeNull();
    expect((await send(report)).statusCode).toBe(204);
    expect(await show()).toEqual({ receivedAt: fixture.now, report });
    // The next report replaces it; nothing older is kept.
    fixture.now = new Date(fixture.now.getTime() + 15 * 60_000);
    const later = { ...report, services: { host: "healthy", runner: "healthy" }, problems: [] };
    expect((await send(later)).statusCode).toBe(204);
    expect(await show()).toEqual({ receivedAt: fixture.now, report: later });
    expect(await database.selectFrom("cloudComputerHealth").select("computerId").execute()).toEqual(
      [{ computerId: id }],
    );
    // There is no route for anyone else to read it.
    expect(
      (await http({ method: "GET", url: `/v1/account/cloud-computers/${id}/health` })).statusCode,
    ).toBe(404);

    // Ready and claimed, then an hour with no report: the watch says so.
    await database
      .updateTable("cloudComputers")
      .set({ phase: "ready", bootstrapReceiptAt: fixture.now })
      .where("id", "=", id)
      .execute();
    fixture.now = new Date(fixture.now.getTime() + 61 * 60_000);
    expect(
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.report_missing",
      ),
    ).toEqual([{ event: "account.cloud_computer.report_missing", computerId: id, minutes: 61 }]);

    // A person's own Home sends Opensteer nothing: there is no route to send it to.
    expect(
      (await http({ method: "POST", url: "/v1/problem-reports", payload: {} })).statusCode,
    ).toBe(404);
  });

  it("registers and assigns a browser exit without showing its login to anyone", async () => {
    const { id } = await buy();
    const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
    const exitId = randomUUID();
    await expect(run("egress-assign", id, exitId)).rejects.toThrow("not available");
    const exit = {
      endpointId: exitId,
      country: "GB",
      requiresCleartextAuth: false,
      username: "late-user",
      password: "late-password",
    };
    await expect(
      cloud.fleetEgress.import({ ...exit, requiresCleartextAuth: true }),
    ).rejects.toThrow("Invalid browser exit");
    await cloud.fleetEgress.import(exit);
    expect(await run("egress-assign", id, exitId)).toEqual({ exitId });
    expect(await run("egress-assign", id, exitId)).toEqual({ exitId });
    // Exactly this: an operator's listing never carries the login.
    expect(await run("egress-list")).toEqual([
      { id: exitId, computerId: id, needsRotation: false, country: "GB" },
    ]);
    expect(await bootable((await getDesired(id))!)).not.toHaveProperty("egress");
    await expect(run("egress-remove", exitId)).rejects.toThrow("in use");

    await run("delete", id);
    await report((await getDesired(id))!, {
      phase: "deleted",
      providerServerId: null,
      ipv4: null,
      observedIdentity: null,
    });
    expect(await run("egress-list")).toEqual([
      { id: exitId, computerId: null, needsRotation: true, country: "GB" },
    ]);
    expect(await run("egress-remove", exitId)).toEqual({ removed: true });
    expect(await run("egress-list")).toEqual([]);
    await expect(cloud.fleetEgress.import(exit)).rejects.toThrow("new password");
    await expect(
      cloud.fleetEgress.import({ ...exit, password: "new-late-password" }),
    ).resolves.toEqual({ id: exitId });
    expect(logs.join("")).not.toContain(exit.password);
  });

  it("shows the lease and atomically releases only the named expired holder", async () => {
    const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
    expect(await run("lease-show")).toMatchObject({
      holder: lease,
      expiresAt: expect.any(Date),
      expired: false,
    });
    await expect(run("lease-release", lease)).rejects.toThrow("expired lease");
    fixture.now = new Date(fixture.now.getTime() + 10 * 60_000 + 1);
    expect(await run("lease-show")).toMatchObject({ holder: lease, expired: true });
    await expect(run("lease-release", randomUUID())).rejects.toThrow("expired lease");
    expect(await run("lease-release", lease)).toEqual({ released: true });
    expect(await run("lease-show")).toBeNull();
    const holder = randomUUID();
    expect(
      (
        await http({
          method: "POST",
          url: cloudComputerLeasePath,
          headers: leaseHeaders(),
          payload: { holder },
        })
      ).statusCode,
    ).toBe(200);
    await expect(run("lease-release", lease)).rejects.toThrow("expired lease");
    expect(await run("lease-show")).toMatchObject({ holder, expired: false });
  });

  it("runs billing once through the shared advisory lock and redacts diagnostic errors", async () => {
    const run = () => runCloudComputerOperator(cloud, ["billing-reconcile"]);
    await other.connection().execute(async (connection) => {
      await sql`select pg_advisory_lock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
        connection,
      );
      try {
        expect(await run()).toEqual({ ran: false, errors: [] });
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
          connection,
        );
      }
    });
    stripe.validateOffer.mockRejectedValueOnce(
      new ControlPlaneError("unavailable", "sk_test_private", {
        cause: new Error("webhook-secret-private"),
      }),
    );
    expect(await run()).toEqual({
      ran: true,
      errors: [
        {
          type: "ControlPlaneError",
          code: "unavailable",
          status: 503,
          message: "Account billing request failed",
        },
      ],
    });
  });

  it("reports computer findings and runs the ordinary sweep even when signup work fails", async () => {
    const { id } = await buy();
    const billing = createBillingStore();
    const onError = vi.fn();
    const onFinding = vi.fn();
    const sweep = vi.spyOn(billing.browserOnly, "sweep");
    const cleanupError = new Error("cleanup");
    const countError = new Error("counts");
    vi.spyOn(billing.browserOnly, "sweepSignup").mockRejectedValueOnce(cleanupError);
    const counts = vi.spyOn(billing.browserOnly, "counts").mockRejectedValueOnce(countError);
    expect(await billing.reconcileBilling(onError, { onFinding, notReadyAfterMs: 0 })).toBe(true);
    expect(sweep).toHaveBeenCalledOnce();
    expect(onFinding).toHaveBeenCalledWith(
      expect.objectContaining({ event: "account.cloud_computer.not_ready", computerId: id }),
    );
    expect(onFinding).toHaveBeenCalledBefore(counts);
    expect(onError.mock.calls).toEqual([[cleanupError], [countError]]);
  });

  it("reconciles a subscription and reports findings with one pooled connection", async () => {
    const { id } = await buy();
    stripe.subscription.mockClear();
    const billing = createBillingStore();
    const onError = vi.fn();
    const onFinding = vi.fn();
    await expect(
      billing.reconcileBilling(onError, { onFinding, notReadyAfterMs: 0 }),
    ).resolves.toBe(true);
    expect(onError).not.toHaveBeenCalled();
    expect(stripe.subscription).toHaveBeenCalled();
    expect(onFinding).toHaveBeenCalledWith(
      expect.objectContaining({ event: "account.cloud_computer.not_ready", computerId: id }),
    );
  });

  it("tells the operator of a person who paid and has no working Cloud Computer, and a low pool", async () => {
    const { id, account } = await buy();
    const findings = async (event: string) =>
      (await cloud.watch(30 * 60_000)).filter((finding) => finding.event === event);
    expect(await findings("account.cloud_computer.not_ready")).toEqual([]);
    fixture.now = new Date(fixture.now.getTime() + 31 * 60_000);
    expect(await findings("account.cloud_computer.not_ready")).toEqual([
      expect.objectContaining({ computerId: id, phase: "provisioning", minutes: 31 }),
    ]);
    // A failed setup is said once, with its cause, as it turns failed; the watch keeps saying it.
    // The provisioner's lease lapsed with the half hour: it takes it again.
    expect(
      (
        await http({
          method: "POST",
          url: cloudComputerLeasePath,
          headers: leaseHeaders(),
          payload: { holder: lease },
        })
      ).statusCode,
    ).toBe(200);
    const computer = (await getDesired(id))!;
    const failed = {
      phase: "failed",
      observedIdentity: null,
      providerServerId: null,
      ipv4: null,
      lastError: "The Cloud Computer provider operation failed.",
    } as const;
    expect((await report(computer, failed)).json()).toEqual({ recorded: true });
    expect((await report(computer, failed)).json()).toEqual({ recorded: true });
    const setupFailed = logs
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line.event === "account.cloud_computer.setup_failed");
    expect(setupFailed).toEqual([
      expect.objectContaining({ computerId: id, code: "provider-failed", phase: "failed" }),
    ]);
    expect(await findings("account.cloud_computer.not_ready")).toEqual([
      expect.objectContaining({ computerId: id, phase: "failed", code: "provider-failed" }),
    ]);
    // Ready and claimed.
    const watchedDep = await insertMacDeployment(database, account.id);
    await database
      .updateTable("cloudComputers")
      .set({
        phase: "ready",
        lastError: null,
        deploymentId: watchedDep.host.deploymentId,
        bootstrapReceiptAt: fixture.now,
        bootCompletedAt: fixture.now,
      })
      .where("id", "=", id)
      .execute();
    expect(await findings("account.cloud_computer.not_ready")).toEqual([]);
    // Two backup targets, one held by this computer. No exit at all is a choice: people reach the
    // web through a computer of their own.
    const backupLow = { event: "account.pool.low", pool: "backup", free: 1 };
    expect(await findings("account.pool.low")).toEqual([backupLow]);
    const exitId = randomUUID();
    await cloud.fleetEgress.import({
      endpointId: exitId,
      country: "GB",
      requiresCleartextAuth: false,
      username: "watch",
      password: "watch",
    });
    await cloud.fleetEgress.assign(id, exitId);
    expect(await findings("account.pool.low")).toEqual([
      backupLow,
      { event: "account.pool.low", pool: "egress", free: 0 },
    ]);
    // Claimed, then resumed or rebooted and never ready again: readiness starts over, and once the
    // limit passes it is a person who pays and has no working computer (R2).
    await database
      .updateTable("cloudComputers")
      .set({ phase: "booting", readinessStartedAt: fixture.now })
      .where("id", "=", id)
      .execute();
    expect(await findings("account.cloud_computer.not_ready")).toEqual([]);
    fixture.now = new Date(fixture.now.getTime() + 31 * 60_000);
    expect(await findings("account.cloud_computer.not_ready")).toEqual([
      { event: "account.cloud_computer.not_ready", computerId: id, phase: "booting", minutes: 31 },
    ]);
  });

  it("never pages a working computer for one short restart, whatever clock was kept (U1)", async () => {
    const { id } = await buy();
    await database
      .updateTable("cloudComputers")
      .set({ bootCompletedAt: fixture.now, bootstrapReceiptAt: fixture.now })
      .where("id", "=", id)
      .execute();
    const takeLease = () =>
      http({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: leaseHeaders(),
        payload: { holder: lease },
      });
    const to = async (phase: "ready" | "booting") => {
      expect((await takeLease()).statusCode).toBe(200);
      const current = (await getDesired(id))!;
      expect(
        (
          await report(
            current,
            phase === "ready"
              ? {}
              : {
                  phase: "booting",
                  observedIdentity: null,
                  providerServerId: 7,
                  ipv4: "192.0.2.7",
                },
          )
        ).json(),
      ).toEqual({ recorded: true });
    };
    const notReady = async () =>
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.not_ready",
      );
    const later = (ms: number) => {
      fixture.now = new Date(fixture.now.getTime() + ms);
    };
    // A slow first set-up: ready ten minutes after its clock began.
    later(10 * 60_000);
    await to("ready");
    // A 26-second restart (an update, a provider write not confirmed on one pass) at any minute
    // of the next forty, the window the kept clock would have paged in included.
    for (let minute = 1; minute <= 40; minute += 3) {
      later(3 * 60_000);
      await to("booting");
      expect(await notReady(), `minute ${minute}`).toEqual([]);
      later(26_000);
      expect(await notReady(), `minute ${minute}`).toEqual([]);
      await to("ready");
    }
    // The review's case: ready for hours, one real outage of 8 minutes, ready again for 23, then
    // one booting report.
    later(6 * 60 * 60_000);
    await to("booting");
    later(8 * 60_000);
    await to("ready");
    later(23 * 60_000);
    await to("booting");
    expect(await notReady()).toEqual([]);
    later(26_000);
    expect(await notReady()).toEqual([]);
    // Still down two minutes on, inside the clock kept from the 8-minute outage: now it pages.
    later(2 * 60_000);
    expect(await notReady()).toEqual([
      expect.objectContaining({ computerId: id, phase: "booting" }),
    ]);
  });

  it("pages a computer that was ready, then resumed, with no report from the provisioner after", async () => {
    const takeLease = () =>
      http({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: leaseHeaders(),
        payload: { holder: lease },
      });
    const notReady = async () =>
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.not_ready",
      );
    // Ready and claimed through the provisioner's own report, so its outage clock was cleared.
    const working = async () => {
      const bought = await buy();
      await database
        .updateTable("cloudComputers")
        .set({ bootCompletedAt: fixture.now, bootstrapReceiptAt: fixture.now })
        .where("id", "=", bought.id)
        .execute();
      expect((await takeLease()).statusCode).toBe(200);
      expect((await report((await getDesired(bought.id))!, {})).json()).toEqual({
        recorded: true,
      });
      return bought;
    };
    const resumed = await working();
    fixture.now = new Date(fixture.now.getTime() + 60 * 60_000);
    expect(await notReady()).toEqual([]);
    // A Resume puts it back to provisioning; the provisioner never reports it again (it is down,
    // or it lost it).
    await cloud.mutate(resumed.id, "suspend", resumed.account.id);
    await cloud.mutate(resumed.id, "resume", resumed.account.id);
    expect(await notReady()).toEqual([]);
    fixture.now = new Date(fixture.now.getTime() + 31 * 60_000);
    expect(await notReady()).toEqual([
      expect.objectContaining({ computerId: resumed.id, phase: "provisioning" }),
    ]);
  });

  it("pages a computer that keeps going down faster than the limit, though each outage is short (U2)", async () => {
    const { id } = await buy();
    // Up and claimed, as after its first set-up.
    await database
      .updateTable("cloudComputers")
      .set({ bootCompletedAt: fixture.now, bootstrapReceiptAt: fixture.now })
      .where("id", "=", id)
      .execute();
    const takeLease = () =>
      http({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: leaseHeaders(),
        payload: { holder: lease },
      });
    const flap = async (phase: "ready" | "booting") => {
      expect((await takeLease()).statusCode).toBe(200);
      const current = (await getDesired(id))!;
      expect(
        (
          await report(
            current,
            phase === "ready"
              ? {}
              : {
                  phase: "booting",
                  observedIdentity: null,
                  providerServerId: 7,
                  ipv4: "192.0.2.7",
                },
          )
        ).json(),
      ).toEqual({ recorded: true });
    };
    await flap("ready");
    const notReady = async () =>
      (await cloud.watch(30 * 60_000)).filter(
        ({ event }) => event === "account.cloud_computer.not_ready",
      );
    // Every ten minutes for an hour: down for three, back for seven, never up for the limit.
    const pages: number[] = [];
    for (let minute = 0; minute < 60; minute += 10) {
      await flap("booting");
      fixture.now = new Date(fixture.now.getTime() + 3 * 60_000);
      if ((await notReady()).length) pages.push(minute + 3);
      await flap("ready");
      fixture.now = new Date(fixture.now.getTime() + 7 * 60_000);
    }
    await flap("booting");
    fixture.now = new Date(fixture.now.getTime() + 3 * 60_000);
    if ((await notReady()).length) pages.push(63);
    // Its first outage began at minute 0, so from minute 33 on, each time it is down, it pages.
    expect(pages).toEqual([33, 43, 53, 63]);
    // Up again for the whole limit, then down: a fresh outage, with a fresh clock.
    await flap("ready");
    fixture.now = new Date(fixture.now.getTime() + 30 * 60_000);
    await flap("booting");
    fixture.now = new Date(fixture.now.getTime() + 29 * 60_000);
    expect(await notReady()).toEqual([]);
    fixture.now = new Date(fixture.now.getTime() + 60_000);
    expect(await notReady()).toEqual([
      expect.objectContaining({ computerId: id, phase: "booting", minutes: 30 }),
    ]);
  });

  it("pages by the two clocks, case by case (the fourth look's cases a to h)", async () => {
    const minutes = (count: number) => count * 60_000;
    const later = (ms: number) => {
      fixture.now = new Date(fixture.now.getTime() + ms);
    };
    const deadline = "The Cloud Computer did not become ready before its deadline.";
    // One backup target for each computer below, beside the two every test has.
    for (let n = 0; n < 9; n += 1)
      await cloud.addBackupTarget({
        endpoint: "https://s3.example.test",
        bucket: "test-backups",
        prefix: `case-${n}`,
        accessKeyId: `access-case-${n}`,
        secretAccessKey: `secret-case-${n}`,
      });
    // Bought, booted and claimed for its buyer: a person's working computer, still setting up.
    const working = async (claimed = true) => {
      const { id } = await buy();
      await database
        .updateTable("cloudComputers")
        .set({
          bootCompletedAt: fixture.now,
          bootstrapReceiptAt: claimed ? fixture.now : null,
        })
        .where("id", "=", id)
        .execute();
      return id;
    };
    const to = async (id: CloudComputerId, phase: "ready" | "booting" | "failed") => {
      const leased = await http({
        method: "POST",
        url: cloudComputerLeasePath,
        headers: leaseHeaders(),
        payload: { holder: lease },
      });
      expect(leased.statusCode).toBe(200);
      const current = (await getDesired(id))!;
      const response = await report(
        current,
        phase === "ready"
          ? {}
          : phase === "booting"
            ? { phase, observedIdentity: null, providerServerId: 7, ipv4: "192.0.2.7" }
            : {
                phase,
                observedIdentity: null,
                lastError: deadline,
                // As the provisioner sends it: the attempt it read in the desired state.
                judgedReadinessStartedAt: current.readinessStartedAt,
              },
      );
      expect(response.json()).toEqual({ recorded: true });
    };
    // What the watch says of this one computer: whether it pages, and the digest's word.
    const says = async (id: CloudComputerId) =>
      (await cloud.watch(minutes(30)))
        .filter((finding) => "computerId" in finding && finding.computerId === id)
        .filter(({ event }) => event !== "account.cloud_computer.report_missing")
        .map(({ event }) => event.replace("account.cloud_computer.", ""));
    const phaseOf = async (id: CloudComputerId) =>
      (
        await database
          .selectFrom("cloudComputers")
          .select("phase")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).phase;

    // a. Ready at 8 minutes, a 26-second restart at minute 31, the provisioner's first report of
    // it a deadline failure measured by the clock it read while the computer was still ready:
    // recorded as booting, not paged, not failed.
    const a = await working();
    later(minutes(8));
    await to(a, "ready");
    later(minutes(23));
    await to(a, "failed");
    expect(await phaseOf(a)).toBe("booting");
    expect(await says(a)).toEqual([]);
    later(26_000);
    expect(await says(a)).toEqual([]);
    await to(a, "ready");
    expect(await says(a)).toEqual([]);

    // b. The same restart lasting three minutes: one outage of three minutes is not paged. Ten
    // real minutes into it the provisioner's deadline, now this outage's, fails it: pages at once.
    later(minutes(60));
    await to(a, "booting");
    later(minutes(3));
    expect(await says(a)).toEqual([]);
    later(minutes(7));
    await to(a, "failed");
    expect(await phaseOf(a)).toBe("failed");
    expect(await says(a)).toEqual(["not_ready"]);

    // c. Ready for days, then down without a break: pages once it has been down for the limit.
    const c = await working();
    await to(c, "ready");
    later(minutes(3 * 24 * 60));
    await to(c, "booting");
    later(minutes(29));
    expect(await says(c)).toEqual([]);
    later(minutes(1));
    expect(await says(c)).toEqual(["not_ready"]);

    // d. Down three minutes, ready one, again and again: pages once the run has lasted the limit
    // and this outage two minutes, so from minute 31 each time it is down.
    const d = await working();
    await to(d, "ready");
    later(minutes(60));
    const pagedAt: number[] = [];
    for (let minute = 0; minute < 40; minute += 4) {
      await to(d, "booting");
      later(minutes(3));
      if ((await says(d)).includes("not_ready")) pagedAt.push(minute + 3);
      await to(d, "ready");
      later(minutes(1));
    }
    expect(pagedAt).toEqual([31, 35, 39]);

    // e. Down 90 seconds each time for an hour: never paged, each outage under the floor. Once the
    // run has lasted the limit it is one finding for the daily digest, while the run goes on.
    const e = await working();
    await to(e, "ready");
    later(minutes(60));
    const unstableAt: number[] = [];
    for (let second = 0; second < 3600; second += 180) {
      await to(e, "booting");
      later(90_000);
      const said = await says(e);
      expect(said, `second ${second + 90}`).not.toContain("not_ready");
      if (said.includes("unstable")) unstableAt.push(second + 90);
      await to(e, "ready");
      later(90_000);
    }
    expect(unstableAt[0]).toBe(31.5 * 60);
    expect(unstableAt.at(-1)).toBe(58.5 * 60);
    later(minutes(28));
    expect(await says(e)).toEqual(["unstable"]);
    later(minutes(2));
    expect(await says(e)).toEqual([]);

    // f. Two booting reports in a row: the second keeps when the outage, its run and its attempt
    // began; pages when both hold.
    const f = await working();
    await to(f, "ready");
    later(minutes(60));
    await to(f, "booting");
    const clocksOf = (id: CloudComputerId) =>
      database
        .selectFrom("cloudComputers")
        .select(["downAt", "unstableSince", "readinessStartedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const first = await clocksOf(f);
    later(minutes(1));
    await to(f, "booting");
    expect(await clocksOf(f)).toEqual(first);
    later(minutes(29));
    expect(await says(f)).toEqual(["not_ready"]);

    // g. Not paged while its owner suspended it, its deletion is asked or its billing is not
    // active; a Resume with no report after it pages at the limit (the test above); a ready
    // computer never claimed pages at the limit of its attempt.
    const suspended = await working();
    await to(suspended, "ready");
    const owner = (
      await database
        .selectFrom("cloudComputers")
        .select("accountId")
        .where("id", "=", suspended)
        .executeTakeFirstOrThrow()
    ).accountId!;
    await cloud.mutate(suspended, "suspend", owner);
    const deleting = await working();
    await to(deleting, "booting");
    await database
      .updateTable("cloudComputers")
      .set({ deletionRequestedAt: fixture.now })
      .where("id", "=", deleting)
      .execute();
    const unpaid = await working();
    await to(unpaid, "booting");
    await database
      .updateTable("cloudComputers")
      .set({ billingStatus: "past_due" })
      .where("id", "=", unpaid)
      .execute();
    const unclaimed = await working(false);
    await to(unclaimed, "ready");
    later(minutes(29));
    expect(await says(unclaimed)).toEqual([]);
    later(minutes(2));
    for (const id of [suspended, deleting, unpaid]) expect(await says(id)).toEqual([]);
    expect(await says(unclaimed)).toEqual(["not_ready"]);

    // Time not active never counts, and never erases (P3). A computer that never comes up again,
    // suspended and resumed every eight minutes, pages after thirty active minutes.
    const ownerOf = async (id: CloudComputerId) =>
      (
        await database
          .selectFrom("cloudComputers")
          .select("accountId")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).accountId!;
    const cycled = await working();
    await to(cycled, "ready");
    later(minutes(60));
    const pagedAtActive: number[] = [];
    let active = 0;
    for (let cycle = 0; cycle < 5; cycle += 1) {
      await cloud.mutate(cycled, "suspend", await ownerOf(cycled));
      later(minutes(5));
      await cloud.mutate(cycled, "resume", await ownerOf(cycled));
      for (let minute = 0; minute < 8; minute += 1) {
        later(minutes(1));
        active += 1;
        if ((await says(cycled)).includes("not_ready")) pagedAtActive.push(active);
      }
    }
    expect(pagedAtActive[0]).toBe(30);
    // And one suspended for days soon after it came back from an outage keeps that short run,
    // not the days: not paged two minutes after its Resume.
    const rested = await working();
    await to(rested, "ready");
    later(minutes(60));
    await to(rested, "booting");
    later(minutes(5));
    await to(rested, "ready");
    later(minutes(1));
    await cloud.mutate(rested, "suspend", await ownerOf(rested));
    later(minutes(3 * 24 * 60));
    await cloud.mutate(rested, "resume", await ownerOf(rested));
    later(minutes(2));
    expect(await says(rested)).toEqual([]);

    // h. Passes do not overlap: while another replica holds the billing pass's lock, a pass
    // reports nothing, so each finding is said once a pass.
    const said: CloudComputerFinding[] = [];
    await other.connection().execute(async (connection) => {
      await sql`select pg_advisory_lock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
        connection,
      );
      try {
        expect(
          await cloud.reconcileBilling(() => undefined, {
            onFinding: (finding) => said.push(finding),
            notReadyAfterMs: minutes(30),
          }),
        ).toBe(false);
      } finally {
        await sql`select pg_advisory_unlock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
          connection,
        );
      }
    });
    expect(said).toEqual([]);
  });

  it("keeps deletion pending without key erasure and a backup target reserved until an empty listing", async () => {
    const { id, account } = await buy();
    const original = await getDesired(id);
    const booted = await bootable(original!);
    const target = (await cloud.listBackupTargets()).find(({ computerId }) => computerId === id)!;
    expect(await vault.read(id, 1)).toBe(booted.backup.password);
    const url = accountCloudComputerPath(id);
    expect(
      (
        await requestAs(account, "DELETE", url, {
          confirmation: cloudComputerDeleteConfirmation(id),
        })
      ).statusCode,
    ).toBe(200);
    eraseKey.mockRejectedValueOnce(new Error("Vault timeout"));
    const deleting = (await getDesired(id))!;
    expect(
      (
        await report(deleting, {
          phase: "deleted",
          providerServerId: null,
          ipv4: null,
          observedIdentity: null,
        })
      ).json(),
    ).toEqual({ recorded: true });
    expect((await requestAs(account, "GET", url)).json()).toMatchObject({
      status: "needs_attention",
      deletion: {
        computerDestroyedAt: expect.any(String),
        backupsUnreadableAt: null,
        storedBackupDataRemovedAt: null,
      },
    });
    expect((await cloud.listBackupTargets()).find(({ id }) => id === target.id)).toMatchObject({
      purgeComputerId: id,
    });
    await expect(cloud.removeBackupTarget(target.id)).rejects.toThrow("reserved");

    const errors = vi.fn();
    purge.mockRejectedValueOnce(new Error("Storage unavailable")).mockResolvedValueOnce(false);
    await cloud.reconcileBackupErasure(errors);
    expect(errors).toHaveBeenCalledOnce();
    await expect(vault.read(id, 1)).rejects.toThrow("No test backup key");
    expect((await requestAs(account, "GET", url)).json()).toMatchObject({
      status: "deleted",
      deletion: {
        computerDestroyedAt: expect.any(String),
        backupsUnreadableAt: expect.any(String),
        storedBackupDataRemovedAt: null,
      },
    });
    await cloud.reconcileBackupErasure(errors);
    await expect(cloud.removeBackupTarget(target.id)).rejects.toThrow("reserved");
    expect(purge).toHaveBeenLastCalledWith(
      expect.objectContaining({
        prefix: booted.backup.prefix,
        accessKeyId: booted.backup.accessKeyId,
        secretAccessKey: booted.backup.secretAccessKey,
      }),
    );
    await cloud.reconcileBackupErasure(errors);
    expect((await requestAs(account, "GET", url)).json()).toMatchObject({
      status: "deleted",
      deletion: { storedBackupDataRemovedAt: expect.any(String) },
    });
    await expect(cloud.removeBackupTarget(target.id)).resolves.toBeUndefined();
  });

  it("assigns egress exclusively and releases it only upon a confirmed tombstone", async () => {
    const endpoint = {
      endpointId: randomUUID(),
      country: "GB",
      requiresCleartextAuth: false,
      username: "egress-user",
      password: "egress-password",
    };
    const { id: endpointId } = await cloud.fleetEgress.import(endpoint);
    await expect(
      cloud.fleetEgress.import({ ...endpoint, username: "second-user" }),
    ).rejects.toThrow("in use");
    const first = (await getDesired((await buy()).id))!;
    const second = (await getDesired((await buy()).id))!;
    const firstBoot = await bootable(first);
    const secondBoot = await bootable(second);
    expect(firstBoot.backup.accessKeyId).not.toBe(secondBoot.backup.accessKeyId);
    expect(firstBoot.backup.prefix).not.toBe(secondBoot.backup.prefix);
    // A Home's boot carries no egress: its browser's exit is never the Home's to know.
    expect(firstBoot).not.toHaveProperty("egress");
    expect(secondBoot).not.toHaveProperty("egress");
    expect(secondBoot.backup.password).not.toBe(firstBoot.backup.password);
    expect((await complete(first)).statusCode).toBe(200);
    expect((await complete(second)).statusCode).toBe(200);
    expect(await cloud.fleetEgress.assign(first.id, endpointId)).toEqual({ exitId: endpointId });
    await expect(cloud.fleetEgress.assign(second.id, endpointId)).rejects.toThrow("not available");
    await expect(cloud.fleetEgress.remove(endpointId)).rejects.toThrow("in use");
    await cloud.mutate(first.id, "delete");
    expect((await cloud.fleetEgress.list())[0]?.computerId).toBe(first.id);
    expect(
      (
        await report((await getDesired(first.id))!, {
          phase: "deleted",
          providerServerId: null,
          ipv4: null,
          observedIdentity: null,
        })
      ).statusCode,
    ).toBe(200);
    expect((await cloud.fleetEgress.list())[0]?.computerId).toBeNull();
    // Released, it waits for new credentials before anyone else gets it.
    await expect(cloud.fleetEgress.assign(second.id, endpointId)).rejects.toThrow("not available");
    expect((await cloud.fleetEgress.list())[0]?.needsRotation).toBe(true);
    const retired = (await cloud.listBackupTargets()).find(
      (target) => target.prefix === firstBoot.backup.prefix,
    )!;
    expect(retired.needsRotation).toBe(true);
    const customer = await createAccount();
    const order = purchase(customer.id);
    await expect(cloud.checkout(customer.id, order.requestId)).rejects.toThrow(
      "not available right now",
    );
    await cloud.reconcileBackupErasure(() => {
      throw new Error("Purge failed");
    });
    await expect(
      cloud.rotateBackupTarget(retired.id, {
        prefix: retired.prefix,
        accessKeyId: "access-c",
        secretAccessKey: "secret-c",
      }),
    ).rejects.toThrow("current or retired target");
    await cloud.rotateBackupTarget(retired.id, {
      prefix: "third",
      accessKeyId: "access-c",
      secretAccessKey: "secret-c",
    });
    await expect(
      cloud.addBackupTarget({
        endpoint: retired.endpoint,
        bucket: retired.bucket,
        prefix: retired.prefix,
        accessKeyId: "access-d",
        secretAccessKey: "secret-d",
      }),
    ).rejects.toThrow("current or retired target");
    await cloud.fleetEgress.import({ ...endpoint, password: "rotated-password" });
    const third = await buy(customer);
    const thirdDesired = (await getDesired(third.id))!;
    const config = await bootable(thirdDesired);
    expect(config.backup.accessKeyId).toBe("access-c");
    expect(config.backup.prefix).toBe("third");
    expect((await complete(thirdDesired)).statusCode).toBe(200);
    expect((await cloud.fleetEgress.list())[0]?.needsRotation).toBe(false);
    expect(await cloud.fleetEgress.assign(third.id, endpointId)).toEqual({ exitId: endpointId });
  });

  it("calls a computer gone only when its own record says so", async () => {
    const gone = (id: CloudComputerId) => cloud.check(id, { operation: "orphan" });
    const { id } = await buy();
    const desired = (await getDesired(id))!;
    await bootable(desired);
    expect((await complete(desired)).statusCode).toBe(200);
    expect(await gone(id)).toBe(false);
    await cloud.mutate(id, "delete");
    expect(await gone(id)).toBe(false);
    const unknown = CloudComputerIdSchema.parse(`cc_${randomUUID()}`);
    expect(await gone(unknown)).toBe(false);

    const deleted = {
      phase: "deleted",
      providerServerId: null,
      ipv4: null,
      observedIdentity: null,
    } as const;
    const deleting = (await getDesired(id))!;
    expect(deleting.state).toBe("deleted");
    const result = await report(deleting, deleted);
    expect(result.statusCode).toBe(200);
    expect(result.json()).toEqual({ recorded: true });
    expect(await gone(id)).toBe(true);
    expect(await gone(unknown)).toBe(false);
  });

  it("records delete before contacting Stripe and tombstones only after cancellation", async () => {
    const { id, account, order } = await buy();
    await bootable((await getDesired(id))!);
    stripe.cancel.mockRejectedValueOnce(new Error("Stripe unavailable"));
    expect(await cloud.mutate(id, "delete", account.id)).toMatchObject({
      status: "needs_attention",
    });
    expect((await getDesired(id))?.state).toBe("active");
    expect(
      (
        await database
          .selectFrom("cloudComputers")
          .select("deletionRequestedAt")
          .where("id", "=", id)
          .executeTakeFirstOrThrow()
      ).deletionRequestedAt,
    ).toBeInstanceOf(Date);
    const errors: unknown[] = [];
    await cloud.reconcileBilling((error) => errors.push(error));
    expect(stripe.cancel).toHaveBeenLastCalledWith(order.subscription);
    expect((await getDesired(id))?.state).toBe("deleted");
    // The first attempt failed: the pass says so once it is cancelled, and refunds nothing.
    expect(errors).toEqual([expect.objectContaining({ name: "CloudComputerCancelledLate" })]);
  });

  it("reuses the same suspended Home after a final subscription cancellation", async () => {
    const { id, account, order } = await buy();
    const first = (await getDesired(id))!;
    const config = await bootable(first);
    subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected periodic billing failure");
    });
    expect(await cloud.show(id)).toMatchObject({ status: "suspended" });
    const replacement = await buy(account);
    expect(replacement.id).toBe(id);
    const resumed = (await getDesired(id))!;
    expect(resumed).toMatchObject({
      generation: first.generation,
      providerServerId: 7,
      state: "active",
    });
    const same = CloudComputerBootResponseSchema.parse((await boot(first)).json());
    expect(same).toMatchObject({ backup: config.backup });
  });

  it("keeps capacity while a Checkout create is in flight and reuses the original Stripe parameters", async () => {
    const account = await createAccount();
    const order = purchase(account.id);
    const entered = Promise.withResolvers<void>();
    const completeCreate = Promise.withResolvers<void>();
    checkout.mockImplementationOnce(async () => {
      entered.resolve();
      await completeCreate.promise;
      return { id: order.session.id, url: checkoutUrl };
    });
    const first = requestAs(account, "POST", accountCloudComputerCheckoutPath, {
      requestId: order.requestId,
    });
    await entered.promise;
    try {
      fixture.now = new Date(fixture.now.getTime() + 60_001);
      const competing = await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
        requestId: randomUUID(),
      });
      expect(competing.json()).toEqual({ url: checkoutUrl });
      expect(checkout.mock.calls).toHaveLength(2);
      expect(checkout.mock.calls[1]).toEqual(checkout.mock.calls[0]);
      await buy();
      const buyer = await createAccount();
      const full = await requestAs(buyer, "POST", accountCloudComputerCheckoutPath, {
        requestId: randomUUID(),
      });
      expect(full.json()).toMatchObject({ error: { reason: "cloud-computer-no-capacity" } });
    } finally {
      completeCreate.resolve();
      await first;
    }
    expect((await first).statusCode).toBe(200);
  });

  it("closes a completed but unpaid Checkout only after Stripe confirms cancellation", async () => {
    const account = await createAccount();
    const initial = purchase(account.id);
    const start = (requestId: string) =>
      requestAs(account, "POST", accountCloudComputerCheckoutPath, { requestId });
    expect((await start(initial.requestId)).statusCode).toBe(200);
    const unpaid = {
      id: initial.session.id,
      status: "complete",
      url: null,
      subscription: initial.subscription,
      payment: undefined,
    } as const;
    stripe.findCheckout.mockResolvedValueOnce(unpaid).mockResolvedValueOnce(unpaid);
    const replacement = purchase(account.id);
    expect((await start(replacement.requestId)).statusCode).toBe(200);
    expect(stripe.cancel).toHaveBeenCalledWith(initial.subscription);
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
  });

  it("durably defers payment during an Account deletion fence", async () => {
    const account = await createAccount();
    const order = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: order.requestId,
        })
      ).statusCode,
    ).toBe(200);
    await database
      .updateTable("users")
      .where("id", "=", account.id)
      .set({ deletionFencedUntil: new Date(fixture.now.getTime() + 60_001) })
      .executeTakeFirst();
    expect(
      (await webhook("checkout.session.completed", order.session, "evt_fenced")).statusCode,
    ).toBe(200);
    expect(await cloud.listForAccount(account.id)).toEqual([]);
    expect(
      (
        await database
          .selectFrom("cloudComputerStripeEvents")
          .select("deferredCheckout")
          .where("id", "=", "evt_fenced")
          .executeTakeFirstOrThrow()
      ).deferredCheckout,
    ).toMatchObject({ id: order.session.id });
    expect(await runCloudComputerOperator(cloud, ["checkout-list"])).toMatchObject({
      paidAttempts: [
        { accountId: account.id, requestId: order.requestId, paidAt: expect.any(Date) },
      ],
      deferredEvents: [
        {
          eventId: "evt_fenced",
          stripeSessionId: order.session.id,
          stripeSubscriptionId: order.subscription,
          accountId: account.id,
          requestId: order.requestId,
        },
      ],
    });
    fixture.now = new Date(fixture.now.getTime() + 60_002);
    expect(await runCloudComputerOperator(cloud, ["billing-reconcile"])).toEqual({
      ran: true,
      errors: [],
    });
    expect(await runCloudComputerOperator(cloud, ["checkout-list"])).toEqual({
      deferredEvents: [],
      paidAttempts: [],
    });
    expect(await cloud.listForAccount(account.id)).toHaveLength(1);
    expect(
      (
        await database
          .selectFrom("cloudComputerStripeEvents")
          .select("deferredCheckout")
          .where("id", "=", "evt_fenced")
          .executeTakeFirstOrThrow()
      ).deferredCheckout,
    ).toBeNull();
  });

  it("sells again on a replica that is always second to the billing pass", async () => {
    const second = createBillingStore();
    stripe.validateOffer.mockRejectedValueOnce(new Error("Stripe unavailable"));
    await expect(second.checkOffer()).rejects.toThrow("Stripe unavailable");
    const inPass = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    await cloud.checkOffer();
    const pass = database.connection().execute(async (db) => {
      await sql`select pg_advisory_lock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
        db,
      );
      inPass.resolve();
      await release.promise;
      await sql`select pg_advisory_unlock(hashtextextended('cloud-computer-billing-reconcile',0))`.execute(
        db,
      );
    });
    await inPass.promise;
    try {
      const failed = vi.fn();
      expect(await second.reconcileBilling(failed)).toBe(false);
      expect(failed).not.toHaveBeenCalled();
      const customer = await createAccount();
      const order = purchase(customer.id);
      await expect(second.checkout(customer.id, order.requestId)).resolves.toBeDefined();
    } finally {
      release.resolve();
      await pass;
    }
  });

  it("blocks sales on an invalid Stripe offer and recovers missed completion, paused collection and payment", async () => {
    const customer = await createAccount();
    const order = purchase(customer.id);
    stripe.validateOffer.mockRejectedValueOnce(new Error("offer differs"));
    await expect(cloud.checkOffer()).rejects.toThrow("offer differs");
    await expect(cloud.checkout(customer.id, order.requestId)).rejects.toThrow(
      "not available right now",
    );
    expect(checkout).not.toHaveBeenCalled();
    await cloud.checkOffer();
    await cloud.checkout(customer.id, order.requestId);
    stripe.findCheckout.mockResolvedValueOnce({
      id: order.session.id,
      status: "complete",
      url: null,
      payment: { ...order.session, mode: "subscription", payment_status: "paid" },
    });
    const tick = () =>
      cloud.reconcileBilling(() => {
        throw new Error("unexpected periodic billing failure");
      });
    await tick();
    const [computer] = await cloud.listForAccount(customer.id);
    expect(computer?.status).toBe("preparing");
    subscriptions.set(order.subscription, {
      ...order.details,
      latest_invoice: { status: "draft", attempt_count: 0 },
    });
    expect(
      (await webhook("customer.subscription.updated", { id: order.subscription })).statusCode,
    ).toBe(200);
    expect(
      (await requestAs(customer, "GET", accountCloudComputerPath(computer!.id))).json(),
    ).toMatchObject({ status: "preparing" });
    subscriptions.set(order.subscription, {
      ...order.details,
      pause_collection: { behavior: "void" },
    });
    await tick();
    expect(await cloud.show(computer!.id)).toMatchObject({ status: "suspended" });
    subscriptions.set(order.subscription, order.details);
    await tick();
    expect(await cloud.show(computer!.id)).toMatchObject({ status: "preparing" });
  });

  it("cancels at once while a completion wins the Stripe expiry race, and refunds that payment", async () => {
    const { id, account, order } = await buy();
    subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected billing failure");
    });
    const second = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: second.requestId,
        })
      ).statusCode,
    ).toBe(200);
    const payment = { ...second.session, mode: "subscription", payment_status: "paid" } as const;
    const open = {
      id: second.session.id,
      status: "open",
      url: checkoutUrl,
      payment: undefined,
    } as const;
    const complete = { id: second.session.id, status: "complete", url: null, payment } as const;
    const expiryStarted = Promise.withResolvers<void>();
    const completePayment = Promise.withResolvers<void>();
    stripe.findCheckout.mockResolvedValue(open);
    stripe.expireCheckout.mockImplementationOnce(async () => {
      expiryStarted.resolve();
      await completePayment.promise;
      stripe.findCheckout.mockResolvedValue(complete);
      return complete;
    });
    stripe.refundCheckout.mockResolvedValue(false);
    const deletion = requestAs(account, "DELETE", accountCloudComputerPath(id), {
      confirmation: cloudComputerDeleteConfirmation(id),
    });
    await expiryStarted.promise;
    const racingEvent = webhook("checkout.session.completed", payment, "evt_race_completed");
    completePayment.resolve();
    expect((await deletion).statusCode).toBe(200);
    expect((await racingEvent).statusCode).toBe(200);
    // The computer's own subscription is cancelled at once: the checkout no longer holds it.
    expect((await getDesired(id))?.state).toBe("deleted");
    // The checkout keeps its own path: expired, and the payment that won cancelled and refunded.
    expect(stripe.expireCheckout).toHaveBeenCalledWith(second.session.id);
    expect(stripe.cancel).toHaveBeenCalledWith(second.subscription);
    expect(stripe.refundCheckout).toHaveBeenCalledWith(payment);

    stripe.refundCheckout.mockResolvedValue(true);
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected billing failure");
    });
    expect((await getDesired(id))?.state).toBe("deleted");
    expect((await requestAs(account, "GET", accountCloudComputerPath(id))).json()).toMatchObject({
      status: "needs_attention",
      deletion: { startedAt: expect.any(String), computerDestroyedAt: null },
    });
  });

  it("expires an open payable Checkout before allowing deletion", async () => {
    const { id, account, order } = await buy();
    subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected billing failure");
    });
    const next = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: next.requestId,
        })
      ).statusCode,
    ).toBe(200);
    stripe.findCheckout.mockResolvedValueOnce({
      id: next.session.id,
      status: "open",
      url: checkoutUrl,
      payment: undefined,
    });
    const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(id), {
      confirmation: cloudComputerDeleteConfirmation(id),
    });
    expect(stripe.expireCheckout).toHaveBeenCalledWith(next.session.id);
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
    expect(deleted.json()).toMatchObject({
      status: "needs_attention",
      deletion: { startedAt: expect.any(String), computerDestroyedAt: null },
    });
  });

  it("refunds a paid attempt after its fulfillment bound and logs the reason", async () => {
    const account = await createAccount();
    const order = purchase(account.id);
    expect(
      (
        await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
          requestId: order.requestId,
        })
      ).statusCode,
    ).toBe(200);
    await database
      .updateTable("cloudComputerBackupTargets")
      .set({ needsRotation: true, checkoutKey: null })
      .execute();
    const paid = { ...order.session, mode: "subscription", payment_status: "paid" } as const;
    expect((await webhook("checkout.session.completed", paid, "evt_unfulfilled")).statusCode).toBe(
      200,
    );
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
    fixture.now = new Date(fixture.now.getTime() + 15 * 60_000 + 1);
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected billing failure");
    });
    expect(stripe.cancel).toHaveBeenCalledWith(order.subscription);
    expect(stripe.refundCheckout).toHaveBeenCalledWith(paid);
    expect(billingAttention).toHaveBeenCalledWith(
      expect.stringContaining("Cancelling and refunding"),
    );
    expect((await requestAs(account, "GET", accountCloudComputersPath)).json().computers).toEqual(
      [],
    );
  });

  it("continues to find and cancel a pending Checkout after Account deletion", async () => {
    const owner = await createAccount();
    const order = purchase(owner.id);
    await cloud.checkout(owner.id, order.requestId);
    await database.deleteFrom("users").where("id", "=", owner.id).executeTakeFirst();
    expect(
      await database
        .selectFrom("cloudComputerCheckouts")
        .select("requestId")
        .where("accountId", "=", owner.id)
        .execute(),
    ).toEqual([{ requestId: order.requestId }]);
    stripe.findCheckout.mockResolvedValueOnce({
      id: order.session.id,
      status: "complete",
      url: null,
      payment: { ...order.session, mode: "subscription", payment_status: "paid" },
    });
    await cloud.reconcileBilling(() => {
      throw new Error("unexpected periodic billing failure");
    });
    expect(stripe.cancel).toHaveBeenCalledWith(order.subscription);
    expect(stripe.refundCheckout).toHaveBeenCalledWith(
      expect.objectContaining({ id: order.session.id }),
    );
    expect(
      await database
        .selectFrom("cloudComputerBackupTargets")
        .select("checkoutKey")
        .where("checkoutKey", "is not", null)
        .execute(),
    ).toEqual([]);
  });

  it("returns all desired rows through the listener's cursor pages", async () => {
    const first = await buy();
    const second = await buy();
    const page = async (cursor?: string) => {
      const response = await http({
        method: "GET",
        url: `${cloudComputersDesiredPath}?limit=1${cursor ? "&after=" + cursor : ""}`,
        headers: leaseHeaders(),
      });
      expect(response.statusCode).toBe(200);
      return CloudComputerDesiredResponseSchema.parse(response.json());
    };
    const one = await page();
    expect(one.computers).toHaveLength(1);
    expect(one.next).toBe(one.computers[0]?.id);
    const two = await page(one.next);
    expect(two.computers).toHaveLength(1);
    expect(two.next).toBeUndefined();
    expect([one.computers[0]?.id, two.computers[0]?.id]).toEqual([first.id, second.id].sort());
  });

  it("round-trips a Google instance ID and keeps the original desired wire readable", async () => {
    const { id } = await buy();
    const computer = (await getDesired(id, "google"))!;
    expect(computer.bootstrapReceiptRecorded).toBe(false);
    const ref = GoogleComputeServerRefSchema.parse(
      `os-${id.replace("_", "-")}-${computer.generation}/18446744073709551615`,
    );
    expect(
      (
        await report(computer, {
          phase: "provisioning",
          providerServerId: null,
          providerServerRef: ref,
          observedIdentity: null,
        })
      ).json(),
    ).toEqual({ recorded: true });
    expect(await getDesired(id, "google")).toMatchObject({ providerServerRef: ref });
    expect(await getDesired(id)).not.toHaveProperty("providerServerRef");
    const token = randomUUID();
    const check = (payload: CloudComputerCheck) =>
      http({
        method: "POST",
        url: cloudComputerCheckPath(id),
        headers: leaseHeaders(),
        payload,
      });
    expect(
      (
        await check({
          operation: "begin-provider-write",
          revision: computer.revision,
          write: { kind: "power-on", token, generation: computer.generation, serverRef: ref },
        })
      ).json(),
    ).toEqual({ allowed: true });
    expect((await getDesired(id, "google"))?.pendingProviderWrites?.[0]?.serverRef).toBe(ref);
    expect((await getDesired(id))?.pendingProviderWrites?.[0]).not.toHaveProperty("serverRef");
    expect((await check({ operation: "finish-provider-write", token })).json()).toEqual({
      allowed: true,
    });
    const booted = CloudComputerBootResponseSchema.parse((await boot(computer)).json());
    expect((await complete(computer)).statusCode).toBe(200);
    expect((await boot(computer)).statusCode).toBe(401);
    expect((await complete(computer)).statusCode).toBe(200);
    expect(
      (
        await report((await getDesired(id, "google"))!, {
          providerServerId: null,
          providerServerRef: ref,
        })
      ).json(),
    ).toEqual({ recorded: true });
    expect((await getDesired(id, "google"))?.bootstrapReceiptRecorded).toBe(false);
    const home = fakeHome({ hostname: computer.hostname, boot: booted });
    expect(await home.claim()).toBe(true);
    expect((await getDesired(id, "google"))?.bootstrapReceiptRecorded).toBe(true);
  });

  it("resets signing keys left by a fixture that used another Account secret", async () => {
    const other = createControlPlaneAuth(database, {
      publicOrigin,
      authSecret: "different-fixture-secret-with-at-least-32-bytes",
    });
    await other.api.signJWT({ body: { payload: { sub: "other-fixture" } } });
    await resetManagedCloudTables(database);
    const { token } = await fixture.auth.api.signJWT({
      body: { payload: { sub: "current-fixture" } },
    });
    const jwks = createLocalJWKSet((await http({ method: "GET", url: "/api/auth/jwks" })).json());
    await expect(jwtVerify(token, jwks, { issuer: publicOrigin.origin })).resolves.toMatchObject({
      payload: { sub: "current-fixture" },
    });
  });

  it("renews an unused token in place when only the create fence was checked", async () => {
    const { id } = await buy();
    const current = (await getDesired(id))!;
    const check = await http({
      method: "POST",
      url: `/v1/cloud-computers/${id}/check`,
      headers: leaseHeaders(),
      payload: { operation: "create", revision: current.revision },
    });
    expect(check.json()).toEqual({ allowed: true });
    await cloud.mutate(id, "reissue");
    const updated = (await getDesired(id))!;
    expect(updated.generation).toBe(current.generation);
    expect(updated.bootstrapToken).not.toBe(current.bootstrapToken);
  });

  it("requires the dedicated Stripe portal configuration at the account-facing endpoint", async () => {
    const { account } = await buy();
    stripe.validatePortal.mockRejectedValueOnce(
      new ControlPlaneError("unavailable", "Unsupported portal configuration", {
        reason: "cloud-computer-billing-problem",
      }),
    );
    const blocked = await requestAs(account, "POST", accountCloudComputerBillingPortalPath);
    expect(blocked.statusCode).toBe(503);
    expect(blocked.json()).toMatchObject({ error: { reason: "cloud-computer-billing-problem" } });
    expect(stripe.portal).not.toHaveBeenCalled();

    const opened = await requestAs(account, "POST", accountCloudComputerBillingPortalPath);
    expect(opened.json()).toEqual({ url: portalUrl });
    expect(stripe.portal.mock.calls[0]?.[2]).toBe("bpc_cloud");
  });

  it("reissues a never-ready boot-completed Home with a clean pin and fresh credentials", async () => {
    const { id } = await buy();
    const exitId = randomUUID();
    await cloud.fleetEgress.import({
      endpointId: exitId,
      country: "GB",
      requiresCleartextAuth: false,
      username: "first-user",
      password: "first-secret",
    });
    const original = (await getDesired(id))!;
    const first = await bootable(original);
    expect((await complete(original)).statusCode).toBe(200);
    expect(await cloud.fleetEgress.assign(id, exitId)).toEqual({ exitId });
    await cloud.mutate(id, "reissue");
    const next = (await getDesired(id))!;
    expect(next.generation).toBe(original.generation + 1);
    expect(next.observedIdentity).toBeUndefined();
    expect(next.bootCompleted).toBe(false);
    expect((await complete(original)).statusCode).toBe(401);
    const replacement = await bootable(next);
    expect(replacement.setupCodeDigest).not.toBe(first.setupCodeDigest);
    expect(replacement.managedHome?.oidc.clientSecret).not.toBe(
      first.managedHome?.oidc.clientSecret,
    );
    expect(replacement.backup.prefix).not.toBe(first.backup.prefix);
    expect(replacement.backup.password).not.toBe(first.backup.password);
    expect(replacement).not.toHaveProperty("egress");
    // The computer keeps the exit its browser went out through.
    expect(await cloud.fleetEgress.list()).toEqual([
      { id: exitId, computerId: id, needsRotation: false, country: "GB" },
    ]);
  });

  it("reissues nothing when the Home is claimed at that moment", async () => {
    const { id, account } = await buy();
    const computer = (await getDesired(id))!;
    await bootable(computer);
    expect((await complete(computer)).statusCode).toBe(200);
    // What the claim lists: this Opensteer, with this computer's own client.
    const { host } = await insertMacDeployment(database, account.id);
    const { oidcClientId } = await database
      .updateTable("cloudComputers")
      .set({ deploymentId: host.deploymentId })
      .where("id", "=", id)
      .returning("oidcClientId")
      .executeTakeFirstOrThrow();
    await database
      .updateTable("deployments")
      .set({ oidcClientId })
      .where("id", "=", host.deploymentId)
      .execute();
    const listed = () =>
      database.selectFrom("deployments").select("id").where("id", "=", host.deploymentId).execute();
    // The reissue has read the computer and waits for its row. The claim commits before it.
    const gate = Promise.withResolvers<void>();
    const reissued = Promise.allSettled([gate.promise.then(() => cloud.mutate(id, "reissue"))]);
    await database.transaction().execute(async (tx) => {
      await tx
        .updateTable("cloudComputers")
        .set({ bootstrapReceiptAt: fixture.now })
        .where("id", "=", id)
        .execute();
      gate.resolve();
      await vi.waitFor(
        async () => {
          await sql`select pg_stat_clear_snapshot()`.execute(tx);
          const { rows } = await sql`select from pg_stat_activity
            where datname=current_database() and wait_event_type='Lock'`.execute(tx);
          expect(rows).toHaveLength(1);
        },
        { interval: 5 },
      );
    });
    expect(await reissued).toEqual([
      {
        status: "rejected",
        reason: expect.objectContaining({ message: "This Cloud Computer changed; try again" }),
      },
    ]);
    expect(await listed()).toHaveLength(1);
    // Asked again, it knows what it replaces.
    await cloud.mutate(id, "reissue");
    expect(await listed()).toEqual([]);
  });

  it("returns a retryable failure and logs a redacted error for a malformed paid subscription Checkout", async () => {
    const paid = await webhook("checkout.session.completed", {
      id: "cs_malformed",
      mode: "subscription",
      payment_status: "paid",
      stray: "private-input",
    });
    expect(paid.statusCode).toBe(503);
    expect(paid.json()).toMatchObject({
      error: { message: "Could not interpret a paid Stripe Checkout Session" },
    });
    expect(logs.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        route: cloudComputerStripeWebhookPath,
        status: 503,
        code: "unavailable",
        msg: "request failed",
      }),
    );
    const diagnostics = logs.join("");
    expect(diagnostics).not.toContain("Could not interpret a paid Stripe Checkout Session");
    expect(diagnostics).not.toContain("private-input");
  });

  describe("one Opensteer per Account", () => {
    const personal = () =>
      new PersonalRemoteAccountService({
        auth: fixture.auth,
        database,
        issuer: publicOrigin,
        operationCipher: new PersonalAccountLinkOperationCipher(
          Buffer.alloc(32, 11).toString("base64url"),
        ),
      });
    /** A Mac's Home asks to become this Account's Opensteer. */
    const linkMac = (accountId: ControlPlaneAccountId, via = personal()) => {
      const keys = generateKeyPairSync("ed25519");
      const authority = PersonalHostAccountAuthoritySchema.parse({
        canonicalOrigin: "http://127.0.0.1:4310",
        deploymentId: createId("deployment"),
        hostInstanceId: createId("hostInstance"),
        hostKey: { algorithm: "Ed25519" },
        deploymentShape: { kind: "personal" },
      });
      return via.issueLinkChallenge(accountId, {
        authorityEnvelope: HostDiscoveryEnvelopeSchema.parse({
          document: authority,
          publicKey: {
            algorithm: "Ed25519",
            spki: keys.publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
          },
          signature: sign(null, hostDiscoverySigningBytes(authority), keys.privateKey).toString(
            "base64url",
          ),
        }),
        name: "This Mac",
        operationId: PersonalHostAccountLinkOperationIdSchema.parse(`plo_${randomUUID()}`),
      });
    };
    /** A Mac's Home this Account already owns, as its Deployment row stands. */
    const ownedMac = async (accountId: ControlPlaneAccountId) => {
      const id = createId("deployment");
      await database
        .insertInto("deployments")
        .values({
          accountLink: null,
          activeHostInstanceId: createId("hostInstance"),
          authorityEnvelope: null,
          canonicalOrigin: `https://mac-${randomUUID()}.test.invalid`,
          createdAt: fixture.now,
          directoryGeneration: 1,
          hostKeyFingerprint: HostKeyFingerprintSchema.parse(
            `sha256:${createHash("sha256").update(randomUUID()).digest("base64url")}`,
          ),
          reachability: "canonical",
          id,
          lifecycle: "active",
          name: "This Mac",
          oidcClientId: null,
          ownerAccountId: accountId,
          updatedAt: fixture.now,
          mainComputerKind: "mac",
          mainComputerName: "This Mac",
          mainComputerSeenAt: fixture.now,
        })
        .execute();
      // As every Deployment has from the moment it is made.
      await database
        .insertInto("deploymentConnect")
        .values({
          accessRoute: null,
          deploymentId: id,
          generation: 0,
          observedAt: null,
          origin: null,
          state: "disabled",
          updatedAt: fixture.now,
        })
        .execute();
      return id;
    };
    const slots = (accountId: ControlPlaneAccountId) =>
      database
        .transaction()
        .execute((tx) => accountOpensteerSlots(tx, accountId, { now: fixture.now }));
    const startCheckout = (account: Awaited<ReturnType<typeof createAccount>>, requestId: string) =>
      requestAs(account, "POST", accountCloudComputerCheckoutPath, { requestId });
    /** Boots and claims a bought Cloud Computer, which lists its Deployment for the owner. */
    async function claim(id: CloudComputerId) {
      const computer = (await getDesired(id))!;
      const booted = await bootable(computer);
      expect((await complete(computer)).statusCode).toBe(200);
      expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
      expect(await fakeHome({ hostname: computer.hostname, boot: booted }).claim()).toBe(true);
    }
    const macRefusal = {
      code: "conflict",
      reason: "account-deployment-quota-exceeded",
      message: "This account already has Opensteer.",
    };
    const cloudRefusal = {
      reason: "account-opensteer-exists",
      message:
        "Opensteer already runs on another computer. To move it there, open Devices and press Switch.",
    };

    it("holds the slot from checkout, through payment and preparation, to the claimed Home", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect(await slots(account.id)).toBe(1);
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);

      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(await slots(account.id)).toBe(1);
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);

      await claim(id);
      // Its Deployment row and its Cloud Computer are one Opensteer, not two.
      expect(await slots(account.id)).toBe(1);
      await expect(directory.listDeployments(account.id)).resolves.toHaveLength(1);
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);
      // The checkout replays as before, and its own Cloud Computer never refuses it.
      expect((await startCheckout(account, order.requestId)).json()).toEqual({ url: checkoutUrl });
      expect((await startCheckout(account, randomUUID())).json()).toMatchObject({
        error: { reason: "cloud-computer-already-exists" },
      });
    });

    it("counts a Cloud Computer once when its claim commits while a Mac link is counting", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const computer = (await getDesired(id))!;
      const booted = await bootable(computer);
      expect((await complete(computer)).statusCode).toBe(200);
      expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });
      // Booted but not yet claimed: the Cloud Computer is the slot, with no Deployment row.
      expect(await slots(account.id)).toBe(1);

      // The link holds the capacity lock and stops right after its first count of owned
      // Deployments. The claim takes the same capacity lock, so it waits for the link to settle
      // and neither ordering can ever admit a second Opensteer.
      const pause = new PauseAfterFirstDeploymentCount();
      const paused = new PersonalRemoteAccountService({
        auth: fixture.auth,
        database: database.withPlugin(pause),
        issuer: publicOrigin,
        operationCipher: new PersonalAccountLinkOperationCipher(
          Buffer.alloc(32, 11).toString("base64url"),
        ),
      });
      const linking = linkMac(account.id, paused);
      linking.catch(() => undefined);
      await pause.reached;
      const claiming = fakeHome({ hostname: computer.hostname, boot: booted }).claim();
      pause.release();

      await expect(linking).rejects.toMatchObject(macRefusal);
      await expect(claiming).resolves.toBe(true);
      expect(await slots(account.id)).toBe(1);
      await expect(directory.listDeployments(account.id)).resolves.toHaveLength(1);
      await expect(
        database
          .selectFrom("personalHostAccountLinkChallenges")
          .select("challengeId")
          .where("ownerAccountId", "=", account.id)
          .execute(),
      ).resolves.toEqual([]);
    });

    it("refuses a checkout before Stripe while a Mac is linking the Account's Opensteer", async () => {
      const linking = await createAccount();
      await linkMac(linking.id);
      for (const account of [linking]) {
        const refused = await startCheckout(account, randomUUID());
        expect(refused.statusCode).toBe(409);
        expect(refused.json()).toMatchObject({ error: cloudRefusal });
        await expect(
          database
            .selectFrom("cloudComputerCheckouts")
            .select("requestId")
            .where("accountId", "=", account.id)
            .execute(),
        ).resolves.toEqual([]);
      }
      expect(checkout).not.toHaveBeenCalled();
    });

    it("takes a checkout while a Mac holds the Account's Opensteer as moving it there, in the same slot", async () => {
      const account = await createAccount();
      const mac = await ownedMac(account.id);
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "adoptDeploymentId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(bought.adoptDeploymentId).toBe(mac);
      expect(await slots(account.id)).toBe(1);
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);
      // A second Cloud Computer purchase while one is already waiting to adopt is refused.
      const secondCheckout = await startCheckout(account, randomUUID());
      expect(secondCheckout.statusCode).toBe(409);
      expect(secondCheckout.json()).toMatchObject({
        error: { code: "conflict", reason: "cloud-computer-already-exists" },
      });
      // Before the VM boots, the view is preparing with adoptsDeploymentId; after boot it is waiting-for-opensteer.
      expect(await cloud.listForAccount(account.id)).toEqual([
        expect.objectContaining({
          id: bought.id,
          status: "preparing",
          adoptsDeploymentId: mac,
        }),
      ]);
      // It waits for the Opensteer to move onto it: no Home of its own is claimed for it.
      const computer = (await getDesired(bought.id))!;
      const booted = await bootable(computer);
      expect(booted.adoptsDeploymentId).toBe(mac);
      expect(await cloud.listForAccount(account.id)).toEqual([
        expect.objectContaining({
          id: bought.id,
          status: "waiting-for-opensteer",
          adoptsDeploymentId: mac,
        }),
      ]);
      expect((await complete(computer)).statusCode).toBe(409);
      expect(await fakeHome({ hostname: computer.hostname, boot: booted }).claim()).toBe(false);
    });

    it("rebuilds a paid Cloud Computer waiting to adopt an abandoned Opensteer as a fresh one", async () => {
      const account = await createAccount();
      const mac = await ownedMac(account.id);
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const waiting = (await getDesired(bought.id))!;
      expect((await bootable(waiting)).adoptsDeploymentId).toBe(mac);

      // The Mac is lost; its owner chooses "Start new".
      await database
        .updateTable("deployments")
        .set({ leaseExpiresAt: new Date(fixture.now.getTime() - 1_000) })
        .where("id", "=", mac)
        .execute();
      const abandoned = await requestAs(account, "POST", accountDeploymentAbandonPath(mac));
      expect(abandoned.statusCode, abandoned.body).toBe(200);
      expect(abandoned.json()).toEqual({ status: "abandoned" });

      // Its next boot generation installs a new Opensteer instead of waiting for the old one.
      const rebuilt = (await getDesired(bought.id))!;
      expect(rebuilt.generation).toBe(waiting.generation + 1);
      expect(rebuilt.bootstrapToken).not.toBe(waiting.bootstrapToken);
      expect((await bootable(rebuilt)).adoptsDeploymentId).toBeUndefined();
    });

    it("moves Opensteer from a Mac onto a waiting Cloud Computer and back to a Mac", async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      // Each main computer's Host turns Connect on with its own deployment credential; the
      // connector runs beside it (the Mac app, or the VM's connector), always at loopback.
      const provisionConnect = async (credential: string, hostInstanceId: string) =>
        connectLifecycle.provision(
          await directory.authenticateHostCredential(bearer(credential)),
          macHost.deploymentId,
          {
            hostInstanceId: hostInstanceId as never,
            localOrigin: "http://127.0.0.1:4310",
            operationId: `cop_${randomUUID()}` as never,
          },
        );
      const connectResource = () =>
        database
          .selectFrom("deploymentConnectResources")
          .select(["state", "handoffOperationId", "hostname"])
          .where("deploymentId", "=", macHost.deploymentId)
          .executeTakeFirstOrThrow();
      const stableAddress = `https://connect-${macHost.deploymentId.slice("dep_".length)}.connect.test.invalid`;
      await expect(provisionConnect(macCredential, macHost.hostInstanceId)).resolves.toMatchObject({
        routeOrigin: stableAddress,
      });
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "hostname"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const desired = (await getDesired(bought.id))!;
      const booted = await bootable(desired);
      const oidcAuth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;

      // Before a transfer is ready, the Cloud Computer polls and sees no claim.
      const emptyClaim = await http({
        method: "POST",
        url: cloudComputerTransferClaimPath(bought.id),
        headers: { authorization: oidcAuth },
      });
      expect(emptyClaim.statusCode).toBe(200);
      expect(emptyClaim.json()).toEqual({ claim: null });

      // The Mac starts a change to this Cloud Computer, writes its sealed archive on its own disk,
      // and tells the Account it is ready.
      await publishConnectRoute(database, macHost.deploymentId, stableAddress);
      const begun = await http({
        method: "POST",
        url: hostTransfersPath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          target: { kind: "cloud-computer", computerId: bought.id },
          archive: "source",
        },
      });
      expect(begun.statusCode).toBe(200);
      const { transferId } = begun.json() as { transferId: string };
      const archive = sourceArchive();
      const attached = await http({
        method: "POST",
        url: hostTransferArchivePath(transferId),
        headers: { authorization: bearer(macCredential) },
        payload: archive,
      });
      expect(attached.statusCode).toBe(200);

      // The Cloud Computer claims the ready transfer and completes it with its canonical origin.
      const claimedResp = await http({
        method: "POST",
        url: cloudComputerTransferClaimPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { archive: "source" },
      });
      expect(claimedResp.statusCode).toBe(200);
      const { claim: claimed } = claimedResp.json() as {
        claim: Parameters<typeof completionRequest>[0];
      };
      // It fetches the archive from the Mac itself, at the Opensteer's one Connect address.
      expect(claimed).toMatchObject({
        transferId,
        deploymentId: macHost.deploymentId,
        fromEpoch: 1,
        archive: {
          dataKey: archive.dataKey,
          downloadToken: archive.downloadToken,
          url: `${stableAddress}/maintenance/v1/transfers/${transferId}/archive`,
        },
      });
      const cloudHost = testHost(macHost.deploymentId, `https://${bought.hostname}`);
      const completeResp = await http({
        method: "POST",
        url: hostTransferCompletePath(transferId),
        payload: {
          ...completionRequest(claimed, cloudHost, { issuedAt: fixture.now }),
          mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
        },
      });
      expect(completeResp.statusCode).toBe(200);
      const completed = completeResp.json() as {
        deploymentCredential: string;
        epoch: number;
      };
      expect(completed.epoch).toBe(2);
      // After the flip this computer may still ask who won, but cannot claim again.
      // Each poll only needs one read of the computer.
      const reads = await statementsSent(async () => {
        expect((await cloud.transferHome(bought.id, oidcAuth, "claim")).deploymentId).toBeNull();
        expect((await cloud.transferHome(bought.id, oidcAuth, "status")).deploymentId).toBe(
          macHost.deploymentId,
        );
      });
      expect(reads).toHaveLength(2);
      // The flip cut the Mac's connector off (its tunnel has another secret since the commit), the
      // Mac's old credential fetches nothing, and the Cloud Computer's Host gets the very same
      // address.
      await expect(connectResource()).resolves.toMatchObject({
        state: "ready",
        handoffOperationId: null,
      });
      expect(connectProvider.calls.at(-1)).toMatchObject({ call: "rotateConnectorToken" });
      await expect(provisionConnect(macCredential, macHost.hostInstanceId)).rejects.toMatchObject({
        code: "unauthorized",
      });
      await expect(
        provisionConnect(completed.deploymentCredential, cloudHost.hostInstanceId),
      ).resolves.toMatchObject({ routeOrigin: stableAddress });

      // Listed as this Deployment's computer, the old Mac superseded, and ready once it is heard.
      expect(await cloud.listForAccount(account.id)).toMatchObject([{ status: "preparing" }]);
      await fixture.heard(macHost.deploymentId);
      expect(await cloud.listForAccount(account.id)).toEqual([
        expect.objectContaining({
          id: bought.id,
          status: "ready",
          address: `https://connect-${macHost.deploymentId.slice("dep_".length)}.connect.test.invalid`,
          deploymentId: macHost.deploymentId,
        }),
      ]);
      const dirAfterToCloud = await requestAs(
        account,
        "GET",
        accountPathWithUnderstanding("/v1/account/deployments"),
      );
      expect(dirAfterToCloud.statusCode).toBe(200);
      expect(dirAfterToCloud.json()).toMatchObject({
        deployments: [
          expect.objectContaining({
            id: macHost.deploymentId,
            epoch: 2,
            // Still routed: the move kept the one stable address.
            reachability: "routed",
            authority: expect.objectContaining({ canonicalOrigin: `https://${bought.hostname}` }),
            mainComputer: expect.objectContaining({ kind: "cloud-computer" }),
          }),
        ],
      });
      const superseded = await http({
        method: "POST",
        url: hostLeasePath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          mainComputer: { kind: "mac", name: "Old Mac" },
        },
      });
      expect(superseded.statusCode).toBe(200);
      expect(superseded.json()).toEqual({ status: "superseded", epoch: 2 });

      // Now move Opensteer away from the Cloud Computer back onto a Mac. The Cloud Computer's Host
      // serves its archive at the same address once its tunnel is up.
      kickBilling.mockClear();
      await publishConnectRoute(database, macHost.deploymentId, stableAddress);
      const toMacBegun = await http({
        method: "POST",
        url: hostTransfersPath,
        headers: { authorization: bearer(completed.deploymentCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: cloudHost.hostInstanceId,
          epoch: 2,
          target: { kind: "device", deviceId: "dev_new_mac", name: "New Mac" },
          archive: "source",
        },
      });
      expect(toMacBegun.statusCode).toBe(200);
      const toMacId = (toMacBegun.json() as { transferId: string }).transferId;
      expect(
        (
          await http({
            method: "POST",
            url: hostTransferArchivePath(toMacId),
            headers: { authorization: bearer(completed.deploymentCredential) },
            payload: sourceArchive(2),
          })
        ).statusCode,
      ).toBe(200);
      const macClaimResp = await requestAs(account, "POST", accountTransferClaimPath(toMacId), {
        claimantKey: randomBytes(32).toString("base64url"),
        deviceId: "dev_new_mac",
        archive: "source",
      });
      expect(macClaimResp.statusCode).toBe(200);
      const nextMacHost = testHost(macHost.deploymentId);
      const backToMac = await http({
        method: "POST",
        url: hostTransferCompletePath(toMacId),
        payload: completionRequest(
          macClaimResp.json() as Parameters<typeof completionRequest>[0],
          nextMacHost,
          { issuedAt: fixture.now },
        ),
      });
      expect(backToMac.statusCode).toBe(200);
      expect(backToMac.json()).toMatchObject({ epoch: 3 });
      // And back: the Cloud Computer's connector is cut off, the Mac keeps the same address.
      await expect(connectResource()).resolves.toMatchObject({
        state: "ready",
        handoffOperationId: null,
      });
      expect(connectProvider.calls).not.toContainEqual(expect.objectContaining({ call: "delete" }));
      await expect(
        provisionConnect(completed.deploymentCredential, cloudHost.hostInstanceId),
      ).rejects.toMatchObject({ code: "unauthorized" });
      await expect(
        provisionConnect(
          (backToMac.json() as { deploymentCredential: string }).deploymentCredential,
          nextMacHost.hostInstanceId,
        ),
      ).resolves.toMatchObject({ routeOrigin: stableAddress });
      expect(kickBilling).toHaveBeenCalled();

      // The former Cloud Computer is kept, turned off; billing reconcile cancels its subscription.
      const formerRow = await database
        .selectFrom("cloudComputers")
        .select(["deploymentId", "deletionRequestedAt", "leftAt", "stripeSubscriptionId"])
        .where("id", "=", bought.id)
        .executeTakeFirstOrThrow();
      expect(formerRow).toMatchObject({
        deploymentId: null,
        deletionRequestedAt: null,
        leftAt: expect.any(Date),
      });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(stripe.cancel).toHaveBeenCalledWith(formerRow.stripeSubscriptionId);
      expect(
        (
          await database
            .selectFrom("cloudComputers")
            .select("state")
            .where("id", "=", bought.id)
            .executeTakeFirstOrThrow()
        ).state,
      ).toBe("suspended");
      const dirAfterToMac = await requestAs(account, "GET", "/v1/account/deployments");
      expect(dirAfterToMac.json()).toMatchObject({
        deployments: [
          expect.objectContaining({
            id: macHost.deploymentId,
            epoch: 3,
            reachability: "routed",
            mainComputer: expect.objectContaining({ kind: "mac" }),
          }),
        ],
      });
    });

    it("surfaces waitingCloudComputer on the lease only while booted and waiting, and cancels an open move when the purchase is cancelled", async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const leaseBody = {
        deploymentId: macHost.deploymentId,
        hostInstanceId: macHost.hostInstanceId,
        epoch: 1,
        mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
      };
      const renew = async (offers = true) => {
        const response = await http({
          method: "POST",
          url: hostLeasePath,
          headers: {
            authorization: bearer(macCredential),
            ...(offers
              ? { [hostOffersCloudComputerHeader]: "1", "x-opensteer-copies-ahead": "1" }
              : {}),
          },
          payload: leaseBody,
        });
        expect(response.statusCode).toBe(200);
        return response.json() as {
          status: string;
          transfer: { transferId: string; state: string } | null;
          waitingCloudComputer?: { computerId: string; name: string };
        };
      };

      // Before a Cloud Computer is bought, no hint is present.
      expect((await renew()).waitingCloudComputer).toBeUndefined();

      // Paid for, but not booted far enough to adopt yet: still no hint.
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect((await renew()).waitingCloudComputer).toBeUndefined();

      // Once booted far enough to adopt (oidcClientId assigned), the hint appears.
      const desired = (await getDesired(bought.id))!;
      await bootable(desired);
      expect((await renew()).waitingCloudComputer).toEqual({
        computerId: bought.id,
        name: "Cloud Computer",
      });
      // A released Home would move at once, unasked: it asks without the word, and hears of none.
      expect(await renew(false)).not.toHaveProperty("waitingCloudComputer");

      // Once a transfer is open, the hint disappears while the transfer is reported.
      await publishConnectRoute(database, macHost.deploymentId);
      const begun = await http({
        method: "POST",
        url: hostTransfersPath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          target: { kind: "cloud-computer", computerId: bought.id },
          archive: "source",
        },
      });
      expect(begun.statusCode).toBe(200);
      const { transferId } = begun.json() as { transferId: string };
      const whileMoving = await renew();
      expect(whileMoving.transfer).toMatchObject({ transferId, state: "preparing" });
      expect(whileMoving.waitingCloudComputer).toBeUndefined();
      // The Mac wrote its sealed archive and handed over its key and download token.
      expect(
        (
          await http({
            method: "POST",
            url: hostTransferArchivePath(transferId),
            headers: { authorization: bearer(macCredential) },
            payload: sourceArchive(),
          })
        ).statusCode,
      ).toBe(200);

      // Cancelling the Cloud Computer purchase cancels the open transfer, drops the key and token
      // with it, and removes the hint.
      const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(bought.id), {
        confirmation: cloudComputerDeleteConfirmation(bought.id),
      });
      expect(deleted.statusCode).toBe(200);
      const transferRow = await database
        .selectFrom("deploymentTransfers")
        .select(["state", "cancelledAt", "sealedArchive"])
        .where("id", "=", transferId)
        .executeTakeFirstOrThrow();
      expect(transferRow.state).toBe("cancelled");
      expect(transferRow.cancelledAt).not.toBeNull();
      expect(transferRow.sealedArchive).toBeNull();
      const afterCancel = await renew();
      expect(afterCancel.transfer).toMatchObject({ transferId, state: "cancelled" });
      expect(afterCancel.waitingCloudComputer).toBeUndefined();
    });

    it("keeps a Cloud Computer waiting when a cancelled move's late not-holding report arrives after a newer move to it began", async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const order = purchase(account.id);
      await cloud.checkout(account.id, order.requestId, false, undefined, true);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const booted = await bootable((await getDesired(bought.id))!);
      const oidcAuth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;
      await publishConnectRoute(database, macHost.deploymentId);
      const waiting = async (copies: boolean) => {
        const answer = await http({
          method: "POST",
          url: hostLeasePath,
          headers: {
            authorization: bearer(macCredential),
            [hostOffersCloudComputerHeader]: "1",
            ...(copies ? { "x-opensteer-copies-ahead": "1" } : {}),
          },
          payload: {
            deploymentId: macHost.deploymentId,
            hostInstanceId: macHost.hostInstanceId,
            epoch: 1,
            mainComputer: { kind: "mac", name: "Mac" },
          },
        });
        expect(answer.statusCode).toBe(200);
        return answer.json().waitingCloudComputer;
      };
      const offer = { computerId: bought.id, name: "Cloud Computer" };
      expect(await waiting(false)).toEqual(offer);
      expect(await waiting(true)).toEqual({ ...offer, copyAhead: true });
      // An answer lost on the way to the Home has not spent the purchase.
      expect(await waiting(true)).toEqual({ ...offer, copyAhead: true });
      const begin = async () => {
        const begun = await http({
          method: "POST",
          url: hostTransfersPath,
          headers: { authorization: bearer(macCredential) },
          payload: {
            deploymentId: macHost.deploymentId,
            hostInstanceId: macHost.hostInstanceId,
            epoch: 1,
            target: { kind: "cloud-computer", computerId: bought.id },
            archive: "source",
          },
        });
        expect(begun.statusCode).toBe(200);
        return (begun.json() as { transferId: string }).transferId;
      };
      const cancel = async (transferId: string) =>
        expect(
          (
            await http({
              method: "DELETE",
              url: hostTransferPath(transferId),
              headers: { authorization: bearer(macCredential) },
            })
          ).statusCode,
        ).toBe(200);
      const notHolding = (
        transferId: string,
        reason: "cancelled" | "claim-replaced" = "cancelled",
      ) =>
        http({
          method: "POST",
          url: cloudComputerTransferNotHoldingPath(bought.id),
          headers: { authorization: oidcAuth },
          payload: { transferId, reason },
        });

      // The person took authority away: the source cancelled A and began B for the same computer.
      const first = await begin();
      await cancel(first);
      // Even a restored Home which forgot the Stop gets no second automatic copy.
      expect(await waiting(true)).toEqual(offer);
      const second = await begin();
      const late = await notHolding(first);
      expect(late.statusCode).toBe(200);
      expect(late.json()).toEqual({ recorded: true, waiting: true });
      expect(
        await database
          .selectFrom("cloudComputers")
          .select(["adoptDeploymentId", "claimError"])
          .where("id", "=", bought.id)
          .executeTakeFirstOrThrow(),
      ).toEqual({ adoptDeploymentId: macHost.deploymentId, claimError: null });
      expect((await cloud.show(bought.id, account.id)).adoptsDeploymentId).toBe(
        macHost.deploymentId,
      );

      // A report whose reason is out of date (it recorded "claim-replaced", and the transfer was
      // cancelled since) is still sent back to waiting while a newer move is open, never refused.
      const stale = await notHolding(first, "claim-replaced");
      expect(stale.statusCode).toBe(200);
      expect(stale.json()).toEqual({ recorded: true, waiting: true });

      // Once no newer move is open, a cancelled transfer still keeps the Cloud Computer waiting
      // while the account owns this Opensteer, whatever reason the controller recorded.
      await cancel(second);
      const final = await notHolding(second, "claim-replaced");
      expect(final.statusCode).toBe(200);
      expect(final.json()).toEqual({ recorded: true, waiting: true });
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: macHost.deploymentId,
      });
    });

    it("cancels an open move when Stripe suspends the target Cloud Computer and refuses completion onto a suspended or stale-generation VM", async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "hostname", "stripeSubscriptionId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const desired = (await getDesired(bought.id))!;
      const booted = await bootable(desired);
      const oidcAuth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;

      // Mac opens a move, writes its sealed archive, says so, and the VM claims it.
      await publishConnectRoute(database, macHost.deploymentId);
      const beginReadyMove = async () => {
        const begun = await http({
          method: "POST",
          url: hostTransfersPath,
          headers: { authorization: bearer(macCredential) },
          payload: {
            deploymentId: macHost.deploymentId,
            hostInstanceId: macHost.hostInstanceId,
            epoch: 1,
            target: { kind: "cloud-computer", computerId: bought.id },
            archive: "source",
          },
        });
        expect(begun.statusCode).toBe(200);
        const { transferId } = begun.json() as { transferId: string };
        expect(
          (
            await http({
              method: "POST",
              url: hostTransferArchivePath(transferId),
              headers: { authorization: bearer(macCredential) },
              payload: sourceArchive(),
            })
          ).statusCode,
        ).toBe(200);
        const claimedResp = await http({
          method: "POST",
          url: cloudComputerTransferClaimPath(bought.id),
          headers: { authorization: oidcAuth },
          payload: { archive: "source" },
        });
        expect(claimedResp.statusCode).toBe(200);
        const { claim } = claimedResp.json() as {
          claim: Parameters<typeof completionRequest>[0];
        };
        expect(claim).toMatchObject({ transferId });
        return { transferId, claim };
      };

      const first = await beginReadyMove();
      // Stripe cancels the subscription before completion arrives: the move is cancelled so the Mac
      // unseals, and completion is refused.
      subscriptions.set(bought.stripeSubscriptionId, {
        ...subscriptions.get(bought.stripeSubscriptionId)!,
        status: "canceled",
      });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(
        await database
          .selectFrom("deploymentTransfers")
          .select(["state", "cancelledAt"])
          .where("id", "=", first.transferId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "cancelled", cancelledAt: expect.any(Date) });
      const cloudHost = testHost(macHost.deploymentId, `https://${bought.hostname}`);
      const refusedCancelled = await http({
        method: "POST",
        url: hostTransferCompletePath(first.transferId),
        payload: {
          ...completionRequest(first.claim, cloudHost, { issuedAt: fixture.now }),
          mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
        },
      });
      expect(refusedCancelled.statusCode).toBe(409);

      // Even if a completion somehow races a suspension (transfer still ready), placement/flip under
      // the target row lock refuses a suspended/unpaid VM and leaves the Mac as main computer.
      await database
        .updateTable("deploymentTransfers")
        .set({ state: "ready", cancelledAt: null })
        .where("id", "=", first.transferId)
        .execute();
      const refusedSuspended = await http({
        method: "POST",
        url: hostTransferCompletePath(first.transferId),
        payload: {
          ...completionRequest(first.claim, cloudHost, { issuedAt: fixture.now }),
          mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
        },
      });
      expect(refusedSuspended.statusCode).toBe(409);
      expect(refusedSuspended.json()).toMatchObject({
        error: { reason: "main-computer-target-unavailable" },
      });

      // Re-activate billing and bump the Cloud Computer to generation 2: a stale generation-1
      // completion token must still be refused under the target row lock.
      subscriptions.set(bought.stripeSubscriptionId, {
        ...subscriptions.get(bought.stripeSubscriptionId)!,
        status: "active",
      });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      await cloud.mutate(bought.id, "reissue");
      await bootable((await getDesired(bought.id))!);
      const refusedStaleGen = await http({
        method: "POST",
        url: hostTransferCompletePath(first.transferId),
        payload: {
          ...completionRequest(first.claim, cloudHost, { issuedAt: fixture.now }),
          mainComputer: { kind: "cloud-computer", name: "Cloud Computer" },
        },
      });
      expect(refusedStaleGen.statusCode).toBe(409);
      expect(refusedStaleGen.json()).toMatchObject({
        error: { reason: "main-computer-target-unavailable" },
      });

      // The Mac is still epoch 1 main computer throughout.
      const lease = await http({
        method: "POST",
        url: hostLeasePath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          mainComputer: { kind: "mac", name: "Tim's MacBook Pro" },
        },
      });
      expect(lease.statusCode).toBe(200);
      expect(lease.json()).toMatchObject({ status: "current", epoch: 1 });
    });

    it("keeps a billing-lapsed Cloud Computer for 30 days, then deletes it and lets its Opensteer go for Start new", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id, stripeSubscriptionId } = await database
        .selectFrom("cloudComputers")
        .select(["id", "stripeSubscriptionId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      await claim(id);
      const computerRow = await database
        .selectFrom("cloudComputers")
        .select(["deploymentId"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      const deploymentId = DeploymentIdSchema.parse(computerRow.deploymentId);

      await database
        .updateTable("billingSettings")
        .set({ graceDays: 0 })
        .where("product", "=", "computer")
        .execute();
      // Billing lapses: computer is suspended and exposes its 30-day keep-until date.
      const lapsedAt = fixture.now;
      subscriptions.set(stripeSubscriptionId, {
        ...subscriptions.get(stripeSubscriptionId)!,
        status: "past_due",
      });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      const expectedDelete = new Date(lapsedAt.getTime() + billingLapseKeptMilliseconds);
      expect(await cloud.listForAccount(account.id)).toEqual([
        expect.objectContaining({
          id,
          status: "suspended",
          reasonCode: "cloud-computer-billing-problem",
          lapseDeletesAt: expectedDelete.toISOString(),
        }),
      ]);

      // Day 29: still kept.
      fixture.now = new Date(
        lapsedAt.getTime() + billingLapseKeptMilliseconds - 24 * 60 * 60 * 1_000,
      );
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(
        (
          await database
            .selectFrom("cloudComputers")
            .select("deletionRequestedAt")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).deletionRequestedAt,
      ).toBeNull();

      // Day 30: enters deletion flow and cancels Stripe; the Opensteer it ran is let go, not deleted.
      fixture.now = expectedDelete;
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(stripe.cancel).toHaveBeenCalledWith(stripeSubscriptionId);
      const afterLapse = await database
        .selectFrom("cloudComputers")
        .select(["state", "deploymentId", "deletionRequestedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(afterLapse.state).toBe("deleted");
      expect(afterLapse.deploymentId).toBeNull();
      expect(afterLapse.deletionRequestedAt).not.toBeNull();
      expect(
        await database
          .selectFrom("deployments")
          .select(["id", "oidcClientId"])
          .where("id", "=", deploymentId)
          .executeTakeFirst(),
      ).toEqual({ id: deploymentId, oidcClientId: null });

      // Its lease long over, the owner starts a new Opensteer.
      const startNew = await requestAs(account, "POST", accountDeploymentAbandonPath(deploymentId));
      expect(startNew.statusCode).toBe(200);
      expect(startNew.json()).toEqual({ status: "abandoned" });
      // `claim(id)` uses the shared fixture `identity.deploymentId` and `#endLapse` cleared its
      // `oidcClientId`, so remove it here before `resetManagedCloudTables` runs for the next test.
      await database.deleteFrom("deployments").where("id", "=", deploymentId).execute();
    });

    it("clears billingLapsedAt on rebuy so a second lapse gets a fresh 30-day recovery window", async () => {
      const account = await createAccount();
      const first = purchase(account.id);
      expect((await startCheckout(account, first.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", first.session)).statusCode).toBe(200);
      const { id, stripeSubscriptionId: firstSub } = await database
        .selectFrom("cloudComputers")
        .select(["id", "stripeSubscriptionId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();

      // First lapse: canceled and kept for 10 days.
      const firstLapseAt = fixture.now;
      subscriptions.set(firstSub, { ...subscriptions.get(firstSub)!, status: "canceled" });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      expect(
        (
          await database
            .selectFrom("cloudComputers")
            .select(["billingStatus", "billingLapsedAt"])
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).billingLapsedAt,
      ).toEqual(firstLapseAt);

      // Rebuy 10 days later: billingLapsedAt must clear immediately (and stay clear across reconcile).
      fixture.now = new Date(firstLapseAt.getTime() + 10 * 24 * 60 * 60 * 1_000);
      const second = purchase(account.id);
      expect((await startCheckout(account, second.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", second.session)).statusCode).toBe(200);
      const { stripeSubscriptionId: secondSub, billingLapsedAt: afterRebuy } = await database
        .selectFrom("cloudComputers")
        .select(["stripeSubscriptionId", "billingLapsedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(secondSub).not.toBe(firstSub);
      expect(afterRebuy).toBeNull();
      expect((await cloud.show(id, account.id)).lapseDeletesAt).toBeUndefined();

      // 25 days later (>30 days since firstLapseAt), subscription lapses a second time:
      // must NOT delete immediately and must start a fresh 30-day window from secondLapseAt.
      await database
        .updateTable("billingSettings")
        .set({ graceDays: 0 })
        .where("product", "=", "computer")
        .execute();
      const secondLapseAt = new Date(fixture.now.getTime() + 25 * 24 * 60 * 60 * 1_000);
      fixture.now = secondLapseAt;
      subscriptions.set(secondSub, { ...subscriptions.get(secondSub)!, status: "past_due" });
      await cloud.reconcileBilling((error) => {
        throw error;
      });
      const afterSecondLapse = await database
        .selectFrom("cloudComputers")
        .select(["state", "billingStatus", "billingLapsedAt", "deletionRequestedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(afterSecondLapse).toEqual({
        state: "suspended",
        billingStatus: "canceled",
        billingLapsedAt: secondLapseAt,
        deletionRequestedAt: null,
      });
      expect(await cloud.show(id, account.id)).toMatchObject({
        status: "suspended",
        lapseDeletesAt: new Date(
          secondLapseAt.getTime() + billingLapseKeptMilliseconds,
        ).toISOString(),
      });
    });

    it("initialises billingLapsedAt when a Cloud Computer is first fulfilled with lapsed billing", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      subscriptions.set(order.subscription, {
        ...subscriptions.get(order.subscription)!,
        status: "past_due",
      });
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const fulfilled = await database
        .selectFrom("cloudComputers")
        .select(["state", "billingStatus", "billingLapsedAt"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(fulfilled).toEqual({
        state: "suspended",
        billingStatus: "past_due",
        billingLapsedAt: fixture.now,
      });
    });

    it("lets exactly one of a checkout and a Mac link win when they race", async () => {
      for (let round = 0; round < 4; round += 1) {
        const account = await createAccount();
        const order = purchase(account.id);
        const [bought, linked] = await Promise.allSettled([
          startCheckout(account, order.requestId),
          linkMac(account.id),
        ]);
        expect(bought.status).toBe("fulfilled");
        const checkedOut = bought.status === "fulfilled" && bought.value.statusCode === 200;
        expect(checkedOut).toBe(linked.status === "rejected");
        if (checkedOut) expect(linked).toMatchObject({ reason: macRefusal });
        else if (bought.status === "fulfilled")
          expect(bought.value.json()).toMatchObject({ error: cloudRefusal });
        expect(await slots(account.id)).toBe(1);
        await database
          .updateTable("cloudComputerCheckouts")
          .set({ status: "expired" })
          .where("accountId", "=", account.id)
          .execute();
        // Its checkout gives back the backup target it held, as an expiry does.
        await database
          .updateTable("cloudComputerBackupTargets")
          .set({ checkoutKey: null })
          .where("checkoutKey", "is not", null)
          .execute();
      }
    });

    it("adopts a Mac's Opensteer when the purchase started before the Mac linked and was paid after", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      // The Mac's Opensteer appears while the checkout is open, before Stripe pays.
      const mac = await ownedMac(account.id);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "adoptDeploymentId", "deploymentId"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(bought.adoptDeploymentId).toBe(mac);
      expect(bought.deploymentId).toBeNull();
      const computer = (await getDesired(bought.id))!;
      const booted = await bootable(computer);
      expect(booted.adoptsDeploymentId).toBe(mac);
      expect(await cloud.show(bought.id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: mac,
      });
      expect(await fakeHome({ hostname: computer.hostname, boot: booted }).claim()).toBe(false);
      await expect(
        database
          .selectFrom("deployments")
          .select("id")
          .where("ownerAccountId", "=", account.id)
          .execute(),
      ).resolves.toEqual([{ id: mac }]);
      expect(await slots(account.id)).toBe(1);
    });

    it("reboots into a fresh adoption generation at recordClaim if an Opensteer appeared after payment and before claim", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const computer = (await getDesired(id))!;
      const booted = await bootable(computer);
      expect((await complete(computer)).statusCode).toBe(200);
      expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });

      // A Mac's Opensteer appears before the claim records its Deployment.
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const mac = macHost.deploymentId;
      expect(await fakeHome({ hostname: computer.hostname, boot: booted }).claim()).toBe(false);

      // The Account must bump to a fresh generation and NOT advertise waitingToAdopt /
      // waitingCloudComputer until the new VM boots into adoption mode.
      const updated = await database
        .selectFrom("cloudComputers")
        .select([
          "generation",
          "adoptDeploymentId",
          "deploymentId",
          "hostKeyFingerprint",
          "bootstrapReceiptAt",
          "oidcClientId",
          "sealedOidcClientSecret",
          "providerServerId",
          "previousProviderServerId",
          "phase",
        ])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
      expect(updated).toEqual({
        generation: computer.generation + 1,
        adoptDeploymentId: mac,
        deploymentId: null,
        hostKeyFingerprint: null,
        bootstrapReceiptAt: null,
        oidcClientId: null,
        sealedOidcClientSecret: null,
        providerServerId: null,
        previousProviderServerId: "7",
        phase: "provisioning",
      });
      expect(await cloud.show(id, account.id)).toMatchObject({
        status: "preparing",
        adoptsDeploymentId: mac,
      });
      const nextGen = (await getDesired(id))!;
      expect(nextGen).toMatchObject({
        generation: computer.generation + 1,
        previousProviderServerId: 7,
        bootCompleted: false,
      });
      expect(nextGen.bootstrapToken).toBeDefined();
      expect(nextGen.waitingToAdopt).toBeUndefined();
      // The Mac's lease renewal does not see waitingCloudComputer before generation 2 boots.
      const renew = async () =>
        (
          await http({
            method: "POST",
            url: hostLeasePath,
            headers: {
              authorization: bearer(macCredential),
              [hostOffersCloudComputerHeader]: "1",
            },
            payload: {
              deploymentId: mac,
              hostInstanceId: macHost.hostInstanceId,
              epoch: 1,
              mainComputer: { kind: "mac", name: "Mac" },
            },
          })
        ).json() as { waitingCloudComputer?: { computerId: string; name: string } };
      expect((await renew()).waitingCloudComputer).toBeUndefined();

      // Once generation 2 boots via /boot, it receives adoptsDeploymentId, waitingToAdopt flips
      // true, and the Mac can offer the waiting Cloud Computer to its owner.
      const gen2Boot = await bootable(nextGen);
      expect(gen2Boot.adoptsDeploymentId).toBe(mac);
      expect((await getDesired(id))?.waitingToAdopt).toBe(true);
      expect(await cloud.show(id, account.id)).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: mac,
      });
      expect((await renew()).waitingCloudComputer).toEqual({
        computerId: id,
        name: "Cloud Computer",
      });
      // Generation 1's old OIDC credentials can no longer poll transfer/claim, while gen 2's can.
      const gen1Auth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;
      const gen2Auth = `Basic ${Buffer.from(
        `${gen2Boot.managedHome!.oidc.clientId}:${gen2Boot.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;
      expect(
        (
          await http({
            method: "POST",
            url: cloudComputerTransferClaimPath(id),
            headers: { authorization: gen1Auth },
          })
        ).statusCode,
      ).toBe(401);
      expect(
        (
          await http({
            method: "POST",
            url: cloudComputerTransferClaimPath(id),
            headers: { authorization: gen2Auth },
          })
        ).json(),
      ).toEqual({ claim: null });
      await expect(
        database
          .selectFrom("deployments")
          .select("id")
          .where("ownerAccountId", "=", account.id)
          .execute(),
      ).resolves.toEqual([{ id: mac }]);
      expect(await slots(account.id)).toBe(1);
    });

    /** Its Opensteer on the owner's own server: a Deployment that keeps no lease. */
    const selfHosted = async (accountId: ControlPlaneAccountId) => {
      const id = await ownedMac(accountId);
      await database
        .updateTable("deployments")
        .set({ mainComputerKind: null, mainComputerName: null, mainComputerSeenAt: null })
        .where("id", "=", id)
        .execute();
      return id;
    };
    const accountDeployments = (accountId: ControlPlaneAccountId) =>
      database
        .selectFrom("deployments")
        .select(["id", "mainComputerKind"])
        .where("ownerAccountId", "=", accountId)
        .execute();

    it("refunds a purchase rather than adopt an Opensteer that keeps no lease, appearing while payment was open", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      const home = await selfHosted(account.id);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      expect(stripe.refundCheckout).toHaveBeenCalledWith(order.session);
      await expect(
        database
          .selectFrom("cloudComputerCheckouts")
          .select("status")
          .where("accountId", "=", account.id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({ status: "refunded" });
      await expect(
        database
          .selectFrom("cloudComputers")
          .select("id")
          .where("accountId", "=", account.id)
          .execute(),
      ).resolves.toEqual([]);
      await expect(accountDeployments(account.id)).resolves.toEqual([
        { id: home, mainComputerKind: null },
      ]);
    });

    it("refunds a re-subscription of a cancelled Cloud Computer rather than adopt an Opensteer that keeps no lease", async () => {
      const account = await createAccount();
      const first = purchase(account.id);
      expect((await startCheckout(account, first.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", first.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      await database
        .updateTable("cloudComputers")
        .set({ billingStatus: "canceled" })
        .where("id", "=", id)
        .execute();
      const again = purchase(account.id);
      expect((await startCheckout(account, again.requestId)).statusCode).toBe(200);
      const home = await selfHosted(account.id);
      expect((await webhook("checkout.session.completed", again.session)).statusCode).toBe(200);
      expect(stripe.refundCheckout).toHaveBeenCalledWith(again.session);
      await expect(
        database
          .selectFrom("cloudComputers")
          .select(["adoptDeploymentId", "deploymentId", "stripeSubscriptionId"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        adoptDeploymentId: null,
        deploymentId: null,
        stripeSubscriptionId: first.subscription,
      });
      await expect(accountDeployments(account.id)).resolves.toEqual([
        { id: home, mainComputerKind: null },
      ]);
    });

    it("stops a claim with a reason the person sees, rather than adopt an Opensteer that keeps no lease", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      expect((await startCheckout(account, order.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const { id } = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      const computer = (await getDesired(id))!;
      const booted = await bootable(computer);
      expect((await complete(computer)).statusCode).toBe(200);
      expect((await report((await getDesired(id))!)).json()).toEqual({ recorded: true });

      // An Opensteer on the owner's own server appears before the claim records its Deployment.
      const home = await selfHosted(account.id);
      expect(await fakeHome({ hostname: computer.hostname, boot: booted }).claim()).toBe(false);

      await expect(
        database
          .selectFrom("cloudComputers")
          .select(["generation", "adoptDeploymentId", "deploymentId", "bootstrapReceiptAt"])
          .where("id", "=", id)
          .executeTakeFirstOrThrow(),
      ).resolves.toEqual({
        generation: computer.generation,
        adoptDeploymentId: null,
        deploymentId: expect.stringMatching(/^dep_/u),
        bootstrapReceiptAt: null,
      });
      expect(await cloud.show(id, account.id)).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-claim-failed",
        reason:
          "Opensteer already runs on another computer of yours and stays there, unchanged. Don’t delete this Cloud Computer if you want to keep its cloud browser and files. Contact support.",
      });
      await expect(accountDeployments(account.id)).resolves.toEqual([
        { id: home, mainComputerKind: null },
      ]);
    });

    it("never creates two Cloud Computers or two Opensteers when two purchases race", async () => {
      const account = await createAccount();
      const winner = purchase(account.id);
      const loser = purchase(account.id);
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      checkout.mockImplementationOnce(async () => {
        entered.resolve();
        await release.promise;
        return { id: winner.session.id, url: checkoutUrl };
      });
      const first = startCheckout(account, winner.requestId);
      await entered.promise;
      try {
        // A second tab must wait while the first card page is still being created.
        expect((await startCheckout(account, loser.requestId)).statusCode).toBe(409);
      } finally {
        release.resolve();
        await first;
      }
      expect((await first).statusCode).toBe(200);
      // Once the URL is known both tabs get that same Checkout.
      expect((await startCheckout(account, loser.requestId)).json()).toEqual({ url: checkoutUrl });
      expect(checkout).toHaveBeenCalledTimes(1);
      const [firstPaid, secondPaid] = await Promise.all([
        webhook("checkout.session.completed", winner.session),
        webhook("checkout.session.completed", loser.session),
      ]);
      expect(firstPaid.statusCode).toBe(200);
      expect(secondPaid.statusCode).toBe(200);
      expect(stripe.refundCheckout).toHaveBeenCalledExactlyOnceWith(loser.session);
      const computers = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", account.id)
        .execute();
      expect(computers).toHaveLength(1);
      await claim(computers[0]!.id);
      await expect(
        database
          .selectFrom("deployments")
          .select("id")
          .where("ownerAccountId", "=", account.id)
          .execute(),
      ).resolves.toHaveLength(1);
      expect(await slots(account.id)).toBe(1);
    });

    it("re-checks out its own claimed Cloud Computer after its subscription ended", async () => {
      const { account, order, id } = await buy();
      await claim(id);
      subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
      await cloud.reconcileBilling(() => {
        throw new Error("unexpected periodic billing failure");
      });
      expect(await cloud.show(id)).toMatchObject({ status: "suspended" });
      // Its own Deployment and Cloud Computer are not another Opensteer.
      const again = await buy(account);
      expect(again.id).toBe(id);
      // While it was canceled, a Mac could not take the slot its Deployment still held.
      await expect(linkMac(account.id)).rejects.toMatchObject(macRefusal);
    });

    it("still fails an adopting computer that never booted by its readiness deadline, while normal fresh computers are unchanged", async () => {
      // Case 1: Adopting computer that never called /boot.
      const adoptingAccount = await createAccount();
      const mac = await ownedMac(adoptingAccount.id);
      const adoptingOrder = purchase(adoptingAccount.id);
      expect((await startCheckout(adoptingAccount, adoptingOrder.requestId)).statusCode).toBe(200);
      expect((await webhook("checkout.session.completed", adoptingOrder.session)).statusCode).toBe(
        200,
      );
      const adopting = await database
        .selectFrom("cloudComputers")
        .select("id")
        .where("accountId", "=", adoptingAccount.id)
        .executeTakeFirstOrThrow();
      const adoptingDesired = (await getDesired(adopting.id))!;
      expect(adoptingDesired.waitingToAdopt).toBeUndefined();
      expect(adoptingDesired.bootCompleted).toBe(false);
      // Provisioner reports provisioning (sets server ID & starts clock), never boots, then hits deadline.
      expect(
        (await report(adoptingDesired, { phase: "provisioning", observedIdentity: null })).json(),
      ).toEqual({ recorded: true });
      const afterStart = (await getDesired(adopting.id))!;
      expect(afterStart.waitingToAdopt).toBeUndefined();
      expect(
        (
          await report(afterStart, {
            phase: "failed",
            observedIdentity: null,
            lastError: cloudComputerReadinessDeadline,
            judgedReadinessStartedAt: afterStart.readinessStartedAt,
          })
        ).json(),
      ).toEqual({ recorded: true });
      expect(await cloud.show(adopting.id, adoptingAccount.id)).toMatchObject({
        status: "needs_attention",
        adoptsDeploymentId: mac,
        reasonCode: "cloud-computer-provisioning-failed",
      });

      // Case 2: Normal fresh computer (no Mac Opensteer): desired() never sets waitingToAdopt,
      // and deadline failure still produces needs_attention.
      const fresh = await buy();
      const freshDesired = (await getDesired(fresh.id))!;
      expect(freshDesired.waitingToAdopt).toBeUndefined();
      expect(freshDesired.bootCompleted).toBe(false);
      await bootable(freshDesired);
      // Even after /boot (oidcClientId assigned), a normal fresh computer is NOT waitingToAdopt.
      expect((await getDesired(fresh.id))!.waitingToAdopt).toBeUndefined();
      const afterFreshBoot = (await getDesired(fresh.id))!;
      expect(
        (
          await report(afterFreshBoot, {
            phase: "failed",
            observedIdentity: null,
            lastError: cloudComputerReadinessDeadline,
            judgedReadinessStartedAt: afterFreshBoot.readinessStartedAt,
          })
        ).json(),
      ).toEqual({ recorded: true });
      expect(await cloud.show(fresh.id, fresh.account.id)).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-provisioning-failed",
      });
    });
  });

  describe("deleting a Cloud Computer, alone or with its Account", () => {
    const deleteAccount = (account: Awaited<ReturnType<typeof createAccount>>) =>
      requestAs(account, "DELETE", "/v1/account");
    const exists = async (id: ControlPlaneAccountId) =>
      Boolean(
        await database.selectFrom("users").select("id").where("id", "=", id).executeTakeFirst(),
      );
    const computer = (id: CloudComputerDesired["id"]) =>
      database
        .selectFrom("cloudComputers")
        .select(["accountId", "state", "deletionRequestedAt", "billingSettledAt", "cancelFailedAt"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    // The billing pass the account service runs every minute.
    const billingPass = async () => {
      const errors: unknown[] = [];
      const ran = await cloud.reconcileBilling((error) => errors.push(error));
      return { ran, errors };
    };
    const settled = async (id: CloudComputerDesired["id"]) =>
      (await computer(id)).billingSettledAt !== null;
    // Open, for this computer, and unresolved at Stripe: the lookup finds no session.
    const openCheckout = (accountId: ControlPlaneAccountId, target: CloudComputerDesired["id"]) =>
      database
        .insertInto("cloudComputerCheckouts")
        .values({
          accountId,
          requestId: randomUUID(),
          expiresAt: new Date(fixture.now.getTime() + 3_600_000),
          createdAt: fixture.now,
          lastStripeAttemptAt: fixture.now,
          targetComputerId: target,
          stripeSessionId: null,
          url: null,
          stripePriceId: "price_1",
          currency: "usd",
          status: "open",
        })
        .execute();

    it("deletes the Account at once, then cancels once, deletes the customer and settles", async () => {
      const { id, account, order } = await buy();
      await bootable((await getDesired(id))!);
      stripe.cancel.mockClear();
      const deleted = await deleteAccount(account);
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(deleted.json()).toEqual({ deleted: true });
      expect(await exists(account.id)).toBe(false);
      // Nothing touched the computer before the Account's own transaction: the database
      // recorded its deletion request as the Account's row went, and the pass is asked now.
      expect(stripe.cancel).not.toHaveBeenCalled();
      expect(kickBilling).toHaveBeenCalledOnce();
      const row = await computer(id);
      expect(row).toMatchObject({ accountId: null, billingSettledAt: null });
      expect(row.state).not.toBe("deleted");
      expect(row.deletionRequestedAt).toBeInstanceOf(Date);
      // Two passes at once: the pass's own lock lets one run.
      const passes = await Promise.all([billingPass(), billingPass()]);
      expect(passes.map(({ ran }) => ran).sort()).toEqual([false, true]);
      expect(passes.flatMap(({ errors }) => errors)).toEqual([]);
      expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
      expect(stripe.deleteIdleCustomer).toHaveBeenCalledExactlyOnceWith(order.customer);
      expect(await computer(id)).toMatchObject({ state: "deleted", cancelFailedAt: null });
      expect(await settled(id)).toBe(true);
      // Settled once: later passes leave it alone, and the machine still goes as before.
      await billingPass();
      expect(stripe.deleteIdleCustomer).toHaveBeenCalledTimes(1);
      expect(stripe.cancel).toHaveBeenCalledTimes(1);
      const deleting = (await getDesired(id))!;
      expect(deleting.state).toBe("deleted");
      expect(
        (
          await report(deleting, {
            phase: "deleted",
            providerServerId: null,
            ipv4: null,
            observedIdentity: null,
          })
        ).json(),
      ).toEqual({ recorded: true });
    });

    it("keeps cancelling while Stripe fails, then reports how long it took and refunds nothing", async () => {
      const { id, account, order } = await buy();
      await bootable((await getDesired(id))!);
      stripe.cancel.mockClear();
      stripe.cancel.mockRejectedValueOnce(new Error("Stripe unavailable"));
      // The Cloud Computer's own Delete: the first attempt fails.
      const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(id), {
        confirmation: `DELETE:${id}`,
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect((await computer(id)).cancelFailedAt).toBeInstanceOf(Date);
      stripe.cancel.mockRejectedValueOnce(new Error("Stripe unavailable"));
      // Retried by the pass, which reports Stripe's failure as any billing failure.
      expect((await billingPass()).errors).toHaveLength(1);
      expect((await computer(id)).state).not.toBe("deleted");
      expect(stripe.deleteIdleCustomer).not.toHaveBeenCalled();
      // Ten minutes on, Stripe answers.
      fixture.now = new Date(fixture.now.getTime() + 10 * 60_000);
      const { errors } = await billingPass();
      expect(stripe.cancel).toHaveBeenCalledTimes(3);
      expect(stripe.cancel).toHaveBeenLastCalledWith(order.subscription);
      expect(errors).toEqual([
        expect.objectContaining({ name: "CloudComputerCancelledLate", computerId: id }),
      ]);
      const details = billingErrorDetails(errors[0]);
      expect(details).toMatchObject({ computerId: id });
      expect(details["waitedMs"]).toBeGreaterThanOrEqual(10 * 60_000);
      // Nothing is refunded on its own: a person looks for a renewal in that time.
      expect(stripe.refundCheckout).not.toHaveBeenCalled();
      expect(await settled(id)).toBe(true);
      expect(stripe.deleteIdleCustomer).toHaveBeenCalledExactlyOnceWith(order.customer);
    });

    it("cancels at once although a checkout for the same computer is open and unresolved", async () => {
      const { id, account, order } = await buy();
      await bootable((await getDesired(id))!);
      await openCheckout(account.id, id);
      stripe.cancel.mockClear();
      const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(id), {
        confirmation: `DELETE:${id}`,
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
      expect((await computer(id)).state).toBe("deleted");
      // The checkout keeps its own path (here Stripe has no session for it, so it stays open);
      // the computer's billing settles meanwhile.
      const { errors } = await billingPass();
      expect(errors).not.toContainEqual(
        expect.objectContaining({ name: "CloudComputerDeletionUnsettled" }),
      );
      expect(await settled(id)).toBe(true);
    });

    it("cancels a deleted Account's computer on the pass although its checkout is unresolved", async () => {
      const { id, account, order } = await buy();
      await bootable((await getDesired(id))!);
      await openCheckout(account.id, id);
      stripe.cancel.mockClear();
      expect((await deleteAccount(account)).statusCode).toBe(200);
      await billingPass();
      expect(stripe.cancel).toHaveBeenCalledExactlyOnceWith(order.subscription);
      expect((await computer(id)).state).toBe("deleted");
    });

    it("compensates a checkout paid after the Account went, as before, and never fulfils it", async () => {
      const account = await createAccount();
      const order = purchase(account.id);
      const started = await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
        requestId: order.requestId,
      });
      expect(started.statusCode, started.body).toBe(200);
      expect((await deleteAccount(account)).statusCode).toBe(200);
      // The pass closes a gone Account's open checkout.
      stripe.findCheckout.mockResolvedValue({
        id: order.session.id,
        status: "open",
        url: checkoutUrl,
        payment: undefined,
      });
      stripe.expireCheckout.mockClear();
      await billingPass();
      expect(stripe.expireCheckout).toHaveBeenCalledWith(order.session.id);
      stripe.findCheckout.mockResolvedValue(undefined);
      // A payment that still lands is cancelled and refunded, and makes no computer.
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      expect(stripe.refundCheckout).toHaveBeenCalledWith(order.session);
      expect(
        await database
          .selectFrom("cloudComputers")
          .select("id")
          .where("stripeSubscriptionId", "=", order.subscription)
          .execute(),
      ).toEqual([]);
    });

    it("cancels once when Stripe cancelled but the reply was lost, and says so", async () => {
      const { id, account } = await buy();
      await bootable((await getDesired(id))!);
      stripe.cancel.mockClear();
      // Stripe cancels, then the answer never arrives: the row can't say so yet.
      stripe.cancel.mockImplementationOnce(async (subscription) => {
        subscriptions.set(subscription, {
          ...subscriptions.get(subscription)!,
          status: "canceled",
        });
        throw new Error("reply lost");
      });
      const deleted = await requestAs(account, "DELETE", accountCloudComputerPath(id), {
        confirmation: `DELETE:${id}`,
      });
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect((await computer(id)).state).not.toBe("deleted");
      const { errors } = await billingPass();
      // Stripe already says cancelled: the pass marks the row and never cancels again.
      expect(stripe.cancel).toHaveBeenCalledTimes(1);
      expect((await computer(id)).state).toBe("deleted");
      expect(errors).toEqual([expect.objectContaining({ name: "CloudComputerCancelledLate" })]);
      expect(await settled(id)).toBe(true);
    });

    it("reports a row unsettled an hour after its request, naming the step that blocks", async () => {
      const { id, account } = await buy();
      await bootable((await getDesired(id))!);
      expect((await deleteAccount(account)).statusCode).toBe(200);
      stripe.cancel.mockRejectedValue(new Error("Stripe unavailable"));
      try {
        expect((await billingPass()).errors).toHaveLength(1);
        fixture.now = new Date(fixture.now.getTime() + 61 * 60_000);
        const { errors } = await billingPass();
        expect(errors).toEqual([
          expect.objectContaining({
            name: "CloudComputerDeletionUnsettled",
            computerId: id,
            step: "cancel",
          }),
        ]);
        expect(billingErrorDetails(errors[0])).toMatchObject({ computerId: id, step: "cancel" });
      } finally {
        stripe.cancel.mockReset().mockImplementation(async (subscription) => {
          subscriptions.set(subscription, {
            ...subscriptions.get(subscription)!,
            status: "canceled",
          });
        });
      }
      // Cancelled at last; then the customer step blocks.
      stripe.deleteIdleCustomer.mockRejectedValueOnce(new Error("Stripe unavailable"));
      const later = await billingPass();
      expect(later.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "CloudComputerDeletionUnsettled", step: "customer" }),
        ]),
      );
      expect(await settled(id)).toBe(false);
    });

    it("never touches a computer deleted before this release", async () => {
      const { id, account } = await buy();
      await bootable((await getDesired(id))!);
      expect(
        (
          await requestAs(account, "DELETE", accountCloudComputerPath(id), {
            confirmation: `DELETE:${id}`,
          })
        ).statusCode,
      ).toBe(200);
      const live = await buy();
      // As the previous release left them: no settlement columns yet.
      await sql`alter table public.cloud_computers drop column billing_settled_at, drop column cancel_failed_at`.execute(
        database,
      );
      await cloudComputerBillingSettledMigration.up(database);
      expect(await settled(id)).toBe(true);
      expect(await settled(live.id)).toBe(false);
      stripe.deleteIdleCustomer.mockClear();
      stripe.subscription.mockClear();
      await billingPass();
      expect(stripe.deleteIdleCustomer).not.toHaveBeenCalled();
      expect(stripe.subscription).not.toHaveBeenCalledWith(
        (
          await database
            .selectFrom("cloudComputers")
            .select("stripeSubscriptionId")
            .where("id", "=", id)
            .executeTakeFirstOrThrow()
        ).stripeSubscriptionId,
      );
    });

    it("deletes an Account with no Cloud Computer at once, as before", async () => {
      const account = await createAccount();
      stripe.cancel.mockClear();
      const deleted = await deleteAccount(account);
      expect(deleted.statusCode, deleted.body).toBe(200);
      expect(deleted.json()).toEqual({ deleted: true });
      expect(await exists(account.id)).toBe(false);
      expect(stripe.cancel).not.toHaveBeenCalled();
    });
  });

  it("rate limits boot attempts and admits only signed Stripe webhooks", async () => {
    const id = CloudComputerIdSchema.parse(`cc_${randomUUID()}`);
    const path = cloudComputerBootPath(id);
    // The limit counts by the minute, and this server's minute began in an earlier test: stand still.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      for (let attempt = 0; attempt < 20; attempt++) {
        const response = await http({
          method: "POST",
          url: path,
          payload: { hostname: "unknown.example.test", bootstrapToken: "guessed" },
        });
        expect(response.statusCode).toBe(401);
        expect(response.body).not.toContain("guessed");
      }
      const limited = await http({
        method: "POST",
        url: path,
        payload: { hostname: "unknown.example.test", bootstrapToken: "guessed" },
      });
      expect(limited.statusCode).toBe(429);
      expect(limited.headers["retry-after"]).toBe("60");
    } finally {
      vi.useRealTimers();
    }
    expect(logs.join("")).not.toContain("guessed");
    const forged = await http({
      method: "POST",
      url: cloudComputerStripeWebhookPath,
      payload: { id: "evt_forged", type: "invoice.paid", data: { object: {} } },
    });
    expect(forged.statusCode).toBe(401);
    expect(await database.selectFrom("cloudComputerStripeEvents").select("id").execute()).toEqual(
      [],
    );
  });

  it("lets a waiting Cloud Computer reconcile replaced or cancelled claims and report not-holding", async () => {
    const setupWaitingComputer = async () => {
      const account = await createAccount();
      const { host: macHost, credential: macCredential } = await insertMacDeployment(
        database,
        account.id,
      );
      const order = purchase(account.id);
      expect(
        (
          await requestAs(account, "POST", accountCloudComputerCheckoutPath, {
            requestId: order.requestId,
          })
        ).statusCode,
      ).toBe(200);
      expect((await webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
      const bought = await database
        .selectFrom("cloudComputers")
        .select(["id", "hostname"])
        .where("accountId", "=", account.id)
        .executeTakeFirstOrThrow();
      expect(
        (
          await http({
            method: "POST",
            url: cloudComputerLeasePath,
            headers: leaseHeaders(),
            payload: { holder: lease },
          })
        ).statusCode,
      ).toBe(200);
      const beforeBoot = (await getDesired(bought.id, "google"))!;
      const booted = await bootable(beforeBoot);
      const oidcAuth = `Basic ${Buffer.from(
        `${booted.managedHome!.oidc.clientId}:${booted.managedHome!.oidc.clientSecret}`,
      ).toString("base64")}`;

      // The Mac moves Opensteer onto it: it seals, writes its archive and says so.
      await publishConnectRoute(database, macHost.deploymentId);
      const begun = await http({
        method: "POST",
        url: hostTransfersPath,
        headers: { authorization: bearer(macCredential) },
        payload: {
          deploymentId: macHost.deploymentId,
          hostInstanceId: macHost.hostInstanceId,
          epoch: 1,
          target: { kind: "cloud-computer", computerId: bought.id },
          archive: "source",
        },
      });
      expect(begun.statusCode).toBe(200);
      const { transferId } = begun.json() as { transferId: string };
      expect(
        (
          await http({
            method: "POST",
            url: hostTransferArchivePath(transferId),
            headers: { authorization: bearer(macCredential) },
            payload: sourceArchive(),
          })
        ).statusCode,
      ).toBe(200);
      const claimedResp = await http({
        method: "POST",
        url: cloudComputerTransferClaimPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { archive: "source" },
      });
      expect(claimedResp.statusCode).toBe(200);
      const { claim } = claimedResp.json() as {
        claim: Parameters<typeof completionRequest>[0];
      };
      return { account, macHost, bought, oidcAuth, transferId, claim };
    };

    // 1. Claim replaced, and the move completed under the other claim -> status reports
    //    completed-elsewhere -> not-holding moves Cloud Computer to needs_attention with actionable
    //    wording.
    {
      const { account, macHost, bought, oidcAuth, transferId, claim } =
        await setupWaitingComputer();
      const tokenSha256 = createHash("sha256").update(claim.completionToken).digest("base64url");
      const activeResp = await http({
        method: "POST",
        url: cloudComputerTransferStatusPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, completionTokenSha256: tokenSha256 },
      });
      expect(activeResp.statusCode).toBe(200);
      expect(activeResp.json()).toEqual({ status: "active" });

      // A report while this computer still holds the claim of the open move (it kept an
      // out-of-date token, or reported too soon) ends nothing: it is told to wait and claim again.
      const premature = await http({
        method: "POST",
        url: cloudComputerTransferNotHoldingPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, reason: "claim-replaced" },
      });
      expect(premature.statusCode).toBe(200);
      expect(premature.json()).toEqual({ recorded: true, waiting: true });
      expect((await cloud.show(bought.id, account.id)).adoptsDeploymentId).toBe(
        macHost.deploymentId,
      );

      // Another claimer (this computer's next generation, with its own credentials) replaces the
      // claim, and later completes the move.
      await database
        .updateTable("deploymentTransfers")
        .set({
          claimantHash: createHash("sha256").update("another claimer").digest("base64url"),
          completionTokenHash: createHash("sha256").update("another token").digest("base64url"),
          replacedCompletionTokenHashes: [tokenSha256],
        })
        .where("id", "=", transferId)
        .execute();
      const replacedResp = await http({
        method: "POST",
        url: cloudComputerTransferStatusPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, completionTokenSha256: tokenSha256 },
      });
      expect(replacedResp.statusCode).toBe(200);
      expect(replacedResp.json()).toEqual({ status: "claim-replaced" });
      await database
        .updateTable("deploymentTransfers")
        .set({
          state: "completed",
          completedAt: fixture.now,
          completedHostInstanceId: testHost(macHost.deploymentId).hostInstanceId,
          sealedArchive: null,
        })
        .where("id", "=", transferId)
        .execute();

      const elsewhereResp = await http({
        method: "POST",
        url: cloudComputerTransferStatusPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, completionTokenSha256: tokenSha256 },
      });
      expect(elsewhereResp.statusCode).toBe(200);
      expect(elsewhereResp.json()).toEqual({ status: "completed-elsewhere" });

      const notHoldingResp = await http({
        method: "POST",
        url: cloudComputerTransferNotHoldingPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, reason: "completed-elsewhere" },
      });
      expect(notHoldingResp.statusCode).toBe(200);
      expect(notHoldingResp.json()).toEqual({ recorded: true });

      const view = await cloud.show(bought.id, account.id);
      expect(view).toMatchObject({
        status: "needs_attention",
        reasonCode: "cloud-computer-claim-failed",
        reason:
          "Another computer took over Opensteer, so this Cloud Computer isn’t holding it. Don’t delete this Cloud Computer if you want to keep its cloud browser and files. Contact support.",
      });
      expect(view.adoptsDeploymentId).toBeUndefined();
    }

    // 2. Move cancelled while the account still owns Opensteer -> status reports cancelled ->
    //    not-holding tells the Cloud Computer to keep waiting for the next switch.
    {
      const { account, macHost, bought, oidcAuth, transferId, claim } =
        await setupWaitingComputer();
      const tokenSha256 = createHash("sha256").update(claim.completionToken).digest("base64url");
      const cancelResp = await requestAs(account, "DELETE", `/v1/account/transfers/${transferId}`);
      expect(cancelResp.statusCode).toBe(200);

      const statusResp = await http({
        method: "POST",
        url: cloudComputerTransferStatusPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, completionTokenSha256: tokenSha256 },
      });
      expect(statusResp.statusCode).toBe(200);
      expect(statusResp.json()).toEqual({ status: "cancelled" });

      const notHoldingResp = await http({
        method: "POST",
        url: cloudComputerTransferNotHoldingPath(bought.id),
        headers: { authorization: oidcAuth },
        payload: { transferId, reason: "cancelled" },
      });
      expect(notHoldingResp.statusCode).toBe(200);
      expect(notHoldingResp.json()).toEqual({ recorded: true, waiting: true });

      const view = await cloud.show(bought.id, account.id);
      expect(view).toMatchObject({
        status: "waiting-for-opensteer",
        adoptsDeploymentId: macHost.deploymentId,
      });
    }
  });
});

/**
 * Holds a transaction right after the first statement that counts `deployments` returns, so a
 * test can commit another transaction between that count and whatever the holder reads next.
 */
class PauseAfterFirstDeploymentCount implements KyselyPlugin {
  readonly reached: Promise<void>;
  #arrive!: () => void;
  #resume!: () => void;
  readonly #released = new Promise<void>((resolve) => (this.#resume = resolve));
  #target: PluginTransformQueryArgs["queryId"] | undefined;
  #done = false;

  constructor() {
    this.reached = new Promise<void>((resolve) => (this.#arrive = resolve));
  }

  release() {
    this.#resume();
  }

  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    // A statement's subqueries are transformed before it, so the last match is the statement run.
    const shape = JSON.stringify(args.node);
    if (!this.#done && shape.includes('"deployments"') && shape.includes('"count"'))
      this.#target = args.queryId;
    return args.node;
  }

  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    if (!this.#done && args.queryId === this.#target) {
      this.#done = true;
      this.#arrive();
      await this.#released;
    }
    return args.result;
  }
}
