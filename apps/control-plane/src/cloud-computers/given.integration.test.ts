import { randomUUID } from "node:crypto";
import {
  accountCloudComputerBillingPortalPath,
  accountCloudComputerCheckoutPath,
  accountCloudComputersPath,
  cloudComputerDeleteConfirmation,
  accountCloudComputerPath,
  cloudComputerOfferPath,
} from "@opensteer/control-plane-protocol";
import { sql } from "kysely";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MainComputerLeaseStore } from "../main-computer/lease.js";
import {
  bearer,
  endLease,
  insertMacDeployment,
  type TestHost,
} from "../main-computer/main-computer.test-support.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { operateCloudComputers } from "./operator-entry.js";
import { runCloudComputerOperator } from "./operator.js";
import { CloudComputerStore } from "./store.js";
import type { WorkspaceProvider } from "./workspace-provider.js";

const day = 24 * 60 * 60_000;

integration("a Cloud Computer an operator gives, with nothing for sale", () => {
  const f = cloudComputerFixture({ sales: "closed", snapshotCapacity: 2 });
  const { cloud, database, stripe } = f;
  type Person = Awaited<ReturnType<typeof f.createAccount>>;
  const operator = (...args: string[]) =>
    runCloudComputerOperator(cloud, args) as Promise<{ id: never }>;
  const listed = async (person: Person) =>
    (await f.requestAs(person, "GET", accountCloudComputersPath)).json();
  const pass = async () => {
    const errors = vi.fn();
    const onFinding = vi.fn();
    expect(await cloud.reconcileBilling(errors, { notReadyAfterMs: 30 * day, onFinding })).toBe(
      true,
    );
    expect(errors).not.toHaveBeenCalled();
    // One place left of two would ring for a shop. Here it means nothing.
    const found = onFinding.mock.calls.map(([finding]) => finding.event);
    expect(found).not.toContain("account.pool.low");
  };
  beforeEach(() => {
    for (const call of Object.values(stripe)) call.mockClear();
  });
  afterEach(() => {
    // The whole point: Stripe hears of none of it.
    for (const [name, call] of Object.entries(stripe)) expect(call, name).not.toHaveBeenCalled();
  });

  it("is one person's alone, costs nothing, and no billing pass ends it", async () => {
    const [person, other] = [await f.createAccount(), await f.createAccount()];
    const { id } = await operator("give", `${person.id}@example.test`);
    expect(id).toMatch(/^cc_/u);
    await pass();

    const { computers, offer } = await listed(person);
    expect(computers).toMatchObject([{ id, given: true, status: "preparing" }]);
    expect(computers[0]).not.toHaveProperty("canResubscribe");
    expect(computers[0]).not.toHaveProperty("renewsAt");
    expect(computers[0].steps.map((step: { id: string }) => step.id)).toEqual([
      "machine",
      "opensteer",
      "claim",
    ]);
    expect(offer).toBeNull();
    const billing = await f.requestAs(person, "POST", accountCloudComputerBillingPortalPath);
    expect(billing.statusCode).toBe(409);
    expect(billing.body).toContain("There is nothing to pay.");

    // Nobody else sees or gets anything, invited or not.
    await operator("invite", other.id);
    expect(await listed(other)).toMatchObject({ computers: [], offer: null });
    expect(await cloud.offerFor(other.id)).toBeNull();
    expect(cloud.salesClosed).toBe(true);
    expect((await f.http({ method: "GET", url: cloudComputerOfferPath })).json()).toEqual({
      plan: null,
    });
    const checkout = await f.requestAs(other, "POST", accountCloudComputerCheckoutPath, {
      requestId: randomUUID(),
    });
    expect(checkout.statusCode).toBe(503);

    f.now = new Date(+f.now + 400 * day);
    await pass();
    expect(await cloud.operatorShow(id)).toMatchObject({
      state: "active",
      billingStatus: "active",
    });
  });

  it("goes to nobody twice, to no stranger, and not beyond the room there is", async () => {
    const [person, second, third] = [
      await f.createAccount(),
      await f.createAccount(),
      await f.createAccount(),
    ];
    await operator("give", person.id);
    await expect(operator("give", person.id)).rejects.toMatchObject({
      code: "conflict",
      message: "This person already has a Cloud Computer",
    });
    await expect(operator("give", "nobody@example.test")).rejects.toMatchObject({
      code: "not_found",
    });
    // An Opensteer on the owner's own server never moves, so a computer beside it would be a second.
    const { host } = await insertMacDeployment(database, third.id);
    await database
      .updateTable("deployments")
      .set({ mainComputerKind: null, mainComputerName: null, mainComputerSeenAt: null })
      .where("id", "=", host.deploymentId)
      .execute();
    await expect(operator("give", third.id)).rejects.toMatchObject({ code: "conflict" });
    await database.deleteFrom("deployments").where("id", "=", host.deploymentId).execute();
    await operator("give", second.id);
    await expect(operator("give", third.id)).rejects.toMatchObject({ code: "unavailable" });
    expect(await cloud.operatorList()).toHaveLength(2);
  });

  it("goes to somebody who already has an Opensteer only when the operator says so", async () => {
    const person = await f.createAccount();
    await insertMacDeployment(database, person.id);
    await expect(operator("give", person.id)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("already has an Opensteer"),
    });
    expect(await cloud.operatorList()).toHaveLength(0);
    const { id } = await operator("give", person.id, "--for-their-opensteer");
    expect((await listed(person)).computers).toMatchObject([{ id, given: true }]);
  });

  /** An entry from before main computers: it never kept a lease, and the first one's time is over. */
  async function oldEntry(person: Person, options: { readonly hosted?: boolean } = {}) {
    const { host, credential } = await insertMacDeployment(database, person.id, undefined, {
      renewed: false,
    });
    const now = new Date();
    const clientId = `osh_${host.deploymentId.slice("dep_".length)}`;
    if (options.hosted)
      await database
        .insertInto("oauthClients")
        .values({
          id: `oac_${randomUUID()}`,
          clientId,
          disabled: false,
          redirectUris: JSON.stringify([`https://${clientId}.example.test/callback`]),
          createdAt: now,
          updatedAt: now,
        } as never)
        .execute();
    await database
      .updateTable("deployments")
      .set({
        leaseExpiresAt: new Date(+f.now - 16 * day),
        ...(options.hosted
          ? {
              reachability: "canonical",
              canonicalOrigin: `https://${clientId}.example.test`,
              oidcClientId: clientId as never,
            }
          : {}),
      })
      .where("id", "=", host.deploymentId)
      .execute();
    return { host, credential };
  }
  const beside = (...entries: readonly { readonly host: TestHost }[]) =>
    entries.map(({ host }) => `--beside=${host.deploymentId}`);
  const renewal = ({ host }: { readonly host: TestHost }) => ({
    deploymentId: host.deploymentId,
    hostInstanceId: host.hostInstanceId,
    epoch: 1,
    leaseStart: randomUUID(),
    mainComputer: { kind: "mac" as const, name: "An old Mac" },
  });
  const entriesOf = async (person: Person) =>
    (
      await database
        .selectFrom("deployments")
        .select("id")
        .where("ownerAccountId", "=", person.id)
        .orderBy("id")
        .execute()
    ).map((row) => row.id);

  it("goes to somebody beside the old entries the operator names, and to nobody beside one that is not named", async () => {
    const person = await f.createAccount();
    const mac = await insertMacDeployment(database, person.id);
    const old = [
      await oldEntry(person, { hosted: true }),
      await oldEntry(person, { hosted: true }),
      await oldEntry(person),
    ];
    const before = await entriesOf(person);
    const give = (...args: string[]) =>
      operator("give", person.id, "--for-their-opensteer", ...args);

    // Nothing tells an old trial from a Home on the owner's own server: neither ever kept a lease.
    // So each one counts until somebody who asked the owner names it.
    await expect(give()).rejects.toMatchObject({ code: "conflict" });
    for (const left of old)
      await expect(give(...beside(...old.filter((entry) => entry !== left)))).rejects.toMatchObject(
        {
          code: "conflict",
          message: expect.stringContaining("already runs on another computer"),
        },
      );
    expect(await cloud.operatorList()).toHaveLength(0);

    const { id } = await give(...beside(...old));
    // It is offered to the living one, and every entry is still there.
    expect(
      await database
        .selectFrom("cloudComputers")
        .select("adoptDeploymentId")
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ adoptDeploymentId: mac.host.deploymentId });
    expect(await entriesOf(person)).toEqual(before);
  });

  it("offers it to the living Opensteer, whichever entry comes first", async () => {
    const person = await f.createAccount();
    const mac = await insertMacDeployment(database, person.id);
    // Ids are drawn, and the smallest one is looked at first: make one old entry smaller.
    let old = await oldEntry(person);
    while (old.host.deploymentId > mac.host.deploymentId) {
      await database.deleteFrom("deployments").where("id", "=", old.host.deploymentId).execute();
      old = await oldEntry(person);
    }
    const { id } = await operator("give", person.id, "--for-their-opensteer", ...beside(old));
    expect(
      await database
        .selectFrom("cloudComputers")
        .select("adoptDeploymentId")
        .where("id", "=", id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ adoptDeploymentId: mac.host.deploymentId });
  });

  it("never takes a living, sleeping or foreign Opensteer for an old entry", async () => {
    const [person, other] = [await f.createAccount(), await f.createAccount()];
    await insertMacDeployment(database, person.id);
    const give = (...args: string[]) =>
      operator("give", person.id, "--for-their-opensteer", ...args);
    const refused = { code: "conflict", message: expect.stringContaining("is not an old entry") };
    const drop = ({ host }: { readonly host: TestHost }) =>
      database.deleteFrom("deployments").where("id", "=", host.deploymentId).execute();

    // A second living Mac, and one that sleeps: its lease ran out, but it kept one.
    const second = await insertMacDeployment(database, person.id);
    await expect(give(...beside(second))).rejects.toMatchObject(refused);
    await endLease(database, second.host.deploymentId, f.now);
    await expect(give(...beside(second))).rejects.toMatchObject(refused);
    await drop(second);
    // One whose first time still runs: it may only just have been set up.
    const fresh = await oldEntry(person);
    await database
      .updateTable("deployments")
      .set({ leaseExpiresAt: new Date(+f.now + day) })
      .where("id", "=", fresh.host.deploymentId)
      .execute();
    await expect(give(...beside(fresh))).rejects.toMatchObject(refused);
    await drop(fresh);
    // One that has an address through Connect: somebody reaches it there.
    const reached = await oldEntry(person);
    const now = new Date();
    await database
      .insertInto("deploymentConnectResources")
      .values({
        createdAt: now,
        credentialGeneration: 1,
        deploymentId: reached.host.deploymentId,
        dnsRecordId: "c".repeat(32),
        hostname: `connect-${randomUUID()}.example.test`,
        lastCompletedOperationId: null,
        lastCompletedOperationKind: null,
        localOrigin: "http://127.0.0.1:4310",
        operationExpiresAt: null,
        operationId: null,
        operationKind: null,
        provider: "cloudflare",
        state: "ready",
        tunnelId: randomUUID(),
        tunnelName: `opensteer-${randomUUID()}`,
        updatedAt: now,
      })
      .execute();
    await expect(give(...beside(reached))).rejects.toMatchObject(refused);
    await drop(reached);
    // Somebody else's, and one that does not exist, read alike.
    const foreign = await oldEntry(other);
    const nowhere = { host: { deploymentId: `dep_${randomUUID()}` } as TestHost };
    for (const entry of [foreign, nowhere])
      await expect(give(...beside(entry))).rejects.toMatchObject(refused);
    expect(await cloud.operatorList()).toHaveLength(0);

    // Naming one is only for moving a living Opensteer; anything unreadable is refused, not skipped.
    const old = await oldEntry(person);
    for (const args of [
      [...beside(old)],
      ["--for-their-opensteer", "--beside=dep_1"],
      ["--for-their-opensteer", "--beside"],
      ["--for-their-opensteer", ...beside(old), "--beside="],
    ])
      await expect(operator("give", person.id, ...args)).rejects.toThrow();
    expect(await cloud.operatorList()).toHaveLength(0);
    await give(...beside(old));
  });

  it("refuses when an old entry wakes in the same moment, and lets it live as a second one later", async () => {
    const person = await f.createAccount();
    const mac = await insertMacDeployment(database, person.id);
    const old = await oldEntry(person);
    const give = () => operator("give", person.id, "--for-their-opensteer", ...beside(old));
    const leases = new MainComputerLeaseStore(database, { now: () => f.now });

    // Its Host renews first (what a renewal writes, not yet committed): the give waits for that
    // and then sees a living one.
    const [written, committed] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const waking = database.transaction().execute(async (tx) => {
      await tx
        .updateTable("deployments")
        .set({
          mainComputerKind: "mac",
          mainComputerName: "An old Mac",
          mainComputerSeenAt: f.now,
          leaseExpiresAt: new Date(+f.now + day),
        })
        .where("id", "=", old.host.deploymentId)
        .execute();
      written.resolve();
      await committed.promise;
    });
    await written.promise;
    const waiting = give();
    waiting.catch(() => undefined);
    try {
      await vi.waitFor(async () => {
        const { rows } = await sql`
          select 1 from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'
            and query like '%main_computer_lease_generation%'
        `.execute(database);
        expect(rows).toHaveLength(1);
      });
    } finally {
      committed.resolve();
    }
    await waking;
    await expect(waiting).rejects.toMatchObject({
      message: expect.stringContaining("is not an old entry"),
    });
    expect(await cloud.operatorList()).toHaveLength(0);

    // Given first, and it wakes afterwards: it lives, as a second Opensteer does today, and takes
    // nothing from the computer or from the one it was given for.
    await database
      .updateTable("deployments")
      .set({
        mainComputerKind: null,
        mainComputerName: null,
        mainComputerSeenAt: null,
        leaseExpiresAt: new Date(+f.now - day),
      })
      .where("id", "=", old.host.deploymentId)
      .execute();
    const { id } = await give();
    await expect(leases.renew(bearer(old.credential), renewal(old))).resolves.toMatchObject({
      status: "current",
    });
    expect((await listed(person)).computers).toMatchObject([{ id, given: true }]);
    await expect(leases.renew(bearer(mac.credential), renewal(mac))).resolves.toMatchObject({
      status: "current",
    });
    // From now on it counts wherever a place is asked for.
    await operator("take-back", id);
    await expect(give()).rejects.toMatchObject({
      message: expect.stringContaining("is not an old entry"),
    });
  });

  it("can be ready before its person has ever signed in, for the address named twice", async () => {
    const email = `ada-${randomUUID()}@example.test`;
    await expect(operator("give", email)).rejects.toMatchObject({ code: "not_found" });
    // A slip in either would give it to a stranger.
    await expect(operator("give", email, email.replace("ada", "adda"))).rejects.toMatchObject({
      code: "bad_request",
    });
    const people = () =>
      database.selectFrom("users").select(["id", "displayName"]).where("email", "=", email);
    await expect(people().execute()).resolves.toEqual([]);

    const { id } = await operator("give", ` ${email.toUpperCase()}`, email);
    const [person] = await people().execute();
    expect(person!.displayName).toMatch(/^Ada/u);
    expect(await cloud.listForAccount(person!.id)).toMatchObject([
      { id, given: true, status: "preparing" },
    ]);
    // The same word again, or by the id, finds the same person.
    for (const words of [[email, email], [email], [person!.id]])
      await expect(operator("give", ...words)).rejects.toMatchObject({
        message: "This person already has a Cloud Computer",
      });
    await expect(people().execute()).resolves.toHaveLength(1);
  });

  it("makes nobody an Account while there is no room for their computer", async () => {
    await operator("give", (await f.createAccount()).id);
    await operator("give", (await f.createAccount()).id);
    const email = `late-${randomUUID()}@example.test`;
    await expect(operator("give", email, email)).rejects.toMatchObject({ code: "unavailable" });
    await expect(
      database.selectFrom("users").select("id").where("email", "=", email).execute(),
    ).resolves.toEqual([]);
  });

  it("makes the next Home of a computer Opensteer comes back to from the release given out now", async () => {
    const person = await f.createAccount();
    const { id } = await operator("give", person.id);
    const home = () =>
      database
        .selectFrom("cloudComputers")
        .select(["generation", "release"])
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const { generation, release } = await home();
    // It was made with an earlier release, Opensteer has left it, and it has ended since.
    await operator("take-back", id);
    await database
      .updateTable("cloudComputers")
      .set({ release: JSON.stringify({ ...release, version: "1.0.0" }), leftAt: f.now })
      .where("id", "=", id)
      .execute();
    expect(await operator("give", person.id)).toEqual({ id, given: true });
    expect(await home()).toEqual({ generation: generation + 1, release });
  });

  it("ends by the operator's word, waits 30 days, comes back when given again, or is deleted", async () => {
    const person = await f.createAccount();
    const { id } = await operator("give", person.id);
    expect(await operator("take-back", id)).toEqual({ id, given: false });
    // The same word again moves no date.
    const until = new Date(+f.now + 30 * day).toISOString();
    f.now = new Date(+f.now + 29 * day);
    expect(await operator("take-back", id)).toEqual({ id, given: false });
    await pass();
    expect((await listed(person)).computers).toMatchObject([
      {
        id,
        given: true,
        status: "suspended",
        reason: "Opensteer ended this Cloud Computer.",
        lapseDeletesAt: until,
      },
    ]);
    // What an operator took back, its person can't turn on again.
    expect((await listed(person)).computers[0]).not.toHaveProperty("canReturn");
    const resumed = await f.requestAs(person, "POST", `${accountCloudComputerPath(id)}/resume`);
    expect(resumed.json()).toMatchObject({ id, status: "suspended", lapseDeletesAt: until });

    expect(await operator("give", person.id)).toEqual({ id, given: true });
    const [back] = (await listed(person)).computers;
    expect(back).toMatchObject({ id, given: true, status: "preparing" });
    expect(back).not.toHaveProperty("lapseDeletesAt");

    await operator("take-back", id);
    f.now = new Date(+f.now + 30 * day);
    await pass();
    expect(await cloud.operatorShow(id)).toMatchObject({
      state: "deleted",
      deletionRequestedAt: f.now,
    });
    await expect(operator("give", person.id)).rejects.toMatchObject({ code: "conflict" });
  });

  it("is deleted when its owner asks", async () => {
    const person = await f.createAccount();
    const { id } = await operator("give", person.id);
    const deleted = await f.requestAs(person, "DELETE", accountCloudComputerPath(id), {
      confirmation: cloudComputerDeleteConfirmation(id),
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
    await pass();
    expect(await cloud.operatorShow(id)).toMatchObject({ state: "deleted" });
    expect(
      await database
        .selectFrom("cloudComputers")
        .select("billingSettledAt")
        .where("id", "=", id)
        .executeTakeFirst(),
    ).toEqual({ billingSettledAt: f.now });
  });
});

integration("given and paid Cloud Computers beside each other", () => {
  const f = cloudComputerFixture({ snapshotCapacity: 8 });
  const { cloud, stripe } = f;
  const operator = (...args: string[]) =>
    runCloudComputerOperator(cloud, args) as Promise<{ id: never }>;

  it("does not take a paid one back, nor give one to somebody who pays or is about to", async () => {
    const { id, account } = await f.buy();
    await expect(operator("take-back", id)).rejects.toMatchObject({ code: "conflict" });
    await expect(operator("give", account.id)).rejects.toMatchObject({ code: "conflict" });
    expect(await cloud.operatorShow(id)).toMatchObject({ state: "active" });
    expect((await cloud.listForAccount(account.id))[0]).not.toHaveProperty("given");

    const buyer = await f.createAccount();
    const order = f.purchase(buyer.id);
    const sent = await f.requestAs(buyer, "POST", accountCloudComputerCheckoutPath, {
      requestId: order.requestId,
    });
    expect(sent.statusCode, sent.body).toBe(200);
    await expect(operator("give", buyer.id)).rejects.toMatchObject({ code: "conflict" });
    expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
    expect(await cloud.listForAccount(buyer.id)).toMatchObject([{ status: "preparing" }]);
    expect(stripe.refundCheckout).not.toHaveBeenCalled();
  });

  it("serves without the workspace extension only while no computer has Linux", async () => {
    const { workspaces: _none, ...options } = f.cloudOptions;
    const without = new CloudComputerStore(f.database, options);
    const { id } = await operator("give", (await f.createAccount()).id);
    await expect(without.requireWorkspaces()).resolves.toBeUndefined();
    const set = (values: { personalLinux?: boolean; workspaceAllocated?: boolean }) =>
      f.database.updateTable("cloudComputers").set(values).where("id", "=", id).execute();
    const refused = { code: "unavailable", message: expect.stringContaining("extension") };
    await set({ personalLinux: true });
    await expect(without.requireWorkspaces()).rejects.toMatchObject(refused);
    // Given back, its Linux machine is kept a while: somebody has to erase it.
    await set({ personalLinux: false, workspaceAllocated: true });
    await expect(without.requireWorkspaces()).rejects.toMatchObject(refused);
    await set({ workspaceAllocated: false });
    await expect(without.requireWorkspaces()).resolves.toBeUndefined();

    // Nor while somebody may still pay for one: it would be made without its Linux machine.
    const buyer = await f.createAccount();
    const { requestId } = f.purchase(buyer.id);
    const sent = await f.requestAs(buyer, "POST", accountCloudComputerCheckoutPath, { requestId });
    expect(sent.statusCode, sent.body).toBe(200);
    await expect(without.requireWorkspaces()).resolves.toBeUndefined();
    const checkout = (values: { personalLinux?: boolean; status?: "expired" }) =>
      f.database
        .updateTable("cloudComputerCheckouts")
        .set(values)
        .where("requestId", "=", requestId)
        .execute();
    await checkout({ personalLinux: true });
    await expect(without.requireWorkspaces()).rejects.toMatchObject(refused);
    await checkout({ status: "expired" });
    await expect(without.requireWorkspaces()).resolves.toBeUndefined();
  });

  it("serves without Stripe's settings only while nobody has paid or is about to", async () => {
    const without = new CloudComputerStore(f.database, {
      ...f.cloudOptions,
      config: { ...f.config, sales: "closed", payments: false },
    });
    await operator("give", (await f.createAccount()).id);
    await expect(without.requirePayments()).resolves.toBeUndefined();

    const buyer = await f.createAccount();
    const order = f.purchase(buyer.id);
    await cloud.checkout(buyer.id, order.requestId);
    const refused = { code: "unavailable", message: expect.stringContaining("STRIPE settings") };
    await expect(without.requirePayments()).rejects.toMatchObject(refused);
    expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
    await expect(without.requirePayments()).rejects.toMatchObject(refused);
    await expect(cloud.requirePayments()).resolves.toBeUndefined();
    // Deleted and settled with Stripe, it needs nobody any more.
    const [computer] = await cloud.listForAccount(buyer.id);
    await cloud.mutate(computer!.id, "delete");
    await cloud.reconcileBilling(vi.fn());
    await expect(without.requirePayments()).resolves.toBeUndefined();
  });

  it("asks Stripe about the paid one only", async () => {
    const { order } = await f.buy();
    const person = await f.createAccount();
    await operator("give", person.id);
    stripe.subscription.mockClear();
    const errors = vi.fn();
    await cloud.reconcileBilling(errors);
    expect(errors).not.toHaveBeenCalled();
    expect(new Set(stripe.subscription.mock.calls.map(([asked]) => asked))).toEqual(
      new Set([order.subscription]),
    );
  });
});

integration("the operator's command as it is shipped", () => {
  const capacity = vi.fn(async (limit: number) => limit <= 8);
  const provider: WorkspaceProvider = {
    checkPersonalLinuxCapacity: capacity,
    setupPersonalLinux: async () => true,
    change: async () => {},
    views: async () => new Map(),
    wake: async () => {},
    verifyPermit: async () => true,
  };
  const f = cloudComputerFixture({
    sales: "closed",
    snapshotCapacity: 2,
    personalLinux: true,
    workspaces: provider,
  });
  const files = {
    PROVISIONER_EMAIL: "home@example.iam.gserviceaccount.com",
    DOMAIN: "home.example.test",
    REGION: "us-central1-a",
    SERVER_TYPE: "e2-standard-4",
    RELEASE_JSON: JSON.stringify(f.config.release),
    PLAN_NAME: "Cloud Computer",
    CURRENCY: "usd",
    PRICE_MINOR: "2900",
    PERSONAL_LINUX: "true",
    SNAPSHOT_CAPACITY: "2",
    SALES: "closed",
  };
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    OPENSTEER_CONTROL_PLANE_PUBLIC_URL: f.publicOrigin.origin,
    OPENSTEER_PORTAL_ORIGIN: f.portalOrigin.origin,
    OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY: Buffer.alloc(32, 3).toString("base64url"),
    OPENSTEER_GOOGLE_CLIENT_ID: "test-client",
    OPENSTEER_GOOGLE_CLIENT_SECRET: "test-secret",
    OPENSTEER_CONNECT_DOMAIN: "connect.example.test",
    OPENSTEER_CONNECT_CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
    OPENSTEER_CONNECT_CLOUDFLARE_API_TOKEN: "test-token-for-cloudflare",
    OPENSTEER_CONNECT_CLOUDFLARE_ZONE_ID: "b".repeat(32),
    OPENSTEER_CONNECT_CLOUDFLARE_WORKERS_ROUTE_BYPASS: "on",
    OPENSTEER_CONNECT_CREDENTIAL_DERIVATION_SECRET: "d".repeat(32),
    OPENSTEER_CONTROL_PLANE_DATABASE_URL: process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL,
    OPENSTEER_CONTROL_PLANE_AUTH_SECRET: "a".repeat(64),
    OPENSTEER_ADOPTION_OPERATION_KEY: Buffer.alloc(32, 5).toString("base64url"),
    ...Object.fromEntries(
      Object.entries(files).map(([key, value]) => ["OPENSTEER_CLOUD_COMPUTER_" + key, value]),
    ),
  };

  it("gives a computer with a personal Linux through the provider beside the Account", async () => {
    const person = await f.createAccount();
    // Without the provider nobody would build its Linux.
    await expect(operateCloudComputers(["give", person.id], env)).rejects.toMatchObject({
      code: "unavailable",
    });
    const open = vi.fn(async () => provider);
    const load = vi.fn(async () => ({ apiVersion: 1, open }));
    const beside = { ...env, OPENSTEER_ACCOUNT_WORKSPACE_API: "1" };
    const given = await operateCloudComputers(["give", person.id], beside, load);
    expect(given).toEqual({ id: expect.stringMatching(/^cc_/u), given: true });
    expect(capacity).toHaveBeenCalledWith(2);
    expect(await f.cloud.listForAccount(person.id)).toMatchObject([
      { given: true, personalLinux: true, status: "preparing" },
    ]);
    // A provider without room is asked, and heard.
    capacity.mockResolvedValueOnce(false);
    const other = await f.createAccount();
    await expect(operateCloudComputers(["give", other.id], beside, load)).rejects.toMatchObject({
      code: "unavailable",
    });
    // No other command loads it.
    load.mockClear();
    expect(await operateCloudComputers(["list"], beside, load)).toHaveLength(1);
    expect(load).not.toHaveBeenCalled();
  });
});
