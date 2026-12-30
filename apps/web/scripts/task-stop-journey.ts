/**
 * Failure checklist: Stop leaving a "Paused · Resume" control the person must find before
 * anything they write runs; a message written after Stop waiting for a Resume nobody offers;
 * held messages starting behind the person's back; Resume missing from the composer after a
 * Stop; Enter on an empty field doing nothing while Resume is offered; a stopped turn that does not say it stopped.
 * Runs the production web app against MockHostClient in headless Chromium.
 */
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import type { MockHostClient } from "@opensteer/client/mock";
import type { Page } from "playwright-core";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const directory = process.env.OPENSTEER_TASK_STOP_EVIDENCE_DIR
  ? path.resolve(process.env.OPENSTEER_TASK_STOP_EVIDENCE_DIR)
  : await mkdtemp("/tmp/opensteer-task-stop-evidence-");
const running = "thr_b21e07d4-9c3a-4f62-8e1d-73a5c0f4d912";
const { checks, check, abort } = journeyChecks();
const screenshots: string[] = [];
await mkdir(directory, { recursive: true });

const state = (page: Page) =>
  page.evaluate((threadId) => {
    const snapshot = (Reflect.get(window, "opensteerMock") as MockHostClient).getSnapshot();
    const thread = snapshot.threads.find((item) => item.id === threadId);
    return {
      paused: thread?.inputQueuePaused ?? null,
      status: thread?.status ?? null,
      runs: snapshot.runQueue.filter((run) => run.threadId === threadId).length,
      waiting: snapshot.inputQueues[threadId]?.items.length ?? 0,
    };
  }, running);
/** Waits until the task's paused flag, Runs and waiting messages are as given. */
const settled = (
  page: Page,
  expected: { readonly paused?: boolean; readonly runs?: number; readonly waiting?: number },
) =>
  page.waitForFunction(
    ([threadId, want]) => {
      const snapshot = (Reflect.get(window, "opensteerMock") as MockHostClient).getSnapshot();
      const thread = snapshot.threads.find((item) => item.id === threadId);
      const runs = snapshot.runQueue.filter((run) => run.threadId === threadId).length;
      const waiting = snapshot.inputQueues[threadId]?.items.length ?? 0;
      return (
        (want.paused === undefined || thread?.inputQueuePaused === want.paused) &&
        (want.runs === undefined || runs === want.runs) &&
        (want.waiting === undefined || waiting === want.waiting)
      );
    },
    [running, expected] as const,
  );
const composer = (page: Page) => page.locator(".input-surface");
const field = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const button = (page: Page, name: string) =>
  composer(page).getByRole("button", { name, exact: true });
async function write(page: Page, text: string) {
  await field(page).click();
  await page.keyboard.type(text);
}
async function capture(page: Page, name: string) {
  await page.evaluate(() => document.fonts.ready);
  const file = path.join(directory, `${name}.png`);
  await page.screenshot({ path: file, animations: "disabled", fullPage: true });
  screenshots.push(file);
  return file;
}
async function step(page: Page, name: string, run: () => Promise<Record<string, unknown>>) {
  await check(name, async () => {
    try {
      return await run();
    } finally {
      await capture(page, name);
    }
  });
}

let web: Awaited<ReturnType<typeof openMockWeb>> | undefined;
try {
  web = await openMockWeb("opensteer-task-stop");
  const context = await web.browser.newContext({ viewport: { width: 1440, height: 1000 } });
  context.setDefaultTimeout(5000);
  await context.route(
    (url) => url.origin !== web!.origin,
    (route) => route.fulfill({ status: 204, body: "" }),
  );
  await context.addInitScript("globalThis.__name = (value) => value;");
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${web.origin}/tasks/${running}`);
  await field(page).waitFor();

  await step(page, "01-running-offers-stop-then-queue", async () => {
    await button(page, "Stop the task").waitFor();
    await write(page, "Also compare delivery fees");
    // Send gives it to the agent at once; this one waits for the reply to end.
    await page.keyboard.press("ControlOrMeta+Enter");
    await settled(page, { waiting: 1 });
    const observed = await state(page);
    expectThat(observed, observed.runs === 1 && observed.paused === false, "not queued behind");
    return observed;
  });

  await step(page, "02-stop-holds-the-queued-message-and-composer-offers-resume", async () => {
    await button(page, "Stop the task").click();
    await settled(page, { paused: true, runs: 0 });
    await button(page, "Resume").waitFor();
    const caption = await page.locator(".queued__paused").innerText();
    const status = await page.locator(".queued__status").first().innerText();
    // No second Resume beside the queue: the composer is the one place to act.
    const resumes = await page.getByRole("button", { name: "Resume", exact: true }).count();
    const observed = { ...(await state(page)), caption, status, resumes };
    expectThat(
      observed,
      observed.waiting === 1 &&
        caption ===
          "Held. Press Resume to go on. What waits here goes first, before a new message." &&
        status === "Held" &&
        resumes === 1,
      "Stop did not hold the queue with one Resume in the composer",
    );
    return observed;
  });

  // Replies long enough to be stopped.
  await page.evaluate(() => Reflect.set(Reflect.get(window, "opensteerMock"), "latencyMs", 2500));

  await step(page, "03-writing-again-runs-the-held-message-with-this-one", async () => {
    await write(page, "Carry on with the cheapest two");
    // Writing gives Send its place back; Resume is only for an empty field.
    const resumeWhileWriting = await button(page, "Resume").count();
    await page.keyboard.press("Enter");
    await settled(page, { paused: false, runs: 1, waiting: 0 });
    await page.locator(".queued__paused").waitFor({ state: "hidden" });
    const order = await page.evaluate(() => {
      const text = document.querySelector(".transcript")?.textContent ?? "";
      return ["Also compare delivery fees", "Carry on with the cheapest two"].map((words) =>
        text.indexOf(words),
      );
    });
    const observed = { ...(await state(page)), resumeWhileWriting, order };
    expectThat(
      observed,
      resumeWhileWriting === 0 && order[0]! >= 0 && order[0]! < order[1]!,
      "the person's message did not release what the Stop held",
    );
    return observed;
  });

  await step(page, "04-enter-on-an-empty-field-resumes", async () => {
    await write(page, "Then list the airports");
    await page.keyboard.press("ControlOrMeta+Enter");
    await settled(page, { waiting: 1 });
    await button(page, "Stop the task").click();
    await settled(page, { paused: true, runs: 0, waiting: 1 });
    // Resume answers a moment after it took Stop's place, so a second press on Stop can't reach it.
    await page.locator(".composer__resume:enabled").waitFor();
    await field(page).click();
    await page.keyboard.press("Enter");
    await settled(page, { paused: false, runs: 1, waiting: 0 });
    return state(page);
  });

  await step(page, "05-stop-holding-nothing-just-takes-the-next-message", async () => {
    await button(page, "Stop the task").click();
    await settled(page, { runs: 0, waiting: 0 });
    // Resume goes on with the stopped reply; writing something else sends that instead.
    await button(page, "Resume").waitFor();
    const resumes = await page.getByRole("button", { name: "Resume", exact: true }).count();
    const queued = await page.locator(".queued").count();
    await write(page, "One more thing");
    await button(page, "Resume").waitFor({ state: "hidden" });
    await page.keyboard.press("Enter");
    await settled(page, { paused: false, runs: 1 });
    const bubbles = page.locator(".transcript").getByText("One more thing", { exact: true });
    await page.waitForTimeout(1500);
    const shown = await bubbles.count();
    // Each stopped turn says so under it, and the next message simply follows.
    const stopped = (await page.locator(".transcript .turn-notice__title").allInnerTexts()).filter(
      (text) => text.trim() === "Run stopped.",
    ).length;
    const observed = { ...(await state(page)), resumes, queued, shown, stopped };
    expectThat(
      observed,
      resumes === 1 && queued === 0 && shown === 1 && stopped >= 2,
      "a Stop that held nothing showed no one Resume, a queue, the message twice, or no stop",
    );
    return observed;
  });

  await step(page, "06-no-browser-errors", async () => {
    expectThat({ errors }, errors.length === 0, "browser errors occurred");
    return { errors };
  });
  await context.close();
} catch (error) {
  abort(error);
} finally {
  await web?.close();
  await finishJourney(directory, checks, {
    screenshots,
    command: "pnpm --filter @opensteer/web test:task-stop",
    head: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    viewport: { width: 1440, height: 1000 },
  });
}
