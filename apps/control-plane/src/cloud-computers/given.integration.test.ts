import { randomUUID } from "node:crypto";
import {
  accountCloudComputerBillingPortalPath,
  accountCloudComputerCheckoutPath,
  accountCloudComputersPath,
  cloudComputerDeleteConfirmation,
  accountCloudComputerPath,
  cloudComputerOfferPath,
} from "@opensteer/control-plane-protocol";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { insertMacDeployment } from "../main-computer/main-computer.test-support.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";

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
