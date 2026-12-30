import { randomUUID } from "node:crypto";
import {
  accountCloudComputerCheckoutPath,
  accountCloudComputersPath,
  cloudComputerOfferPath,
} from "@opensteer/control-plane-protocol";
import { beforeEach, expect, it } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";

integration("who may buy a Cloud Computer", () => {
  const f = cloudComputerFixture({ sales: "invited" });
  const { cloud, database } = f;
  type Person = Awaited<ReturnType<typeof f.createAccount>>;
  const operator = (...args: string[]) => runCloudComputerOperator(cloud, args);
  const offered = async (person: Person) =>
    (await f.requestAs(person, "GET", accountCloudComputersPath)).json().offer;
  const checkout = (person: Person, requestId: string = randomUUID()) =>
    f.requestAs(person, "POST", accountCloudComputerCheckoutPath, { requestId });
  const refused = { error: { reason: "cloud-computer-sales-not-open" } };
  beforeEach(() => {
    f.checkout.mockClear();
  });

  it("offers and sells to an invited person alone, and tells anybody else sales are not open", async () => {
    const [invited, other] = [await f.createAccount(), await f.createAccount()];
    expect(await operator("invite", invited.id)).toEqual({ accountId: invited.id, invited: true });
    expect(await operator("invite", invited.id)).toEqual({ accountId: invited.id, invited: true });
    expect(await operator("invitations")).toEqual([
      { accountId: invited.id, createdAt: expect.any(Date) },
    ]);
    const publicOffer = () => f.http({ method: "GET", url: cloudComputerOfferPath });
    expect((await publicOffer()).json()).toEqual({ plan: null });
    expect(await offered(other)).toBeNull();
    expect(await offered(invited)).toEqual(cloud.plan);

    const answer = await checkout(other);
    expect(answer.statusCode).toBe(503);
    expect(answer.json()).toMatchObject(refused);
    // Nothing is left behind: no attempt, no reserved room, nothing at the payment provider.
    expect(f.checkout).not.toHaveBeenCalled();
    expect(await database.selectFrom("cloudComputerCheckouts").selectAll().execute()).toEqual([]);
    expect((await cloud.listBackupTargets()).filter((target) => target.reserved)).toEqual([]);
    expect((await f.buy(invited)).id).toMatch(/^cc_/u);
  });

  it("invites by a proven address only, and by an Account that exists", async () => {
    const person = await f.createAccount();
    const email = `${person.id}@example.test`;
    expect(await operator("invite", email.toUpperCase())).toEqual({
      accountId: person.id,
      invited: true,
    });
    expect(await offered(person)).toEqual(cloud.plan);
    expect(await operator("uninvite", email)).toEqual({ accountId: person.id, invited: false });
    expect(await offered(person)).toBeNull();
    await database
      .updateTable("users")
      .set({ emailVerified: false })
      .where("id", "=", person.id)
      .execute();
    for (const unknown of [email, "nobody@example.test", `acct_${randomUUID()}`])
      await expect(operator("invite", unknown)).rejects.toMatchObject({ code: "not_found" });
    expect(await operator("invitations")).toEqual([]);
  });

  it("stops an unpaid checkout with the invitation, and honours one that was paid", async () => {
    const person = await f.createAccount();
    await operator("invite", person.id);
    const order = f.purchase(person.id);
    expect((await checkout(person, order.requestId)).statusCode).toBe(200);
    await operator("uninvite", person.id);
    expect((await checkout(person, order.requestId)).json()).toMatchObject(refused);
    expect((await f.webhook("checkout.session.completed", order.session)).statusCode).toBe(200);
    expect(await cloud.listForAccount(person.id)).toMatchObject([{ status: "preparing" }]);
    expect(f.stripe.refundCheckout).not.toHaveBeenCalled();
  });

  it("lets the owner of a Cloud Computer pay for it again without an invitation", async () => {
    const person = await f.createAccount();
    await operator("invite", person.id);
    const { id, order } = await f.buy(person);
    await operator("uninvite", person.id);
    f.subscriptions.set(order.subscription, { ...order.details, status: "canceled" });
    await f.webhook("customer.subscription.updated", { id: order.subscription });
    expect(await cloud.listForAccount(person.id)).toMatchObject([{ id, canResubscribe: true }]);
    const renewal = f.purchase(person.id);
    expect((await checkout(person, renewal.requestId)).statusCode).toBe(200);
    expect((await f.webhook("checkout.session.completed", renewal.session)).statusCode).toBe(200);
    expect(await cloud.listForAccount(person.id)).toMatchObject([{ id, status: "preparing" }]);
  });

  it("keeps sales invitations and leaves buyers and open checkouts alone", async () => {
    const unused = await f.createAccount();
    const buyer = await f.createAccount();
    const pending = await f.createAccount();
    for (const person of [unused, buyer, pending]) await operator("invite", person.id);
    for (const person of [buyer, pending])
      await database
        .insertInto("admissions")
        .values({
          email: `${person.id}@example.test`,
          what: "computer",
          accountId: person.id,
          invitedAt: f.now,
          invitedUntil: new Date(+f.now + 86_400_000),
        })
        .execute();
    await f.buy(buyer);
    expect((await checkout(pending, f.purchase(pending.id).requestId)).statusCode).toBe(200);
    f.now = new Date(+f.now + 200 * 86_400_000);
    await cloud.browserOnly.sweep();
    expect(await cloud.invitations.allows(unused.id)).toBe(true);
    expect(await database.selectFrom("admissions").select("accountId").execute()).toHaveLength(2);
  });

  it("forgets the invitation with the Account", async () => {
    const person = await f.createAccount();
    await operator("invite", person.id);
    await database.deleteFrom("users").where("id", "=", person.id).execute();
    expect(await operator("invitations")).toEqual([]);
  });
});
