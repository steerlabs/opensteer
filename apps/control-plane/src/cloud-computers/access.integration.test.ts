import { randomUUID } from "node:crypto";
import {
  CloudComputerIdSchema,
  CloudComputerSnapshotBootSchema,
  ConnectOperationIdSchema,
  ControlPlaneAccountIdSchema,
  GoogleComputeServerRefSchema,
} from "@opensteer/control-plane-protocol";
import { DeploymentIdSchema } from "@opensteer/core";
import { sql } from "kysely";
import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { ConnectLifecycleService } from "../account/connect-lifecycle.js";
import { MemoryConnectProvider } from "../account/memory-connect-provider.test-support.js";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneTo, migrateControlPlaneToLatest } from "../database/migrations.js";
import { bearer } from "../main-computer/main-computer.test-support.js";
import { lockCurrentMainComputer } from "../main-computer/authority.js";
import { sweepComputerAccess } from "./access.js";
import { testBackupVault } from "./backup-erasure.test-support.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { loadCloudComputerConfig } from "./config.js";
import { runCloudComputerOperator } from "./operator.js";
import { CloudComputerSecretCipher } from "./secret-cipher.js";
import { CloudComputerStore } from "./store.js";
import type { StripeBilling } from "./stripe.js";
import type { WorkspaceProvider } from "./workspace-provider.js";

integration("stopping and releasing a Cloud Computer", () => {
  const request = vi.fn<NonNullable<WorkspaceProvider["setAccountStopped"]>>(async () => {});
  const f = cloudComputerFixture({
    snapshotCapacity: 4,
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      setAccountStopped: request,
    },
  });
  const { database, cloud, directory, connectLifecycle } = f;

  async function linked(purchase?: Awaited<ReturnType<typeof f.buy>>) {
    const account = purchase?.account ?? (await f.createAccount());
    const { id } = purchase ?? (await cloud.give(account.id));
    const desired = (await f.getDesired(id, "google"))!;
    const ref = GoogleComputeServerRefSchema.parse(
      `os-${id.replace("_", "-")}-${desired.generation}/14`,
    );
    const started = await f.report(desired, {
      phase: "provisioning",
      observedIdentity: null,
      providerServerId: null,
      providerServerRef: ref,
    });
    expect(started.json()).toEqual({ recorded: true });
    const boot = CloudComputerSnapshotBootSchema.parse((await f.boot(desired)).json());
    expect((await f.complete(desired)).statusCode).toBe(200);
    const home = f.fakeHome({ hostname: desired.hostname, boot });
    expect(await home.claim()).toBe(true);
    const authenticate = () =>
      directory.authenticateHostCredential(bearer(home.state.hostCredential!));
    const authority = await authenticate();
    const provision = () =>
      connectLifecycle.provision(authority, authority.deploymentId, {
        hostInstanceId: authority.hostInstanceId,
        operationId: ConnectOperationIdSchema.parse(`cop_${randomUUID()}`),
        localOrigin: "http://127.0.0.1:4310",
      });
    const token = (await provision()).tunnelToken;
    const disabled = async () =>
      (
        await database
          .selectFrom("oauthClients")
          .select("disabled")
          .where("clientId", "=", boot.managedHome!.oidc.clientId)
          .executeTakeFirstOrThrow()
      ).disabled;
    return { account, id, authenticate, authority, provision, token, disabled, home };
  }

  for (const action of ["suspend", "take-back", "delete"] as const) {
    it(`ends Home access on ${action} and leaves the tunnel change durable`, async () => {
      const h = await linked();
      if (action === "take-back") await cloud.takeBack(h.id);
      else await cloud.mutate(h.id, action, h.account.id);
      await expect(h.authenticate()).rejects.toMatchObject({ code: "unauthorized" });
      await expect(
        database
          .transaction()
          .execute((tx) => lockCurrentMainComputer(tx, h.authority.credentialHash)),
      ).rejects.toMatchObject({ code: "unauthorized" });
      expect(await h.disabled()).toBe(true);
      expect((await h.home.ask()).statusCode).toBe(401);
      const failed = vi.fn();
      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).not.toHaveBeenCalled();
      expect(f.connectProvider.calls.at(-1)).toMatchObject({ call: "rotateConnectorToken" });
      await expect(h.provision()).rejects.toMatchObject({ code: "forbidden" });
      if (action === "delete") return;
      if (action === "take-back") await cloud.give(h.account.id, { forTheirOpensteer: true });
      else await cloud.mutate(h.id, "resume", h.account.id);
      expect(await h.disabled()).toBe(false);
      expect(await h.authenticate()).toMatchObject({ deploymentId: h.authority.deploymentId });
      expect((await h.provision()).tunnelToken).not.toEqual(h.token);
    });
  }

  it("restores the same Home after payment without an operator or another claim", async () => {
    const purchase = await f.buy();
    const h = await linked(purchase);
    const before = await cloud.operatorShow(h.id);
    const { subscription, details } = purchase.order;
    const pass = async () => {
      const failed = vi.fn();
      await sweepComputerAccess(database, failed);
      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).not.toHaveBeenCalled();
    };
    f.subscriptions.set(subscription, { ...details, status: "past_due" });
    expect((await f.webhook("invoice.payment_failed", { subscription })).statusCode).toBe(200);
    await pass();
    expect(await h.disabled()).toBe(false);
    expect(await h.authenticate()).toMatchObject({ deploymentId: h.authority.deploymentId });
    f.now = new Date(+f.now + 7 * 86_400_000);
    await cloud.reconcileBilling((error) => {
      throw error;
    });
    await pass();
    expect(await cloud.operatorShow(h.id)).toMatchObject({ state: "suspended" });
    await expect(h.authenticate()).rejects.toMatchObject({ code: "unauthorized" });
    expect(await h.disabled()).toBe(true);
    expect((await h.home.ask()).statusCode).toBe(401);
    f.subscriptions.set(subscription, details);
    expect((await f.webhook("invoice.paid", { subscription })).statusCode).toBe(200);
    await pass();
    expect(await cloud.operatorShow(h.id)).toMatchObject({
      state: "active",
      generation: before.generation,
      deploymentId: h.authority.deploymentId,
      hostKeyFingerprint: before.hostKeyFingerprint,
      claim: before.claim,
    });
    expect(await h.authenticate()).toMatchObject({ deploymentId: h.authority.deploymentId });
    expect(await h.disabled()).toBe(false);
    expect((await h.provision()).tunnelToken).not.toEqual(h.token);
  });

  it("retains a cut across quick state changes before the next pass", async () => {
    const h = await linked();
    for (const state of ["suspended", "active"] as const)
      await database.updateTable("cloudComputers").set({ state }).where("id", "=", h.id).execute();
    await expect(h.authenticate()).rejects.toMatchObject({ code: "unauthorized" });
    const failed = vi.fn();
    await sweepComputerAccess(database, failed);
    expect(failed).not.toHaveBeenCalled();
    expect((await h.provision()).tunnelToken).not.toEqual(h.token);
  });

  it("honors the lasting stop before a gift or checkout, even on a new Account", async () => {
    const { id } = await f.createAccount();
    await cloud.browserOnly.stop(id, true);
    await expect(cloud.give(id)).rejects.toMatchObject({ code: "forbidden" });
    await expect(cloud.checkout(id, randomUUID())).rejects.toMatchObject({ code: "forbidden" });
    await database.deleteFrom("users").where("id", "=", id).execute();
    const email = `${id}@example.test`;
    await expect(cloud.give(email, { again: email })).rejects.toMatchObject({ code: "forbidden" });
    await cloud.browserOnly.stop(email, false);
    await expect(cloud.give(email, { again: email })).resolves.toMatchObject({ given: true });
  });

  it("lists the gift when its advisory end is within fourteen days", async () => {
    const { id } = await f.createAccount();
    await cloud.browserOnly.line(id, "computer", true);
    const { id: computer } = await cloud.give(id);
    expect(await cloud.browserOnly.place(id, "computer")).toBeNull();
    const gift = await database
      .selectFrom("admissions")
      .select(["invitedAt", "endsAt"])
      .where("what", "=", "computer")
      .where("accountId", "=", id)
      .executeTakeFirstOrThrow();
    expect(gift.invitedAt).toEqual(f.now);
    expect(+gift.endsAt! - +gift.invitedAt!).toBe(56 * 86_400_000);
    // A gift has a stay even before an agreement is on file. It is no unused invitation.
    f.now = new Date(+f.now + 31 * 86_400_000);
    await cloud.browserOnly.sweep();
    const endsAt = new Date(+f.now + 14 * 86_400_000);
    await database
      .updateTable("admissions")
      .set({ endsAt })
      .where("accountId", "=", id)
      .where("what", "=", "computer")
      .execute();
    expect((await cloud.browserOnly.list()).endingSoon).toContainEqual({
      what: "computer",
      address: `${id}@example.test`,
      endsAt,
    });
    expect(await cloud.operatorShow(computer)).toMatchObject({ state: "active" });
  });

  it("reports an incomplete Linux stop after ending public access and can retry", async () => {
    const h = await linked();
    request.mockRejectedValueOnce(new Error("provider unavailable"));
    await expect(runCloudComputerOperator(cloud, ["stop", h.account.id])).rejects.toThrow(
      /incomplete/,
    );
    await expect(h.authenticate()).rejects.toMatchObject({ code: "unauthorized" });
    expect(await cloud.browserOnly.isStopped(h.account.id)).toBe(true);
    await runCloudComputerOperator(cloud, ["stop", h.account.id]);
    await runCloudComputerOperator(cloud, ["unstop", h.account.id]);
    expect(await h.disabled()).toBe(false);
  });

  it("leaves a computer being deleted alone on unstop", async () => {
    const h = await linked();
    await cloud.setAccountStopped(h.account.id, true);
    await cloud.mutate(h.id, "delete", h.account.id);
    const before = await cloud.operatorShow(h.id);
    await cloud.setAccountStopped(h.account.id, false);
    expect((await cloud.operatorShow(h.id)).state).toBe(before.state);
    expect(await h.disabled()).toBe(true);
    await expect(h.authenticate()).rejects.toMatchObject({ code: "unauthorized" });
  });

  it("stops the running computer and releases it with the lasting stop", async () => {
    const h = await linked();
    await runCloudComputerOperator(cloud, ["stop", h.account.id]);
    expect(await cloud.operatorShow(h.id)).toMatchObject({ state: "suspended" });
    expect(await cloud.browserOnly.isStopped(h.account.id)).toBe(true);
    await expect(h.authenticate()).rejects.toMatchObject({ code: "unauthorized" });
    await expect(cloud.browserOnly.stop(h.account.id, false)).rejects.toMatchObject({
      code: "conflict",
    });
    await runCloudComputerOperator(cloud, ["unstop", h.account.id]);
    expect(await cloud.operatorShow(h.id)).toMatchObject({ state: "active" });
    expect(await h.disabled()).toBe(false);
  });

  it("ends only this Account's sessions, requests Linux stop and preserves an owner's pause", async () => {
    const h = await linked();
    const other = await f.createAccount();
    const sessions = (id: typeof other.id) =>
      database.selectFrom("authSessions").select("id").where("userId", "=", id).execute();
    await cloud.mutate(h.id, "suspend", h.account.id);
    await runCloudComputerOperator(cloud, ["stop", h.account.id]);
    expect(await sessions(h.account.id)).toEqual([]);
    expect(await sessions(other.id)).toHaveLength(1);
    expect(await cloud.browserOnly.isStopped(h.account.id, database)).toBe(true);
    expect(request).toHaveBeenLastCalledWith(expect.anything(), h.id, true);
    await runCloudComputerOperator(cloud, ["unstop", h.account.id]);
    expect(request).toHaveBeenLastCalledWith(expect.anything(), h.id, false);
    expect(await cloud.browserOnly.isStopped(h.account.id, database)).toBe(false);
    expect(await h.disabled()).toBe(true);
    await cloud.mutate(h.id, "resume", h.account.id);
    expect(await h.disabled()).toBe(false);
  });
});

integration("keeping access in step with a computer across database steps", () => {
  const baseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL!;
  const digest = "a".repeat(64);
  const services = [
    "host",
    "runner",
    "browser-runtime",
    "browser-egress",
    "channel-runtime",
    "gateway",
  ];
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
        services.map((service) => [service, `example.test/${service}@sha256:${digest}`]),
      ),
    }),
    OPENSTEER_CLOUD_COMPUTER_STRIPE_SECRET_KEY: "sk_test_abcdefghijklmno",
    OPENSTEER_CLOUD_COMPUTER_STRIPE_WEBHOOK_SECRET: "whsec_abcdefghijklmno",
    OPENSTEER_CLOUD_COMPUTER_STRIPE_PRICE_ID: "price_1",
    OPENSTEER_CLOUD_COMPUTER_STRIPE_PORTAL_CONFIGURATION_ID: "bpc_cloud",
    OPENSTEER_CLOUD_COMPUTER_SALES: "open",
    OPENSTEER_CLOUD_COMPUTER_PLAN_NAME: "Cloud Computer",
    OPENSTEER_CLOUD_COMPUTER_CURRENCY: "usd",
    OPENSTEER_CLOUD_COMPUTER_PRICE_MINOR: "2900",
  })!;

  async function withEarlierDb(
    run: (ctx: {
      db: ReturnType<typeof createControlPlaneDatabase>;
      connectProvider: MemoryConnectProvider;
      connectLifecycle: ConnectLifecycleService;
      cloud: CloudComputerStore;
      seedComputer: (input: {
        n: number;
        state: "active" | "suspended";
        ownerSuspended?: boolean;
        deletionRequested?: boolean;
      }) => Promise<{
        accountId: ReturnType<typeof ControlPlaneAccountIdSchema.parse>;
        computerId: ReturnType<typeof CloudComputerIdSchema.parse>;
        deploymentId: ReturnType<typeof DeploymentIdSchema.parse>;
        clientId: string;
        hostname: string;
      }>;
    }) => Promise<void>,
  ) {
    const dbName = `opensteer_acc0089_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const adminUrl = new URL(baseUrl);
    adminUrl.pathname = "/postgres";
    const maintenance = new Pool({ connectionString: adminUrl.toString() });
    const testUrl = new URL(baseUrl);
    testUrl.pathname = `/${dbName}`;
    await maintenance.query(`create database ${dbName}`);
    const db = createControlPlaneDatabase({ connectionString: testUrl.toString() });
    const connectProvider = new MemoryConnectProvider();
    const connectLifecycle = new ConnectLifecycleService(db, connectProvider, {
      managedConnectDomain: "connect.test.invalid",
    });
    const stripe = {
      checkout: vi.fn(),
      portal: vi.fn(),
      subscription: vi.fn(),
      validateOffer: vi.fn(async () => {}),
      validatePortal: vi.fn(async () => {}),
      expireCheckout: vi.fn(),
      refundCheckout: vi.fn(async () => true),
      deleteIdleCustomer: vi.fn(async () => true),
      createCustomer: vi.fn(async () => "cus_made"),
      keepCustomer: vi.fn(async () => true),
      findCustomers: vi.fn(async () => []),
      findCheckout: vi.fn(async () => undefined),
      cancel: vi.fn(async () => {}),
    } as unknown as StripeBilling;
    const cloud = new CloudComputerStore(db, {
      backupKeyVault: testBackupVault(),
      purgeBackupStep: vi.fn(async () => true),
      onBillingAttention: vi.fn(),
      config,
      accountOrigin: new URL("https://account.cloud-computers.example.test"),
      portalOrigin: new URL("https://portal.cloud-computers.example.test"),
      cipher: new CloudComputerSecretCipher(Buffer.alloc(32, 5).toString("base64url")),
      stripe,
      workspaces: {
        views: async () => new Map(),
        change: async () => {},
        setAccountStopped: vi.fn(async () => {}),
      },
      now: () => new Date(),
      deletesLapsed: true,
    });
    try {
      await migrateControlPlaneTo(db, "0089_second_browser_fleet");
      const seedComputer = async ({
        n,
        state,
        ownerSuspended = false,
        deletionRequested = false,
      }: {
        n: number;
        state: "active" | "suspended";
        ownerSuspended?: boolean;
        deletionRequested?: boolean;
      }) => {
        const suffix = String(n).padStart(12, "0");
        const accountId = ControlPlaneAccountIdSchema.parse(
          `acct_00000000-0000-4000-8000-${suffix}`,
        );
        const computerId = CloudComputerIdSchema.parse(`cc_00000000-0000-4000-8000-${suffix}`);
        const deploymentId = DeploymentIdSchema.parse(`dep_00000000-0000-4000-8000-${suffix}`);
        const hostInstanceId = `hst_00000000-0000-4000-8000-${suffix}`;
        const clientId = `occ_${computerId.slice(3)}`;
        const hostname = `d-${deploymentId.slice(4)}.connect.test.invalid`;
        const origin = `https://${hostname}`;
        await sql`
          insert into public.users (id, display_name, email, email_verified)
          values (${accountId}, 'Ada', ${`ada-${n}@example.test`}, true)
        `.execute(db);
        await sql`
          insert into public.oauth_clients (
            id, client_id, client_secret, disabled, skip_consent, enable_end_session,
            subject_type, scopes, user_id, created_at, updated_at, name, uri,
            software_id, redirect_uris, token_endpoint_auth_method, grant_types,
            response_types, application_type, require_pkce, reference_id
          ) values (
            ${`oac_${randomUUID()}`}, ${clientId}, 'secret-hash', false, true, false,
            'public', '["openid","profile","email"]'::jsonb, ${accountId}, now(), now(),
            'Opensteer Cloud Computer', ${origin}, 'opensteer-host',
            ${JSON.stringify([`${origin}/v1/auth/oidc/callback`])}::jsonb,
            'client_secret_basic', '["authorization_code"]'::jsonb, '["code"]'::jsonb,
            'web', true, ${`cloud-computer:${computerId}`}
          )
        `.execute(db);
        await sql`
          insert into public.deployments (
            id, owner_account_id, name, reachability, active_host_instance_id,
            canonical_origin, host_key_fingerprint, oidc_client_id
          ) values (
            ${deploymentId}, ${accountId}, 'Home', 'canonical', ${hostInstanceId},
            ${origin}, ${`sha256:${String(n).repeat(43).slice(0, 43)}`}, ${clientId}
          )
        `.execute(db);
        const tunnel = await connectProvider.ensure({
          deploymentId,
          hostname,
          localOrigin: "http://127.0.0.1:4310",
        });
        await sql`
          insert into public.deployment_connect_resources (
            deployment_id, provider, state, hostname, tunnel_name, tunnel_id, dns_record_id,
            local_origin, credential_generation, created_at, updated_at
          ) values (
            ${deploymentId}, 'cloudflare', 'ready', ${tunnel.hostname}, ${tunnel.tunnelName},
            ${tunnel.tunnelId}, ${tunnel.dnsRecordId}, 'http://127.0.0.1:4310', 1, now(), now()
          )
        `.execute(db);
        await sql`
          insert into public.cloud_computers (
            id, account_id, generation, state, hostname, region, server_type, release,
            readiness_started_at, phase, stripe_checkout_id, stripe_customer_id,
            stripe_subscription_id, stripe_price_id, billing_currency, billing_status,
            owner_suspended, deployment_id, bootstrap_receipt_at, oidc_client_id,
            deletion_requested_at, created_at, updated_at
          ) values (
            ${computerId}, ${accountId}, 1, ${state}, ${hostname}, 'us-central1-a',
            'e2-standard-4', '{}'::jsonb, now(), ${state === "active" ? "ready" : "suspended"},
            ${`cs_${n}`}, ${`cus_${n}`}, ${`sub_${n}`}, 'price_1', 'usd', 'active',
            ${ownerSuspended}, ${deploymentId}, now(), ${clientId},
            ${deletionRequested ? sql`now()` : null}, now(), now()
          )
        `.execute(db);
        return { accountId, computerId, deploymentId, clientId, hostname };
      };
      await run({ db, connectProvider, connectLifecycle, cloud, seedComputer });
    } finally {
      await db.destroy();
      await maintenance.query(`drop database if exists ${dbName}`);
      await maintenance.end();
    }
  }

  it("applies the access change once to a suspended and a deleting computer, leaves an active one alone, and stays the same through an emergency stop", async () => {
    await withEarlierDb(async ({ db, connectProvider, connectLifecycle, cloud, seedComputer }) => {
      const suspended = await seedComputer({ n: 1, state: "suspended", ownerSuspended: true });
      const deleting = await seedComputer({ n: 2, state: "active", deletionRequested: true });
      const active = await seedComputer({ n: 3, state: "active" });

      await migrateControlPlaneToLatest(db);

      const readState = async (c: typeof suspended) => {
        const [computer, client, resource] = await Promise.all([
          db
            .selectFrom("cloudComputers")
            .select(["state", "accessChange", "accountStopped"])
            .where("id", "=", c.computerId)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom("oauthClients")
            .select("disabled")
            .where("clientId", "=", c.clientId)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom("deploymentConnectResources")
            .select(["credentialGeneration", "handoffOperationId"])
            .where("deploymentId", "=", c.deploymentId)
            .executeTakeFirstOrThrow(),
        ]);
        return { computer, client, resource };
      };

      expect((await readState(active)).computer.accessChange).toBeNull();
      expect((await readState(suspended)).computer.accessChange).toBe("cut");
      expect((await readState(deleting)).computer.accessChange).toBe("cut");

      const failed = vi.fn();
      await sweepComputerAccess(db, failed);
      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).not.toHaveBeenCalled();

      expect(await readState(suspended)).toMatchObject({
        computer: { state: "suspended", accessChange: null },
        client: { disabled: true },
        resource: { credentialGeneration: "2", handoffOperationId: null },
      });
      expect(await readState(deleting)).toMatchObject({
        computer: { accessChange: null },
        client: { disabled: true },
        resource: { credentialGeneration: "2", handoffOperationId: null },
      });
      expect(await readState(active)).toMatchObject({
        computer: { state: "active", accessChange: null },
        client: { disabled: false },
        resource: { credentialGeneration: "1", handoffOperationId: null },
      });
      expect(connectProvider.calls.filter((c) => c.call === "rotateConnectorToken")).toHaveLength(
        2,
      );

      // An emergency stop afterwards must not rotate the tunnel a second time.
      await runCloudComputerOperator(cloud, ["stop", suspended.accountId]);
      await sweepComputerAccess(db, failed);
      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).not.toHaveBeenCalled();
      expect(await readState(suspended)).toMatchObject({
        computer: { state: "suspended", accountStopped: true, accessChange: null },
        client: { disabled: true },
        resource: { credentialGeneration: "2", handoffOperationId: null },
      });
      expect(await readState(active)).toMatchObject({
        computer: { state: "active", accessChange: null },
        client: { disabled: false },
        resource: { credentialGeneration: "1", handoffOperationId: null },
      });
      expect(connectProvider.calls.filter((c) => c.call === "rotateConnectorToken")).toHaveLength(
        2,
      );
    });
  });

  it("applies the access change when the Account stops and the computer is already suspended", async () => {
    await withEarlierDb(async ({ db, connectProvider, connectLifecycle, cloud, seedComputer }) => {
      const suspended = await seedComputer({ n: 4, state: "suspended", ownerSuspended: true });
      await migrateControlPlaneToLatest(db);
      // Start with no access change queued.
      await db
        .updateTable("cloudComputers")
        .set({ accessChange: null })
        .where("id", "=", suspended.computerId)
        .execute();

      await runCloudComputerOperator(cloud, ["stop", suspended.accountId]);
      const failed = vi.fn();
      await sweepComputerAccess(db, failed);
      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).not.toHaveBeenCalled();

      const client = await db
        .selectFrom("oauthClients")
        .select("disabled")
        .where("clientId", "=", suspended.clientId)
        .executeTakeFirstOrThrow();
      const resource = await db
        .selectFrom("deploymentConnectResources")
        .select(["credentialGeneration", "handoffOperationId"])
        .where("deploymentId", "=", suspended.deploymentId)
        .executeTakeFirstOrThrow();
      expect(client.disabled).toBe(true);
      expect(resource).toEqual({ credentialGeneration: "2", handoffOperationId: null });
      expect(connectProvider.calls.filter((c) => c.call === "rotateConnectorToken")).toHaveLength(
        1,
      );
    });
  });

  it("resumes cleanly when a sweep or Connect handoff is interrupted in the middle", async () => {
    await withEarlierDb(async ({ db, connectProvider, connectLifecycle, seedComputer }) => {
      const first = await seedComputer({ n: 5, state: "suspended", ownerSuspended: true });
      const second = await seedComputer({ n: 6, state: "suspended", ownerSuspended: true });
      await migrateControlPlaneToLatest(db);

      // Fail the first computer during sweepComputerAccess; the second must still finish.
      await sql`
        create or replace function public.fail_first_oauth_client() returns trigger
        language plpgsql as $$
        begin
          if new.client_id = ${sql.lit(first.clientId)} then
            raise exception 'simulated interruption';
          end if;
          return new;
        end $$
      `.execute(db);
      await sql`
        create trigger fail_first_oauth_client before update of disabled on public.oauth_clients
        for each row execute function public.fail_first_oauth_client()
      `.execute(db);

      const failed = vi.fn();
      await sweepComputerAccess(db, failed);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(
        await db
          .selectFrom("cloudComputers")
          .select("accessChange")
          .where("id", "=", first.computerId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ accessChange: "cut" });
      expect(
        await db
          .selectFrom("oauthClients")
          .select("disabled")
          .where("clientId", "=", second.clientId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ disabled: true });

      await sql`drop function public.fail_first_oauth_client cascade`.execute(db);
      failed.mockClear();
      await sweepComputerAccess(db, failed);
      expect(failed).not.toHaveBeenCalled();

      // Interrupt the Connect handoff for the first computer (both rotate and fallback revoke fail).
      const realRotate = connectProvider.rotateConnectorToken.bind(connectProvider);
      const realDelete = connectProvider.delete.bind(connectProvider);
      let interrupted = false;
      vi.spyOn(connectProvider, "rotateConnectorToken").mockImplementation(async (res, opId) => {
        if (!interrupted && res.hostname === first.hostname) {
          interrupted = true;
          throw new Error("provider down");
        }
        return realRotate(res, opId);
      });
      vi.spyOn(connectProvider, "delete").mockImplementation(async (input) => {
        if (input.deploymentId === first.deploymentId) throw new Error("provider down");
        return realDelete(input);
      });

      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(
        await db
          .selectFrom("deploymentConnectResources")
          .select(["credentialGeneration", "handoffOperationId"])
          .where("deploymentId", "=", second.deploymentId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ credentialGeneration: "2", handoffOperationId: null });
      expect(
        (
          await db
            .selectFrom("deploymentConnectResources")
            .select("handoffOperationId")
            .where("deploymentId", "=", first.deploymentId)
            .executeTakeFirstOrThrow()
        ).handoffOperationId,
      ).not.toBeNull();

      // Next sweep finishes the first computer (via fallback revoke) without touching the second.
      vi.restoreAllMocks();
      failed.mockClear();
      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).not.toHaveBeenCalled();
      for (const one of [first, second]) {
        expect(
          await db
            .selectFrom("oauthClients")
            .select("disabled")
            .where("clientId", "=", one.clientId)
            .executeTakeFirstOrThrow(),
        ).toEqual({ disabled: true });
      }
      expect(
        await db
          .selectFrom("deploymentConnectResources")
          .select(["state", "credentialGeneration", "handoffOperationId"])
          .where("deploymentId", "=", first.deploymentId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "revoked", credentialGeneration: "2", handoffOperationId: null });
      expect(
        await db
          .selectFrom("deploymentConnectResources")
          .select(["state", "credentialGeneration", "handoffOperationId"])
          .where("deploymentId", "=", second.deploymentId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "ready", credentialGeneration: "2", handoffOperationId: null });
      expect(connectProvider.calls.filter((c) => c.call === "rotateConnectorToken")).toHaveLength(
        1,
      );
      expect(
        connectProvider.calls.filter(
          (c) => c.call === "delete" && c.deploymentId === first.deploymentId,
        ),
      ).toHaveLength(1);

      // A further sweep is a no-op.
      const callsBefore = connectProvider.calls.length;
      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).not.toHaveBeenCalled();
      expect(connectProvider.calls).toHaveLength(callsBefore);
    });
  });

  it("leaves a suspended computer as it is across database steps and rotates on a quick resume and stop", async () => {
    await withEarlierDb(async ({ db, connectProvider, connectLifecycle, cloud, seedComputer }) => {
      const computer = await seedComputer({ n: 7, state: "active" });
      await migrateControlPlaneTo(db, "0096_no_hosted_browser");

      // Suspend it and finish its access change before the last step runs.
      const failed = vi.fn();
      await cloud.mutate(computer.computerId, "suspend", computer.accountId);
      await sweepComputerAccess(db, failed);
      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).not.toHaveBeenCalled();
      expect(connectProvider.calls.filter((c) => c.call === "rotateConnectorToken")).toHaveLength(
        1,
      );

      // The last step must neither queue another change nor rotate again.
      await migrateControlPlaneToLatest(db);
      expect(
        await db
          .selectFrom("cloudComputers")
          .select("accessChange")
          .where("id", "=", computer.computerId)
          .executeTakeFirstOrThrow(),
      ).toEqual({ accessChange: null });
      await sweepComputerAccess(db, failed);
      await connectLifecycle.sweepHandoffs(failed);
      expect(connectProvider.calls.filter((c) => c.call === "rotateConnectorToken")).toHaveLength(
        1,
      );

      // A quick resume and stop must still rotate.
      await db
        .updateTable("cloudComputers")
        .set({ state: "active", ownerSuspended: false })
        .where("id", "=", computer.computerId)
        .execute();
      await runCloudComputerOperator(cloud, ["stop", computer.accountId]);
      await sweepComputerAccess(db, failed);
      await connectLifecycle.sweepHandoffs(failed);
      expect(failed).not.toHaveBeenCalled();
      expect(connectProvider.calls.filter((c) => c.call === "rotateConnectorToken")).toHaveLength(
        2,
      );
    });
  });
});
