/** Headless mock-Host journey. `pnpm --filter @opensteer/web test:model-picker`.
 * Builds into a temporary directory and closes its browser/server in finally.
 * OPENSTEER_CHROMIUM_EXECUTABLE optionally selects an installed Chromium.
 */
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { MockHostClient } from "@opensteer/client/mock";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";
const directory = path.join(tmpdir(), `composer-menu-${Date.now()}`);
await mkdir(directory, { recursive: true });
const { checks, check } = journeyChecks();
const web = await openMockWeb("composer-menu");
try {
  for (const width of [320, 390, 768, 1280]) {
    const page = await web.browser.newPage({
      viewport: { width, height: 900 },
      hasTouch: width < 600,
      isMobile: width < 600,
    });
    page.setDefaultTimeout(10000);
    await check(`${width}: menu and settings`, async () => {
      await page.goto(`${web.origin}/composer-visual.html`);
      const button = page.getByRole("button", { name: /^Agent and model:/ });
      await button.waitFor();
      await page.screenshot({ path: path.join(directory, `${width}-rest.png`) });
      const footer = await page.locator(".composer__footer").evaluate((element) => {
        const rects = [...element.querySelectorAll("button")].map((button) => {
          const rect = button.getBoundingClientRect();
          return { left: rect.left, right: rect.right, width: rect.width };
        });
        return {
          rects,
          overlaps: rects.some(
            (rect, index) => index > 0 && rect.left < rects[index - 1]!.right - 1,
          ),
        };
      });
      expectThat({ footer }, !footer.overlaps, "Footer controls overlap");
      await button.click();
      const menu = page.getByRole("dialog", { name: "Choose an agent and model" });
      await menu.waitFor();
      await page.screenshot({ path: path.join(directory, `${width}-menu.png`) });
      await page.screenshot({ path: path.join(directory, `${width}-sheet.png`) });
      const box = await menu.boundingBox();
      expectThat(
        { box, width },
        !!box && box.x >= 0 && box.x + box.width <= width + 1,
        "Menu escapes viewport",
      );
      if (width < 600)
        expectThat(
          { box },
          !!box && box.y + box.height >= 899,
          "Narrow menu is not a bottom sheet",
        );
      const beforeBrowse = await button.getAttribute("aria-label");
      const codex = menu.getByRole("tab", { name: "Codex", exact: true });
      const claude = menu.getByRole("tab", { name: "Claude Code", exact: true });
      await codex.focus();
      await page.keyboard.press("ArrowDown");
      expectThat(
        {},
        await claude.evaluate((element) => element === document.activeElement),
        "Arrow keys do not rove AI chips",
      );
      await page.keyboard.press("Enter");
      expectThat(
        {},
        (await button.getAttribute("aria-label")) === beforeBrowse,
        "Browsing changed the selection",
      );
      if (width < 600) {
        const chip = await claude.boundingBox();
        expectThat({ chip }, !!chip && chip.height >= 44, "Narrow AI chip misses the touch target");
      }
      await codex.click();
      const slider = menu.getByRole("slider", { name: "Reasoning" });
      await slider.fill("1");
      await menu.getByRole("button", { name: "Default", exact: true }).click();
      expectThat(
        {},
        (await menu
          .getByRole("button", { name: "Default", exact: true })
          .getAttribute("aria-pressed")) === "true",
        "Automatic setting did not apply",
      );
      await menu.getByRole("switch", { name: "Fast", exact: true }).click();
      expectThat(
        {},
        (await menu
          .getByRole("switch", { name: "Fast", exact: true })
          .getAttribute("aria-checked")) === "true",
        "Switch did not apply",
      );
      await menu.getByRole("button", { name: /Full access ·/ }).click();
      await menu.getByRole("button", { name: "This conversation" }).waitFor();
      await page.screenshot({ path: path.join(directory, `${width}-conversation.png`) });
      await menu.getByRole("menuitemradio", { name: /Supervised/ }).click();
      await menu.getByRole("radio", { name: /alex@work.example/ }).click();
      await menu.waitFor({ state: "hidden" });
      await button.click();
      await menu.getByRole("button", { name: /Supervised ·/ }).click();
      expectThat(
        {},
        (await menu
          .getByRole("radio", { name: /alex@work.example/ })
          .getAttribute("aria-checked")) === "true",
        "Account did not apply",
      );
      await page.keyboard.press("Escape");
      await menu.getByRole("menuitemradio", { name: "GPT Mini", exact: true }).click();
      // Picking a model with reasoning options keeps the menu open and moves focus
      // to options; pressing Escape steps back to models and closes the menu.
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await menu.waitFor({ state: "hidden" });
      expectThat(
        {},
        (await button.getAttribute("aria-label"))?.includes("GPT Mini") === true,
        "Model did not apply",
      );
      return { width, box };
    });
    await check(`${width}: immediate recording bar`, async () => {
      await page.goto(`${web.origin}/dictation-visual.html?state=starting`);
      await page.locator(".dictation-live").waitFor();
      expectThat(
        {},
        await page.getByRole("button", { name: "Stop dictation", exact: true }).isVisible(),
        "Stop is missing during starting",
      );
      await page.screenshot({ path: path.join(directory, `${width}-recording.png`) });
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
      expectThat({ overflow }, !overflow, "Recording bar overflows viewport");
      return { width };
    });
    await check(`${width}: usage notice`, async () => {
      await page.goto(`${web.origin}/composer-visual.html?usage`);
      const notice = page.locator(".usage-notice");
      await notice.waitFor();
      const noticeBox = await notice.boundingBox();
      const fieldBox = await page.locator(".composer").boundingBox();
      expectThat(
        { noticeBox, fieldBox },
        !!noticeBox && !!fieldBox && noticeBox.y >= fieldBox.y + fieldBox.height - 1,
        "Usage notice is not below the composer",
      );
      await page.screenshot({ path: path.join(directory, `${width}-usage.png`) });
      const draft = page.getByRole("textbox", { name: "Message", exact: true });
      await draft.fill("Keep this draft");
      await notice.getByRole("button", { name: "Dismiss usage notice", exact: true }).click();
      // The composer's field is a contenteditable editor (8dfd39a3c): its text is the draft.
      expectThat({}, (await draft.textContent()) === "Keep this draft", "Dismissal lost the draft");
      expectThat(
        {},
        await draft.evaluate((element) => element === document.activeElement),
        "Dismissal lost focus",
      );
      await notice.waitFor({ state: "hidden" });
      await page.reload();
      await page.getByRole("button", { name: /^Agent and model:/ }).waitFor();
      expectThat({}, (await notice.count()) === 0, "Dismissal was not kept after reload");
      return { width };
    });
    await check(`${width}: Chat field and voice toolbar fit`, async () => {
      await page.goto(
        `${web.origin}/composer-visual.html?variant=conversation&voice&running${width >= 768 ? "&pane" : ""}`,
      );
      const field = page.getByRole("textbox", { name: "Message", exact: true });
      await page.getByRole("button", { name: /^Agent and model:/ }).waitFor();
      const layout = () =>
        page.locator(".composer").evaluate((composer) => {
          const input = composer.querySelector<HTMLElement>(".composer__input")!;
          const entry = composer.querySelector<HTMLElement>(".composer__entry")!;
          const css = getComputedStyle(input);
          const available =
            entry.clientWidth -
            parseFloat(getComputedStyle(entry).paddingLeft) -
            parseFloat(getComputedStyle(entry).paddingRight);
          const targets = [
            ...composer.querySelectorAll<HTMLElement>(
              ".composer__attach,.composer__send,.composer__stop",
            ),
          ].map((button) => {
            const r = button.getBoundingClientRect();
            return { width: r.width, height: r.height };
          });
          return {
            fieldWidth: input.getBoundingClientRect().width,
            available,
            fullWidth: input.hasAttribute("data-folded"),
            height: input.getBoundingClientRect().height,
            oneLine: Math.max(
              44,
              parseFloat(css.lineHeight) +
                parseFloat(css.paddingTop) +
                parseFloat(css.paddingBottom),
            ),
            targets,
            touch: matchMedia("(hover: none)").matches,
            overflow: composer.scrollWidth > composer.clientWidth,
          };
        });
      const empty = await layout();
      expectThat({ empty }, empty.height <= empty.oneLine + 1, "Empty Chat field ballooned");
      expectThat(
        { empty },
        empty.fullWidth
          ? empty.fieldWidth >= empty.available - 1
          : empty.fieldWidth >= empty.available / 3 - 1,
        "Chat field squeezed into a sliver",
      );
      expectThat(
        { empty },
        !empty.overflow &&
          empty.targets.every(
            (r) => Math.abs(r.width - r.height) < 1 && r.width >= (empty.touch ? 44 : 36),
          ),
        "Chat toolbar has overflowing or oval targets",
      );
      await field.fill(
        "Please compare restaurant options for Friday evening.\n\nWe need a quiet table for four with vegetarian options. ".repeat(
          8,
        ),
      );
      const written = await layout();
      expectThat(
        { written },
        written.fullWidth && written.fieldWidth >= written.available - 1 && written.height <= 240,
        "Long Chat draft lost its full width or height cap",
      );
      await field.fill("");
      const cleared = await layout();
      expectThat(
        { cleared },
        cleared.height <= cleared.oneLine + 1,
        "Cleared Chat field stayed expanded",
      );
      await page.screenshot({ path: path.join(directory, `${width}-chat-toolbar.png`) });
      return { empty, written, cleared };
    });
    if (width < 600) {
      // A narrow new task still names its model. (The assignee chip this once outranked was
      // removed with one person, one agent: 97dcf9dde; the folder chip with task folders:
      // ef2d57efc.)
      await check(`${width}: the model's name stays on a narrow new task`, async () => {
        await page.goto(`${web.origin}/new`);
        await page.getByRole("button", { name: /^Agent and model:/ }).waitFor();
        const fold = await page.evaluate(() =>
          Object.fromEntries(
            [["modelShown", ".exec-pill__label"]].map(([key, selector]) => {
              const element = document.querySelector<HTMLElement>(selector!);
              return [
                key,
                !!element && !element.hasAttribute("data-folded") && element.offsetWidth > 0,
              ];
            }),
          ),
        );
        expectThat(fold, fold.modelShown, "The model's name is not shown");
        await page.screenshot({ path: path.join(directory, `${width}-new-task.png`) });
        return fold;
      });
    }
    if (width === 1280) {
      // The fixtures above apply choices to local state. This one starts a real
      // task, so a menu that looks right but never reaches the Host fails here.
      await check(`${width}: real task carries the chosen settings`, async () => {
        await page.goto(`${web.origin}/new`);
        const button = page.getByRole("button", { name: /^Agent and model:/ });
        const menu = page.getByRole("dialog", { name: "Choose an agent and model" });
        await button.click();
        await menu.getByRole("button", { name: /Full access ·/ }).click();
        await menu.getByRole("radio", { name: /alex@opensteer\.test/ }).click();
        await menu.waitFor({ state: "hidden" });
        await button.click();
        await menu.getByRole("menuitemradio", { name: "GPT-5.6-Sol", exact: true }).waitFor();
        await menu.getByRole("slider", { name: "Reasoning" }).fill("3");
        await menu.getByRole("switch", { name: "Fast", exact: true }).click();
        await menu.getByRole("button", { name: /Full access ·/ }).click();
        await menu.getByRole("menuitemradio", { name: /Supervised/ }).click();
        await page.keyboard.press("Escape");
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "hidden" });
        const message = "Carry the chosen AI settings.";
        await page.getByRole("textbox", { name: "Message", exact: true }).fill(message);
        await page.getByRole("button", { name: "Start task", exact: true }).click();
        await page.waitForFunction((sent) => {
          const snapshot = (Reflect.get(window, "opensteerMock") as MockHostClient).getSnapshot();
          return snapshot.threads.some((thread) =>
            snapshot.transcripts[thread.id]?.some(
              (entry) => entry.kind === "message" && entry.body === sent,
            ),
          );
        }, message);
        const stored = await page.evaluate((sent) => {
          const snapshot = (Reflect.get(window, "opensteerMock") as MockHostClient).getSnapshot();
          const account = snapshot.environments
            .flatMap((environment) => environment.harnessCatalogs)
            .find((catalog) =>
              catalog.connections.some(
                (connection) => connection.accountLabel === "alex@opensteer.test",
              ),
            )?.harnessInstanceId;
          const thread = snapshot.threads.find((candidate) =>
            snapshot.transcripts[candidate.id]?.some(
              (entry) => entry.kind === "message" && entry.body === sent,
            ),
          );
          return { account, preferences: snapshot.executionPreferences, thread };
        }, message);
        const remembered = stored.preferences.history[0];
        expectThat(
          stored,
          !!stored.account &&
            stored.thread?.harnessInstanceId === stored.account &&
            stored.thread.modelSelection.modelId === "gpt-5.6-sol" &&
            stored.thread.modelSelection.options.effort === "high" &&
            stored.thread.modelSelection.options.speed === "priority" &&
            stored.thread.accessMode === "approval-required" &&
            remembered?.harnessInstanceId === stored.account &&
            remembered.modelSelection.options.effort === "high" &&
            remembered.modelSelection.options.speed === "priority" &&
            stored.preferences.accessMode === "approval-required",
          "The sent task or saved preferences lost the chosen account, model, options or access",
        );
        return { thread: stored.thread?.id };
      });
      await check(`${width}: a context transfer stays local until Send`, async () => {
        await page.goto(`${web.origin}/?mock-subagents=finished`);
        await page.getByRole("link", { name: /Fix checkout on mobile/ }).click();
        const button = page.getByRole("button", { name: /^Agent and model:/ });
        const menu = page.getByRole("dialog", { name: "Choose an agent and model" });
        const input = page.getByRole("textbox", { name: "Message", exact: true });
        const notice = page.getByText(/Send to transfer context/);
        const selection = () =>
          page.evaluate(() => {
            const snapshot = (Reflect.get(window, "opensteerMock") as MockHostClient).getSnapshot();
            const task = snapshot.threads.find((t) => t.title === "Fix checkout on mobile")!;
            return {
              account: task.harnessInstanceId,
              session: task.providerSessionId,
              model: task.modelLabel,
            };
          });
        const pick = async () => {
          await button.click();
          await menu.getByRole("tab", { name: "Claude Code", exact: true }).click();
          await menu.getByRole("menuitemradio", { name: "Claude Sonnet 5", exact: true }).click();
          // The first Escape backs out of this model's settings.
          await page.keyboard.press("Escape");
          await page.keyboard.press("Escape");
          await menu.waitFor({ state: "hidden" });
          await notice.waitFor();
        };
        // Navigation keeps the previous composer mounted until the task is ready.
        await page.getByText(/Pay works on iPhone Safari now/).waitFor();
        await input.fill("Check the heading again.");
        await page.getByRole("button", { name: "Send message", exact: true }).waitFor();
        const before = await selection();
        await pick();
        await page.getByRole("button", { name: "Undo", exact: true }).click();
        await notice.waitFor({ state: "hidden" });
        expectThat(
          {},
          (await input.textContent()) === "Check the heading again.",
          "Undo lost the draft",
        );
        await pick();
        const staged = await selection();
        expectThat(
          staged,
          staged.account === before.account && staged.session === before.session,
          "Picking changed the task before Send",
        );
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await page.getByText(/Codex → Claude Code · Context handoff/).waitFor();
        const after = await selection();
        expectThat(
          after,
          after.session !== before.session && after.model === "Claude Sonnet 5",
          "The next run did not own the handoff",
        );
        await notice.waitFor({ state: "hidden" });
        return { model: after.model };
      });
    }
    await page.close();
  }
} finally {
  await web.close();
}
await finishJourney(directory, checks);
