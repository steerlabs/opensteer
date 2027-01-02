import { agreementFor } from "./before-you-start.js";
import { includedWindow, issueGrant } from "./included-ai.js";
import { randomUUID } from "node:crypto";
import {
  accountCloudComputerBillingPortalPath,
  accountCloudComputerCheckoutPath,
  accountCloudComputersPath,
  cloudComputerDeleteConfirmation,
  accountCloudComputerPath,
  cloudComputerOfferPath,
} from "@opensteer/control-plane-protocol";
import { aiPlanMakers } from "@opensteer/core";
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
import { operatorAction, runCloudComputerOperator } from "./operator.js";
import { CloudComputerStore } from "./store.js";
import type { WorkspaceProvider } from "./workspace-provider.js";

const day = 24 * 60 * 60_000;

integration("a Cloud Computer an operator gives, with nothing for sale", () => {
  const f = cloudComputerFixture({
    sales: "closed",
    snapshotCapacity: 2,
    billing: { tax: false, plans: [] },
  });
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

  it("says until when it is free only for one made since that began", async () => {
    const [before, since] = [await f.createAccount(), await f.createAccount()];
    const dateOf = (time: Date) => time.toISOString().slice(0, 10);
    const early = await operator("give", before.id);
    f.now = new Date(+f.now + 3 * day);
    const from = dateOf(f.now);
    const late = await operator("give", since.id);
    const preview = {
      contact: "help@example.com",
      extraUsdADay: 5,
      freeUntil: dateOf(new Date(+f.now + 60 * day)),
      from,
    };
    const store = new CloudComputerStore(f.database, {
      ...f.cloudOptions,
      config: { ...f.config, preview },
    });
    expect(await store.previewOf(early.id)).toBeNull();
    expect(await store.previewOf(late.id)).toEqual({
      ...preview,
      ownBrowser: false,
      freeUntil: new Date(+f.now + 56 * day).toISOString(),
    });
    // Without the setting nobody's page speaks of it.
    expect(await cloud.previewOf(late.id)).toBeNull();
  });

  it("refuses a gift later than the included limit and records the person's own 18 UTC end", async () => {
    f.now = new Date("2030-01-17T19:01:00Z");
    const owner = await f.createAccount();
    expect(() => includedWindow({ from: "2030-01-04", freeUntil: "2030-03-15" })).toThrow();
    expect(() => includedWindow({ from: "2030-01-03", freeUntil: "2030-02-28" })).toThrow(
      /ten weeks/,
    );
    const settings = includedWindow({ from: "2030-01-03", freeUntil: "2030-03-14" });
    expect(+settings.from / 1000).toBe(1893693600);
    expect(settings.until.toISOString()).toBe("2030-03-14T18:00:00.000Z");
    const store = new CloudComputerStore(database, {
      ...f.cloudOptions,
      config: {
        ...f.config,
        preview: {
          from: "2030-01-03",
          freeUntil: "2030-03-14",
          contact: "help@example.com",
          extraUsdADay: 5,
          includedAi: true,
        },
        includedAi: {
          ...settings,
          origin: "https://10.0.0.1:4000",
          ca: "test",
          signingSecret: "12".repeat(32),
        },
      },
    });
    const full = await store.give((await f.createAccount()).id);
    expect((await store.previewOf(full.id))?.freeUntil).toBe(settings.until.toISOString());
    f.now = new Date(+f.now + day);
    await expect(store.give(owner.id)).rejects.toThrow(/shorten.*days.*included AI/i);
    expect(await store.browserOnly.computerEndsAt(owner.id)).toBeNull();
    await database
      .updateTable("admissionSettings")
      .where("what", "=", "computer")
      .set({ days: 14 })
      .execute();
    try {
      const gift = await store.give(owner.id);
      expect((await store.previewOf(gift.id))?.freeUntil).toBe("2030-02-01T18:00:00.000Z");
    } finally {
      await database
        .updateTable("admissionSettings")
        .where("what", "=", "computer")
        .set({ days: 56 })
        .execute();
    }
  });

  it("keeps free models off without implicitly disabling plan sign-in on a gift", async () => {
    const owner = await f.createAccount();
    const { id } = await operator("give", owner.id);
    const home = await insertMacDeployment(database, owner.id);
    const answer = (previewFrom: Date | undefined, readsIncludedAi = true, makers?: string[]) =>
      new MainComputerLeaseStore(database, {
        now: () => f.now,
        previewFrom,
        aiPlansOff: previewFrom && makers ? { from: previewFrom, makers } : undefined,
      }).renew(
        bearer(home.credential),
        { ...renewal(home), mainComputer: { kind: "cloud-computer", name: "Fixture" } },
        { offersCloudComputer: false, readsAiPlans: true, readsIncludedAi },
      );
    const computer = () => database.updateTable("cloudComputers").where("id", "=", id);
    await computer()
      .set({
        deploymentId: home.host.deploymentId,
        hostKeyFingerprint: home.host.fingerprint,
        personalLinux: true,
        state: "active",
        billingStatus: "active",
      })
      .execute();
    expect(await answer(undefined)).not.toHaveProperty("includedAi");
    expect(await answer(new Date(+f.now + day))).not.toHaveProperty("includedAi");
    expect(await answer(f.now, false)).not.toHaveProperty("includedAi");
    const off = await answer(f.now);
    expect(off).toMatchObject({ status: "current", includedAi: "key-only" });
    expect(off).not.toHaveProperty("aiPlansOff");
    expect(await answer(f.now, true, ["claude"])).toMatchObject({
      includedAi: "key-only",
      aiPlansOff: ["claude"],
    });
    await computer().set({ stripeSubscriptionId: "sub_paid_fixture" }).execute();
    expect(await answer(f.now)).not.toHaveProperty("includedAi");
    expect(await answer(f.now)).not.toHaveProperty("aiPlansOff");
  });

  it("shows a morning gift and its agreement from midnight but issues no grant before 18 UTC", async () => {
    f.now = new Date("2030-01-03T10:00:00Z");
    const owner = await f.createAccount();
    const preview = {
      from: "2030-01-03",
      freeUntil: "2030-03-14",
      contact: "help@example.com",
      extraUsdADay: 5,
    };
    const includedAi = {
      from: new Date("2030-01-03T18:00:00Z"),
      until: new Date("2030-03-14T18:00:00Z"),
      origin: "https://10.0.0.1:4000",
      ca: "test only",
      signingSecret: "12".repeat(32),
    };
    const store = new CloudComputerStore(database, {
      ...f.cloudOptions,
      config: { ...f.config, preview: { ...preview, includedAi: true }, includedAi },
    });
    const { id } = await store.give(owner.id);
    const home = await insertMacDeployment(database, owner.id);
    await database
      .updateTable("cloudComputers")
      .where("id", "=", id)
      .set({
        deploymentId: home.host.deploymentId,
        hostKeyFingerprint: home.host.fingerprint,
        personalLinux: true,
        state: "active",
        billingStatus: "active",
      })
      .execute();
    const off = new CloudComputerStore(database, {
      ...f.cloudOptions,
      config: { ...f.config, preview },
    });
    for (const account of [off, store]) {
      expect((await account.previewOf(id))?.freeUntil).toBe("2030-02-28T18:00:00.000Z");
      expect(await account.beforeStart(owner.id)).toMatchObject({ id, agreedTo: null });
      expect(await account.heldDeployment(owner.id)).toBe(home.host.deploymentId);
    }
    const answer = (previewFrom: Date | undefined) =>
      new MainComputerLeaseStore(database, {
        now: () => f.now,
        includedAi,
        previewFrom,
      }).renew(
        bearer(home.credential),
        {
          ...renewal(home),
          workReady: true,
          mainComputer: { kind: "cloud-computer", name: "Fixture" },
        },
        { offersCloudComputer: false, readsAiPlans: true, readsIncludedAi: true },
      );
    await store.browserOnly.agree(owner.id, agreementFor(true).version, f.now);
    const midnight = new Date(preview.from);
    expect(await answer(midnight)).toMatchObject({ includedAi: "waiting" });
    f.now = new Date(+includedAi.from - 1);
    expect(await answer(undefined)).toMatchObject({ includedAi: "waiting" });
    f.now = includedAi.from;
    expect(await answer(midnight)).toMatchObject({
      includedAi: expect.stringContaining("ia1." + id + "."),
    });
  });

  it("issues only the new agreement's ticket to a capable Home until suspension", async () => {
    f.now = new Date("2030-01-10T18:00:00Z");
    const owner = await f.createAccount();
    const { id } = await operator("give", owner.id);
    const home = await insertMacDeployment(database, owner.id);
    const setState = (state: "active" | "suspended") =>
      database
        .updateTable("cloudComputers")
        .where("id", "=", id)
        .set({
          deploymentId: home.host.deploymentId,
          hostKeyFingerprint: home.host.fingerprint,
          personalLinux: true,
          state,
          billingStatus: "active",
        })
        .execute();
    await setState("active");
    const includedAi = {
      from: f.now,
      until: new Date(+f.now + day),
      origin: "https://10.0.0.1:4000",
      ca: "test only",
      signingSecret: "12".repeat(32),
    };
    const answer = (settings = includedAi, readsIncludedAi = true, previewFrom?: Date) =>
      new MainComputerLeaseStore(database, {
        now: () => f.now,
        includedAi: settings,
        previewFrom,
      }).renew(
        bearer(home.credential),
        {
          ...renewal(home),
          workReady: true,
          mainComputer: { kind: "cloud-computer", name: "Fixture" },
        },
        { offersCloudComputer: false, readsAiPlans: true, readsIncludedAi },
      );
    expect(await answer(includedAi, false)).not.toHaveProperty("includedAi");
    expect(await answer({ ...includedAi, from: new Date(+f.now + day) })).not.toHaveProperty(
      "includedAi",
    );
    // A morning gift waits for the first grant without enabling free models.
    expect(
      await answer({ ...includedAi, from: new Date(+f.now + 60_000) }, true, f.now),
    ).toMatchObject({ includedAi: "waiting" });
    expect(await answer()).toMatchObject({ includedAi: "waiting" });
    await cloud.browserOnly.agree(owner.id, agreementFor(false).version, f.now);
    const upgraded = new CloudComputerStore(database, {
      ...f.cloudOptions,
      config: {
        ...f.config,
        includedAi,
        preview: {
          from: "2030-01-10",
          freeUntil: "2030-01-11",
          contact: "help@example.com",
          extraUsdADay: 5,
          includedAi: true,
        },
      },
    });
    expect((await upgraded.beforeStart(owner.id))?.agreedTo).toBe(agreementFor(false).version);
    expect(await upgraded.heldDeployment(owner.id)).toBeNull();
    expect(await answer()).toMatchObject({ includedAi: "waiting" });
    // Without the AI it stays a no, whatever is said of a browser. With it, both texts are a yes.
    await cloud.browserOnly.agree(owner.id, agreementFor(false, true).version, f.now);
    expect(await answer()).toMatchObject({ includedAi: "waiting" });
    await cloud.browserOnly.agree(owner.id, agreementFor(true, true).version, f.now);
    expect(await answer()).toMatchObject({
      includedAi: expect.stringContaining("ia1." + id + "."),
    });
    await cloud.browserOnly.agree(owner.id, agreementFor(true).version, f.now);
    const lease = await answer();
    expect(lease).toMatchObject({ includedAi: expect.stringContaining("ia1." + id + ".") });
    expect(lease).not.toHaveProperty("aiPlansOff");
    expect(JSON.stringify(lease)).not.toContain(includedAi.signingSecret);
    expect(await answer({ ...includedAi, until: f.now })).toMatchObject({ includedAi: "ended" });
    const personal = async (days: number) =>
      database
        .updateTable("admissions")
        .where("accountId", "=", owner.id)
        .where("what", "=", "computer")
        .set({ endsAt: new Date(+includedAi.from + days * day) })
        .execute();
    f.now = new Date(+includedAi.until - 120_000);
    for (const days of [1, 3]) {
      await personal(days);
      const reply = await answer({ ...includedAi, until: new Date(+includedAi.from + 2 * day) });
      if (!("includedAi" in reply) || typeof reply.includedAi !== "string")
        throw new Error("Missing grant");
      const grant = JSON.parse(reply.includedAi) as { token: string };
      expect(Number(grant.token.split(".")[3])).toBe(
        (+f.now + (days === 1 ? 120_000 : 600_000)) / 1000,
      );
      expect((await upgraded.previewOf(id))?.freeUntil).toBe(includedAi.until.toISOString());
    }
    await personal(3);
    const clipped = await answer();
    if (!("includedAi" in clipped) || typeof clipped.includedAi !== "string")
      throw new Error("Missing grant");
    expect(Number((JSON.parse(clipped.includedAi) as { token: string }).token.split(".")[3])).toBe(
      +includedAi.until / 1000,
    );
    await setState("suspended");
    expect(await answer()).toMatchObject({ includedAi: "ended" });
  });

  it("signs a grant in the relay's format and clips it to the last second", () => {
    const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString("hex");
    const id = "cc_00000000-0000-4000-8000-000000000001";
    expect(issueGrant(key, id, 1894298400, 1894308400).split(".").at(-1)).toBe(
      "23Rbddx3ipJn_9NNPu9BBN1G8XrXMWHLc6dxYoE-Z3c",
    );
    expect(issueGrant(key, id, 1894298400, 1894298402).split(".")[3]).toBe("1894298402");
  });

  it("takes plan sign-ins off computers made since a day, and touches no other Opensteer", async () => {
    const readsAiPlans = { offersCloudComputer: false, readsAiPlans: true } as const;
    const onCloud = async (computer: { id: never } | null, patch: object = {}) => {
      const mac = await insertMacDeployment(database, (await f.createAccount()).id);
      if (computer)
        await database
          .updateTable("cloudComputers")
          .set({
            deploymentId: mac.host.deploymentId,
            hostKeyFingerprint: mac.host.fingerprint,
            ...patch,
          })
          .where("id", "=", computer.id)
          .execute();
      return mac;
    };
    const early = await operator("give", (await f.createAccount()).id);
    f.now = new Date(+f.now + 3 * day);
    const late = await operator("give", (await f.createAccount()).id);
    const makers = [...aiPlanMakers];
    const leases = new MainComputerLeaseStore(database, {
      now: () => f.now,
      aiPlansOff: { makers, from: f.now },
    });
    const answer = (
      at: Awaited<ReturnType<typeof onCloud>>,
      said?: { offersCloudComputer: false },
    ) => leases.renew(bearer(at.credential), renewal(at), said ?? readsAiPlans);

    const hosted = await onCloud(late);
    expect(await answer(hosted)).toMatchObject({ status: "current", aiPlansOff: makers });
    // An older Home would refuse the whole lease for a field it doesn't know.
    expect(await answer(hosted, { offersCloudComputer: false })).not.toHaveProperty("aiPlansOff");
    // Made before that day, as the owner's; on a Mac; on somebody's own server.
    expect(await answer(await onCloud(early))).not.toHaveProperty("aiPlansOff");
    const own = await onCloud(null);
    expect(await answer(own)).not.toHaveProperty("aiPlansOff");
    await database
      .updateTable("deployments")
      .set({ mainComputerKind: null, mainComputerName: null, mainComputerSeenAt: null })
      .where("id", "=", own.host.deploymentId)
      .execute();
    expect(await answer(own)).not.toHaveProperty("aiPlansOff");
    // Opensteer moved off the hosted one, back to a Mac.
    await database
      .updateTable("cloudComputers")
      .set({ leftAt: f.now })
      .where("id", "=", late.id)
      .execute();
    expect(await answer(hosted)).not.toHaveProperty("aiPlansOff");
  });

  it("lets nobody into a computer given since a day before they agreed, and keeps to what and when", async () => {
    const preview = {
      contact: "help@example.com",
      extraUsdADay: 5,
      freeUntil: "2099-01-01",
      from: new Date(+f.now + 3 * day).toISOString().slice(0, 10),
    };
    const store = new CloudComputerStore(database, {
      ...f.cloudOptions,
      config: { ...f.config, preview },
    });
    const [owner, person, neighbour] = [
      await f.createAccount(),
      await f.createAccount(),
      await f.createAccount(),
    ];
    const early = await operator("give", owner.id);
    f.now = new Date(+f.now + 3 * day);
    const late = await operator("give", person.id);
    const opensteerOf = async (who: Person, computer: { id: never } | null) => {
      const { host } = await insertMacDeployment(database, who.id);
      if (computer)
        await database
          .updateTable("cloudComputers")
          .set({ deploymentId: host.deploymentId, hostKeyFingerprint: host.fingerprint })
          .where("id", "=", computer.id)
          .execute();
      return host.deploymentId;
    };
    const [theirs, ownersOwn, mac] = [
      await opensteerOf(person, late),
      await opensteerOf(owner, early),
      await opensteerOf(neighbour, null),
    ];

    // Made before that day, on a Mac, or with the setting empty: no text, and every way in open.
    for (const [who, where] of [
      [owner, ownersOwn],
      [neighbour, mac],
    ] as const) {
      expect(await store.beforeStart(who.id)).toBeNull();
      await expect(store.requireAgreed(who.id, where)).resolves.toBeUndefined();
    }
    expect(await cloud.beforeStart(person.id)).toBeNull();
    await expect(cloud.requireAgreed(person.id, theirs)).resolves.toBeUndefined();

    const given = f.now;
    expect(await store.beforeStart(person.id)).toEqual({
      agreedTo: null,
      deploymentId: theirs,
      given,
      id: late.id,
      ownBrowser: false,
    });
    await expect(store.requireAgreed(person.id, theirs)).rejects.toMatchObject({
      code: "conflict",
      message: expect.stringContaining("Opensteer website"),
    });
    // The computer itself goes on being made. Only going in waits, and every app says what for.
    const toldToAgree = [
      {
        id: late.id,
        reason: expect.stringContaining("Opensteer website"),
        status: "needs_attention",
      },
    ];
    expect(await store.listForAccount(person.id)).toMatchObject(toldToAgree);
    expect(await store.listForDirectory(person.id)).toMatchObject(toldToAgree);
    expect(await store.show(late.id, person.id)).toMatchObject(toldToAgree[0]!);
    expect(await store.heldDeployment(person.id)).toBe(theirs);
    for (const who of [owner, neighbour]) expect(await store.heldDeployment(who.id)).toBeNull();
    const told = async (who: Person) =>
      JSON.stringify(await store.listForAccount(who.id)).includes("Opensteer website");
    expect(await told(person)).toBe(true);
    expect(await told(owner)).toBe(false);

    f.now = new Date(+f.now + day);
    await store.browserOnly.agree(person.id, "first", given);
    expect(await store.browserOnly.agreed(person.id)).toEqual({ terms: "first", at: f.now });
    expect(await store.operatorShow(late.id)).toMatchObject({
      agreed: { terms: "first", at: f.now },
    });
    await expect(store.requireAgreed(person.id, theirs)).resolves.toBeUndefined();
    expect(await store.heldDeployment(person.id)).toBeNull();
    expect(await told(person)).toBe(false);

    // Their own day, where they have one, wherever it is named; agreeing leaves it as it is.
    expect(await store.previewOf(late.id)).toEqual({
      ...preview,
      ownBrowser: false,
      freeUntil: new Date(+given + 56 * day).toISOString(),
    });
    // A computer given before individual end dates uses the date in the settings.
    await database
      .updateTable("admissions")
      .set({ endsAt: null })
      .where("accountId", "=", person.id)
      .where("what", "=", "computer")
      .execute();
    expect(await store.previewOf(late.id)).toEqual({ ...preview, ownBrowser: false });
    const endsAt = new Date("2099-02-03T12:00:00.000Z");
    await database
      .updateTable("admissions")
      .set({ endsAt })
      .where("accountId", "=", person.id)
      .where("what", "=", "computer")
      .execute();
    const theirDay = { ...preview, ownBrowser: false, freeUntil: endsAt.toISOString() };
    expect(await store.previewOf(late.id)).toEqual(theirDay);
    expect(await store.previewOf(early.id)).toBeNull();

    // Another version is kept with its own moment, and nobody else's row is touched.
    f.now = new Date(+f.now + day);
    await store.browserOnly.agree(person.id, "second", given);
    expect(await store.browserOnly.agreed(person.id)).toEqual({ terms: "second", at: f.now });
    expect(await store.previewOf(late.id)).toEqual(theirDay);
    expect(await store.browserOnly.agreed(owner.id)).toBeNull();
    // Their Opensteer moved off it, to a Mac: nothing comes before that.
    await database
      .updateTable("cloudComputers")
      .set({ leftAt: f.now })
      .where("id", "=", late.id)
      .execute();
    expect(await store.beforeStart(person.id)).toBeNull();
  });

  it("takes the agreement of whoever waited, agreed or was invited before, and keeps the invitation", async () => {
    const { browserOnly } = cloud;
    const rowOf = (who: Person) =>
      database
        .selectFrom("admissions")
        .selectAll()
        .where("accountId", "=", who.id)
        .where("what", "=", "computer")
        .executeTakeFirstOrThrow();
    const [waited, invited] = [await f.createAccount(), await f.createAccount()];

    // In line first, then given a computer.
    await browserOnly.line(waited.id, "computer", true);
    expect(await browserOnly.place(waited.id, "computer")).not.toBeNull();
    const given = new Date(+f.now + day);
    const first = new Date(+given + day);
    f.now = first;
    await browserOnly.agree(waited.id, "first", given);
    expect(await rowOf(waited)).toMatchObject({
      agreedTo: "first",
      enteredAt: first,
      invitedAt: given,
      invitedUntil: first,
      waitingSince: null,
    });
    expect(await browserOnly.place(waited.id, "computer")).toBeNull();

    // Agreed before, to an older version.
    f.now = new Date(+first + day);
    await browserOnly.agree(waited.id, "second", given);
    expect(await browserOnly.agreed(waited.id)).toEqual({ terms: "second", at: f.now });
    expect(await rowOf(waited)).toMatchObject({ invitedAt: given, invitedUntil: first });

    // Invited before they agreed to anything: the invitation and their last day stay as they are.
    const theirs = {
      endsAt: new Date(+first + 56 * day),
      invitedAt: first,
      invitedUntil: new Date(+first + 30 * day),
    };
    await database
      .insertInto("admissions")
      .values({
        ...theirs,
        accountId: invited.id,
        email: `${invited.id}@example.test`,
        what: "computer",
      })
      .execute();
    await browserOnly.agree(invited.id, "first", given);
    expect(await rowOf(invited)).toMatchObject({ ...theirs, agreedTo: "first", enteredAt: f.now });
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
    const keptUntil = async () => {
      const end = (await cloud.browserOnly.computerEndsAt(person.id))!;
      return new Date(end.setUTCHours(24, 0, 0, 0) + 30 * day);
    };
    const until = (await keptUntil()).toISOString();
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
    f.now = await keptUntil();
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
    OPENSTEER_OPERATOR_ID: "test-operator",
    OPENSTEER_OPERATOR_REASON: "test request",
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

  it("checks the public service before setting positive signup capacity", async () => {
    const change = (places: string) => ["browser-only", "signup", "open", places, "5", "v1"];
    const settings = { ...env, OPENSTEER_ACCOUNT_WORKSPACE_API: "1" };
    const load = vi.fn(async () => ({
      apiVersion: 1,
      open: async () => ({ ...provider, publicBrowserController: async () => ({}) }),
    }));
    await expect(operateCloudComputers(change("2"), env)).rejects.toMatchObject({
      code: "conflict",
    });
    expect(await operateCloudComputers(change("0"), settings, load)).toMatchObject({
      places: 0,
      publicOpen: true,
    });
    expect(load).not.toHaveBeenCalled();
    expect(await operateCloudComputers(change("2"), settings, load)).toMatchObject({
      places: 2,
      perHour: 5,
    });
    expect(load).toHaveBeenCalledOnce();
    expect(operatorAction(change("2"))).toBe("browser-only signup open 2 5");
    expect(
      operatorAction(["browser-only", "signup", "closed", "0", "3", "v2", "--drop-waiting=4"]),
    ).toBe("browser-only signup closed 0 3 --drop-waiting=4");
  });

  it("keeps only the action and opaque target from the command", () => {
    for (const read of [
      "list",
      "show",
      "egress-list",
      "invitations",
      "backup-list",
      "lease-show",
      "home-releases",
      "checkout-list",
      "browser-only list",
    ])
      expect(operatorAction(read.split(" "))).toBeUndefined();
    expect(operatorAction(["give", "someone@example.test", "someone@example.test"])).toBe("give");
    expect(operatorAction(["browser-only", "invite", "14", "@/private/file"])).toBe(
      "browser-only invite",
    );
    expect(operatorAction(["backup-add", "/private/settings"])).toBe("backup-add");
    expect(operatorAction(["home-release-hold", "1.2.3", "a report"])).toBe(
      "home-release-hold 1.2.3",
    );
  });

  it("leaves reads alone and says once when operator details are missing", async () => {
    const { id } = await f.cloud.give((await f.createAccount()).id);
    const absent = { ...env, OPENSTEER_OPERATOR_ID: "", OPENSTEER_OPERATOR_REASON: " " };
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await operateCloudComputers(["show", id], absent);
      expect(warning).not.toHaveBeenCalled();
      await operateCloudComputers(["suspend", id, "owner request"], absent);
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("not given"));
      expect(await f.cloud.operatorShow(id)).toMatchObject({ state: "suspended" });
      const rows = await f.database
        .selectFrom("cloudComputerOperatorActions")
        .select(["actor", "action", "reason"])
        .where("action", "in", [`show ${id}`, `suspend ${id}`])
        .execute();
      expect(rows).toEqual([{ actor: "not given", action: `suspend ${id}`, reason: "not given" }]);
    } finally {
      warning.mockRestore();
    }
  });

  it("allows only a release hold when its record cannot be written", async () => {
    const { id } = await f.cloud.give((await f.createAccount()).id);
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await f.database.transaction().execute(async (tx) => {
        await sql`lock table public.cloud_computer_operator_actions in share mode`.execute(tx);
        await expect(operateCloudComputers(["suspend", id, "test"], env)).rejects.toMatchObject({
          code: "55P03",
        });
        await operateCloudComputers(["home-release-hold", "1.2.3", "pause"], env);
      });
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("could not be recorded"));
      expect(await f.cloud.operatorShow(id)).toMatchObject({ state: "active" });
      expect(
        await f.database
          .selectFrom("homeReleases")
          .select("state")
          .where("version", "=", "1.2.3")
          .executeTakeFirstOrThrow(),
      ).toEqual({ state: "held" });
    } finally {
      warning.mockRestore();
    }
  });

  it("records only who, what, when and why before a change", async () => {
    const person = await f.createAccount();
    const { id } = await f.cloud.give(person.id);
    const actor = `operator-${randomUUID()}`;
    const reason = "support request 42";
    const by = { ...env, OPENSTEER_OPERATOR_ID: actor, OPENSTEER_OPERATOR_REASON: reason };
    const suspend = ["suspend", id, "private message to the owner"];
    await operateCloudComputers(suspend, by);
    await operateCloudComputers(["show", id], by);
    await expect(
      operateCloudComputers(["browser-take-over", id, randomUUID(), "private-key"], by),
    ).rejects.toMatchObject({ code: "conflict" });
    const read = () =>
      f.database
        .selectFrom("cloudComputerOperatorActions")
        .selectAll()
        .where("actor", "=", actor)
        .orderBy("action")
        .execute();
    const rows = await read();
    expect(rows).toEqual(
      ["browser-take-over", "suspend"].map((verb) => ({
        actor,
        action: `${verb} ${id}`,
        actedAt: expect.any(Date),
        reason,
      })),
    );
    await expect(
      f.database.deleteFrom("cloudComputerOperatorActions").where("actor", "=", actor).execute(),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await read()).toEqual(rows);
  });

  it("warns about the invitation address before giving or creating an Account", async () => {
    const warning = "Opensteer's first invitations go to personal Gmail and iCloud addresses";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("before the gift");
    });
    try {
      const email = `gift-${randomUUID()}@example.test`;
      await expect(operateCloudComputers(["give", email, email], env)).rejects.toThrow(
        "before the gift",
      );
      expect(warn).toHaveBeenCalledWith(warning);
      expect(
        await f.database.selectFrom("users").select("id").where("email", "=", email).execute(),
      ).toEqual([]);
      const person = await f.createAccount();
      expect(await f.cloud.browserOnly.giftWarning(person.id)).toEqual(warning);
      for (const host of ["Gmail.com", "googlemail.com", "icloud.com", "me.com", "mac.com"])
        expect(await f.cloud.browserOnly.giftWarning(`friend@${host}`)).toBeUndefined();
    } finally {
      warn.mockRestore();
    }
  });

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
