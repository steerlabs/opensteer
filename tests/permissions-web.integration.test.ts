import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, realpath, mkdir, writeFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Locator, type Page } from "playwright-core";
import { afterAll, beforeAll, expect, it, type TestContext } from "vitest";
import { createDatabase } from "../packages/database/src/connection.js";
import { EngineHome } from "../apps/host/src/plugins/plugin-publish.test-support.js";
import {
  hiddenTargetMessage,
  createId,
  AgentGrantSchema,
  deviceThingKey,
} from "../packages/core/src/index.js";
import {
  RunnerDescriptorSchema,
  ComputerUseInstalledAppsParamsSchema,
  ComputerUseSessionOpenParamsSchema,
  iphoneIntegrationsProtocolVersion,
  runnerDeviceFactsCapability,
} from "../packages/protocol/src/index.js";
import { testRpcData } from "../apps/host/src/server/test-host-api-request.js";
import { pressAnswer } from "./press-answer.test-support.js";
import { connectAgent } from "../apps/host/src/runtime/connected-agent.test-support.js";
import {
  agentToolHostRoutePath,
  AgentToolRelayResponseSchema,
} from "../packages/protocol/src/agent-tool-relay.js";
import { buildTestWeb } from "../apps/host/src/runtime/web-distribution.test-support.js";
import {
  waitForValue,
  connectPrimary,
  closed,
  setUpCallerLaunchDirectory,
  runShim,
  connectCallerMachine,
  connectTargetMachine,
  enrollmentToken,
  createMachineAccessDatabase,
  dispatchCallerRun,
  startMachineAccessWireHost,
} from "../apps/host/src/runtime/machine-access-protocol.test-support.js";
import {
  attachIntegrations,
  integrationGateway,
  openAuxiliaryStream,
  pluginCall,
  startFakeDesktop,
  type FakePluginAppRequest,
} from "../apps/host/src/runtime/computer-apps.test-support.js";
import { ComputerUseHandler } from "../apps/runner/src/computer-apps/computer-use-handler.js";
import { LocalMcpServers } from "../apps/runner/src/computer-apps/local-mcp-servers.js";
import { computerAppProviders } from "../apps/runner/src/computer-apps/registry.js";
import {
  calendarTools,
  installMacPlugin,
  text as toolText,
} from "../apps/host/src/plugins/parts/mac-app.test-support.js";
import { answerPhonePlugins } from "../apps/host/src/runtime/swift-plugin-responder.test-support.js";
import { pluginFixtureFiles, pluginFixtureRegistry } from "../scripts/plugin-engine/fixture.js";
import {
  apps,
  windowIds,
  tree,
} from "../apps/host/src/devices/computer-use-journey.test-support.js";

// The Host serves the production build. Only the Runners and what they interact with
// are scripted. Set OPENSTEER_ACCESS_ARTIFACT_DIR to keep both views at each stop.
const artifacts = process.env.OPENSTEER_ACCESS_ARTIFACT_DIR;
let directory: string;
let webDistribution: Awaited<ReturnType<typeof buildTestWeb>>;
beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "permissions-web-"));
  webDistribution = await buildTestWeb(join(directory, "web"));
}, 240000);
afterAll(async () => {
  if (directory) await rm(directory, { recursive: true, force: true });
});
/** Shows a choice, opening the part that holds it where that is folded. */
async function unfolded(page: Page, choice: Locator) {
  const fold = page
    .locator("details.agent-options:not([open]) > summary")
    .filter({ hasText: /^Device rules for all agents|apps, files, plugins/iu })
    .first();
  await choice.or(fold).first().waitFor();
  if (!(await choice.isVisible())) await fold.click();
  await choice.waitFor();
}

async function openHome({ onTestFinished }: TestContext) {
  const db = await createMachineAccessDatabase(process.env.OPENSTEER_TEST_DATABASE_URL!);
  onTestFinished(() => db.drop());
  const keep = <T extends { close(): Promise<void> }>(value: T) => {
    onTestFinished(() => value.close());
    return value;
  };
  const registry = keep(await pluginFixtureRegistry(undefined, pluginFixtureFiles(1)));
  const host = keep(
    await startMachineAccessWireHost(db.url, {
      webDistribution,
      manualRunner: true,
      remoteAccess: true,
      pluginCatalog: { url: registry.origin + "/catalog" },
      pluginEngine: {
        npmRegistry: registry.origin,
        selfOrigin: { origin: "https://api.fixture.invalid", address: registry.address },
      },
    }),
  );
  const caller = keep(
    await connectCallerMachine(host, {
      name: "Home Mac",
      pluginApps: true,
      token: host.hostingRunnerEnrollmentToken,
      computerTool: 1,
      integrations: { platform: "darwin", protocolVersion: 6 },
    }),
  );
  const helper = scriptedApps();
  const desktop = keep(await notesDesktop(helper.app));
  const computerUse = new ComputerUseHandler({ bridge: desktop, driverProtocol: false });
  onTestFinished(async () => computerUse.close());
  const mac = keep(
    await connectTargetMachine(host, {
      name: "Studio Mac",
      pluginApps: true,
      fullDiskAccess: true,
      token: await enrollmentToken(host, {
        allowedModules: ["integrations", "shell"],
        name: "Studio Mac",
        idempotencyKey: randomUUID(),
      }),
      integrations: {
        platform: "darwin",
        protocolVersion: 6,
        computerUseVersion: 2,
        ownerViewVersion: 3,
      },
    }),
  );
  keep(
    await attachIntegrations(
      host.hostPort,
      mac.primary,
      computerAppProviders("darwin", {
        computerUsePermissions: () => computerUse.permissions(),
      }),
      500,
      { computerUse, localMcp: pluginApps(desktop) },
    ),
  );
  const main = scriptedApps();
  const mainDesktop = keep(await startFakeDesktop(undefined, {}, main.app));
  keep(
    await attachIntegrations(host.hostPort, caller.primary, [], 500, {
      localMcp: pluginApps(mainDesktop),
    }),
  );
  const { database } = host.store;
  const studio = await host.store.requireSelfDeviceId(mac.runnerId);
  const calendar = await installMacPlugin(database, {
    owner: host.ownerId,
    deviceId: studio,
    name: "Calendar",
    catalogId: "apple-calendar",
  });
  const reminders = await installMacPlugin(database, {
    owner: host.ownerId,
    deviceId: studio,
    name: "Reminders",
    catalogId: "apple-reminders",
    bundleId: "com.opensteer.plugin.apple-reminders",
    tools: reminderTools,
  });
  await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "plugins.server.install",
      idempotencyKey: randomUUID(),
      pluginId: calendar.pluginId,
      deviceId: await host.store.requireSelfDeviceId(caller.runnerId),
    },
    { headers: host.ownerHeaders },
  );
  const enrolled = await testRpcData(
    host.origin,
    "commands.dispatch",
    {
      type: "runner.enrollment.createPhone",
      idempotencyKey: randomUUID(),
      name: "My iPhone",
      profile: "iphone",
      access: { use: true, browser: true, apps: true, files: false },
    },
    { headers: host.ownerHeaders },
  );
  if (enrolled.type !== "runner.enrollment.createPhone") throw new Error("Phone enrollment failed");
  const phone = await connectPrimary(
    host.hostPort,
    RunnerDescriptorSchema.parse({
      bootId: "rbt_" + randomUUID(),
      capabilities: ["builtin-plugins-v1", runnerDeviceFactsCapability],
      device: { form: "phone", platform: "ios" },
      modules: {
        integrations: { platform: "ios", protocolVersion: iphoneIntegrationsProtocolVersion },
      },
      name: "My iPhone",
      runnerId: createId("runner"),
      runnerKind: "local",
      runtimeVersion: "scripted-iphone",
    }),
    { token: enrolled.token },
  );
  onTestFinished(async () => {
    phone.socket.close();
    await closed(phone.socket);
  });
  const mobile = scriptedApps();
  const lent = await openAuxiliaryStream(host.hostPort, phone, "integrations");
  onTestFinished(async () => {
    lent.socket.close();
    await closed(lent.socket);
  });
  answerPhonePlugins(lent, ({ tool }) => mobile.call(tool));
  phone.socket.send(
    JSON.stringify({
      ...phone.fence,
      type: "runner.device.facts",
      facts: { permissions: { calendars: "granted" } },
    }),
  );
  const browser = keep(await chromium.launch({ headless: true }));
  const context = await browser.newContext({
    baseURL: host.origin.href,
    viewport: { width: 1280, height: 900 },
    reducedMotion: "reduce",
  });
  await context.addCookies(
    host.ownerHeaders.cookie!.split("; ").map((pair) => ({
      name: pair.slice(0, pair.indexOf("=")),
      value: pair.slice(pair.indexOf("=") + 1),
      url: host.origin.href,
    })),
  );
  const page = await context.newPage();
  const other = await context.newPage();
  const pages = [page, other];
  const both = async (fn: (p: Page) => Promise<unknown>) => {
    await Promise.all(pages.map(fn));
  };
  const errors: string[] = [];
  onTestFinished(() => {
    expect(errors).toEqual([]);
  });
  for (const p of pages) {
    p.setDefaultTimeout(25000);
    p.on("pageerror", (e) => errors.push(e.message));
  }
  await other.setViewportSize({ width: 390, height: 844 });
  const open = (path: string) => both((p) => p.goto(path));
  const shot = async (name: string) => {
    if (!artifacts) return;
    await both(async (p) => {
      await p.evaluate(() => document.fonts.ready);
      await p.mouse.move(1, 1);
      await p.screenshot({
        path: join(artifacts, name + "-" + p.viewportSize()!.width + ".png"),
        animations: "disabled",
      });
    });
  };
  const text = (p: Page, name: string) => p.getByText(name, { exact: true }).first();
  const radio = (p: Page, name: string) => p.getByRole("radio", { name, exact: true });
  const enter = (name: string) =>
    both(async (p) => {
      const row = p.locator(".settings-content__inner").getByText(name, { exact: true }).first();
      await unfolded(p, row);
      await row.click();
    });
  const button = (p: Page, name: string) => p.getByRole("button", { name, exact: true });
  const saved = async (name: string, check: (p: Page) => Promise<unknown>) => {
    // The phone sees the live change. The desktop must be able to read it back from scratch.
    await check(other);
    await page.reload();
    await check(page);
    await shot(name);
  };
  const choose = async (name: string, label: string) => {
    await both((p) => unfolded(p, radio(p, label)));
    await radio(page, label).click();
    await saved(name, (p) =>
      unfolded(p, radio(p, label).and(p.locator('[aria-checked="true"],:checked'))),
    );
  };
  const waiting = async () =>
    (await host.store.requests.waitingOnUserPage({ userId: host.ownerId, limit: 10 })).requests;
  const card = async (name: string, action = "Always allow") => {
    await both((p) => button(p, action).waitFor());
    expect(await waiting()).toHaveLength(1);
    await button(page, action).click({ trial: true });
    await shot(name);
    const answer = button(page, action);
    await pressAnswer(answer, () => answer.waitFor({ state: "hidden", timeout: 1_000 }));
    await both((p) => button(p, action).waitFor({ state: "hidden" }));
  };
  return {
    host,
    caller,
    mac,
    helper,
    main,
    mobile,
    calendar: `/settings/plugins/installed/${calendar.pluginId}`,
    reminders,
    desktop,
    keep,
    page,
    other,
    both,
    open,
    shot,
    text,
    radio,
    button,
    enter,
    saved,
    choose,
    waiting,
    card,
  };
}

const reminderTools = [
  {
    name: "create_reminder",
    title: "Create reminder",
    description: "Creates a reminder.",
    inputSchema: { type: "object" as const, properties: { title: { type: "string" } } },
    annotations: { readOnlyHint: false },
  },
];

/** The plugins' own apps on one computer: what they were asked, and what they answer. */
function scriptedApps() {
  const script = {
    invocations: [] as string[],
    answer: (): object => ({ events: [], nextCursor: null }),
    call: (tool: string) => {
      script.invocations.push(tool);
      return script.answer();
    },
    app: ({ bundleId, method, params }: FakePluginAppRequest) => {
      if (method === "initialize")
        return {
          result: {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "plugin", version: "1" },
          },
        };
      if (method === "tools/list")
        return {
          result: { tools: bundleId.endsWith("reminders") ? reminderTools : calendarTools },
        };
      if (method !== "tools/call") return undefined;
      const value = script.call(String(params.name));
      return toolText(JSON.stringify(value), value);
    },
  };
  return script;
}
const pluginApps = (bridge: { readonly url: URL; readonly token: string }) =>
  new LocalMcpServers({ macApps: { bridge, remove: async () => undefined } });
it("enforces device rules, holds the task and records its answer", async (ctx) => {
  const {
    host,
    caller,
    mac,
    helper,
    main,
    mobile,
    desktop,
    keep,
    page,
    other,
    both,
    open,
    shot,
    text,
    radio,
    button,
    enter,
    saved,
    choose,
    waiting,
    card,
    calendar: plugin,
  } = await openHome(ctx);
  await open("/settings/devices");
  await text(page, "Studio Mac").waitFor();
  await both((p) => text(p, "My iPhone").waitFor());
  await shot("01-devices");
  await enter("Studio Mac");
  await radio(page, "Full access").waitFor();

  let run = await dispatchCallerRun(host, caller, {
    key: randomUUID(),
    title: "Check my calendar",
  });

  let gateway = keep(await integrationGateway(run.integrationTools));
  const task = "/tasks/" + run.threadId;
  const device = page.url();
  const path = (tool: string, device?: string) => deviceTool(gateway, tool, device);
  // Even with a stale signedInAt timestamp, an authenticated browser session can widen access directly.
  await host.store.database
    .updateTable("authSessions")
    .set({ signedInAt: new Date(0) })
    .where("userId", "=", host.ownerId)
    .execute();
  await choose("02-full", "Full access");
  const list = await path("list_events");
  const range = { start: "2026-10-01", end: "2026-10-02" };
  const read = () => pluginCall(gateway, list, range);
  expect((await read()).value).toEqual({ events: [], nextCursor: null });
  expect(helper.invocations).toHaveLength(1);
  await choose("03-none", "No access");
  const denied = await read();
  expect(denied.failure).toBeTruthy();
  expect(await waiting()).toHaveLength(0);
  await choose("04-ask", "Ask first");
  await open(task);
  const ask = read();
  await card("05-calendar");
  expect((await ask).value).toEqual({ events: [], nextCursor: null });
  expect(helper.invocations).toHaveLength(2);
  const setting = (p: Page) => p.getByRole("link", { name: "See the setting" }).last();
  await both((p) => setting(p).waitFor());
  await shot("06-receipt");
  await both((p) => setting(p).click());
  await both((p) => radio(p, "Allow").waitFor());
  await shot("07-setting");
  const calendar = page.url();
  expect(calendar).toContain(plugin + "?device=" + mac.runnerId);
  await open(task);
  const notes = () => useNotes(gateway);
  const use = notes();
  await card("08-notes");
  expect(await use).not.toHaveProperty("isError", true);
  expect(desktop.requests.filter((r) => r.method === "session.observe")).toHaveLength(1);
  await both((p) => p.getByText(/Notes on Studio Mac is now set to Allow/).waitFor());
  await shot("09-app-allowed");
  await both((p) => setting(p).click());
  const notesChoice = (p: Page) => p.getByRole("combobox", { name: "Notes" });
  await both((p) => notesChoice(p).waitFor());
  expect(page.url()).toContain(mac.runnerId + "/apps");
  await shot("10-apps");
  await both((p) => text(p, "Choose apps").click());
  await both((p) => button(p, "Next").waitFor());
  await shot("11-picker");
  await both((p) => button(p, "Next").click());
  await both((p) => p.getByText(/^51–100 of/).waitFor());
  await shot("12-more");
  await both((p) => p.getByRole("searchbox", { name: /Search apps on/ }).fill("Nothing here"));
  await both((p) => p.getByText(/No app called/).waitFor());
  await shot("13-empty");
  await both((p) =>
    p
      .getByRole("dialog", { name: "Choose apps", exact: true })
      .getByRole("button", { name: "Done", exact: true })
      .click(),
  );
  await notesChoice(page).selectOption("refuse");
  await saved("14-app-block", (p) =>
    p
      .getByRole("combobox", { name: "Notes" })
      .and(p.locator("select:has(option[value=refuse]:checked)"))
      .waitFor(),
  );
  const blocked = await notes();
  expect(blocked.isError).toBe(true);
  expect(await waiting()).toHaveLength(0);
  expect((await read()).value).toEqual({ events: [], nextCursor: null });
  await open(calendar);
  await choose("15-block-calendar", "Don’t allow");
  const relay = async (name: string, input: unknown) => {
    const response = await fetch(new URL(agentToolHostRoutePath, host.origin), {
      method: "POST",
      headers: { authorization: "Bearer " + run.toolsToken, "content-type": "application/json" },
      body: JSON.stringify({ name, input, callId: randomUUID() }),
    });
    return AgentToolRelayResponseSchema.parse(await response.json());
  };
  const no = await relay("plugin_call", { calls: { path: list, input: range } });
  // One refused call fails as a whole, with the setting the task links to.
  expect(no).toMatchObject({
    isError: true,
    structuredContent: { error: { access: { because: "rule", tool: "list_events" } } },
  });
  expect(await waiting()).toHaveLength(0);
  await run.complete();
  await open(task);
  const refusal = (p: Page) => p.getByRole("link", { name: "Open Calendar" });
  await both((p) => refusal(p).waitFor());
  expect(await page.locator("body").innerText()).toContain(
    "You set Calendar on Studio Mac to Don’t allow, so you weren’t asked.",
  );
  await shot("16-refusal");
  await both((p) => refusal(p).click());
  expect(page.url()).toBe(calendar);

  const start = async (title: string) => {
    run = await dispatchCallerRun(host, caller, { key: randomUUID(), title });
    gateway = keep(await integrationGateway(run.integrationTools));
    await open("/tasks/" + run.threadId);
  };
  await open(device);
  await both((p) => p.getByRole("button", { name: /Reset [0-9]+ settings?/ }).waitFor());
  await page.getByRole("button", { name: /Reset [0-9]+ settings?/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Reset", exact: true }).click();
  await saved("17-reset", async (p) => {
    await unfolded(p, radio(p, "Ask first"));
    await p.getByRole("button", { name: /Reset [0-9]+ settings?/ }).waitFor({ state: "detached" });
  });
  await start("Read my calendar");
  const later = read();
  await card("18-not-now", "Not now");
  expect((await later).raw.structuredContent).toMatchObject({ status: "declined" });
  expect((await read()).raw.structuredContent).toMatchObject({ status: "declined" });
  expect(await waiting()).toHaveLength(0);
  await run.complete();
  await start("Try next time");
  const again = read();
  await both((p) => button(p, "Always allow").waitFor());
  await shot("19-next-task");
  await page.goto(calendar);
  await radio(page, "Allow").click();
  expect((await again).value).toEqual({ events: [], nextCursor: null });
  await button(other, "Always allow").waitFor({ state: "hidden" });
  expect(await waiting()).toHaveLength(0);
  await open(calendar);
  await both((p) => radio(p, "Allow").and(p.locator("[aria-checked=true]")).waitFor());
  await shot("20-settled");
  await run.complete();
  await open(device);
  await enter("Files and commands");
  await both((p) => text(p, "Specific folders").waitFor());
  await text(page, "Specific folders").click();
  await saved("21-specific", (p) => text(p, "Add a folder").waitFor());
  const share = join(await realpath(directory), "Reports");
  await mkdir(share);
  await writeFile(join(share, "inside.txt"), "Quarterly report");
  const outside = join(directory, "outside.txt");
  await writeFile(outside, "Outside");
  await both(async (p) => {
    await text(p, "Add a folder").click();
    await p.getByLabel(/Folder path on/).fill(share);
  });
  await shot("22-folder");
  await button(page, "Add folder").click();
  await other.keyboard.press("Escape");
  await saved("23-read-only", (p) => p.getByRole("combobox", { name: "Reports" }).waitFor());
  await start("Read one folder");
  const alias = run.machineAccess?.machines[0]?.alias;
  expect(alias).toBeTruthy();
  const launch = keep(await setUpCallerLaunchDirectory(host, run));
  const copy = join(directory, "copy");
  expect(
    await runShim(launch, "scp", [alias + ":" + join(share, "inside.txt"), copy]),
  ).toMatchObject({ code: 0 });
  expect(await readFile(copy, "utf8")).toBe("Quarterly report");
  expect((await runShim(launch, "scp", [alias + ":" + outside, copy])).code).not.toBe(0);
  expect((await runShim(launch, "scp", [copy, alias + ":" + join(share, "upload")])).code).not.toBe(
    0,
  );
  expect((await runShim(launch, "ssh", [alias!, "true"])).code).not.toBe(0);
  await run.complete();

  await open("/settings/devices");
  await enter("My iPhone");
  await choose("24-phone", "Full access");
  await start("Check the phone");
  const phoneList = await path("list_events", "my-iphone");
  expect((await pluginCall(gateway, phoneList, range)).value).toBeDefined();
  expect(mobile.invocations).toHaveLength(1);
  await open("/settings/devices");
  await both((p) => p.locator(".device-tree__open").first().click());
  await both((p) => unfolded(p, text(p, "Always on")));
  expect(await radio(page, "No access").count()).toBe(0);
  await choose("25-main", "Full access");
  expect(
    (await pluginCall(gateway, await path("list_events", "main-computer"), range)).value,
  ).toBeDefined();
  expect(main.invocations).toHaveLength(1);
  await run.complete();
  // Every device, rule and card in two real browser pages: minutes on a busy CI runner.
}, 420000);

const noteScript = (write: boolean) =>
  'const w=await (await app("Notes",{computer:"Studio Mac"})).window(); await w.observe();' +
  (write ? ' await w.type("milk");' : "") +
  'return "done"';
const useNotes = (gateway: Awaited<ReturnType<typeof integrationGateway>>, write = false) =>
  gateway.callRaw("computer_use", { code: noteScript(write) });

it("reviews supervised changes once each", async (ctx) => {
  const {
    host,
    caller,
    helper,
    desktop,
    keep,
    page,
    other,
    open,
    enter,
    choose,
    waiting,
    card,
    shot,
  } = await openHome(ctx);
  const pages = [page, other];
  await open("/settings/devices");
  await enter("Studio Mac");
  await choose("26-full", "Full access");
  const title = "Review changes";
  const first = await dispatchCallerRun(host, caller, { key: randomUUID(), title });
  await first.complete();
  await host.store.updateThreadAccessMode({
    threadId: first.threadId,
    requestedBy: host.ownerId,
    accessMode: "approval-required",
  });
  const run = await dispatchCallerRun(host, caller, {
    threadId: first.threadId,
    key: randomUUID(),
    title,
  });
  const gateway = keep(await integrationGateway(run.integrationTools));
  await open("/tasks/" + run.threadId);
  expect(
    (
      await pluginCall(gateway, await deviceTool(gateway, "list_events"), {
        start: "2026-10-01",
        end: "2026-10-02",
      })
    ).value,
  ).toBeDefined();
  expect(await waiting()).toHaveLength(0);
  const write = await deviceTool(gateway, "create_reminder");
  helper.answer = () => ({ id: "R1" });
  const before = helper.invocations.length;
  const reminder = pluginCall(gateway, write, { title: "Buy milk" });
  await card("27-supervised-reminder", "Allow");
  expect((await reminder).value).toEqual({ id: "R1" });
  expect(helper.invocations).toHaveLength(before + 1);
  const edit = useNotes(gateway, true);

  await Promise.all(pages.map((p) => p.getByRole("radio", { name: "Allow once" }).waitFor()));
  expect(await waiting()).toHaveLength(1);
  await shot("28-supervised-notes");
  const once = page.getByRole("radio", { name: "Allow once" });
  await pressAnswer(once, () => once.waitFor({ state: "hidden", timeout: 1_000 }));
  expect(await edit).not.toHaveProperty("isError", true);
  expect(desktop.requests.filter((r) => r.method === "session.act")).toHaveLength(1);
  await run.complete();
}, 180000);

function notesDesktop(app: Parameters<typeof startFakeDesktop>[2]) {
  const installed = [
    apps.notes,
    ...Array.from({ length: 103 }, (_, n) => ({
      bundleId: "invalid.example.app" + n,
      displayName: n
        ? "Office " + n
        : "Operations and Planning for International Events · North America",
      teamId: null,
    })),
  ];
  const frame = { x: 0, y: 0, width: 1200, height: 900 };
  const window = {
    ref: "w1",
    windowId: windowIds[0],
    title: "Groceries",
    frame,
    focused: true,
    main: true,
    minimized: false,
    onScreen: true,
    modal: false,
    current: true,
  };
  return startFakeDesktop(
    (request) => {
      switch (request.method) {
        case "apps.installed": {
          const { query, limit, offset } = ComputerUseInstalledAppsParamsSchema.parse(
            request.params,
          );
          const matches = installed.filter((app) =>
            app.displayName.toLowerCase().includes(query.toLowerCase()),
          );
          return {
            result: {
              apps: matches
                .slice(offset, offset + limit)
                .map((identity) => ({ identity, running: false })),
              total: matches.length,
            },
          };
        }
        case "app.resolve":
          return {
            result: {
              app: {
                allowed: true,
                identity: apps.notes,
                path: "/Applications/Notes.app",
                reason: null,
                risk: "standard",
                running: true,
              },
            },
          };
        case "view.windows":
          return {
            result: {
              windows: [
                {
                  windowId: window.windowId,
                  title: window.title,
                  minimized: false,
                  onScreen: true,
                },
              ],
            },
          };
        case "window.resolve":
          return {
            result: {
              windowId: window.windowId,
              title: window.title,
              app: apps.notes,
              unavailableReason: null,
            },
          };
        case "session.open":
          return {
            result: {
              sessionId: ComputerUseSessionOpenParamsSchema.parse(request.params).sessionId,
            },
          };
        case "session.close":
          return { result: {} };
        case "session.windows":
        case "session.windowsExisting":
          return { result: { windows: [window] } };
        case "session.bind":
        case "session.bindExisting":
          return { result: { window } };
        case "session.observe":
          return {
            result: {
              observation: {
                app: apps.notes,
                capturedAt: new Date().toISOString(),
                elementCount: 2,
                focusChanged: false,
                geometry: { width: 1200, height: 900 },
                snapshot: "obs1",
                windows: [window],
                blockedBy: [],
                alone: true,
                screenshot: null,
                tree,
                truncated: false,
                window: {
                  ref: window.ref,
                  windowId: window.windowId,
                  frame,
                  scale: 1,
                  title: window.title,
                },
              },
            },
          };
        case "session.act":
          return { result: { error: null, performed: ["Typed milk"] } };
        default:
          return undefined;
      }
    },
    { computerUseVersion: 2, ownerViewVersion: 3 },
    app,
  );
}

async function deviceTool(
  gateway: Awaited<ReturnType<typeof integrationGateway>>,
  tool: string,
  device = "studio-mac",
) {
  const found = await gateway.call("plugin_search", { query: tool });
  // A plugin on one computer is named without it; on several, and on a phone, with each.
  const items = (found.items as { path: string }[]).filter((i) => i.path.endsWith("." + tool));
  const item =
    items.find((i) => i.path.includes(device)) ?? items.find((i) => !i.path.includes("my-iphone"));
  if (!item) throw new Error(JSON.stringify(found));
  return item.path;
}

it("keeps the first device within reach while access notices wait in Settings", async (ctx) => {
  const { host, keep, page, other, open, both, text } = await openHome(ctx);
  keep(await connectAgent(host, { scope: "selected", tasks: false, resources: [] }));
  keep(await connectAgent(host, { scope: "everything" }));
  await page.setViewportSize({ width: 320, height: 568 });
  const notice = (p: Page) => p.locator('.pop-up[data-layout="agent-access"]');
  const firstDevice = (p: Page) => p.locator(".device-tree__open").first();
  const ready = async (p: Page) => {
    await notice(p)
      .getByText(/can now use everything you allow/)
      .waitFor();
    await notice(p).getByRole("button", { name: "Disconnect" }).waitFor();
    await firstDevice(p).waitFor();
  };
  await open("/settings/devices");
  await both(ready);
  await both((p) => firstDevice(p).click());
  await both((p) => unfolded(p, text(p, "Always on")));

  await other.setViewportSize({ width: 320, height: 240 });
  await other.goto("/settings/devices");
  await ready(other);
  const card = notice(other);
  await expect
    .poll(() => card.locator(".pop-up__words").evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true);
  await card.getByRole("button", { name: "Disconnect" }).click({ trial: true });
  await other.getByRole("link", { name: "Manage browsers" }).click();
  await other.waitForURL(/\/settings\/sign-ins\/browsers/);

  await page.goto("/settings/devices");
  await ready(page);
  const pane = page.locator(".settings-content");
  const height = () => pane.evaluate((el) => el.clientHeight);
  const top = () => firstDevice(page).evaluate((el) => el.getBoundingClientRect().top);
  const close = notice(page).getByRole("button", { name: "Close" });
  const tall = await top();
  const fullHeight = await height();
  await page.locator(".settings__list").click();
  await page.getByRole("searchbox", { name: "Search settings" }).click();
  await page.getByRole("link", { name: "Devices", exact: true }).click();
  await close.click();
  await notice(page)
    .getByText(/” connected/)
    .waitFor();
  await expect.poll(top).toBeLessThan(tall);
  const short = await top();
  await close.click();
  await notice(page).waitFor({ state: "hidden" });
  await expect.poll(top).toBeLessThan(short);
  expect(await height()).toBe(fullHeight);
}, 90000);

it("stops, resumes and disconnects an agent by hand while a notice is up", async (ctx) => {
  const { host, keep, page } = await openHome(ctx);
  const agent = keep(await connectAgent(host, { scope: "selected", tasks: false, resources: [] }));
  const notice = page.locator('.pop-up[data-layout="agent-access"]');
  const control = (name: string) =>
    name === "Disconnect"
      ? page.locator(".connected-agent__end .btn--danger")
      : page.locator(".settings-content").getByText(name, { exact: true });
  const covered: string[] = [];
  // What the last press reached, for a press that nothing follows.
  await page.addInitScript(() => {
    addEventListener(
      "click",
      ({ target, clientX, clientY }) => {
        const button = target instanceof Element ? target.closest("button") : null;
        // The newest notice can replace the one we saw before Playwright clicked.
        const card = button?.closest<HTMLElement>(".pop-up");
        if (card && button?.matches(".pop-up__close")) {
          card.dataset.clicked = "true";
          Object.assign(window, { clickedNotice: card.innerText });
        }
        const pressed = {
          target: target instanceof Element ? target.outerHTML.slice(0, 160) : null,
          disabled: button?.disabled ?? null,
          ariaDisabled: button?.getAttribute("aria-disabled") ?? null,
          clientX,
          clientY,
        };
        Object.assign(window, { pressed });
      },
      true,
    );
  });
  // The mouse at the control's own place: `click()` would scroll it clear of the notice first.
  const press = async (
    size: string,
    name: "Stop" | "Resume" | "Disconnect",
    asItStands = false,
  ) => {
    const button = control(name);
    await expect.poll(() => button.isEnabled(), { timeout: 10_000 }).toBe(true);
    if (!asItStands) await button.evaluate((el) => el.scrollIntoView({ block: "nearest" }));
    // The page may still change under a hand that has just pressed: it stands still first.
    const where = async () => JSON.stringify(await button.boundingBox());
    let stood = "";
    await expect
      .poll(
        async () => {
          const before = stood;
          stood = await where();
          return stood === before;
        },
        { interval: 150 },
      )
      .toBe(true);
    const { x, y, over } = await button.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      // All of it, not only its middle.
      const hit = [box.left + 4, x, box.right - 4]
        .flatMap((left) =>
          [box.top + 4, y, box.bottom - 4].map((top) => document.elementFromPoint(left, top)),
        )
        .find((hit) => !el.contains(hit));
      return { x, y, over: hit === undefined ? null : (hit?.className ?? "nothing") };
    });
    if (over === null) await page.mouse.click(x, y);
    else {
      covered.push(`${size}: ${name} under ${over}`);
      await button.evaluate((el: HTMLElement) => el.click());
    }
    const follows = {
      Stop: control("Resume"),
      Resume: control("Stop"),
      Disconnect: page.getByRole("button", { name: "Cancel" }),
    }[name];
    await follows.waitFor({ timeout: 10_000 }).catch(async () => {
      if (artifacts) await page.screenshot({ path: join(artifacts, "nothing-followed.png") });
      const now = await page.evaluate(
        ([x, y]) => ({
          under: document.elementsFromPoint(x!, y!).map((el) => el.outerHTML.slice(0, 160)),
          pressed: (window as unknown as { pressed?: unknown }).pressed,
        }),
        [x, y],
      );
      const found = { size, name, x, y, stood, stands: await where().catch(() => "gone"), ...now };
      throw new Error("Nothing followed a press: " + JSON.stringify(found, null, 2));
    });
  };
  const pictures = async (name: string) => {
    if (!artifacts) return;
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
      await page.screenshot({ path: join(artifacts, `${name}-${colorScheme}.png`) });
    }
  };
  const everything = page.getByRole("radio", { name: "Everything I’ve allowed" });
  const toEnd = async () => {
    await everything.and(page.locator("[aria-checked=true],:checked")).waitFor();
    await page.locator(".settings-content").evaluate((el) => (el.scrollTop = el.scrollHeight));
  };
  // Closed, one notice makes way for the next, which may come only once the Home has heard: none
  // is left when a page opened anew shows none.
  const closeAll = async (which: Locator) => {
    const closed: string[] = [];
    await which.waitFor();
    while (await which.count()) {
      await which.getByRole("button", { name: "Close" }).click();
      closed.push(
        await page.evaluate(() => (window as unknown as { clickedNotice: string }).clickedNotice),
      );
      await page.locator(".pop-up[data-clicked]").waitFor({ state: "detached" });
      if (await which.count()) continue;
      await page.reload();
      await toEnd();
      await page.waitForTimeout(500);
    }
    return closed;
  };
  const closeNotices = () => closeAll(notice);
  const nextNotice = async () => {
    const said = await notice.allInnerTexts();
    keep(await connectAgent(host, { scope: "everything" }));
    await expect.poll(async () => (await notice.allInnerTexts())[0] ?? said[0]).not.toBe(said[0]);
    await page.waitForTimeout(300);
  };

  // The person gives the agent more and stops it at once, then again with the app opened anew,
  // which says what the agent was given.
  await page.setViewportSize({ width: 1360, height: 820 });
  await page.goto("/settings/external-agents/" + agent.id);
  await page.locator(".settings-content .agent-options > summary").click();
  await everything.click();
  await toEnd();
  await press("changed", "Stop");
  await press("changed", "Resume");
  await control("Stop").waitFor();
  await page.reload();
  await notice.getByText(/can now use everything you allow/).waitFor();
  await control("Stop").waitFor();
  await toEnd();
  await pictures("changed-opened-again");
  await press("changed, opened again", "Stop");
  await press("changed, opened again", "Resume");

  // The desktop app's own size first, without its sidebar and with it, then its smallest height,
  // the narrowest wide window and a phone. The notice is in the middle of what the sidebar leaves.
  for (const [width, height, sidebar] of [
    [1360, 820, "closed"],
    [1360, 820],
    [901, 560],
    [901, 820],
    [1280, 800],
    [390, 844],
  ] as const) {
    const size = `${width}x${height}${sidebar ? `-sidebar-${sidebar}` : ""}`;
    await page.setViewportSize({ width, height });
    await page.evaluate(
      (closed) => localStorage.setItem("opensteer.sidebar-collapsed", String(closed)),
      sidebar === "closed",
    );
    await page.goto("/settings/external-agents/" + agent.id);
    await control("Stop").waitFor();
    await closeNotices();
    // At the end of the page, where Stop is, when a notice comes.
    await toEnd();
    await pictures(`${size}-1-no-notice`);
    await nextNotice();
    await pictures(`${size}-2-stop`);
    // A taller notice must leave Stop in reach even before the person scrolls again.
    await press(size, "Stop", true);
    await control("Resume").waitFor();
    await press(size, "Disconnect");
    await page.getByRole("button", { name: "Cancel" }).click();
    await press(size, "Resume");
    await control("Stop").waitFor();
  }
  expect(covered).toEqual([]);

  // Whoever reads the top of a page longer than its window stays there as a notice comes.
  for (const [width, height] of [
    [1360, 820],
    [901, 560],
  ] as const) {
    await page.setViewportSize({ width, height });
    await page.goto("/settings/external-agents/" + agent.id);
    await closeNotices();
    await toEnd();
    const content = page.locator(".settings-content");
    expect(await content.evaluate((el) => el.scrollTop)).toBeGreaterThan(1);
    await content.evaluate((el) => (el.scrollTop = 0));
    const tall = await content.evaluate((el) => el.clientHeight);
    await nextNotice();
    expect(await content.evaluate((el) => el.clientHeight)).toBeLessThan(tall);
    expect(await content.evaluate((el) => el.scrollTop)).toBe(0);
  }

  // Several notices in a low window: one stands, the others wait, and Settings keeps its half.
  const cards = page.locator(".pop-up");
  const settings = page.locator(".dialog--large");
  const heightOf = (locator: Locator) => locator.evaluate((el: HTMLElement) => el.offsetHeight);
  const disconnectFromNotice = async () => {
    await notice.getByRole("button", { name: "Disconnect" }).click();
    await page.locator(".dialog:not(.dialog--large) .btn--danger").click();
  };
  const settled = async (name: string) => {
    await page.waitForTimeout(300);
    await pictures(name);
    const { height } = page.viewportSize()!;
    expect(await heightOf(settings)).toBeGreaterThanOrEqual(Math.floor(height / 2));
    for (const card of await cards.all()) {
      const box = (await card.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(height);
    }
  };
  await page.setViewportSize({ width: 901, height: 560 });
  await page.goto("/settings/external-agents/" + agent.id);
  await closeNotices();
  // “My iPhone was added” stands already. This one couldn't be disconnected, which stands too.
  await nextNotice();
  await page.route("**/v1/rpc/commands.dispatch", (route) =>
    route.continue({
      postData: route
        .request()
        .postData()!
        .replace(/"connectionId":"[^"]+"/, '"connectionId":"-"'),
    }),
  );
  await disconnectFromNotice();
  await cards.getByText("Couldn’t disconnect this agent").waitFor();
  await page.unroute("**/v1/rpc/commands.dispatch");
  // The next agent is disconnected, which a confirmation says over the notice of another one.
  await nextNotice();
  await nextNotice();
  await toEnd();
  await disconnectFromNotice();
  const confirmation = cards.getByText("Agent disconnected");
  await confirmation.waitFor();
  await notice.waitFor();
  await settled("901x560-several");
  await press("901x560, several", "Stop", true);
  await control("Resume").waitFor();
  await press("901x560, several", "Resume");
  await control("Stop").waitFor();
  await confirmation.waitFor({ state: "hidden" });
  expect(await cards.count()).toBe(1);
  // Closed, the next one that waited comes, until none is left.
  const waited = await closeAll(cards);
  expect(waited.join("\n")).toMatch(/can now use[^]*Couldn’t disconnect[^]*My iPhone was added/);

  // A confirmation alone moves nothing, and a press goes through it.
  await page.setViewportSize({ width: 1360, height: 820 });
  await toEnd();
  const content = page.locator(".settings-content");
  const place = async () => [
    await heightOf(settings),
    await content.evaluate((el) => el.scrollTop),
  ];
  const before = await place();
  await nextNotice();
  await disconnectFromNotice();
  await confirmation.waitFor();
  await notice.waitFor({ state: "hidden" });
  await page.waitForTimeout(300);
  expect(await place()).toEqual(before);
  await pictures("1360x820-confirmation");
  await press("1360x820, confirmation", "Stop", true);
  await control("Resume").waitFor();
  await confirmation.waitFor();
  await press("1360x820, confirmation", "Resume");
  await control("Stop").waitFor();

  // A window lower than the app's own: the notice scrolls inside, and its buttons stay in reach.
  for (const height of [400, 260]) {
    await page.setViewportSize({ width: 901, height });
    await toEnd();
    await nextNotice();
    await settled(`901x${height}`);
    await notice.getByRole("button", { name: "Disconnect" }).click({ trial: true });
    if (height === 260)
      expect(await notice.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0);
    await press(`901x${height}`, "Stop", true);
    await control("Resume").waitFor();
    await press(`901x${height}`, "Resume");
    await control("Stop").waitFor();
    await closeNotices();
  }
  expect(covered).toEqual([]);
}, 180000);

it("keeps connected agents inside their selection and asks separately about changes", async (ctx) => {
  const {
    host,
    caller,
    mac,
    helper,
    reminders,
    desktop,
    keep,
    both,
    open,
    shot,
    radio,
    enter,
    choose,
    waiting,
    card,
  } = await openHome(ctx);
  await open("/settings/devices");
  await enter("Studio Mac");
  await choose("30-full", "Full access");
  const run = await dispatchCallerRun(host, caller, {
    key: randomUUID(),
    title: "Plan my afternoon",
  });
  const gateway = keep(await integrationGateway(run.integrationTools));
  const write = await deviceTool(gateway, "create_reminder");
  const list = await deviceTool(gateway, "list_events");
  expect(await useNotes(gateway)).not.toHaveProperty("isError", true);
  await run.complete();
  const selected = keep(
    await connectAgent(
      host,
      AgentGrantSchema.parse({
        scope: "selected",
        tasks: false,
        resources: [
          {
            kind: "plugin",
            target: {
              kind: "installed",
              pluginId: reminders.pluginId,
              deviceId: mac.runnerId,
            },
            access: "read-write",
          },
          {
            kind: "device-thing",
            deviceId: mac.runnerId,
            thing: deviceThingKey(apps.notes),
            app: apps.notes,
            access: "read-write",
          },
        ],
      }),
      "approval-required",
    ),
  );
  const all = keep(await connectAgent(host, { scope: "everything" }, "approval-required"));
  const range = { start: "2026-10-01", end: "2026-10-02" };
  const outside = await selected.call("plugin_call", { calls: { path: list, input: range } });
  expect(outside.structuredContent).toEqual({
    error: { code: "not_found", message: hiddenTargetMessage, next: null },
  });
  expect(JSON.stringify(outside)).not.toMatch(/calendar|studio mac|ask first/i);
  expect(
    JSON.stringify(await selected.call("plugin_search", { query: "list_events" })),
  ).not.toMatch(/calendar/i);
  expect(JSON.stringify(await selected.call("opensteer_state", { area: "access" }))).not.toMatch(
    /calendar/i,
  );
  expect(await waiting()).toHaveLength(0);
  const one = async () => {
    const first = await waitForValue(async () => (await waiting())[0]?.request, 20000);
    expect(await waiting()).toHaveLength(1);
    await open("/?ask=" + first.id);
    return first;
  };
  helper.answer = () => ({ id: "R1" });
  const headings = new Set<string>();
  for (const [agent, label, n] of [
    [all, "Everything I’ve allowed", 31],
    [selected, "Selected access", 35],
  ] as const) {
    await open("/settings/external-agents/" + agent.id);
    await both((p) => unfolded(p, p.getByRole("radio", { name: label, checked: true })));
    await both((p) => radio(p, "Ask me").and(p.locator("[aria-checked=true],:checked")).waitFor());
    await both(async (p) => {
      const heading = await p.locator(".connected-agent__header h1").innerText();
      expect(heading).toMatch(/Data app agent\s+·\s+Added /u);
      headings.add(heading.replace(/\s+/gu, " "));
    });
    expect(headings.size).toBe(agent === all ? 1 : 2);
    await shot(n + "-agent");
    await open("/settings/plugins/installed/" + reminders.pluginId + "?device=" + mac.runnerId);
    await choose(n + 1 + "-ask", "Ask first");
    const before = helper.invocations.length;
    const args = { calls: { path: write, input: { title: "Buy milk" } } };
    const access = (await agent.call("plugin_call", args)).structuredContent;
    expect(access).toMatchObject({
      status: "pending",
      phase: "access",
      operationId: expect.any(String),
    });
    const first = await one();
    expect(first.command?.type).toBe("access.set");
    expect(helper.invocations).toHaveLength(before);
    await card(n + 2 + "-access");
    const pending = agent.call("plugin_call", { ...args, operationId: access!.operationId });
    const second = await one();
    expect(second.id).not.toBe(first.id);
    expect(helper.invocations).toHaveLength(before);
    await card(n + 3 + "-change", "Allow once");
    expect(await pending).not.toHaveProperty("isError", true);
    expect(helper.invocations).toHaveLength(before + 1);
    expect(await waiting()).toHaveLength(0);
  }
  await open("/settings/plugins/installed/" + reminders.pluginId + "?device=" + mac.runnerId);
  await choose("38-refuse", "Don’t allow");
  const count = helper.invocations.length;
  for (const agent of [all, selected]) {
    const denied = await agent.call("plugin_call", {
      calls: { path: write, input: { title: "Do not run" } },
    });
    expect(denied.isError).toBe(true);
    expect(await waiting()).toHaveLength(0);
  }
  expect(helper.invocations).toHaveLength(count);
  await open("/settings/devices");
  await enter("Studio Mac");
  await choose("39-ask", "Ask first");
  const edit = async () => {
    const args = {
      computerId: mac.runnerId,
      app: apps.notes.bundleId,
      code: 'const w=await (await app("Notes")).window();await w.observe();await w.type("milk")',
    };
    const access = (await selected.call("computer_use", args)).structuredContent;
    expect(access).toMatchObject({ status: "pending", operationId: expect.any(String) });
    return selected.call("computer_use", { ...args, operationId: access!.operationId });
  };
  const firstEdit = edit();
  expect((await one()).command?.type).toBe("access.set");
  await card("39-decline", "Not now");
  expect((await firstEdit).structuredContent).toMatchObject({
    error: { code: "access_denied", message: expect.stringContaining("declined") },
  });
  const next = edit();
  expect((await one()).command?.type).toBe("access.set");
  await card("39-notes");
  await one();
  await card("39-review", "Allow once");
  expect(await next).not.toHaveProperty("isError", true);
  expect(desktop.requests.filter((r) => r.method === "session.act")).toHaveLength(1);
}, 180000);

async function mailboxes(host: Awaited<ReturnType<typeof startMachineAccessWireHost>>) {
  const service = host.runtime.plugins!;
  const ownerContext = { caller: "personal", mode: "automatic" as const };
  const home = new EngineHome(host.store.database, host.ownerId);
  const name = "Mailboxes";
  const files = pluginFixtureFiles(1, ["api.fixture.invalid"]).map((file) =>
    file.path !== "index.ts"
      ? file
      : {
          ...file,
          content:
            file.content.slice(0, file.content.indexOf("export default")) +
            `
 export default defineApp({user:{accounts:{service:service.many()}}},async ({user})=>({
 tools:router({
 list:query({input:object({})},async()=>user.accounts.service.map(a=>a.id)),
 read:query({input:object({accountId:string()})},async()=>user.accounts.service.map(a=>a.id)),
 write:mutation({input:object({})},async()=>user.accounts.service.map(a=>a.id)),
 })
 }));
 `,
        },
  );
  const installed = await service.install(
    { kind: "files", files, name, publication: await home.publication(name) },
    ownerContext,
  );
  if (installed.status !== "installed") throw new Error(JSON.stringify(installed));
  const { id, slug, requirements } = installed.plugin;
  const slot = { plugin: id, requirement: "service", scope: "user" as const };
  const link = async (label: string) => {
    const account = await service.createApiKeyAccount(
      {
        provider: requirements.accounts.service!.provider,
        method: "key",
        label,
        fields: { token: "fixture-" + label },
      },
      ownerContext,
    );
    await service.linkAccount(
      {
        ...slot,
        account: account.id,
        consent: await service.reviewAccountLink(slot, ownerContext),
      },
      ownerContext,
    );
    return account.id;
  };
  return { id, slug, work: await link("Work"), personal: await link("Personal") };
}

it("limits a real plugin to one account and then to one tool", async (ctx) => {
  const { host, caller, keep, page, both, open, shot, text, radio, enter, choose, saved, waiting } =
    await openHome(ctx);
  const { id, slug, work, personal } = await mailboxes(host);
  const run = await dispatchCallerRun(host, caller, { key: randomUUID(), title: "Check mail" });
  const gateway = keep(await integrationGateway(run.integrationTools));
  const use = (tool: string) => pluginCall(gateway, "tools." + slug + "." + tool, {});
  await open("/settings/plugins");
  await both((p) => text(p, "Mailboxes").waitFor());
  await shot("40-plugins");
  await enter("Mailboxes");
  await both((p) => text(p, "Work").waitFor());
  await shot("41-accounts");
  const account = (accountId: string) =>
    open("/settings/plugins/installed/" + id + "?account=" + accountId);
  await account(personal);
  await choose("42-personal", "Don’t allow");
  await account(work);
  await choose("43-work", "Allow");
  const readAccount = (accountId: string) =>
    pluginCall(gateway, "tools." + slug + ".read", { accountId });
  expect((await readAccount(work)).value).toEqual([work]);
  expect((await readAccount(personal)).failure).toBeTruthy();
  expect((await use("list")).value).toEqual([work]);
  expect((await use("write")).value).toEqual([work]);
  await choose("44-read", "Read-only tools");
  expect((await use("list")).value).toEqual([work]);
  // An unnamed call can still use the app itself. No account may reach this tool.
  expect((await use("write")).value).toEqual([]);
  await radio(page, "Specific tools").click();
  const write = (p: Page) => p.getByRole("checkbox", { name: /write/i });
  await both((p) => write(p).waitFor());
  await write(page).check();
  await saved("45-tools", (p) => write(p).and(p.locator(":checked")).waitFor());
  await page.getByRole("checkbox", { name: /list/i }).uncheck();
  await saved("46-no-list", (p) =>
    p.getByRole("checkbox", { name: /list/i }).and(p.locator(":not(:checked)")).waitFor(),
  );
  expect((await use("write")).value).toEqual([work]);
  expect((await use("list")).value).toEqual([]);
  expect(await waiting()).toHaveLength(0);
  await run.complete();
}, 180000);

it("answers a waiting account card after restarting the Home process", async (ctx) => {
  const { host, keep, page, both, open, shot, button, radio, choose } = await openHome(ctx);
  const { id, slug, work } = await mailboxes(host);
  const account = "/settings/plugins/installed/" + id + "?account=" + work;
  await open(account);
  await choose("50-ask", "Ask first");
  const agent = keep(
    await connectAgent(host, {
      scope: "selected",
      tasks: false,
      resources: [
        {
          kind: "plugin",
          target: { kind: "installed", pluginId: id },
          access: "read-write",
          accounts: [{ accountId: work, access: "read-write" }],
        },
      ],
    }),
  );
  const db = createDatabase({ connectionString: host.config.databaseUrl });
  ctx.onTestFinished(() => db.destroy());
  const boot = async () => {
    const child = spawn(process.execPath, ["apps/host/dist/main.js"], {
      env: {
        PATH: process.env.PATH,
        HOME: directory,
        TMPDIR: tmpdir(),
        ...host.environment,
        OPENSTEER_PROCESS_SUPERVISOR_EXECUTABLE:
          process.env.OPENSTEER_PROCESS_SUPERVISOR_EXECUTABLE,
      },
    });
    let ready = false;
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (line.includes("Opensteer Host listening")) ready = true;
    });
    child.stderr.on("data", (chunk) => console.error(String(chunk).slice(0, 450)));
    const exited = once(child, "exit");
    const stop = async () => {
      if (child.exitCode === null) child.kill("SIGTERM");
      expect((await exited)[0]).toBe(0);
    };
    ctx.onTestFinished(stop);
    await waitForValue(async () => (ready || child.exitCode !== null ? true : undefined), 45000);
    expect(ready).toBe(true);
    return stop;
  };
  await both((p) => p.goto("about:blank"));
  await host.runtime.close();
  const stop = await boot();
  const args = { calls: { path: "tools." + slug + ".read", input: { accountId: work } } };
  // The listening socket precedes the first account read on a cold Home.
  // Verify the restored rule before asking this process to apply it.
  await open(account);
  await both((p) =>
    radio(p, "Ask first").and(p.locator('[aria-checked="true"],:checked')).waitFor(),
  );
  const pending = agent.call("plugin_call", args).catch(() => null);
  const request = await waitForValue(
    () => db.selectFrom("requests").select("id").where("status", "=", "pending").executeTakeFirst(),
    20000,
  );
  const card = async (name: string) => {
    await open("/?ask=" + request.id);
    await both((p) => button(p, "Always allow").waitFor());
    await shot(name);
  };
  await card("51-before");
  await both((p) => p.goto("about:blank"));
  await stop();
  await pending;
  await boot();
  await card("52-after");
  const answer = button(page, "Always allow");
  await pressAnswer(answer, () => answer.waitFor({ state: "hidden", timeout: 1_000 }));
  await both((p) => button(p, "Always allow").waitFor({ state: "hidden" }));
  await open(account);
  await both((p) => radio(p, "Allow").and(p.locator("[aria-checked=true]")).waitFor());
  await shot("53-answered");
  expect(
    await db
      .selectFrom("requests")
      .select("status")
      .where("id", "=", request.id)
      .executeTakeFirst(),
  ).toEqual({ status: "fulfilled" });
  const again = await agent.call("plugin_call", args);
  expect(again.structuredContent).toMatchObject({
    result: { execution: { value: { ok: true, value: [work] } } },
  });
}, 180000);

it("keeps controls reachable while notices wait on Home and in Settings", async (ctx) => {
  const { host, keep, page } = await openHome(ctx);
  const agent = keep(await connectAgent(host, { scope: "everything" }));
  const failures: string[] = [];
  const notice = page.locator(".pop-up").first();
  for (const route of ["/settings/external-agents/" + agent.id, "/"]) {
    await page.goto(route);
    await notice.waitFor();
    const settings = route !== "/";
    if (settings) {
      await page.locator(".settings-content").getByText("Stop", { exact: true }).waitFor();
    } else {
      const editor = page.locator("[contenteditable=true],textarea").first();
      if (await editor.isVisible()) await editor.fill("Check the report");
    }
    for (const [width, height, inset, scale] of [
      [1440, 800, 0, 100],
      [901, 560, 0, 100],
      [900, 560, 0, 100],
      [390, 844, 330, 100],
      [320, 568, 260, 100],
      [320, 568, 0, 150],
      [320, 450, 0, 100],
      [390, 360, 0, 100],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(
        ({ inset, scale }) => {
          document.documentElement.style.fontSize = scale + "%";
          Object.defineProperty(window.visualViewport, "height", {
            configurable: true,
            value: innerHeight - inset,
          });
          window.visualViewport!.dispatchEvent(new Event("resize"));
        },
        { inset, scale },
      );
      await page.waitForTimeout(350);
      if (settings)
        await page.locator(".settings-content").evaluate((el) => (el.scrollTop = el.scrollHeight));
      const name = [settings ? "settings" : "home", width, height, inset, scale].join("-");
      const hits = await page.evaluate(() =>
        Array.from(document.querySelectorAll("button,summary,[contenteditable=true]")).flatMap(
          (el) => {
            const r = el.getBoundingClientRect(),
              x = r.x + r.width / 2,
              y = r.y + r.height / 2;
            if (!r.width || !r.height || el.closest(".pop-up")) return [];
            if (document.querySelector(".settings-content") && !el.closest(".settings-content"))
              return [];
            if (!document.elementsFromPoint(x, y).some((hit) => el.contains(hit))) return [];
            return document.elementFromPoint(x, y)?.closest(".pop-up")
              ? [el.getAttribute("aria-label") || el.textContent || el.className]
              : [];
          },
        ),
      );
      if (!settings && width <= 900) expect(await page.locator(".pop-up").count()).toBe(1);
      if (settings && (inset || width === 320)) {
        const stop = page.locator(".settings-content").getByText("Stop", { exact: true });
        const box = (await stop.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(height - inset);
      }
      if (!settings && height - inset <= 360) {
        // A clipped button can be absent from elementsFromPoint altogether.
        for (const label of ["Attach", /^Agent and model/, "Start task"]) {
          const button = page.getByRole("button", { name: label, exact: true });
          const reachable = await button.evaluate((el) => {
            const rect = el.getBoundingClientRect();
            return el.contains(
              document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2),
            );
          });
          if (!reachable) failures.push(name + " clipped " + label);
        }
      }
      if (hits.length) failures.push(name + " " + hits.join(","));
      if (artifacts)
        await page.screenshot({
          path: join(artifacts, name + ".png"),
          clip: { x: 0, y: 0, width, height: height - inset },
        });
      if (settings && height - inset <= 450) {
        for (const label of ["Ask me", "Don’t ask", "Connection details"]) {
          await page
            .locator(".settings-content")
            .getByText(label, { exact: true })
            .click({ trial: true, timeout: 3000 });
        }
      }
    }
  }
  expect(failures).toEqual([]);
}, 120000);

it("pauses a Settings confirmation while the pointer rests on its words", async (ctx) => {
  const { host, keep, page } = await openHome(ctx);
  const agent = keep(await connectAgent(host, { scope: "everything" }));
  await page.goto("/settings/external-agents/" + agent.id);
  const notice = page.locator('.pop-up[data-layout="agent-access"]');
  await notice.waitFor();
  keep(await connectAgent(host, { scope: "everything" }));
  await page.waitForTimeout(500);
  const disconnect = notice.last().getByRole("button", { name: "Disconnect" });
  await disconnect.focus();
  await page.keyboard.press("Enter");
  await page.locator(".dialog:not(.dialog--large) .btn--danger").click();
  const confirmation = page.locator(".pop-up").getByText("Agent disconnected");
  await confirmation.waitFor();
  await page.waitForTimeout(400);
  const box = (await confirmation.boundingBox())!;
  await page.mouse.move(box.x + 12, box.y + box.height / 2);
  if (artifacts) await page.screenshot({ path: join(artifacts, "hover.png") });
  await page.waitForTimeout(5000);
  expect(await confirmation.isVisible()).toBe(true);
  await page.mouse.move(0, 0);
  await confirmation.waitFor({ state: "hidden", timeout: 10000 });
}, 60000);

it("leaves the Attach menu available with a notice on screen", async (ctx) => {
  const { host, keep, page } = await openHome(ctx);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const attach = page.getByRole("button", { name: "Attach", exact: true });
  await attach.waitFor();
  keep(await connectAgent(host, { scope: "everything" }));
  await page.locator('.pop-up[data-layout="agent-access"]').first().waitFor();
  await attach.click({ timeout: 3000 });
  const files = page.getByRole("menuitem", { name: /Photos & files/ });
  await page.waitForTimeout(400);
  if (artifacts) await page.screenshot({ path: join(artifacts, "attach.png") });
  await files.click({ trial: true, timeout: 2000 });
}, 60000);
