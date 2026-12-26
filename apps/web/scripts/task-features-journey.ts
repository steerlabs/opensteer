/**
 * What a task shows around its message box, against the mock Home, wide and narrow: the engine's commands after `/`, files after `@`, an edit's diff, the agent's to-do
 * list, how full the conversation is and an account's plan limits.
 * `pnpm --filter @opensteer/web test:task-features`. Each state is a screenshot beside
 * `result.json`; OPENSTEER_JOURNEY_ARTIFACT_DIR says where.
 */
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MockHostClient } from "@opensteer/client/mock";
import type { Page } from "playwright-core";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const directory =
  process.env.OPENSTEER_JOURNEY_ARTIFACT_DIR ?? path.join(tmpdir(), `task-features-${Date.now()}`);
await mkdir(directory, { recursive: true });
const { checks, check } = journeyChecks();
const web = await openMockWeb("task-features");

const field = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });
const picker = (page: Page) => page.getByRole("button", { name: /^Agent and model:/ });
const menu = (page: Page) => page.getByRole("dialog", { name: "Choose an agent and model" });
const rows = (page: Page, list: string) =>
  page.getByRole("listbox", { name: list }).getByRole("option").allInnerTexts();
const steps = [
  "Read how routes are registered",
  "Move the login check into one place",
  "Cover the expired session",
  "Update the README",
];

try {
  for (const width of [1280, 390]) {
    const label = `${width}`;
    const page = await web.browser.newPage({
      hasTouch: width < 600,
      isMobile: width < 600,
      viewport: { width, height: 860 },
    });
    page.setDefaultTimeout(15_000);
    // The mock's plan limits were read then, and reset within the week.
    await page.clock.install({ time: "2026-01-05T10:00:00.000Z" });
    let shots = 0;
    const shoot = async (name: string) => {
      // Panels fade in; a shot shows them settled.
      await page.waitForTimeout(350);
      await page.screenshot({
        path: path.join(directory, `${label}-${String(++shots).padStart(2, "0")}-${name}.png`),
      });
    };
    const type = async (words: string) => {
      await field(page).fill("");
      await field(page).pressSequentially(words);
    };

    const choose = async (engine: string, model: RegExp) => {
      await picker(page).click();
      await menu(page).getByRole("tab", { name: engine, exact: true }).click();
      await menu(page).getByRole("menuitemradio", { name: model }).first().click();
      await page.keyboard.press("Escape");
      if (await menu(page).isVisible()) await page.keyboard.press("Escape");
    };

    await check(`${label}: a slash lists the chosen engine's commands`, async () => {
      await page.goto(web.origin);
      await field(page).waitFor();
      await choose("Claude Code", /^Claude/);
      await type("/");
      const claude = await rows(page, "Commands");
      await shoot("commands");
      await field(page).pressSequentially("re");
      const narrowed = await rows(page, "Commands");
      await page.keyboard.press("Enter");
      const written = await field(page).innerText();
      await shoot("command-written");
      expectThat(
        { claude, narrowed, written },
        claude.some((row) => row.includes("/compact")) &&
          narrowed[0]?.includes("/review") === true &&
          written.trim() === "/review",
        "The commands are not listed, narrowed or written",
      );
      await field(page).fill("");
      await choose("Codex", /^GPT/);
      await type("/");
      await page.getByRole("option", { name: /release-notes/ }).waitFor();
      const codex = await rows(page, "Commands");
      await shoot("commands-other-engine");
      expectThat(
        { claude, codex },
        codex.length > 0 && codex.join() !== claude.join(),
        "Another engine shows the same commands",
      );
      return { claude, codex, narrowed, written };
    });

    await check(`${label}: an at sign finds files of the folder`, async () => {
      await type("Look at @comp");
      const option = page.getByRole("option", { name: /composer\.tsx/ });
      await option.waitFor();
      await shoot("files");
      await option.click();
      const chip = await page.locator(".composer-token").innerText();
      await shoot("file-written");
      expectThat({ chip }, chip.includes("composer.tsx"), "The file is not in the words");
      return { chip };
    });

    await check(`${label}: a folder on a computer that is away says so`, async () => {
      await page.evaluate(() => {
        const mock = Reflect.get(window, "opensteerMock") as MockHostClient;
        mock.searchFiles = async () => ({ status: "asleep" });
      });
      await type("See @zzz");
      const line = page.getByText(/asleep, so its files/);
      await line.waitFor();
      await shoot("files-away");
      return { line: await line.innerText() };
    });

    await check(`${label}: an edit opens onto what it changed`, async () => {
      await field(page).fill("Fix the login redirect");
      await page.getByRole("button", { name: "Start task", exact: true }).click();
      await page.waitForURL(/\/tasks\//);
      await page.getByText("Fix the login redirect").first().waitFor();
      // The reply ends, and its work folds under one line.
      const work = page.locator(".work__head").first();
      await work.waitFor({ timeout: 30_000 });
      await page
        .getByRole("button", { name: /^Stop/ })
        .waitFor({ state: "detached", timeout: 30_000 });
      await work.click();
      for (const group of await page.locator(".trace-group > .trace-line > button").all())
        await group.click();
      await page
        .getByRole("button", { name: /notes\.md/ })
        .first()
        .click();
      const diff = page.locator(".file-diff").first();
      await diff.waitFor();
      await diff.scrollIntoViewIfNeeded();
      await shoot("edit-diff");
      const counts = await diff.getByRole("img").getAttribute("aria-label");
      expectThat({ counts }, counts === "2 lines added, 1 line removed", "Wrong counts");
      return { counts };
    });

    await check(`${label}: the to-do list is one card that changes in place`, async () => {
      const note = (done: number) =>
        page.evaluate(
          ({ done, steps }) => {
            const mock = Reflect.get(window, "opensteerMock") as MockHostClient;
            mock.noteWork(location.pathname.split("/").at(-1)!, {
              context: { usedTokens: 168_000, windowTokens: 200_000 },
              taskList: {
                steps: steps.map((text, at) => ({
                  status: at < done ? "completed" : at === done ? "running" : "pending",
                  text,
                })),
              },
            });
          },
          { done, steps },
        );
      await note(1);
      const card = page.getByRole("region", { name: "To-do list" });
      await card.waitFor();
      await shoot("list-folded");
      await card.getByRole("button").click();
      await shoot("list-open");
      await note(2);
      const current = await card.locator('[aria-current="step"]').innerText();
      await card.getByRole("button").click();
      expectThat({ current }, current.includes(steps[2]!), "The card did not move on");
      return { current, cards: await card.count() };
    });

    await check(`${label}: the title's menu says how full it is, and compacts`, async () => {
      expectThat(
        {
          ring: await page
            .locator(".composer")
            .getByText(/% full/)
            .count(),
        },
        (await page
          .locator(".composer")
          .getByText(/% full/)
          .count()) === 0,
        "The message box still says how full the conversation is",
      );
      await page.locator(".conv-header__menu").click();
      const compact = page.getByRole("button", { name: "Compact Conversation 84% full" });
      await compact.waitFor();
      await shoot("title-menu");
      await compact.click();
      await page.getByText("/compact", { exact: true }).first().waitFor();
      await shoot("compacted");
      return { menus: await page.locator(".conversation-menu").count() };
    });

    await check(`${label}: accounts show every limit of their plan`, async () => {
      await picker(page).click();
      await menu(page).waitFor();
      await page.locator(".execution-menu__bottom").click();
      const limits = page.locator(".execution-menu__limits").first();
      await limits.waitFor();
      await shoot("account-limits");
      const words = await limits.innerText();
      expectThat({ words }, /%/.test(words), "No limits");
      return { words };
    });
    await page.close();
  }
} finally {
  await web.close();
}
await finishJourney(directory, checks);
