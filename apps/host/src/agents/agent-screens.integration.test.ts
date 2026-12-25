import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createId, type TabId, type ThreadId } from "@opensteer/core";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import {
  HostToRunnerMessageSchema,
  ScreenSchema,
  WorkspaceSnapshotSchema,
} from "@opensteer/protocol";
import { chromium, type Page } from "playwright-core";
import { expect, it, onTestFinished } from "vitest";
import { z } from "zod";
import { ownChild } from "./owned-child.test-support.js";
import { callMcpTool } from "../mcp/call-tool.test-support.js";
import { startPersonalRuntime } from "../runtime/personal-startup.test-support.js";
import { buildTestWeb } from "../runtime/web-distribution.test-support.js";
import { createPersonalVerticalStack } from "./vertical-stack.test-support.js";

const screenList = z.object({
  area: z.literal("view"),
  view: z.object({
    screens: z.array(
      WorkspaceSnapshotSchema.extend({
        ...ScreenSchema.omit({ focused: true }).shape,
        screenId: z.string(),
        call: z.boolean(),
      }),
    ),
  }),
});

// The integration launcher builds the Browser Runtime. Its guest pages stay on about:blank.
async function startTabBrowser(directory: string) {
  const bridgeToken = randomUUID();
  const runtimeId = "agent-screens";
  const child = spawn(process.execPath, ["apps/browser-runtime/dist/main.js"], {
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
      OPENSTEER_BROWSER_BRIDGE_TOKEN: bridgeToken,
      OPENSTEER_BROWSER_HEADLESS: "true",
      OPENSTEER_BROWSER_PORT: "0",
      OPENSTEER_BROWSER_PROFILE_ROOT: join(directory, "profiles"),
      OPENSTEER_BROWSER_RUNTIME_ID: runtimeId,
      OPENSTEER_CHROMIUM_EXECUTABLE: chromium.executablePath(),
      OPENSTEER_MODE: "development",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const owned = ownChild(child);
  onTestFinished(() => owned.close(() => child.kill("SIGTERM"), 10_000));
  let port: number | undefined;
  const ready = z.object({ event: z.literal("browser-runtime.ready"), port: z.number() });
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (port !== undefined) return;
    const result = ready.safeParse(JSON.parse(line));
    if (result.success) port = result.data.port;
  });
  await expect.poll(() => port ?? child.exitCode, { timeout: 15_000 }).not.toBeNull();
  if (!port) throw new Error("Browser Runtime exited before publishing its port");
  return { bridgeToken, runtimeId, url: new URL(`http://127.0.0.1:${port}`) };
}

async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "agent-screens-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const webDistribution = await buildTestWeb(join(directory, "web"));
  const db = await cloneTestDatabase("host");
  onTestFinished(() => db.drop());
  const tokens = new Map<string, string>();
  const personal = await startPersonalRuntime({
    databaseUrl: db.url,
    webDistribution,
    browser: await startTabBrowser(directory),
    agentHome: { computerId: createId("runner"), path: join(directory, "home") },
    engineArguments: ["--scenario=interrupt"],
    runnerWire: {
      filter(direction, frame) {
        if (direction === "host" && frame.type === "host.command") {
          const message = HostToRunnerMessageSchema.parse(frame);
          if (message.type === "host.command" && message.command.type === "run.execute") {
            const { runId, runToken } = message.command.context;
            tokens.set(runId, runToken);
          }
        }
        return true;
      },
    },
  });
  onTestFinished(() => personal.close());
  const { host, hostOrigin, sessionCookie, api } = personal;
  await expect.poll(() => host.browser.available, { timeout: 10_000 }).toBe(true);
  async function openTab() {
    const result = await api["commands.dispatch"]({
      type: "tab.open",
      idempotencyKey: randomUUID(),
      target: { kind: "page", guest: true, url: "about:blank" },
    });
    if (!result.ok) throw new Error(result.error.message);
    if (result.data.type !== "tab.open") throw new Error("Expected a tab");
    return result.data.tab.tabId;
  }
  const first = await openTab();
  const second = await openTab();
  const third = await openTab();
  expect(new Set([first, second, third]).size).toBe(3);

  // Use the token the Host sent to the real Runner for the held turn in A.
  const app = createPersonalVerticalStack(personal.agentHome, personal);
  const { providerId, modelId } = personal.initialCatalog.models[0]!;
  const modelSelection = { providerId, modelId, options: {} };
  const taskA = await app.createThread({ modelSelection, title: "Agent task" });
  const taskB = await app.createThread({ modelSelection, title: "Person task" });
  const { runId } = await app.queueMessage({ threadId: taskA, text: "Keep working" });
  if (!runId) throw new Error("Expected a Run");
  await expect
    .poll(
      async () =>
        (
          await host.store.database
            .selectFrom("runs")
            .select("status")
            .where("id", "=", runId)
            .executeTakeFirstOrThrow()
        ).status,
      { timeout: 15_000 },
    )
    .toBe("running");
  const token = tokens.get(runId);
  if (!token) throw new Error("No Run token dispatched");
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await callMcpTool(hostOrigin, token, name, args);
    expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
    return result.structuredContent;
  };
  const screens = async () =>
    screenList.parse(await call("opensteer_state", { area: "view" })).view.screens;
  const show = (target: { tabId: TabId } | { taskId: ThreadId }, screenId?: string) =>
    call("show_to_person", { target, screenId });

  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  async function openPage(task: ThreadId, tab?: TabId) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(10000);
    await page.context().addCookies(
      sessionCookie.split(";").map((pair) => {
        const split = pair.indexOf("=");
        return {
          url: hostOrigin.origin,
          name: pair.slice(0, split).trim(),
          value: pair.slice(split + 1),
        };
      }),
    );
    const url = new URL(`/tasks/${task}`, hostOrigin);
    if (tab) url.search = new URLSearchParams({ panel: "browser", tab }).toString();
    await page.goto(url.href);
    await composer(page).waitFor();
    return page;
  }
  return { openPage, screens, show, taskA, taskB, first, second, third };
}

const toolbar = (page: Page) =>
  page.locator('.place input[aria-label="Search or enter address"]:enabled');
const composer = (page: Page) => page.locator("[data-composer-input]:visible");
async function checkPage(page: Page, task: ThreadId, tab: TabId) {
  await page.locator(`.place[data-place-key="${tab}"]:visible`).waitFor();
  const url = new URL(page.url());
  expect(url.pathname).toBe(`/tasks/${task}`);
  expect(url.searchParams.get("tab")).toBe(tab);
  await composer(page).waitFor();
}

it("lets a Run see and show tabs and tasks in the person's open windows", async () => {
  const { openPage, screens, show, taskA, taskB, first, second, third } = await setup();
  // A asks while the person has a half-written message in B.
  const page = await openPage(taskB);
  const draft = "Half a thought";
  const field = composer(page);
  expect(new URL(page.url()).pathname).toBe(`/tasks/${taskB}`);
  await field.fill(draft);
  const focusedDraft = async (step: string) => {
    // An empty tab's address field mounts after the route changes and can steal focus.
    await toolbar(page).waitFor();
    const focus = await field.evaluate((el) =>
      el === document.activeElement
        ? "composer"
        : (document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName),
    );
    expect.soft(focus, step).toBe("composer");
    expect(await field.textContent()).toBe(draft);
  };
  expect(await field.evaluate((el) => el.matches(":focus"))).toBe(true);
  expect(await page.locator(".place:visible").count()).toBe(0);
  await expect
    .poll(screens, { timeout: 10_000 })
    .toMatchObject([{ foreground: true, taskId: taskB, tabId: null, draft: true }]);
  expect(JSON.stringify(await screens())).not.toContain(draft);
  for (const status of ["changed", "already-visible"]) {
    expect
      .soft(await show({ tabId: first }))
      .toMatchObject({ status, view: { taskId: taskB, tabId: first } });
    await checkPage(page, taskB, first);
    await focusedDraft(status);
  }

  async function change(tabId: TabId) {
    expect
      .soft(await show({ tabId }))
      .toMatchObject({ status: "changed", view: { taskId: taskB, tabId } });
    await checkPage(page, taskB, tabId);
  }
  await field.focus();
  await change(second);
  await focusedDraft("Replacing another tab");
  const newTab = page.locator(".side-new__main");
  await newTab.click();
  const address = page.locator(".start-page__input");
  await address.fill("https://example.test/half");
  expect(await address.evaluate((el) => el.matches(":focus"))).toBe(true);
  expect.soft(await screens()).toMatchObject([{ screen: "new-tab", taskId: taskB, tabId: null }]);
  // Half an address would be lost with the page it is typed in: the app declines and says so.
  const declined = { status: "unavailable", view: { screen: "new-tab", draft: true } };
  expect.soft(await show({ tabId: first }), "New tab while typing").toMatchObject({
    ...declined,
    link: expect.stringContaining(`opensteer:tab/${first}`),
  });
  expect.soft(await address.inputValue()).toBe("https://example.test/half");
  expect.soft(await address.evaluate((el) => el.matches(":focus"))).toBe(true);
  // An empty one gives way.
  await address.fill("");
  await change(first);
  expect.soft(await address.isVisible(), "New tab address").toBe(false);

  // Enter Settings from a known tab, independently of the previous show's outcome.
  await page.locator(`.side-tab[data-place-key="${first}"] .side-tab__main`).click();
  await checkPage(page, taskB, first);
  await toolbar(page).waitFor();
  await page.keyboard.press("Control+,");
  await page.locator('[aria-labelledby="settings-title"]:focus-within').waitFor();
  expect(new URL(page.url()).pathname).toBe("/settings/general");
  expect
    .soft(await screens())
    .toMatchObject([{ overlay: "settings", taskId: taskB, tabId: first }]);
  await change(second);
  await page.locator("#settings-title").waitFor({ state: "detached" });
  await toolbar(page).waitFor();
  // Switching the conversation must leave the place alone.
  await newTab.focus();
  expect
    .soft(await show({ taskId: taskA }))
    .toMatchObject({ status: "changed", view: { taskId: taskA, tabId: second } });
  await checkPage(page, taskA, second);
  expect
    .soft(await newTab.evaluate((el) => el.matches(":focus")), "Sidebar focus after changing task")
    .toBe(true);

  // Use distinct tabs on both screens and a third as the target to catch broadcasts.
  const other = await openPage(taskB, first);
  await checkPage(other, taskB, first);
  await toolbar(other).waitFor();
  // Both are in view: the first is the one the person is in, as they go from one to the other.
  const order = async () => (await screens()).map(({ taskId }) => taskId);
  await expect.poll(order, { timeout: 10_000 }).toEqual([taskB, taskA]);
  // Headless Chromium keeps every page focused, even after bringToFront.
  for (const focused of [false, true])
    await page.evaluate((value) => {
      document.hasFocus = () => value;
      window.dispatchEvent(new Event(value ? "focus" : "blur"));
    }, focused);
  await expect.poll(order, { timeout: 10_000 }).toEqual([taskA, taskB]);
  await composer(other).focus();
  // It keeps them all visible too.
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  expect(await page.evaluate(() => document.visibilityState)).toBe("hidden");
  expect(await other.evaluate(() => document.visibilityState)).toBe("visible");
  const both = [
    { foreground: true, taskId: taskB, tabId: first },
    { foreground: false, taskId: taskA, tabId: second },
  ];
  await expect.poll(screens, { timeout: 10_000 }).toMatchObject(both);
  const [front, hidden] = await screens();
  expect(front!.screenId).not.toBe(hidden!.screenId);
  expect.soft(await show({ tabId: third }, hidden!.screenId)).toMatchObject({
    status: "changed",
    screenId: hidden!.screenId,
    view: { taskId: taskA, tabId: third },
  });
  await checkPage(page, taskA, third);
  await checkPage(other, taskB, first);
  expect.soft(await composer(other).evaluate((el) => el.matches(":focus"))).toBe(true);
  expect(await screens()).toMatchObject([both[0], { ...both[1], tabId: third }]);
  await other.close();
  // Now the hidden page is the only possible recipient.
  await expect
    .poll(screens, { timeout: 10_000 })
    .toMatchObject([{ foreground: false, screenId: hidden!.screenId }]);
  expect
    .soft(await show({ tabId: second }))
    .toMatchObject({ status: "changed", view: { taskId: taskA, tabId: second } });
  await checkPage(page, taskA, second);
  expect
    .soft(await newTab.evaluate((el) => el.matches(":focus")), "Hidden window focus")
    .toBe(true);

  await page.reload();
  await checkPage(page, taskA, second);
  await expect
    .poll(screens, { timeout: 10_000 })
    .toMatchObject([{ foreground: true, taskId: taskA, tabId: second }]);
  await toolbar(page).waitFor();
  await composer(page).focus();
  expect
    .soft(await show({ tabId: first }))
    .toMatchObject({ status: "changed", view: { taskId: taskA, tabId: first } });
  await checkPage(page, taskA, first);
  await toolbar(page).waitFor();
  expect
    .soft(
      await composer(page).evaluate((el) => el.matches(":focus")),
      "Composer focus after reconnect",
    )
    .toBe(true);

  // Open a real blocking modal with the keyboard shortcut.
  await newTab.focus();
  await page.keyboard.press("?");
  const dialog = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  await dialog.waitFor();
  await dialog.locator(":focus").waitFor();
  const link = expect.stringContaining(`opensteer:tab/${second}`);
  expect(await show({ tabId: second })).toMatchObject({
    status: "unavailable",
    view: { overlay: "dialog", taskId: taskA, tabId: first },
    link,
  });
  expect(await dialog.isVisible()).toBe(true);
  expect(await dialog.locator(":focus").count()).toBe(1);
  await checkPage(page, taskA, first);

  await page.close();
  expect(page.isClosed()).toBe(true);
  await expect.poll(screens, { timeout: 10_000 }).toEqual([]);
  expect(await show({ tabId: second })).toMatchObject({ status: "no-screen-open", link });
}, 110_000);
