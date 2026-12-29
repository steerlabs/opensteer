/**
 * Adding a phone and its screen control, end to end in a real browser: the production web build
 * against the mock Host, in headless Chromium, wide and narrow, light and dark. One physical
 * phone is one device; screen control is something that phone has.
 *
 * Ways this journey can fail, each checked below:
 *  1. Add a device offers the wrong choices, or Add a phone hides its code, its address or
 *     the wait behind anything, or offers a spare phone or an Advanced section.
 *  2. A phone that signs in does not move Add a phone on to say it is added, the passing notice
 *     says it a second time, or its offer of screen control does not lead to the cable setup.
 *  3. The cable chooser lists a phone that already has screen control, or Back loses the way.
 *  4. Setting up an iPhone's screen does not end on a finish that says what agents may do with it,
 *     or the choice made there is not the one the phone's page shows.
 *  5. A phone's page has no Screen control section, offers Set up where it is set up (or not
 *     where it isn't), or its exits do not ask first.
 *  6. A phone that joins while nothing is open is not announced, or its notice can't open it.
 *  7. Anything runs past its box sideways, at either width, or the page throws.
 *
 * Screenshots and `result.json` go to OPENSTEER_PHONE_SETUP_ARTIFACT_DIR, or
 * `opensteer-phone-setup` in the system temporary directory.
 */
import type { MockHostClient } from "@opensteer/client/mock";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "playwright-core";
import { expectThat, finishJourney, journeyChecks, openMockWeb } from "./mock-web-journey.js";

const artifactDirectory = path.resolve(
  process.env.OPENSTEER_PHONE_SETUP_ARTIFACT_DIR ?? path.join(tmpdir(), "opensteer-phone-setup"),
);
// `mock-cloud=none` gives the mock an Opensteer account, so Add a phone has a code to scan;
// `mock-iphone-setup` lets this window set up an iPhone as Opensteer on a Mac does.
const devicesPath = "/settings/devices?mock-cloud=none&mock-iphone-setup";
/** What can run past its box sideways. */
const boxes =
  ".dialog__body,.dialog__footer,.settings-content,.device-uses,.option-row,.setup-stage,.pop-up";

const { checks, check, abort } = journeyChecks();

await rm(artifactDirectory, { force: true, recursive: true });
await mkdir(artifactDirectory, { recursive: true });
const web = await openMockWeb("opensteer-phone-setup-web");

try {
  for (const width of [1280, 390])
    for (const colorScheme of ["light", "dark"] as const) {
      const label = `${width}-${colorScheme}`;
      const page = await web.browser.newPage({
        colorScheme,
        reducedMotion: "reduce",
        viewport: { height: width === 390 ? 844 : 900, width },
      });
      page.setDefaultTimeout(8_000);
      // Nothing leaves the machine: anything outside the app answers here.
      await page.route(
        (url) => url.origin !== web.origin,
        (route) => route.fulfill({ body: "", contentType: "text/plain", status: 204 }),
      );
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      let count = 0;
      const shot = async (name: string) => {
        await page.evaluate(() => document.fonts.ready);
        await page.mouse.move(1, 1);
        await page.screenshot({
          animations: "disabled",
          path: path.join(
            artifactDirectory,
            `${label}-${String(++count).padStart(2, "0")}-${name}.png`,
          ),
        });
        const overflow = await sideways(page);
        expectThat({ overflow, shot: name }, overflow.length === 0, `${name} runs past its box`);
      };
      // Settings is a dialog too; the one on top of it is the step being taken.
      const dialog = page.locator(".dialog:not(.dialog--large)");
      const heading = () => dialog.locator(".dialog__title").innerText();
      const button = (name: string) => page.getByRole("button", { exact: true, name });
      const addDevice = page
        .locator(".devices__add")
        .getByRole("button", { exact: true, name: "Add" });

      await check(`${label}: Add a phone shows its code and waits for the phone`, async () => {
        await page.goto(`${web.origin}${devicesPath}`, { timeout: 18_000 });
        await addDevice.waitFor();
        await page.locator(".device-tree__device").first().waitFor();
        const expectedDevices = await page.evaluate(() => {
          const shown = document.querySelectorAll(".device-tree__device").length;
          const more = document.querySelector(".device-tree__more")?.textContent ?? "";
          const folded = Number(more.match(/\((\d+)\)/u)?.[1] ?? 0);
          const mock = Reflect.get(window, "opensteerMock") as MockHostClient;
          const before = mock.getSnapshot().machines.length;
          mock.seedUnifiedPhones();
          return shown + folded + (mock.getSnapshot().machines.length - before);
        });
        await page.waitForFunction((expected) => {
          const shown = document.querySelectorAll(".device-tree__device").length;
          const more = document.querySelector(".device-tree__more")?.textContent ?? "";
          const folded = Number(more.match(/\((\d+)\)/u)?.[1] ?? 0);
          return shown + folded >= expected;
        }, expectedDevices);
        const labPixel = page.getByText("Lab Pixel", { exact: true }).first();
        const moreDevices = page.getByRole("button", { name: /^More devices/u });
        if (!(await labPixel.isVisible())) await moreDevices.click();
        await labPixel.waitFor();
        await shot("devices");
        await addDevice.click();
        const top = await dialog.locator(".option-row__title").allInnerTexts();
        expectThat(
          { top },
          top.join() === "Mac,Phone,Cloud Computer",
          "Add a device offers the wrong choices",
        );
        await shot("add-device");
        await dialog.getByRole("button", { name: /^Phone/u }).click();
        await page.getByText("Waiting for your phone to sign in…").waitFor();
        await shot("add-phone");
        const observed = {
          heading: await heading(),
          qr: await dialog.locator(".add-device__qr").count(),
          rows: await dialog.locator(".option-row__title").allInnerTexts(),
          text: await dialog.innerText(),
        };
        expectThat(
          observed,
          observed.heading === "Add a phone" &&
            observed.qr === 1 &&
            observed.rows.join() === "Set up screen control by cable" &&
            !/Advanced|spare|Agent Phone/iu.test(observed.text),
          "Add a phone is not one code, one wait and the cable",
        );
        return observed;
      });

      await check(
        `${label}: a phone that signs in is added, and offered screen control`,
        async () => {
          await signIn(page, "Jo’s Pixel", "android");
          await page.getByText("Jo’s Pixel is added").waitFor();
          // The dialog says it is added, so the passing notice must not say it too.
          const notices = await page.locator(".pop-up").count();
          expectThat({ notices }, notices === 0, "the notice shows over Add a phone");
          await shot("joined");
          await button("Set up screen control").click();
          await dialog.getByRole("heading", { name: "Set up screen control" }).waitFor();
          // Its steps need the helper's download and a phone on USB; the dialog's tests follow them.
          await button("Back").waitFor();
          await shot("android-cable");
          const observed = { text: await dialog.innerText() };
          await button("Back").click();
          await page.getByText("Jo’s Pixel is added").waitFor();
          await page.getByRole("link", { exact: true, name: "Not now" }).click();
          await page.locator(".device-page__name", { hasText: "Jo’s Pixel" }).waitFor();
          await screenSection(page).getByText("Not set up").waitFor();
          await shot("new-phone-page");
          return observed;
        },
      );

      await check(
        `${label}: the cable chooser lists only phones without screen control`,
        async () => {
          await inPlace(page, "/settings/devices");
          await addDevice.click();
          await dialog.getByRole("button", { name: /^Phone/u }).click();
          await dialog.getByRole("button", { name: /^Set up screen control by cable/u }).click();
          await page.getByText("Which phone are you plugging in?").waitFor();
          const rows = await dialog.locator(".option-row__title").allInnerTexts();
          expectThat(
            { rows },
            rows.join() === "Sam’s Galaxy,Jo’s Pixel,Another iPhone,Another Android phone",
            "the chooser lists the wrong phones",
          );
          await shot("chooser");
          await button("Back").click();
          await page.getByText("Waiting for your phone to sign in…").waitFor();
          await dialog.getByRole("button", { name: /^Set up screen control by cable/u }).click();
          await dialog.getByRole("button", { name: /^Another iPhone/u }).click();
          return { rows };
        },
      );

      await check(`${label}: an iPhone's screen setup ends with what agents may do`, async () => {
        // The Mac plays the setup; the person picks the iPhone and keeps it to the cable.
        await dialog.locator(".iphone-setup__choices > button").first().click({ timeout: 15_000 });
        await button("Only when plugged in").click({ timeout: 30_000 });
        const add = button("Add iPhone");
        await add.waitFor();
        await shot("iphone-name");
        await add.click();
        const finish = page.getByText(/^.+’s screen is set up$/u);
        await finish.waitFor({ timeout: 15_000 });
        const title = await finish.innerText();
        await shot("iphone-finish");
        // Setting it up lets agents use it. The person can go back to being asked right here.
        await chosen(dialog, "Allow");
        const changed = dialog.getByText("Changed from Ask first");
        await changed.waitFor();
        await screenChoice(dialog).selectOption({ label: "Ask first" });
        await changed.waitFor({ state: "detached" });
        const footer = await dialog.locator(".dialog__footer").innerText();
        expectThat(
          { footer, title },
          /Open phone’s page/u.test(footer) && /Done/u.test(footer) && /Open screen/u.test(footer),
          "the finish lacks its page, Done or Open screen",
        );
        await shot("iphone-asks-first");
        await dialog.getByRole("button", { name: "Done", exact: true }).click();
        await dialog.waitFor({ state: "detached" });
        await openDevice(page, title.replace(/’s screen is set up$/u, ""));
        const deviceRules = page.locator("details.agent-options:not([open]) > summary", {
          hasText: "Device rules for all agents",
        });
        await screenChoice(page).or(deviceRules).first().waitFor();
        if (!(await screenChoice(page).isVisible())) await deviceRules.click();
        await chosen(page, "Ask first");
        return { footer, title };
      });

      await check(`${label}: every phone's page has its Screen control section`, async () => {
        const pixel = await openDevice(page, "Pixel 7");
        await screenSection(page).waitFor();
        await chosen(page, "Allow");
        await shot("pixel-page");
        await button("Remove phone").scrollIntoViewIfNeeded();
        await shot("pixel-screen");
        await button("Turn off screen control").click();
        await page.getByText("Turn off screen control?").waitFor();
        await shot("pixel-turn-off");
        await button("Cancel").click();
        await button("Remove phone").click();
        await page.getByText("Remove Pixel 7?").waitFor();
        await shot("pixel-remove");
        await button("Cancel").click();

        await openDevice(page, "Sam’s Galaxy");
        await screenSection(page).getByRole("button", { exact: true, name: "Set up" }).waitFor();
        const galaxyExits = await exits(page);
        await button("Remove phone").scrollIntoViewIfNeeded();
        await shot("galaxy-page");

        await openDevice(page, "Lab Pixel");
        await screenSection(page).waitFor();
        const labExits = await exits(page);
        await shot("lab-pixel-page");

        await openDevice(page, "Alex's iPhone");
        await screenSection(page)
          .getByText(/through Alex’s MacBook Pro/u)
          .waitFor();
        await button("Remove phone").scrollIntoViewIfNeeded();
        await shot("iphone-page");
        const iphoneExits = await exits(page);
        // An iPhone's screen control is turned off as an Android phone's is, on every Mac at once.
        await button("Turn off screen control").click();
        await page.getByText("Turn off screen control?").waitFor();
        const iphoneTurnOff = await dialog.innerText();
        await shot("iphone-turn-off");
        await dialog.getByRole("button", { exact: true, name: "Turn off screen control" }).click();
        await dialog.waitFor({ state: "detached" });
        await screenSection(page).getByText("Not connected", { exact: true }).waitFor();
        const iphoneExitsAfter = await exits(page);
        await shot("iphone-screen-off");
        const observed = {
          galaxyExits,
          iphoneExits,
          iphoneExitsAfter,
          iphoneTurnOff,
          labExits,
          pixel,
        };
        expectThat(
          observed,
          galaxyExits.join() === "Remove phone" &&
            labExits.join() === "Remove phone" &&
            iphoneExits.join() === "Turn off screen control,Remove phone" &&
            iphoneTurnOff.includes("The Opensteer app stays signed in on Alex's iPhone.") &&
            iphoneExitsAfter.join() === "Remove phone",
          "a phone's page offers the wrong ways out",
        );
        return observed;
      });

      await check(
        `${label}: a phone that joins is announced, and its notice opens it`,
        async () => {
          // Most people are at work in a task when their phone signs in, not in Settings.
          await page
            .locator(".dialog--large")
            .getByRole("button", { name: "Close" })
            .first()
            .click();
          await page.locator(".dialog--large").waitFor({ state: "detached" });
          await signIn(page, "Kim’s iPhone", "ios");
          const bar = page.locator(".pop-up");
          await bar.getByText("Kim’s iPhone was added").waitFor();
          const actions = await bar.locator("a, button").allInnerTexts();
          await shot("notice");
          await bar.getByRole("button", { name: "View" }).click();
          await page.locator(".device-page__name", { hasText: "Kim’s iPhone" }).waitFor();
          await bar.waitFor({ state: "detached" });
          expectThat({ errors }, errors.length === 0, "the page threw");
          return { actions, errors };
        },
      );

      await check(
        `${label}: an iPhone's screen in a browser says it needs the Mac app`,
        async () => {
          await page.goto(`${web.origin}/settings/devices?mock-cloud=none`, { timeout: 18_000 });
          await addDevice.click();
          await dialog.getByRole("button", { name: /^Phone/u }).click();
          await dialog.getByRole("button", { name: /^Set up screen control by cable/u }).click();
          await dialog.getByRole("button", { name: /^(Another )?iPhone/u }).click();
          const text = await dialog.innerText();
          expectThat({ text }, /Mac/u.test(text), "the iPhone step does not say it needs the Mac");
          await shot("iphone-needs-mac");
          return { heading: await heading() };
        },
      );
      await page.close();
    }
} catch (error) {
  abort(error);
} finally {
  await web.close();
}
await finishJourney(artifactDirectory, checks);

/** A new phone signs in to the Opensteer app, as from the Add a phone code. */
async function signIn(page: Page, name: string, platform: "android" | "ios"): Promise<void> {
  await page.evaluate(
    ([phone, kind]) =>
      (Reflect.get(window, "opensteerMock") as MockHostClient).mockPhoneSignIn({
        name: phone,
        platform: kind,
      }),
    [name, platform] as const,
  );
}

/** Goes to `route` in place, as a link does, so the mock world stays as it is. */
async function inPlace(page: Page, route: string): Promise<void> {
  await page.evaluate((to) => {
    history.pushState(null, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, route);
}

/** Opens a device's page in place, as its row does. */
async function openDevice(page: Page, name: string): Promise<string> {
  const id = await page.evaluate((deviceName) => {
    const client = Reflect.get(window, "opensteerMock") as MockHostClient;
    const machine = client.getSnapshot().machines.find((entry) => entry.name === deviceName);
    if (!machine) throw new Error(`No ${deviceName}`);
    return machine.id;
  }, name);
  await inPlace(page, `/settings/devices/${encodeURIComponent(id)}`);
  await page.locator(".device-page__name", { hasText: name }).waitFor();
  await page.evaluate(() => scrollTo(0, 0));
  return id;
}

function screenSection(page: Page) {
  return page.locator("section.device-uses", {
    has: page.getByRole("heading", { name: "Screen control" }),
  });
}

/** What agents may do with the phone's screen: the choice, and that it says `label` now. */
function screenChoice(within: Locator | Page) {
  return within.getByRole("combobox", { exact: true, name: "Screen" });
}
async function chosen(within: Locator | Page, label: string): Promise<void> {
  const shown = screenChoice(within).locator("option:checked", { hasText: label });
  await shown.waitFor({ state: "attached" });
}

/** The ways off a phone's page, in order. */
function exits(page: Page): Promise<string[]> {
  return page
    .getByRole("button", { name: /^(Turn off screen control|Remove phone)$/u })
    .allInnerTexts();
}

/** What runs past its box sideways, and whether the page itself scrolls sideways. */
function sideways(page: Page): Promise<string[]> {
  return page.evaluate((selector) => {
    const wide = [...document.querySelectorAll(selector)]
      .filter((element) => element.scrollWidth > element.clientWidth + 2)
      .map((element) => `${element.className}: ${element.textContent?.slice(0, 50)}`);
    const root = document.scrollingElement;
    return root && root.scrollWidth > root.clientWidth + 2 ? [...wide, "the page"] : wide;
  }, boxes);
}
