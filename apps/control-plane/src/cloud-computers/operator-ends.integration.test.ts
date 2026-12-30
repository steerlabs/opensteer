import { expect, it } from "vitest";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import {
  cloudComputerOperatorUsage,
  operatorAction,
  runCloudComputerOperator,
} from "./operator.js";
import { billingLapseKeptMilliseconds } from "./store.js";

integration("operator reminders for given computers", () => {
  const f = cloudComputerFixture({ sales: "closed", snapshotCapacity: 10 });
  const { cloud, database } = f;
  const run = (...args: string[]) => runCloudComputerOperator(cloud, args);
  const list = () => run("browser-only", "list");
  const none = { giftsToTakeBack: [], giftsToDelete: [] };
  const give = async () => {
    const account = await f.createAccount();
    const { id } = await cloud.give(account.id);
    const end = (endsAt: Date | null) =>
      database
        .updateTable("admissions")
        .set({ endsAt })
        .where("what", "=", "computer")
        .where("accountId", "=", account.id)
        .execute();
    const row = () =>
      database
        .selectFrom("cloudComputers")
        .selectAll()
        .where("id", "=", id)
        .executeTakeFirstOrThrow();
    const move = async (leftAt: Date) => {
      f.now = leftAt;
      await database
        .updateTable("cloudComputers")
        .set({ state: "suspended", leftAt, billingStatus: "canceled", billingLapsedAt: leftAt })
        .where("id", "=", id)
        .execute();
    };
    return { id, account, address: account.id + "@example.test", end, row, move };
  };

  it("gives mail dates before the reminder window without offering a command", async () => {
    const { id, address, end, row } = await give();
    const endsAt = new Date("2030-03-04T18:00:00Z");
    await end(endsAt);
    const before = await row();
    const dates = {
      computerId: id,
      address,
      endsAt,
      takeBackAt: new Date("2030-03-05T00:00:00Z"),
      takenBackAt: null,
      earliestDeleteAt: new Date("2030-04-04T00:00:00Z"),
      deleteAt: null,
      held: false,
    };
    for (const at of ["2030-01-15T00:00:00Z", "2030-02-18T09:00:00Z", "2030-02-18T18:00:00Z"]) {
      f.now = new Date(at);
      const result = await list();
      expect(result).toMatchObject({
        ...none,
        asOf: f.now,
        endingSoon: f.now.getUTCHours() === 18 ? [{ address, endsAt }] : [],
      });
      expect(result).toHaveProperty("giftDates", [dates]);
    }
    expect(await row()).toEqual(before);
    await run("suspend", id, "Waiting for delivery");
    expect(await list()).toHaveProperty("giftDates", [{ ...dates, held: true }]);
    await end(new Date("2030-03-12T18:00:00Z"));
    expect(await list()).toMatchObject({
      ...none,
      endingSoon: [],
      giftDates: [{ held: true, earliestDeleteAt: new Date("2030-04-12T00:00:00Z") }],
    });
  });

  it("distinguishes a projection from the recorded date throughout a file request", async () => {
    const { id, end, move } = await give();
    await end(new Date("2030-03-04T18:00:00Z"));
    await move(new Date("2030-02-15T10:00:00Z"));
    const takenBackAt = new Date("2030-03-05T22:30:59.999Z");
    const deleteAt = new Date("2030-04-04T22:30:59.999Z");
    f.now = takenBackAt;
    expect(await list()).toMatchObject({
      giftDates: [{ earliestDeleteAt: deleteAt, deleteAt: null, takenBackAt: null }],
      giftsToTakeBack: [{ earliestDeleteAt: deleteAt }],
      giftsToDelete: [],
    });
    await run("take-back", id);
    f.now = new Date("2030-03-20T10:00:00Z");
    const recorded = { computerId: id, takenBackAt, deleteAt, earliestDeleteAt: null };
    expect(await list()).toMatchObject({ ...none, giftDates: [{ ...recorded, held: false }] });
    await run("suspend", id, "Waiting for delivery");
    f.now = new Date("2030-04-05T10:00:00Z");
    expect(await list()).toMatchObject({ ...none, giftDates: [{ ...recorded, held: true }] });
    await end(new Date("2030-03-12T18:00:00Z"));
    expect(await list()).toMatchObject({
      ...none,
      giftDates: [{ ...recorded, held: true, deleteAt: new Date("2030-04-12T00:00:00Z") }],
    });
  });

  it("keeps the later take-back recorded before an upgrade without an admission", async () => {
    const { id, account, row } = await give();
    await database.deleteFrom("admissions").where("accountId", "=", account.id).execute();
    f.now = new Date("2030-03-01T08:00:00Z");
    await run("take-back", id);
    // Only the time of the repeat survived on this older computer.
    const takenBackAt = new Date("2030-03-30T08:00:00Z");
    await database
      .updateTable("cloudComputers")
      .set({ takenBackAt })
      .where("id", "=", id)
      .execute();
    const deleteAt = new Date("2030-04-29T08:00:00Z");
    f.now = new Date("2030-03-31T08:00:00Z");
    await run("take-back", id);
    expect((await row()).takenBackAt).toEqual(takenBackAt);
    expect(await list()).toMatchObject({
      ...none,
      giftDates: [{ computerId: id, endsAt: null, takeBackAt: null, takenBackAt, deleteAt }],
    });
    f.now = new Date(+deleteAt - 1);
    expect(await list()).toMatchObject(none);
    f.now = deleteAt;
    expect(await list()).toMatchObject({ giftsToDelete: [{ computerId: id, deleteAt }] });
    expect(cloudComputerOperatorUsage).toContain("Older records can show a later take-back");
  });

  it("shows the last UTC day, then the time overdue, without touching the gift", async () => {
    const { id, address, end, row } = await give();
    const endsAt = new Date("2030-03-04T18:00:00Z");
    const takeBackAt = new Date("2030-03-05T00:00:00Z");
    await end(endsAt);
    const before = await row();
    expect(operatorAction(["browser-only", "list"])).toBeUndefined();
    f.now = new Date("2030-03-03T23:59:59.999Z");
    expect(await list()).toMatchObject({ ...none, endingSoon: [{ address, endsAt }] });
    const notice = {
      address,
      computerId: id,
      endsAt,
      takeBackAt,
      earliestDeleteAt: new Date("2030-04-04T00:00:00Z"),
      command: "take-back " + id,
    };
    for (const at of ["2030-03-04T00:00:00Z", "2030-03-04T23:59:59.999Z"]) {
      f.now = new Date(at);
      expect(await list()).toMatchObject({
        giftsToTakeBack: [{ ...notice, overdueSince: null }],
        giftsToDelete: [],
      });
    }
    f.now = takeBackAt;
    expect(await list()).toMatchObject({
      giftsToTakeBack: [{ ...notice, overdueSince: takeBackAt }],
    });
    f.now = new Date("2030-03-09T11:00:00Z");
    expect(await list()).toMatchObject({
      giftsToTakeBack: [
        { ...notice, overdueSince: takeBackAt, earliestDeleteAt: new Date("2030-04-08T11:00:00Z") },
      ],
    });
    expect(await row()).toEqual(before);
    await end(new Date("2030-09-01T00:00:00Z"));
    expect(await list()).toMatchObject(none);
    await end(null);
    expect(await list()).toMatchObject(none);
  });

  it("counts thirty days from the first take-back, including a late one, and clears on give", async () => {
    const { id, address, account, end, row } = await give();
    const endsAt = new Date("2030-01-02T00:00:00Z");
    await end(endsAt);
    const stoppedAt = new Date("2030-01-06T17:24:35Z");
    f.now = stoppedAt;
    await run("take-back", id);
    expect(await list()).toMatchObject({ ...none, endingSoon: [] });
    const deleteAt = new Date(+stoppedAt + billingLapseKeptMilliseconds);
    f.now = new Date(+deleteAt - 1);
    await run("take-back", id);
    expect(await list()).toMatchObject(none);
    f.now = deleteAt;
    const before = await row();
    const notice = { address, computerId: id, stoppedAt, deleteAt, command: "delete " + id };
    expect(await list()).toMatchObject({ giftsToTakeBack: [], giftsToDelete: [notice] });
    expect(await row()).toEqual(before);
    await run("give", account.id);
    expect(await list()).toMatchObject(none);
  });

  it("keeps both reminders when the owner has paused the computer", async () => {
    const { id, account, end } = await give();
    const takeBackAt = new Date("2030-01-04T00:00:00Z");
    await end(new Date("2030-01-03T00:00:00Z"));
    f.now = new Date("2030-01-01T08:00:00Z");
    await cloud.mutate(id, "suspend", account.id);
    f.now = takeBackAt;
    const deleteAt = new Date(+takeBackAt + billingLapseKeptMilliseconds);
    expect(await list()).toMatchObject({
      giftsToTakeBack: [{ computerId: id, takeBackAt, earliestDeleteAt: deleteAt }],
      giftsToDelete: [],
    });
    await run("take-back", id);
    f.now = new Date(+deleteAt - 1);
    expect(await list()).toMatchObject(none);
    f.now = deleteAt;
    expect(await list()).toMatchObject({ giftsToDelete: [{ computerId: id, deleteAt }] });
  });

  it.each([
    ["more than a month before", "2030-01-15T08:00:00Z", "2030-04-04T00:00:00Z"],
    ["before", "2030-02-15T08:00:00Z", "2030-04-04T00:00:00Z"],
    ["after", "2030-03-09T08:00:00Z", "2030-04-08T08:00:00Z"],
    ["both before and after", "2030-03-09T08:00:00Z", "2030-04-08T08:00:00Z"],
  ])("keeps thirty days when the owner moves %s the end of free use", async (when, moved, due) => {
    const { id, account, end, row, move } = await give();
    await end(new Date("2030-03-04T18:00:00Z"));
    if (when === "both before and after") {
      await move(new Date("2030-01-15T08:00:00Z"));
      f.now = new Date("2030-02-01T08:00:00Z");
      await cloud.mutate(id, "resume", account.id);
      expect(await row()).toMatchObject({ leftAt: null, billingLapsedAt: null });
    }
    const stoppedAt = new Date(moved);
    const takeBackAt = new Date("2030-03-05T00:00:00Z");
    const deleteAt = new Date(due);
    await move(stoppedAt);
    f.now = new Date(Math.max(+takeBackAt, +stoppedAt));
    const before = await row();
    expect.soft(await list()).toMatchObject({
      giftsToTakeBack: [{ computerId: id, takeBackAt, earliestDeleteAt: deleteAt }],
      giftsToDelete: [],
    });
    expect(await row()).toEqual(before);
    await run("take-back", id);
    f.now = new Date(+deleteAt - 1);
    await run("take-back", id);
    expect.soft(await list()).toMatchObject(none);
    f.now = deleteAt;
    expect.soft(await list()).toMatchObject({
      giftsToTakeBack: [],
      giftsToDelete: [{ computerId: id, stoppedAt, deleteAt, command: "delete " + id }],
    });
  });

  it("keeps the whole last free UTC day when a gift is taken back early", async () => {
    const { id, end } = await give();
    await end(new Date("2030-03-04T18:00:00Z"));
    f.now = new Date("2030-02-03T08:00:00Z");
    await run("take-back", id);
    f.now = new Date("2030-04-03T23:59:59.999Z");
    expect(await list()).toMatchObject(none);
    f.now = new Date("2030-04-04T00:00:00Z");
    expect(await list()).toMatchObject({ giftsToDelete: [{ computerId: id, deleteAt: f.now }] });
  });

  it("keeps the full period after a late take-back and any later extension", async () => {
    const { id, end, move } = await give();
    await end(new Date("2030-03-04T18:00:00Z"));
    await move(new Date("2030-02-15T08:00:00Z"));
    f.now = new Date("2030-03-10T15:00:00Z");
    const firstDue = new Date("2030-04-09T15:00:00Z");
    expect.soft(await list()).toMatchObject({ giftsToTakeBack: [{ earliestDeleteAt: firstDue }] });
    await run("take-back", id);
    f.now = new Date(+firstDue - 1);
    expect.soft(await list()).toMatchObject(none);
    f.now = firstDue;
    expect.soft(await list()).toMatchObject({
      giftsToDelete: [{ computerId: id, deleteAt: firstDue }],
    });
    await end(new Date("2030-03-12T18:00:00Z"));
    expect(await list()).toMatchObject(none);
    f.now = new Date("2030-04-12T00:00:00Z");
    expect(await list()).toMatchObject({ giftsToDelete: [{ computerId: id, deleteAt: f.now }] });
  });

  it("lists a taken-back gift that predates computer admissions", async () => {
    const { id, address, account, row } = await give();
    await database.deleteFrom("admissions").where("accountId", "=", account.id).execute();
    const stoppedAt = new Date("2030-03-01T08:00:00Z");
    f.now = stoppedAt;
    expect(await list()).toMatchObject({ ...none, endingSoon: [] });
    await run("take-back", id);
    const deleteAt = new Date("2030-03-31T08:00:00Z");
    f.now = new Date(+deleteAt - 1);
    expect(await list()).toMatchObject(none);
    f.now = deleteAt;
    const before = await row();
    const notice = { address, computerId: id, stoppedAt, deleteAt, command: "delete " + id };
    expect(await list()).toMatchObject({ giftsToTakeBack: [], giftsToDelete: [notice] });
    await database
      .insertInto("admissions")
      .values({
        email: address,
        accountId: account.id,
        what: "browser",
        endsAt: new Date("2031-01-01"),
      })
      .execute();
    expect(await list()).toMatchObject({ giftsToTakeBack: [], giftsToDelete: [notice] });
    expect(await row()).toEqual(before);
  });

  it("leaves separate holds and deleted computers out of both lists", async () => {
    const held = await give();
    const stopped = await give();
    const removed = await give();
    const ended = await give();
    const expires = new Date("2030-01-01T00:00:00Z");
    for (const gift of [held, stopped, removed, ended]) await gift.end(expires);
    f.now = new Date("2030-01-02T00:00:00Z");
    await run("suspend", held.id, "Usage review");
    await database
      .updateTable("cloudComputers")
      .set({ state: "suspended", accountStopped: true })
      .where("id", "=", stopped.id)
      .execute();
    await run("delete", removed.id);
    await run("take-back", ended.id);
    f.now = new Date(+f.now + billingLapseKeptMilliseconds);
    expect(await list()).toMatchObject({
      giftsToTakeBack: [],
      giftsToDelete: [{ computerId: ended.id }],
    });
    await run("delete", ended.id);
    expect(await list()).toMatchObject({
      ...none,
      giftDates: [{ held: true }, { held: true }],
    });
  });

  it("keeps a separate hold on a taken-back gift and ignores a paid replacement", async () => {
    const held = await give();
    const paid = await give();
    f.now = new Date("2030-02-03T00:00:00Z");
    await held.end(new Date("2030-02-02T00:00:00Z"));
    await paid.end(f.now);
    await run("take-back", held.id);
    await run("suspend", held.id, "Open file request");
    await database
      .updateTable("cloudComputers")
      .set({ stripeSubscriptionId: "sub_paid" })
      .where("id", "=", paid.id)
      .execute();
    f.now = new Date(+f.now + billingLapseKeptMilliseconds);
    expect(await list()).toMatchObject({ ...none, endingSoon: [] });
    expect(await list()).toMatchObject({ giftDates: [{ computerId: held.id, held: true }] });
    await run("unsuspend", held.id);
    expect(await list()).toMatchObject({ giftsToDelete: [{ computerId: held.id }] });
  });
});
