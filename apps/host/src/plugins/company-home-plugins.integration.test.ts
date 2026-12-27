import { randomUUID } from "node:crypto";
import { wholeCompanyOf, homeWorkWaiting } from "@opensteer/database";
import { sql } from "kysely";
import type { SystemFolderContent } from "@opensteer/shared/systemFolder";
import { expect, it, vi, type TestContext } from "vitest";
import { z } from "zod";
import { workAccount } from "../company/company-account.test-support.js";
import { minuteUp, systemFolder } from "../company/company-home.test-support.js";
import { CompanyService } from "../company/company-service.js";
import {
  copiedCompanyServer,
  realCompanyServer,
  type TestCompanyServer,
} from "../company/company-server.test-support.js";
import {
  installOwnMail,
  joinCompany,
  roundsman,
  signedIn,
  startCompanyHome,
  type CompanyHome,
} from "./company-plugins.test-support.js";
import { runnerHome, stdio } from "./parts/server-runner.test-support.js";
import { lookForDueWork } from "./plugin-publish.test-support.js";
import { PluginAuthority } from "./plugin-authority.js";

/**
 * The plugins of a Home beside the real company side of it: its folder, its server, its hold and
 * its gate, and a Host that really starts again.
 */
const ann = "ann@acme.example";
const minute = 60_000;
const within = { timeout: 60_000, interval: 200 };

/** The Host's clock that no one can set: it stands still until the test moves it on. */
const movedClock = () => {
  let now = 0;
  return {
    pass: (milliseconds: number) => void (now += milliseconds),
    wall: () => Date.now(),
    monotonic: () => now,
  };
};
const crm = (service: string) => ({
  name: "CRM",
  required: true,
  accounts: { crm: { token: "crm-key" } },
  privateOrigins: [service],
});
const crmFiles = ({ manifest, service }: CompanyHome) => ({
  "plugins/crm/package.json": manifest,
  "plugins/crm/index.ts": roundsman(`${service}/crm`),
});

/** The company's plugin and the person's own, each with a workflow under way and a schedule. */
async function underWay(home: CompanyHome, own: string) {
  const { done, given, heard, runs, waiting } = home;
  const { id: company } = (await given()).get("crm")!;
  for (const pluginId of [company, own]) {
    await done({
      type: "plugins.schedule.configure",
      pluginId,
      schedule: "hourly",
      enabled: true,
    });
    await done({ type: "plugins.workflow.start", pluginId, workflow: "round", input: {} });
  }
  await vi.waitFor(() => expect(heard).toEqual(["first"]), within);
  await vi.waitFor(async () => expect(await runs(own)).toEqual([["running", null]]), within);
  return { company, answerFirst: () => waiting.splice(0).forEach((one) => one.end("heard")) };
}
/** Hears how often the next step and the due schedule of a plugin asked, and were told to wait. */
function toldToWait(test: TestContext) {
  const asked = vi.spyOn(PluginAuthority.prototype, "authorize");
  test.onTestFinished(() => asked.mockRestore());
  const times = (pluginId: string, step: boolean) =>
    asked.mock.calls.filter(([{ plugin, workflowRun }], call) => {
      const answer = asked.mock.settledResults[call];
      const held = answer?.type === "fulfilled" && answer.value.reason === "home-held";
      return held && plugin === pluginId && (workflowRun !== undefined) === step;
    }).length;
  return {
    /** A run's next step asks: what it did before is written down. */
    next: (plugin: string) =>
      vi.waitFor(() => expect(times(plugin, true)).toBeGreaterThanOrEqual(1), within),
    /** From now on, each of these asks three times more, and is told so. */
    again: (...plugins: string[]) => {
      asked.mockClear();
      return vi.waitFor(
        () => {
          for (const plugin of plugins)
            for (const step of [true, false])
              expect(times(plugin, step), `${plugin} ${step}`).toBeGreaterThanOrEqual(3);
          // After a restart the native engine looks at an open run again within half a minute.
        },
        { ...within, timeout: 150_000 },
      );
    },
  };
}
/** Both schedules are due now. */
const makeDue = async ({ parts }: CompanyHome) => {
  await sql`update plugin_engine.plugin_engine_schedules
    set next_at = (now() at time zone 'UTC') - interval '1 minute'`.execute(parts().database);
  await lookForDueWork(parts().runtime.plugins);
};
const scheduled = async ({ parts }: CompanyHome) =>
  (
    await sql<{ status: string }>`select status from plugin_engine.plugin_engine_scheduled_runs
      order by started_at`.execute(parts().database)
  ).rows.map(({ status }) => status);

it("holds a plugin's next step and schedule while the company is out of reach, and goes on by itself", async (test) => {
  const company = await copiedCompanyServer();
  test.onTestFinished(() => company.close());
  const clock = movedClock();
  const waits = toldToWait(test);
  const home = await startCompanyHome(test, { company: { clock } });
  const { done, heard, runs, parts } = home;
  await company.rules(
    { name: "Acme", offlineHours: 1, plugins: { crm: crm(home.service) } },
    crmFiles(home),
  );
  await company.secret(ann, "crm-key", "first-secret");
  await home.join(company);
  const { pluginId: own } = await installOwnMail(home);
  const { company: given, answerFirst } = await underWay(home, own);

  // It has not answered for longer than its rules allow: whatever is under way ends its step.
  await company.stop();
  clock.pass(2 * 60 * minute);
  await expect(done({ type: "company.check" })).rejects.toThrow("couldn't reach Acme");
  expect((await homeWorkWaiting(parts().database))?.message).toMatch(/^Acme hasn't answered/u);
  answerFirst();
  await makeDue(home);
  await waits.again(given, own);
  // The person who starts another one now reads why it does not.
  expect(
    await home.command({
      type: "plugins.workflow.start",
      pluginId: own,
      workflow: "round",
      input: {},
    }),
  ).toMatchObject({
    ok: false,
    error: { message: expect.stringMatching(/^Acme hasn't answered/u) },
  });
  expect(heard).toEqual(["first"]);
  expect([await runs(given), await runs(own)]).toEqual([[["running", null]], [["running", null]]]);
  expect(await scheduled(home)).toEqual([]);

  await company.start();
  // The first question may still go out on a connection the server closed.
  await vi.waitFor(async () => {
    await done({ type: "company.check" });
    expect(await homeWorkWaiting(parts().database)).toBeUndefined();
  }, within);
  await vi.waitFor(async () => {
    expect([await runs(given), await runs(own)]).toEqual([
      [["complete", null]],
      [["complete", null]],
    ]);
    expect(await scheduled(home)).toEqual(["succeeded", "succeeded"]);
  }, within);
  // Each step once, in its order, and the schedule's own call beside them.
  expect(heard.filter((one) => one !== "tick")).toEqual(["first", "second", "third"]);
  expect(heard.filter((one) => one === "tick")).toHaveLength(1);
}, 300_000);

it.for<readonly [string, (rules: SystemFolderContent) => SystemFolderContent]>([
  [
    "can't be used",
    () => ({
      kind: "unusable",
      problem: "The rules on this computer can't be used, so new work waits.",
    }),
  ],
  ["is being replaced", () => ({ kind: "none" })],
])(
  "takes nothing back across a restart of the Host while the System folder %s, and all of it goes on",
  { timeout: 480_000 },
  async ([, broken], test: TestContext) => {
    let folder: SystemFolderContent = { kind: "none" };
    const clock = movedClock();
    const waits = toldToWait(test);
    const home = await startCompanyHome(test, {
      company: { clock, folder: { read: async () => folder } },
    });
    const { call, done, given, heard, installed, parts, restart, runs, screen, states } = home;
    const rules = systemFolder(
      { name: "Acme", plugins: { crm: crm(home.service), mail: { catalog: "mail" } } },
      { files: crmFiles(home), secrets: { "crm-key": "first-secret" } },
    );
    const { pluginId: own } = await installOwnMail(home);
    folder = rules;
    await minuteUp(parts().company);
    await parts().updater.idle();
    expect(states()).toEqual({ crm: "installed", mail: "installed" });
    const { company, answerFirst } = await underWay(home, own);
    /** Everything a plugin has here, but for what a pass writes as it goes. */
    const all = async () => {
      const { database } = parts();
      const rows = await Promise.all(
        [
          sql`select id, source, active_version from plugins where not deleting order by id`,
          sql`select id, provider from plugin_engine.plugin_engine_accounts order by id`,
          sql`select app, requirement, account, provided from plugin_engine.opensteer_account_links
            order by app, account`,
          sql`select id, app, enabled from plugin_engine.plugin_engine_schedules order by id`,
          sql`select plugin_id, schedule_name from plugin_schedule_authority order by plugin_id`,
        ].map((query) => query.execute(database).then(({ rows }) => rows)),
      );
      return rows;
    };
    const before = await all();
    // The person's own Mail is the company's while it gives it.
    expect([...(await given()).keys()].sort()).toEqual(["crm", "mail"]);

    folder = broken(rules);
    await done({ type: "company.check" });
    answerFirst();
    // A step cut off by the restart would be done again, and hear no second answer.
    await waits.next(company);
    await makeDue(home);
    await restart();
    const unavailable = expect.stringMatching(/^Your company's settings on this computer can't/u);
    expect((await installed()).map((row) => row.refused)).toEqual([unavailable, unavailable]);
    expect(await call(company, "whoami")).toMatchObject({ status: "refused" });
    // A folder that is not there counts as gone after a minute from here. It is not that long.
    clock.pass(50_000);
    await done({ type: "company.check" });
    await waits.again(company, own);
    expect(await all()).toEqual(before);
    expect(heard).toEqual(["first"]);
    expect(await scheduled(home)).toEqual([]);

    folder = rules;
    await done({ type: "company.check" });
    await parts().updater.idle();
    expect(states()).toEqual({ crm: "installed", mail: "installed" });
    expect(await call(company, "whoami")).toBe("200 Bearer first-secret");
    expect(await call(own, "hello")).toBe("hello");
    expect((await screen(own)).requirements[0]).toMatchObject({ readiness: "usable" });
    await vi.waitFor(async () => {
      expect([await runs(company), await runs(own)]).toEqual([
        [["complete", null]],
        [["complete", null]],
      ]);
      expect(await scheduled(home)).toEqual(["succeeded", "succeeded"]);
    }, within);
    expect(heard.filter((one) => one !== "tick")).toEqual(["first", "second", "third"]);
    expect(await all()).toEqual(before);
  },
);

it("closes a plugin's page, webhooks, calls and work at the gate, until the Home has joined again", async (test) => {
  const company = await copiedCompanyServer();
  test.onTestFinished(() => company.close());
  await company.rules({ name: "Acme" });
  let folder: SystemFolderContent = { kind: "none" };
  const account = workAccount();
  const waits = toldToWait(test);
  const home = await startCompanyHome(test, {
    ...account.options,
    company: { folder: { read: async () => folder } },
  });
  const { call, done, host, join, parts, runs, screen } = home;
  const { database } = parts();
  const { pluginId } = await installOwnMail(home);
  await done({ type: "plugins.schedule.configure", pluginId, schedule: "hourly", enabled: true });
  const webhook = await vi.waitFor(async () => {
    const [hook] = (await screen(pluginId)).webhooks;
    expect(hook?.status).toBe("active");
    return hook!.id;
  }, within);
  let opened = { path: "", entry: new URL(host.origin) };
  /** What each way into the plugin answers from outside, by its status and what is in it. */
  const ways = async () => {
    // At the closed gate nobody gets a new page, and the one that was open is asked again.
    const view = await host.api["plugins.page.view"]({ pluginId, theme: "light" } as never);
    if (view.ok) opened = { path: view.data.path, entry: new URL(view.data.entryUrl!) };
    const page = await fetch(new URL(opened.path, host.origin), {
      headers: { ...host.ownerHeaders, accept: "text/html" },
    });
    // The same page at the address of its own, which no route of the Home's names.
    const own = await host.runtime.app.inject({
      url: "/",
      headers: { host: opened.entry.host, accept: "text/html" },
    });
    const hook = await fetch(new URL(`/hooks/v1/plugins/${pluginId}/${webhook}`, host.origin), {
      method: "POST",
    });
    const gated = (body: string) => body.includes("company-gate");
    const [paged, hooked] = [await page.text(), await hook.text()];
    return {
      view: view.ok || view.error.reason,
      page: [page.status, gated(paged)],
      own: gated(own.body),
      hook: [hook.status, gated(hooked)],
      call: await call(pluginId, "hello").catch((error: Error) => gated(error.message)),
    };
  };
  const open = { view: true, page: [200, false], own: false, hook: [200, false], call: "hello" };
  expect(await ways()).toEqual(open);
  const running = () =>
    database
      .selectFrom("pluginExecutions")
      .select("id")
      .where("state", "=", "running")
      .execute()
      .then((rows) => rows.length);
  const dozing = call(pluginId, "doze").catch((error: unknown) => error);
  await vi.waitFor(async () => expect(await running()).toBe(1), within);
  await done({ type: "plugins.workflow.start", pluginId, workflow: "round", input: {} });

  // IT ties this computer to the company. Nothing here was joined, so nothing here answers.
  folder = systemFolder({ company: company.url });
  await minuteUp(parts().company);
  // Nobody can say what came of it: it was stopped, or the line was cut before that was said. It
  // failed if the gate closed before it began.
  const slept = await dozing;
  if (!(slept instanceof Error))
    expect(slept).toMatchObject({ status: expect.stringMatching(/^(?:unknown|failed)$/u) });
  await vi.waitFor(async () => expect(await running()).toBe(0), within);
  await makeDue(home);
  const shut = {
    view: "company-gate",
    page: [409, true],
    own: true,
    hook: [409, true],
    call: true,
  };
  expect(await ways()).toEqual(shut);
  await waits.again(pluginId);
  expect(await ways()).toEqual(shut);
  expect(await scheduled(home)).toEqual([]);
  const status = async () =>
    (
      await sql<{
        status: string;
      }>`select status from plugin_engine.plugin_engine_workflow_runs`.execute(database)
    ).rows.map((row) => row.status);
  expect(await status()).toEqual(["running"]);

  await account.link(database);
  await join(company);
  await vi.waitFor(async () => {
    expect(await runs(pluginId)).toEqual([["complete", null]]);
    expect(await scheduled(home)).toEqual(["succeeded"]);
  }, within);
  expect(await ways()).toEqual(open);
}, 300_000);

it("stops the plugin servers on the person's computer at the gate, and starts them once it has joined", async (test) => {
  const company = await copiedCompanyServer();
  test.onTestFinished(() => company.close());
  await company.rules({ name: "Acme" });
  let folder: SystemFolderContent = { kind: "none" };
  const account = workAccount();
  const services = vi.spyOn(CompanyService.prototype, "load");
  test.onTestFinished(() => services.mockRestore());
  const { host, device, db } = await runnerHome(test, {
    ...account.options,
    company: { folder: { read: async () => folder } },
  });
  const service = services.mock.contexts.at(-1) as CompanyService;
  const command = (input: Record<string, unknown>) =>
    host.api["commands.dispatch"]({ idempotencyKey: randomUUID(), ...input } as never);
  const parts = {
    launch: { kind: "launch", launch: { command: "node", args: ["-e", stdio] } },
    start: {
      kind: "start",
      source: "source",
      start: "node plugin.cjs",
      page: true,
      mcpPath: "/mcp",
    },
  };
  const ids: string[] = [];
  for (const [kind, server] of Object.entries(parts)) {
    const published = await command({
      type: "plugins.publish",
      name: `Own ${kind}`,
      parts: { server: { ...server, targetDeviceId: device.id } },
    });
    if (!published.ok) throw new Error(published.error.message);
    ids.push(z.object({ pluginId: z.string() }).parse(published.data).pluginId);
  }
  const ping = async (pluginId: string) => {
    const input = { pluginId, tool: "ping", input: {}, idempotencyKey: randomUUID() };
    const answer = await host.api["plugins.call"](input);
    return answer.ok ? answer.data.result.status : (answer.error.reason ?? answer.error.message);
  };
  const pings = () => Promise.all(ids.map(ping));
  await vi.waitFor(async () => expect(await pings()).toEqual(["completed", "completed"]), within);
  const placed = () =>
    db
      .selectFrom("pluginServers")
      .select(["pluginId", "port", "desiredState"])
      .orderBy("pluginId")
      .execute();
  const before = await placed();
  const { port } = before.find((row) => row.port !== null)!;
  /** Whether the program itself still answers on the computer, whoever asks it. */
  const answers = () =>
    fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2_000) }).then(
      () => true,
      () => false,
    );
  expect(await answers()).toBe(true);

  folder = systemFolder({ company: company.url });
  await minuteUp(service);
  await vi.waitFor(async () => expect(await answers()).toBe(false), within);
  expect(await pings()).toEqual(["company-gate", "company-gate"]);
  // That they were running stays saved.
  expect((await placed()).map((row) => row.desiredState)).toEqual(["running", "running"]);

  await account.link(db);
  await joinCompany(command, company);
  await vi.waitFor(async () => expect(await pings()).toEqual(["completed", "completed"]), within);
}, 300_000);

const checkout = process.env.OPENSTEER_COMPANY_SERVER;
const servers: (readonly [string, () => Promise<TestCompanyServer>])[] = [
  ["the copy", copiedCompanyServer],
  ...(checkout ? [["the server itself", () => realCompanyServer(checkout)] as const] : []),
];
it.for(servers)(
  "gives back what was the person's and takes what the company installed, left and ended, with %s",
  { timeout: 300_000 },
  async ([, open], test: TestContext) => {
    const company = await open();
    test.onTestFinished(() => company.close());
    const home = await startCompanyHome(test);
    const { accounts, call, done, given, installed, join, manifest, parts, service } = home;
    const { pluginId: mail } = await installOwnMail(home);
    await done({
      type: "plugins.schedule.configure",
      pluginId: mail,
      schedule: "hourly",
      enabled: true,
    });
    /** Everything there is of plugins here, whoever's it is. */
    const all = async () => {
      const { database } = parts();
      const rows = await Promise.all(
        [
          sql`select id, name, source, active_version from plugins where not deleting order by id`,
          sql`select plugin_id, version from plugin_versions order by plugin_id, version`,
          sql`select plugin_id, schedule_name from plugin_schedule_authority order by plugin_id`,
          sql`select id from plugin_engine.plugin_engine_apps order by id`,
          sql`select id from plugin_engine.plugin_engine_accounts order by id`,
          sql`select app, requirement, account, provided from plugin_engine.opensteer_account_links
            order by app, account`,
          sql`select app, name, enabled from plugin_engine.plugin_engine_schedules order by app`,
        ].map((query) => query.execute(database).then(({ rows }) => rows)),
      );
      return rows;
    };
    const before = await all();
    await company.rules(
      {
        name: "Acme",
        plugins: {
          crm: crm(service),
          mail: {
            catalog: "mail",
            required: true,
            accounts: { mail: { token: "mail-key" } },
            privateOrigins: [service],
          },
        },
      },
      {
        "plugins/crm/package.json": manifest,
        "plugins/crm/index.ts": signedIn(`${service}/crm`, 1),
      },
    );
    await company.secret(ann, "crm-key", "crm-secret");
    await company.secret(ann, "mail-key", "company-secret");

    for (const over of ["left", "ended"]) {
      await join(company);
      const { id: crmId } = (await given()).get("crm")!;
      expect(await call(crmId, "whoami"), over).toBe("200 Bearer crm-secret");
      expect(await call(mail, "whoami"), over).toBe("200 Bearer company-secret");
      expect((await installed()).filter((row) => row.company)).toHaveLength(2);

      if (over === "left") await done({ type: "company.leave" });
      else {
        await company.end(ann);
        await done({ type: "company.check" });
      }
      await parts().updater.idle();
      expect(await all(), over).toEqual(before);
      expect((await installed()).map(({ id, company }) => [id, company])).toEqual([
        [mail, undefined],
      ]);
      expect((await accounts()).map(({ links }) => links.map((link) => link.pluginId))).toEqual([
        [mail],
      ]);
      expect(await call(mail, "hello"), over).toBe("hello");
      expect(await homeWorkWaiting(parts().database)).toBeUndefined();
      if (over === "ended") continue;
      // The AI accounts have nothing here to take back, and say so. Then no trace is left.
      const { company: side, database } = parts();
      side.reportAccounts(wholeCompanyOf(database).current!, []);
      await side.settled();
      await vi.waitFor(() => expect(wholeCompanyOf(database).current).toBeNull(), within);
      expect(await company.live(ann)).toBe(0);
    }
  },
);
