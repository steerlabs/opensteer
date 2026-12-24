import { randomUUID } from "node:crypto";
import { homeKeepsBrowsersHeader } from "@opensteer/control-plane-protocol/browser-exit";
import { sql } from "kysely";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { insertMacDeployment } from "../main-computer/main-computer.test-support.js";
import {
  allocationKey,
  controllerBodies,
  issueCloudBrowser,
  type ControllerRequest,
} from "./cloud-browser.js";
import { cloudComputerFixture, integration } from "./cloud-computers.test-support.js";
import { runCloudComputerOperator } from "./operator.js";
import { resetManagedCloudTables } from "./reset.test-support.js";

// No Account makes a second browser yet. This one gets its index as the release that does will have
// it, so everything the Account does with one browser is shown to do with two.
integration("Several cloud browsers of one computer", () => {
  const controller = vi.fn(async (call: ControllerRequest): Promise<unknown> => {
    if (call.path === "/exit") return { exit: call.body.exit, applies: "next-start", version: 1 };
    if (call.path === "/exit/read") return { exit: null, version: 1 };
    if (call.path === "/end") return { ended: true };
    if (call.path === "/close") return { closed: true, ms: 1 };
    if (call.path === "/first" && call.body.agentWho) return { provisioned: true };
    return { url: `https://browsers.example/${"browser" in call.body ? call.body.browser : ""}` };
  });
  const f = cloudComputerFixture({
    workspaces: {
      views: async () => new Map(),
      change: async () => {},
      browserController: controller,
      deviceExit: true,
    },
  });
  const { cloud, database: db } = f;
  const { browsers } = cloud;

  beforeAll(async () => {
    await sql`drop index cloud_browser_current;
      create unique index cloud_browser_main on cloud_computer_browsers(computer_id)
        where main and state in ('first','open')`.execute(db);
  });
  afterAll(async () => {
    await resetManagedCloudTables(db);
    await sql`drop index cloud_browser_main;
      create unique index cloud_browser_current on cloud_computer_browsers(computer_id)
        where state in ('first','open')`.execute(db);
  });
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
    const second = randomUUID();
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
      browsers: [{ browserId: h.main, main: true }],
    });
    await h.add();
    expect(await h.ask("placement")).toEqual(before);
    expect(await h.ask("placement", {}, { [homeKeepsBrowsersHeader]: "0" })).toEqual(before);
    expect(await h.ask("placement", {}, lists)).toEqual({
      ...before,
      browsers: [
        { browserId: h.main, main: true },
        { browserId: h.second, main: false },
      ],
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

  it("takes a browser over in place of the main one and leaves the other alone", async () => {
    const h = await home();
    await h.add();
    expect(await h.ask("open", { ...person(), browserId: h.second })).toEqual(url(h.second));
    await runCloudComputerOperator(cloud, ["suspend", h.id, "Its browser is on its way"]);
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
      { browserId: arriving, main: true },
      { browserId: h.second, main: false },
    ]);
    expect(
      controllerBodies["/first"].parse(
        controller.mock.calls.find(([call]) => call.path === "/first")![0].body,
      ).browser,
    ).toBe(h.second);
  });
});
