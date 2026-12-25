/**
 * Pick, send, done: what a person meets around the composer, against the mock Home, wide and
 * narrow. `pnpm --filter @opensteer/web test:sending`. Each state is a screenshot
 * beside `result.json`; OPENSTEER_JOURNEY_ARTIFACT_DIR says where.
 */
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MockHostClient } from "@opensteer/client/mock";
import type { Page } from "playwright-core";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const directory =
  process.env.OPENSTEER_JOURNEY_ARTIFACT_DIR ?? path.join(tmpdir(), `sending-${Date.now()}`);
await mkdir(directory, { recursive: true });
const { checks, check } = journeyChecks();
const web = await openMockWeb("sending");

const picker = (page: Page) => page.getByRole("button", { name: /^Agent and model:/ });
const menu = (page: Page) => page.getByRole("dialog", { name: "Choose an agent and model" });
const field = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const send = (page: Page) => page.getByRole("button", { name: "Send message", exact: true });
const mockSnapshot = <T>(page: Page, read: (client: MockHostClient) => T) =>
  page.evaluate(`(${read.toString()})(Reflect.get(window, "opensteerMock"))`) as Promise<
    Awaited<T>
  >;

async function pick(page: Page, engine: string, model: RegExp) {
  await picker(page).click();
  await menu(page).getByRole("tab", { name: engine, exact: true }).click();
  await menu(page).getByRole("menuitemradio", { name: model }).first().click();
  await page.keyboard.press("Escape");
  if (await menu(page).isVisible()) await page.keyboard.press("Escape");
  await menu(page).waitFor({ state: "hidden" });
}
/** Opens a task without a reload, which would make a new mock Home. */
async function openTask(page: Page, title: string) {
  await page.goto(web.origin);
  await field(page).waitFor();
  const found = await page.waitForFunction((wanted) => {
    const client = Reflect.get(window, "opensteerMock") as MockHostClient | undefined;
    return client?.getSnapshot().threads.find((thread) => thread.title === wanted)?.id;
  }, title);
  await page.evaluate(
    (id) => {
      window.history.pushState(null, "", `/tasks/${id}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    },
    await found.jsonValue(),
  );
  await page.waitForTimeout(500);
  await field(page).waitFor();
}

try {
  for (const width of [1280, 390]) {
    const label = String(width);
    const page = await web.browser.newPage({
      hasTouch: width < 600,
      isMobile: width < 600,
      viewport: { width, height: 860 },
    });
    page.setDefaultTimeout(15_000);
    let shots = 0;
    const shoot = async (name: string) => {
      // Past every entrance, so the picture is what stays on screen.
      await page.waitForTimeout(500);
      await page.screenshot({
        path: path.join(directory, `${label}-${String(++shots).padStart(2, "0")}-${name}.png`),
      });
    };

    await check(
      `${label}: a new task carries its pick, folder and words in one start`,
      async () => {
        await page.goto(web.origin);
        await field(page).waitFor();
        await field(page).fill("Fix the checkout on mobile Safari");
        await pick(page, "Codex", /^GPT/);
        await shoot("home-pick");
        await page.getByRole("button", { name: "Start task", exact: true }).click();
        await page.waitForURL(/\/tasks\//);
        await page.getByText("Fix the checkout on mobile Safari").first().waitFor();
        await shoot("task-started");
        const starts = await page.evaluate(() => {
          const { transcripts } = (
            Reflect.get(window, "opensteerMock") as MockHostClient
          ).getSnapshot();
          return Object.values(transcripts).filter((entries) =>
            entries.some(
              (entry) => entry.kind === "message" && /checkout on mobile Safari/.test(entry.body),
            ),
          ).length;
        });
        expectThat({ starts }, starts === 1, "One Send did not make one task");
        return { starts };
      },
    );

    await check(`${label}: writing while it works reaches it, or waits`, async () => {
      // A reply that stays under way for as long as the pictures take.
      await openTask(page, "Tokyo flights in May");
      await field(page).fill("Only direct flights");
      await page.getByRole("button", { name: "More ways to send" }).click();
      await page.getByRole("menuitem", { name: /Queue/ }).waitFor();
      await shoot("send-menu");
      await page.getByRole("menuitem", { name: /Queue/ }).click();
      await page.getByText("Up next").waitFor();
      await field(page).fill("Then book the cheapest one");
      await pick(page, "Claude Code", /^Claude/);
      await shoot("picked-while-running");
      await field(page).focus();
      await page.keyboard.press("ControlOrMeta+Enter");
      // The message box holds the words too until it empties, a moment later.
      await page.locator(".queued__item", { hasText: "Then book the cheapest one" }).waitFor();
      await page.waitForFunction(() => document.querySelectorAll(".queued__item").length === 2);
      await shoot("waiting-with-its-ai");
      const rows = await page.locator(".queued__item").allInnerTexts();
      expectThat({ rows }, /Claude|Opus|Sonnet/.test(rows[1] ?? ""), "The switch is not named");
      return { rows };
    });

    await check(
      `${label}: a waiting message is edited in place, files too, and moved`,
      async () => {
        const second = page.locator(".queued__item").nth(1);
        await second.locator('button[title="Edit"]').click();
        await page
          .locator('.waiting-edit__hint input[type="file"]')
          .first()
          .setInputFiles({
            buffer: Buffer.from("Release notes"),
            mimeType: "text/plain",
            name: "release-notes.txt",
          });
        await page.getByText("release-notes.txt").first().waitFor();
        await shoot("edit-waiting");
        await page.getByRole("textbox", { name: "Edit message" }).press("Enter");
        await page
          .locator(".queued__item")
          .nth(1)
          .getByRole("button", { name: "Send this message earlier" })
          .click();
        await page.waitForFunction(() =>
          document.querySelector(".queued__item")?.textContent?.includes("cheapest one"),
        );
        await shoot("waiting-moved");
        return {};
      },
    );

    await check(`${label}: Escape stops the reply, and Resume goes on`, async () => {
      const resume = page.getByRole("button", { name: "Resume", exact: true });
      await page.goto(web.origin);
      await field(page).fill("Tidy the downloads folder");
      await page.getByRole("button", { name: "Start task", exact: true }).click();
      await page.waitForURL(/\/tasks\//);
      await page.getByRole("button", { name: /^Stop/ }).waitFor();
      await field(page).focus();
      await page.keyboard.press("Escape");
      // Nothing waits, and the interrupted reply can still go on.
      await resume.waitFor();
      await shoot("resume");
      await resume.click();
      await page.getByRole("button", { name: /^Stop/ }).waitFor();
      return {};
    });

    await check(`${label}: a message on another engine is one quiet line`, async () => {
      await openTask(page, "Review the release notes");
      await mockSnapshot(page, (client) => {
        const task = client
          .getSnapshot()
          .threads.find((t) => t.title === "Review the release notes")!;
        return client.updateThreadAccess(task.id, "auto").then(() => null);
      });
      await field(page).fill("Look at this one yourself");
      await picker(page).click();
      await menu(page).waitFor();
      await menu(page).getByRole("tab", { name: "OpenCode", exact: true }).click();
      await shoot("picker-changed-mode");
      await menu(page)
        .getByRole("menuitemradio", { name: /Supervised/ })
        .first()
        .click();
      await page.keyboard.press("Escape");
      if (await menu(page).isVisible()) await page.keyboard.press("Escape");
      const named = await picker(page).getAttribute("aria-label");
      expectThat({ named }, /Supervised/.test(named ?? ""), "The button hides the mode");
      await shoot("pick-changed-mode");
      await send(page).click();
      await page.getByText(/ to OpenCode/).waitFor();
      await shoot("engine-changed");
      return { named };
    });

    await check(`${label}: an open approval says what writing does`, async () => {
      await openTask(page, "Prepare the product launch");
      await page
        .locator('[data-placeholder^="Decline"], [aria-placeholder^="Decline"]')
        .or(page.getByText("Decline, and say what to do instead"))
        .first()
        .waitFor();
      await shoot("approval-placeholder");
      return {};
    });

    await check(`${label}: offline, a new task opens and waits with its pick`, async () => {
      await page.goto(web.origin);
      await field(page).waitFor();
      await page.evaluate(() =>
        (Reflect.get(window, "opensteerMock") as MockHostClient).connection.stop(),
      );
      await field(page).fill("Water the plants on Friday");
      await page.getByRole("button", { name: "Start task", exact: true }).click();
      await page.waitForURL(/\/tasks\//);
      await page.getByRole("log").getByText("Water the plants on Friday").waitFor();
      await shoot("start-waiting-offline");
      // New task still shows it, until the Home has it.
      await page.goBack();
      await page.locator(".tasks-home__starts").getByText("Water the plants on Friday").waitFor();
      await shoot("start-waiting-on-new-task");
      await page.evaluate(() =>
        (Reflect.get(window, "opensteerMock") as MockHostClient).connection.start(),
      );
      await page.locator(".tasks-home__starts").waitFor({ state: "detached" });
      return {};
    });
    await page.close();
  }
} finally {
  await web.close();
}
await finishJourney(directory, checks);
