import { randomUUID } from "node:crypto";
import { homeKeepsBrowsersHeader } from "@opensteer/control-plane-protocol/browser-exit";
import { sql } from "kysely";
import { createId } from "@opensteer/core";
import { beforeEach, expect, it, vi } from "vitest";
import { insertMacDeployment } from "../main-computer/main-computer.test-support.js";
import {
  allocationKey,
  controllerBodies,
  issueCloudBrowser,
  type ControllerRequest,
} from "./cloud-browser.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";

integration("Several cloud browsers of one computer", () => {
  const controller = vi.fn(async (call: ControllerRequest): Promise<unknown> => {
    if (call.path === "/exit") return { exit: call.body.exit, applies: "next-start", version: 1 };
    if (call.path === "/exit/read") return { exit: null, version: 1 };
    if (call.path === "/end") return { ended: true };
    if (call.path === "/close") return { closed: true, ms: 1 };
    if (call.path === "/first" && call.body.agentWho) return { provisioned: true };
    return { url: `https://browsers.example/${"browser" in call.body ? call.body.browser : ""}` };
  });
  const source = vi.fn<() => Promise<{ accountId: string; deploymentId: string }>>();
  const f = cloudComputerFixture({
    workspaces: {
      browserSourceOwner: source,
      views: async () => new Map(),
      change: async () => {},
      browserController: controller,
      deviceExit: true,
    },
  });
  const { cloud, database: db } = f;
  const { browsers } = cloud;

  beforeEach(() => {
    controller.mockClear();
  });

  async function home() {
    const { id, account } = await f.buy();
    const { host, credential } = await insertMacDeployment(db, account.id);
    const { deploymentId } = host;
    const issue = () =>
      db.transaction().execute(async (tx) => {
        await tx
          .updateTable("cloudComputers")
          .set({ deploymentId, bootCompletedAt: f.now, bootstrapReceiptAt: f.now })
          .where("id", "=", id)
          .execute();
        await issueCloudBrowser(tx, id, deploymentId);
      });
    await issue();
    await cloud.fleetEgress.import({
      endpointId: randomUUID(),
      username: "example",
      password: "dummy",
      country: "US",
      requiresCleartextAuth: false,
    });
    const main = (await browsers.placement(deploymentId))!.browserId;
    const second = "x-" + randomUUID();
    const add = () =>
      db
        .insertInto("cloudComputerBrowsers")
        .values({
          browser: second,
          allocation: randomUUID(),
          computerId: id,
          deploymentId,
          state: "first",
          main: false,
        })
        .execute();
    const ask = async (action: string, body: object = {}, headers = {}) =>
      (
        await f.http({
          method: "POST",
          url: `/v1/cloud-computers/browser/${action}`,
          headers: { authorization: `Bearer ${credential}`, ...headers },
          payload: body,
        })
      ).json();
    return { id, account, deploymentId, main, second, add, issue, ask };
  }
  const person = () => ({
    deviceSessionId: randomUUID(),
    grantId: null,
    signedInAt: f.now.toISOString(),
    expiresAt: new Date(+f.now + 60 * 60_000).toISOString(),
  });
  const url = (browser: string) => ({ url: `https://browsers.example/${browser}` });
  const asked = (path: ControllerRequest["path"]) =>
    controller.mock.calls
      .map(([call]) => call)
      .filter((call) => call.path === path)
      .map((call) => ("browser" in call.body ? call.body.browser : ""));
  async function pass() {
    const { rows } = await sql<{ now: Date }>`select clock_timestamp() as now`.execute(db);
    f.now = new Date(Math.max(+f.now, +rows[0]!.now) + 2000);
    await browsers.drain();
  }
  const lists = { [homeKeepsBrowsersHeader]: "1" };

  it("tells only a Home that keeps a list of a second browser", async () => {
    const h = await home();
    const before = await h.ask("placement");
    expect(before).toEqual({ hosted: { browserId: h.main }, deviceExit: true });
    // One that keeps a list hears one while there is one.
    expect(await h.ask("placement", {}, lists)).toEqual({
      ...before,
      browsers: [{ browserId: h.main, main: true, name: "Personal", colour: 0 }],
      room: 0,
    });
    await h.add();
    expect(await h.ask("placement")).toEqual(before);
    expect(await h.ask("placement", {}, { [homeKeepsBrowsersHeader]: "0" })).toEqual(before);
    expect(await h.ask("placement", {}, lists)).toEqual({
      ...before,
      browsers: [
        { browserId: h.main, main: true, name: "Personal", colour: 0 },
        { browserId: h.second, main: false, colour: expect.any(Number) },
      ],
      room: 0,
    });
    // The same Opensteer coming back finds both, and gets no third.
    await h.issue();
    expect(await browsers.list(h.deploymentId)).toHaveLength(2);
  });

  it("opens the one it is asked for, the main one without a name, and never somebody else’s", async () => {
    const [h, other] = [await home(), await home()];
    await h.add();
    await other.add();
    // An app of the person's own has no list yet: it is told of the main one.
    const forApp = () => browsers.ofAccount(h.account.id);
    expect(await h.ask("open", { ...person(), browserId: h.second })).toEqual(url(h.second));
    expect(await forApp()).toMatchObject({ usable: true, opened: false });
    expect(await h.ask("open", person())).toEqual(url(h.main));
    expect(await forApp()).toMatchObject({ usable: true, opened: true });
    expect(await h.ask("agent")).toEqual(url(h.main));
    expect(await h.ask("agent", { browserId: h.second })).toEqual(url(h.second));
    // Both go out where the computer does.
    const logins = controller.mock.calls.flatMap(([call]) =>
      "login" in call.body && call.body.login ? [call.body.login.proxy] : [],
    );
    expect(new Set(logins).size).toBe(1);
    controller.mockClear();
    for (const browserId of [other.main, other.second, randomUUID()]) {
      expect(await h.ask("open", { ...person(), browserId })).toEqual({ closed: true });
      expect(await h.ask("agent", { browserId })).toEqual({ closed: true });
      expect(await h.ask("exit/read", { browserId })).toHaveProperty("error");
    }
    expect(controller).not.toHaveBeenCalled();
    expect(await h.ask("exit/read", { browserId: h.second })).toMatchObject({
      browserId: h.second,
    });
  });

  it("ends a person, and the agents, in both", async () => {
    const h = await home();
    await h.add();
    const [stays, goes] = [person(), person()];
    for (const who of [stays, goes])
      for (const browserId of [h.main, h.second])
        expect(await h.ask("open", { ...who, browserId })).toEqual(url(browserId));
    await h.ask("agent", { browserId: h.second });
    expect(await h.ask("end", { deviceSessionId: goes.deviceSessionId })).toEqual({ queued: true });
    await pass();
    expect(asked("/end").sort()).toEqual([h.main, h.second].sort());
    for (const browserId of [h.main, h.second]) {
      expect(await h.ask("open", { ...goes, browserId })).toEqual({ signedOut: true });
      expect(await h.ask("open", { ...stays, browserId })).toEqual(url(browserId));
    }
    controller.mockClear();
    await h.ask("end", { deviceSessionId: null });
    await pass();
    expect(asked("/end").sort()).toEqual([h.main, h.second].sort());
    // Agents may come back; the person who signed out everywhere may not.
    expect(await h.ask("agent", { browserId: h.second })).toEqual(url(h.second));
    controller.mockClear();
    await f.directory.revokeAccountSessions(h.account.id);
    await pass();
    expect(asked("/end").sort()).toEqual([h.main, h.second].sort());
    for (const browserId of [h.main, h.second])
      expect(await h.ask("open", { ...stays, browserId })).toEqual({ signedOut: true });
  });

  it("holds both for a payment and erases both with the computer", async () => {
    const h = await home();
    await h.add();
    const who = person();
    for (const browserId of [h.main, h.second])
      expect(await h.ask("open", { ...who, browserId })).toEqual(url(browserId));
    const set = (values: object) =>
      db.updateTable("cloudComputers").set(values).where("id", "=", h.id).execute();
    await set({ billingStatus: "past_due" });
    for (const browserId of [h.main, h.second])
      expect(await h.ask("open", { ...who, browserId })).toEqual({ closed: true });
    // Kept, and still the Home's.
    expect(await h.ask("placement", {}, lists)).toMatchObject({
      browsers: [{ browserId: h.main }, { browserId: h.second }],
    });
    await pass();
    expect(asked("/end").sort()).toEqual([h.main, h.second].sort());
    await set({ billingStatus: "active" });
    for (const browserId of [h.main, h.second])
      expect(await h.ask("open", { ...who, browserId })).toEqual(url(browserId));
    await set({ deletionRequestedAt: f.now, vmDestroyedAt: f.now, backupsUnreadableAt: f.now });
    // Erased with its computer, and not at the person's word for this one.
    const { browsers } = await h.ask("placement", {}, lists);
    expect(browsers).toMatchObject([{ browserId: h.second, erased: true }]);
    expect(browsers[0]).not.toHaveProperty("erasedByPerson");
    const gone = () =>
      db
        .selectFrom("cloudComputers")
        .select("tombstonedAt")
        .where("id", "=", h.id)
        .executeTakeFirstOrThrow();
    // Not deleted before the last disk is.
    controller.mockImplementationOnce(async () => ({ waiting: "closing" }));
    await pass();
    expect((await gone()).tombstonedAt).toBeNull();
    await pass();
    expect(new Set(asked("/close"))).toEqual(new Set([h.main, h.second]));
    expect((await gone()).tombstonedAt).not.toBeNull();
  });

  const rowsOf = (computer: string) =>
    db
      .selectFrom("cloudComputerBrowsers")
      .select(["browser", "main", "state", "name"])
      .where("computerId", "=", computer as never)
      .orderBy("createdAt")
      .execute();
  const limit = (id: string, n: number | string) =>
    runCloudComputerOperator(cloud, ["browser-limit", id, String(n)]);
  const key = () => randomUUID();

  it("makes as many as the limit says, once for each key, and opens each under its own name", async () => {
    const h = await home();
    const make = (body: object) => h.ask("make", body);
    // Everybody's limit is one.
    expect(await make({ key: key(), name: "Work" })).toEqual({ noRoom: true, limit: 1 });
    for (const bad of [0, 9, "two"]) await expect(limit(h.id, bad)).rejects.toThrow();
    expect(await limit(h.id, 3)).toEqual({ limit: 3 });
    const asking = { key: key(), name: "  Work  " };
    // The same request, many times and at once.
    const answers = await Promise.all(Array.from({ length: 6 }, () => make(asking)));
    const { browser } = answers[0]!;
    expect(browser).toEqual({
      browserId: expect.stringMatching(/^x-[0-9a-f-]{36}$/u),
      main: false,
      name: "Work",
    });
    // Only the one that made it says so.
    expect(answers.filter((answer) => "made" in answer)).toEqual([{ browser, made: true }]);
    for (const answer of answers) expect(answer).toMatchObject({ browser });
    // Two different ones at once, with room for one.
    const both = await Promise.all([
      make({ key: key(), name: "Shop" }),
      make({ key: key(), name: "Shop" }),
    ]);
    expect(both.filter((answer) => "browser" in answer)).toHaveLength(1);
    expect(both).toContainEqual({ noRoom: true, limit: 3 });
    expect(await rowsOf(h.id)).toHaveLength(3);
    // A repeat is no new one, also when there is no room any more.
    expect(await make(asking)).toEqual({ browser });
    expect(await h.ask("placement", {}, lists)).toMatchObject({
      browsers: [{ browserId: h.main }, { name: "Work" }, { name: "Shop" }],
      room: 0,
    });
    // Nothing is made at the browser service before somebody opens it.
    expect(controller).not.toHaveBeenCalled();
    expect(await h.ask("open", { ...person(), browserId: browser.browserId })).toEqual(
      url(browser.browserId),
    );
    expect(asked("/first")).toEqual([browser.browserId]);
    // Lowering the limit erases none, and lets nobody make one.
    await limit(h.id, 1);
    expect(await h.ask("placement", {}, lists)).toMatchObject({
      browsers: [{}, {}, {}],
      room: 0,
    });
    expect(await make({ key: key(), name: "More" })).toEqual({ noRoom: true, limit: 1 });
    // What makes no sense is refused, and so is a Cloud Computer that cannot be used.
    for (const bad of [
      { key: "short", name: "Work" },
      { key: key(), name: " " },
      { key: key(), name: "two\nlines" },
      { key: key(), name: "x".repeat(121) },
      { name: "Work" },
    ])
      expect(await make(bad)).toHaveProperty("error");
    await limit(h.id, 8);
    await db
      .updateTable("cloudComputers")
      .set({ billingStatus: "past_due" })
      .where("id", "=", h.id)
      .execute();
    expect(await make({ key: key(), name: "Late" })).toEqual({ closed: true });
  });

  it("lets no further browser be without the mark, and no main one with it", async () => {
    const h = await home();
    const put = (browser: string, main: boolean) =>
      db
        .insertInto("cloudComputerBrowsers")
        .values({
          browser,
          allocation: randomUUID(),
          computerId: h.id,
          deploymentId: h.deploymentId,
          state: "closed",
          main,
          closedAt: f.now,
          closeMs: 0,
        })
        .execute();
    // Apps up to 0.2.97 would take its pages for the main browser's.
    await expect(put(randomUUID(), false)).rejects.toThrow("cloud_browser_mark");
    await expect(put("x-" + randomUUID(), true)).rejects.toThrow("cloud_browser_mark");
  });

  it("names one of the Home’s own, and nobody else’s", async () => {
    const [h, other] = [await home(), await home()];
    await h.add();
    await other.add();
    const name = (browserId: string, name: string) => h.ask("name", { browserId, name });
    expect(await name(h.main, "Personal")).toEqual({
      browser: { browserId: h.main, main: true, name: "Personal" },
    });
    expect(await name(h.second, "Work")).toEqual({
      browser: { browserId: h.second, main: false, name: "Work" },
    });
    expect(await h.ask("placement", {}, lists)).toMatchObject({
      browsers: [{ name: "Personal" }, { name: "Work" }],
    });
    for (const browserId of [other.main, other.second, "x-" + randomUUID()])
      expect(await name(browserId, "Mine")).toEqual({ closed: true });
    expect((await rowsOf(other.id)).map((row) => row.name)).toEqual([null, null]);
  });

  it("erases a further browser at its Home’s word, and says when nothing of it is left", async () => {
    const [h, other] = [await home(), await home()];
    await other.add();
    await limit(h.id, 2);
    const asking = { key: key(), name: "Work" };
    const { browser } = await h.ask("make", asking);
    const { browserId } = browser;
    const who = person();
    for (const id of [h.main, browserId])
      expect(await h.ask("open", { ...who, browserId: id })).toEqual(url(id));
    const erase = (id: string) => h.ask("erase", { browserId: id });
    // Never the main one, and nobody else's.
    expect(await erase(h.main)).toHaveProperty("error");
    expect(await erase(other.second)).toEqual({ closed: true });
    expect((await rowsOf(other.id)).map((row) => row.state)).toEqual(["first", "first"]);

    expect(await erase(browserId)).toEqual({ erasing: true });
    expect(await h.ask("open", { ...who, browserId })).toEqual({ closed: true });
    expect(await h.ask("agent", { browserId })).toEqual({ closed: true });
    expect(await h.ask("name", { browserId, name: "Again" })).toEqual({ closed: true });
    // The browser service has not done it yet.
    controller.mockImplementationOnce(async () => ({ waiting: "closing" }));
    await pass();
    expect(await erase(browserId)).toEqual({ erasing: true });
    await pass();
    expect(new Set(asked("/close"))).toEqual(new Set([browserId]));
    expect(await erase(browserId)).toEqual({ erased: true });
    // It stays on the list as erased, takes no room, and its key makes no new one. The list also
    // says that it was the person: they still have the computer.
    const erased = { browserId, main: false, name: "Work", erased: true };
    expect(await h.ask("placement", {}, lists)).toMatchObject({
      browsers: [
        { browserId: h.main, main: true },
        { ...erased, erasedByPerson: true },
      ],
      room: 1,
    });
    expect(await h.ask("make", asking)).toEqual({ browser: erased });
    expect(await h.ask("open", { ...who, browserId: h.main })).toEqual(url(h.main));
    // One that nobody ever opened has nothing to erase.
    const unopened = (await h.ask("make", { key: key(), name: "Shop" })).browser.browserId;
    controller.mockClear();
    expect(await erase(unopened)).toEqual({ erased: true });
    await pass();
    expect(asked("/close")).toEqual([]);
  });

  it("gives a person’s computer to the main browser only", async () => {
    const h = await home();
    await h.add();
    const device = { deviceId: createId("device"), expectedRevision: 0 };
    const publicKey = Buffer.alloc(32, 1).toString("base64");
    const enable = (browserId: string) => h.ask("device", { browserId, ...device, publicKey });
    expect(await enable(h.second)).toMatchObject({
      error: { message: "Only the main browser can use a computer’s connection" },
    });
    expect(JSON.stringify(await enable(h.main))).not.toContain("Only the main browser");
    const set = (browserId: string) =>
      h.ask("exit/set", {
        browserId,
        expectedVersion: 0,
        setting: { kind: "device", deviceId: device.deviceId, revision: 1 },
      });
    expect(await set(h.second)).toMatchObject({
      error: { message: "Only the main browser can use a computer’s connection" },
    });
  });

  it("takes a browser over in place of the main one and leaves the other alone", async () => {
    const h = await home();
    await h.add();
    expect(await h.ask("open", { ...person(), browserId: h.second })).toEqual(url(h.second));
    await runCloudComputerOperator(cloud, ["suspend", h.id, "Its browser is on its way"]);
    source.mockResolvedValue({ accountId: h.account.id, deploymentId: h.deploymentId });
    const arriving = randomUUID();
    const { key } = await browsers.takeOver(h.id, arriving);
    const { allocation } = await db
      .selectFrom("cloudComputerBrowsers")
      .select("allocation")
      .where("browser", "=", h.main)
      .executeTakeFirstOrThrow();
    expect(key).toBe(allocationKey(allocation));
    await browsers.takeOver(h.id, arriving, key);
    expect(await browsers.list(h.deploymentId)).toEqual([
      { browserId: arriving, main: true, name: "Personal", colour: 0 },
      { browserId: h.second, main: false, colour: expect.any(Number) },
    ]);
    expect(
      controllerBodies["/first"].parse(
        controller.mock.calls.find(([call]) => call.path === "/first")![0].body,
      ).browser,
    ).toBe(h.second);
  });
});
