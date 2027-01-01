/** The browser on a phone, with the keyboard covering part of the layout viewport.
 * Run with OPENSTEER_JOURNEY_BROWSER=webkit to exercise WebKit's touch events. */
import { frame, renderBrowserPage } from "@opensteer/shared/browserPage";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const directory =
  process.env.OPENSTEER_JOURNEY_ARTIFACT_DIR ?? path.join(tmpdir(), `phone-web-${Date.now()}`);
await mkdir(directory, { recursive: true });
const { checks, check } = journeyChecks();
const web = await openMockWeb("phone-web");

try {
  const page = await web.browser.newPage({
    hasTouch: true,
    isMobile: true,
    reducedMotion: "reduce",
    viewport: { width: 375, height: 667 },
  });
  page.setDefaultTimeout(10_000);
  await page.route(
    (url) => url.origin !== web.origin,
    (route) => route.abort(),
  );

  const openKeyboard = () =>
    page.evaluate(async () => {
      const viewport = window.visualViewport!;
      Object.defineProperty(viewport, "height", { value: innerHeight - 300 });
      Object.defineProperty(viewport, "offsetTop", { value: 0 });
      viewport.dispatchEvent(new Event("resize"));
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
    });

  await check("a growing first draft keeps Start task above the keyboard", async () => {
    await page.goto(`${web.origin}/?mock-world=first-run`);
    const field = page.getByRole("textbox", { name: "Message", exact: true });
    await field.tap();
    await openKeyboard();
    await field.fill("Compare the routes and prices for each day of the trip. ".repeat(5));
    // A locator tap would scroll the button into view and hide the fault.
    await page.waitForFunction(() => {
      const button = document.querySelector(".composer__send");
      return button && button.getBoundingClientRect().bottom <= window.visualViewport!.height;
    });
    const start = page.getByRole("button", { name: "Start task" });
    await page.screenshot({ path: path.join(directory, "draft.png"), animations: "disabled" });
    const observed = await start.evaluate((button) => {
      const box = button.getBoundingClientRect();
      return {
        bottom: box.bottom,
        visible: window.visualViewport!.height,
        hit: button.contains(
          document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2),
        ),
      };
    });
    expectThat(observed, observed.hit && observed.bottom <= observed.visible, "Start task hidden");
    return observed;
  });

  await check("touch fields use at least 16px text", async () => {
    await page.goto(`${web.origin}/settings/general`);
    const select = page.getByRole("combobox", { name: "Move quiet tasks to Done" });
    const settings = await select.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    await page.screenshot({ path: path.join(directory, "settings.png") });
    await page.goto(web.origin);
    await page.getByRole("button", { name: "Attach", exact: true }).tap();
    const search = await page
      .getByRole("textbox", { name: "Search tabs" })
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    await page.screenshot({ path: path.join(directory, "attach.png") });
    const observed = { search, settings };
    expectThat(observed, Math.min(search, settings) >= 16, "A field can trigger focus zoom");
    return observed;
  });

  await check("each AI account fits inside its card", async () => {
    await page.goto(`${web.origin}/settings/ai`);
    const accounts = page.getByRole("list", { name: "Codex accounts" });
    await accounts.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: path.join(directory, "accounts.png") });
    const observed = await accounts.evaluate((list) => ({
      width: list.clientWidth,
      content: list.scrollWidth,
    }));
    expectThat(observed, observed.content <= observed.width, "Account controls clipped");
    return observed;
  });

  await check("Attach keeps Photos & files above the keyboard while searching", async () => {
    await page.goto(web.origin);
    await page.getByRole("button", { name: "Attach", exact: true }).tap();
    await page.getByRole("textbox", { name: "Search tabs" }).focus();
    await openKeyboard();
    const files = page.getByRole("menuitem", { name: /Photos & files/ });
    await page.screenshot({ path: path.join(directory, "files.png") });
    const observed = await files.evaluate((el) => ({
      bottom: el.getBoundingClientRect().bottom,
      visible: window.visualViewport!.height,
    }));
    expectThat(observed, observed.bottom <= observed.visible, "Photos & files behind keyboard");
    return observed;
  });

  await check("an AI sign-in field and its actions stay above the keyboard", async () => {
    await page.goto(`${web.origin}/settings/ai`);
    await page.getByRole("button", { name: "Add account" }).tap();
    await page.getByRole("menuitem", { name: "Claude Code" }).tap();
    const dialog = page.getByRole("dialog", { name: "Add Claude Code account" });
    // The taller label pushes the focused field against the fixed footer.
    await page.addStyleTag({ content: ".account-sign-in .field__label { font-size: 20px }" });
    await dialog.getByRole("textbox").tap();
    await openKeyboard();
    await page.screenshot({ path: path.join(directory, "sign-in.png") });
    const observed = await dialog.evaluate((el) => ({
      top: el.getBoundingClientRect().top,
      bottom: el.getBoundingClientRect().bottom,
      fieldBottom: el.querySelector("input")!.getBoundingClientRect().bottom,
      footerTop: el.querySelector("footer")!.getBoundingClientRect().top,
      visible: window.visualViewport!.height,
    }));
    expectThat(
      observed,
      observed.top >= 0 &&
        observed.bottom <= observed.visible &&
        observed.fieldBottom <= observed.footerTop,
      "Sign-in behind keyboard",
    );
    return observed;
  });

  await check("a large-text Cloud Computer action wraps on a phone", async () => {
    await page.goto("about:blank");
    const title = "Before you start";
    await page.setContent(
      renderBrowserPage({
        title,
        body: frame({
          title,
          content:
            '<div class="moves"><button class="btn btn--primary btn--large">Agree and Open My Computer</button></div>',
        }),
      }),
    );
    await page.addStyleTag({ content: ".btn.btn--large { font-size: 24px }" });
    await page.screenshot({ path: path.join(directory, "agreement.png"), fullPage: true });
    const observed = await page.evaluate(() => ({
      width: document.documentElement.clientWidth,
      content: document.documentElement.scrollWidth,
    }));
    expectThat(observed, observed.content <= observed.width, "Action extends off the page");
    return observed;
  });

  await check("opening the task list and sending an answer have full tap targets", async () => {
    await page.goto(`${web.origin}/tasks/thr_00000000-0000-4000-8000-000000000004`);
    await page.locator(".composer--answer textarea").fill("Please check the total first.");
    const answer = page.getByRole("button", { name: "Answer", exact: true });
    await page.locator('.question__option[aria-disabled="false"]').first().waitFor();
    await page.screenshot({ path: path.join(directory, "question.png") });
    const fullTarget = (name: string) =>
      page.getByRole("button", { name, exact: true }).evaluate((button) => {
        const box = button.getBoundingClientRect();
        const x = box.left + box.width / 2;
        const y = box.top + box.height / 2;
        return [-21, 21].every(
          (offset) =>
            button.contains(document.elementFromPoint(x + offset, y)) &&
            button.contains(document.elementFromPoint(x, y + offset)),
        );
      });
    const observed = {
      sidebar: await fullTarget("Open sidebar"),
      answer: await fullTarget("Answer"),
    };
    expectThat(observed, observed.sidebar && observed.answer, "A tap near the edge misses");
    await answer.tap();
    await answer.waitFor({ state: "hidden" });
    return observed;
  });

  await check("a tap near the centre of a photo previews it without removing it", async () => {
    await page.goto(web.origin);
    const attach = page.getByRole("button", { name: "Attach", exact: true });
    await attach.waitFor();
    // Let the browser load the local preview instead of routing its blob to the build.
    await page.route(/^blob:/, (route) => route.continue());
    const buffer = await page.screenshot();
    await attach.tap();
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"),
      page.getByRole("menuitem", { name: /Photos & files/ }).tap(),
    ]);
    await chooser.setFiles([
      { name: "photo.png", mimeType: "image/png", buffer },
      { name: "itinerary.txt", mimeType: "text/plain", buffer: Buffer.from("Sample file") },
    ]);
    const preview = page.getByRole("button", { name: "Preview photo.png" });
    const remove = page.getByRole("button", { name: "Remove photo.png" });
    await remove.waitFor();
    await page.screenshot({ path: path.join(directory, "photo.png") });
    const point = await preview.evaluate((el) => {
      const box = el.getBoundingClientRect();
      return { x: box.left + box.width / 2 + 4, y: box.top + box.height / 2 };
    });
    await page.touchscreen.tap(point.x, point.y);
    await page.getByRole("dialog", { name: "photo.png" }).waitFor();
    await page.screenshot({ path: path.join(directory, "photo-preview.png") });
    return point;
  });

  await check("a phone in landscape keeps the sign-in code and Submit reachable", async () => {
    await page.setViewportSize({ width: 667, height: 375 });
    await page.goto(`${web.origin}/settings/ai`);
    await page.getByRole("button", { name: "Add account" }).tap();
    await page.getByRole("menuitem", { name: "Claude Code" }).tap();
    const dialog = page.getByRole("dialog", { name: "Add Claude Code account" });
    const field = dialog.getByRole("textbox");
    await field.fill("123456");
    await page.evaluate(() => document.fonts.ready);
    // Pan to the focused code, then leave 175 layout pixels visible above the keyboard.
    const observed = await field.evaluate(async (input) => {
      const viewport = window.visualViewport!;
      const box = input.getBoundingClientRect();
      const pan = Math.max(0, Math.min(200, Math.round((box.top + box.bottom - 175) / 2)));
      Object.defineProperty(viewport, "height", { value: 175 });
      Object.defineProperty(viewport, "offsetTop", { value: pan });
      viewport.dispatchEvent(new Event("resize"));
      viewport.dispatchEvent(new Event("scroll"));
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const body = input.closest(".dialog__body")!.getBoundingClientRect();
      const sheet = input.closest(".dialog")!.getBoundingClientRect();
      const fieldBox = input.getBoundingClientRect();
      return {
        pan,
        bodyHeight: body.height,
        fieldHeight: fieldBox.height,
        visibleHeight:
          Math.min(body.bottom, fieldBox.bottom, sheet.bottom, pan + 175) -
          Math.max(body.top, fieldBox.top, sheet.top, pan),
        hit: input.contains(
          document.elementFromPoint(
            fieldBox.x + fieldBox.width / 2,
            fieldBox.y + fieldBox.height / 2,
          ),
        ),
      };
    });
    const clip = { x: 0, y: observed.pan, width: 667, height: 175 };
    await page.screenshot({ path: path.join(directory, "sign-in-landscape.png"), clip });
    expectThat(
      observed,
      observed.hit && observed.visibleHeight >= observed.fieldHeight - 1,
      "Sign-in header and footer leave no room for the code",
    );
    // A locator tap can auto-scroll even a sheet that a finger cannot scroll.
    const submit = await dialog.getByRole("button", { name: "Submit" }).evaluate((button) => {
      const sheet = button.closest(".dialog")!;
      sheet.scrollTop = sheet.scrollHeight;
      const bounds = sheet.getBoundingClientRect();
      const box = button.getBoundingClientRect();
      return (
        getComputedStyle(sheet).overflowY === "auto" &&
        box.top >= bounds.top &&
        box.bottom <= bounds.bottom &&
        button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      );
    });
    await page.screenshot({ path: path.join(directory, "sign-in-submit.png"), clip });
    expectThat({ submit }, submit, "Cannot scroll to Submit");
    return { ...observed, submit };
  });
} finally {
  await web.close();
}
await finishJourney(directory, checks);
