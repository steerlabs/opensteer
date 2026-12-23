/**
 * On a phone, an open page has the screen while no task is chosen: New task lies folded under it
 * until asked. Measured where a browser draws it, for a person with tasks and for one who never
 * made any, whose Home has rules of its own.
 */
import type { MockHostClient } from "@opensteer/client/mock";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const artifactDirectory = path.resolve(
  process.env.OPENSTEER_PHONE_PAGE_EVIDENCE_DIR ??
    path.join(tmpdir(), "opensteer-phone-page-evidence"),
);
await mkdir(artifactDirectory, { recursive: true });
const { checks, check, abort } = journeyChecks();
const web = await openMockWeb("opensteer-phone-page-web");
const viewport = { width: 390, height: 760 };
/** The folded handle, with room for its border. */
const folded = 64;
try {
  for (const [who, world, first] of [
    ["with tasks", "", false],
    ["first run", "&mock-world=first-run", true],
  ] as const) {
    const context = await web.browser.newContext({ hasTouch: true, isMobile: true, viewport });
    await context.addInitScript("globalThis.__name = (value) => value;");
    await context.route(
      (url) => url.origin !== web.origin,
      (route) => route.fulfill({ status: 204, body: "" }),
    );
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${web.origin}/?panel=browser${world}`);
    await page.waitForFunction(
      () =>
        (Reflect.get(window, "opensteerMock") as MockHostClient | undefined)?.getSnapshot()
          .connection === "connected",
    );
    const home = page.locator(".tasks-home");
    const handle = home.locator(".thread__sheet-handle");
    await handle.waitFor();
    const drawn = async () => {
      const [place, conversation, composer] = await Promise.all([
        page.locator(".workspace__middle").boundingBox(),
        page.locator("#workspace-conversation").boundingBox(),
        home.locator("[data-composer-input]").first().boundingBox(),
      ]);
      return {
        first: await home.evaluate((element) => element.classList.contains("tasks-home--first")),
        place: Math.round(place?.height ?? 0),
        conversation: Math.round(conversation?.height ?? 0),
        composer: composer && Math.round(composer.y),
      };
    };
    const shot = (name: string) =>
      page.screenshot({
        path: path.join(artifactDirectory, `${who.replace(" ", "-")}-${name}.png`),
      });

    await check(`${who}: the page has the screen and New task is folded`, async () => {
      const seen = await drawn();
      await shot("folded");
      expectThat(
        seen,
        seen.first === first &&
          seen.conversation <= folded &&
          seen.place >= viewport.height - folded &&
          seen.composer === null,
        "New task takes the page's room",
      );
      return seen;
    });
    await check(
      `${who}: its handle opens New task to be written in, and folds it again`,
      async () => {
        await handle.tap();
        await home.locator("[data-composer-input]").first().waitFor();
        const seen = await drawn();
        await shot("open");
        expectThat(
          seen,
          seen.conversation >= viewport.height - 80 &&
            seen.composer !== null &&
            seen.composer > 0 &&
            seen.composer < viewport.height - 80,
          "New task does not come forward whole",
        );
        await handle.tap();
        const after = await drawn();
        expectThat(after, after.conversation <= folded, "New task does not fold again");
        return seen;
      },
    );
    expectThat({ errors }, errors.length === 0, "The page threw");
    await context.close();
  }
} catch (error) {
  abort(error);
} finally {
  await web.close();
}
await finishJourney(artifactDirectory, checks);
