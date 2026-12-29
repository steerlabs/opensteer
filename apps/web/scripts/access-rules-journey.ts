import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import type { Locator } from "playwright-core";
import type { MockHostClient } from "@opensteer/client/mock";
import { openMockWeb, journeyChecks, finishJourney, pressAnswer } from "./mock-web-journey.js";

const directory =
  process.env.OPENSTEER_ACCESS_ARTIFACT_DIR ?? path.join(tmpdir(), "opensteer-access");
await mkdir(directory, { recursive: true });
const web = await openMockWeb("permissions-web");
const { checks, check } = journeyChecks();
try {
  for (const width of [390, 1280])
    for (const colorScheme of ["dark", "light"] as const) {
      const label = width + "-" + colorScheme;
      await check(label, async () => {
        const page = await web.browser.newPage({
          viewport: { width, height: width === 390 ? 844 : 900 },
          colorScheme,
          reducedMotion: "reduce",
        });
        await page.route(
          (url) => url.origin !== web.origin,
          (r) => r.fulfill({ status: 204, body: "" }),
        );
        const errors: string[] = [];
        page.on("pageerror", (e) => errors.push(e.message));
        page.setDefaultTimeout(6000);
        const text = (name: string) => page.getByText(name, { exact: true });
        const button = (name: string) => page.getByRole("button", { name, exact: true });
        const radio = (name: string) => page.getByRole("radio", { name, exact: true });
        const root = page.locator(".settings-content__inner");
        const unfolded = async (choice: Locator) => {
          const fold = page
            .locator("details.agent-options:not([open]) > summary")
            .filter({ hasText: /^Device rules for all agents|apps, files, plugins/iu })
            .first();
          await choice.or(fold).first().waitFor();
          if (!(await choice.isVisible())) await fold.click();
          await choice.waitFor();
        };
        const deviceLink = async (name: string) => {
          const link = root.getByText(name, { exact: true }).first();
          const more = root.getByRole("button", { name: /^More devices/ });
          await link.or(more).first().waitFor();
          if (!(await link.isVisible())) await more.click();
          await link.click();
        };
        const open = async (suffix: string) => {
          await page.goto(web.origin + "/" + suffix, { timeout: 18000 });
        };
        let count = 0;
        async function shot(name: string) {
          await page.evaluate(() => document.fonts.ready);
          await page.mouse.move(1, 1);
          await page.waitForFunction(
            () =>
              !document.querySelector(
                '.rule-stack [aria-disabled="true"].segmented__option,.rule-choices[aria-busy="true"]',
              ),
          );
          const overflow = await page.evaluate(() =>
            [
              ...document.querySelectorAll(
                ".settings-content,.rule-row,.setup-frame__body,.dialog__body,.segmented,.rule-check,.command-request,.command-request__scroll",
              ),
            ]
              .filter((el) => el.scrollWidth > el.clientWidth + 2)
              .map((el) => el.className + " " + el.textContent?.slice(0, 50)),
          );

          // Words with no width left stand a few letters to a line, which no overflow shows.
          const squeezed = await page.evaluate(() => {
            const found: string[] = [];
            const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            for (let node = texts.nextNode(); node; node = texts.nextNode()) {
              const words = node.textContent?.trim() ?? "";
              if (words.length < 12 || node.parentElement?.closest("select,option,script,style"))
                continue;
              const range = document.createRange();
              range.selectNodeContents(node);
              const lines = new Set(
                [...range.getClientRects()]
                  .filter(({ height, width }) => height > 1 && width > 1)
                  .map(({ top }) => Math.round(top)),
              );
              if (lines.size > 2 && words.length / lines.size < 6) found.push(words.slice(0, 50));
            }
            return found;
          });

          await page.screenshot({
            path: path.join(
              directory,
              label + "-" + String(++count).padStart(2, "0") + "-" + name + ".png",
            ),
            animations: "disabled",
          });
          assert.deepEqual(overflow, []);
          assert.deepEqual(squeezed, []);
        }
        try {
          const task = "tasks/thr_00000000-0000-4000-8000-000000000008?mock-access";
          const agent = "?mock-access&ask=req_00000000-0000-4000-8000-000000000082";
          await open(task + "&requestId=req_00000000-0000-4000-8000-000000000081");
          await text(
            "Let this task use “Keynote” (com.example.keynote, no team ID) on “Alex's MacBook Pro”?",
          )
            .first()
            .waitFor();
          await page.getByRole("link", { name: "Open Messages" }).waitFor();
          const allow = button("Always allow");
          await allow.click({ trial: true });
          await shot("task-ask");
          const setting = page.getByRole("link", { name: "See the setting" });
          await pressAnswer(allow, setting);
          assert.match(
            await page.locator("body").innerText(),
            /Keynote on Alex's MacBook Pro is now set to Allow/,
          );
          await shot("task-saved");
          // A fresh reference to this same Request is read-only.
          await page.evaluate(() => {
            const url = new URL(location.href);
            url.searchParams.set("requestId", "req_00000000-0000-4000-8000-000000000081");
            history.pushState(history.state, "", url);
            window.dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
          });
          const dialog = page.getByRole("dialog");
          await dialog.getByRole("link", { name: "See the setting" }).waitFor();
          assert.equal(await allow.count(), 0);
          await page.keyboard.press("Escape");
          await dialog.waitFor({ state: "detached" });
          await setting.click();
          await text("Which apps can agents use?").first().waitFor();
          await shot("allowed-setting");
          // Allowing files lets tasks run there too, which stands under the question.
          await open(task.replace("mock-access", "mock-access=files"));
          await text("Let this task use files and commands on “Alex's MacBook Pro”?")
            .first()
            .waitFor();
          await text("This would change too").waitFor();
          await allow.click({ trial: true });
          await shot("files-ask");
          await open(agent);
          await text(
            "Always allow saves this for next time. It also covers your tasks and “Codex”.",
          ).waitFor();
          await allow.click({ trial: true });
          await shot("agent-ask");
          await pressAnswer(
            button("Not now"),
            text("Nothing was saved. It can ask again next time."),
          );
          await shot("agent-declined");
          await open(task);
          await page.getByRole("link", { name: "Open Messages" }).click();
          await page.getByRole("heading", { name: "Messages", exact: true }).waitFor();
          assert.match(page.url(), /plg_apple_messages\?device=/);
          await shot("refused-setting");
          await root.getByRole("button", { name: /^Every computer/ }).click();
          await radio("All tools").waitFor();
          await shot("every-computer");
          await radio("Read-only tools").click();
          await root.getByRole("button", { name: /^Mac mini/ }).click();
          await page.getByText(/^Every computer is limited to read-only tools/).waitFor();
          await shot("limited-computer");
          await open("settings/devices?mock-access");
          await root.getByText("Mac mini", { exact: true }).first().waitFor();
          await shot("devices");
          await deviceLink("Mac mini");
          await unfolded(radio("Full access"));
          assert.equal(await radio("No access").count(), 0);
          await shot("main");
          await open("settings/devices?mock-access");
          await deviceLink("Alex's iPhone");
          await unfolded(radio("No access"));
          // What the phone has of its own is chosen in place.
          await page.getByRole("combobox", { name: "Photos", exact: true }).waitFor();
          await shot("phone");
          await radio("No access").click();
          await shot("no-access");
          await open("settings/devices?mock-access");
          await deviceLink("Alex's MacBook Pro");
          await unfolded(radio("Ask first"));
          await shot("device");
          await radio("Ask first").click();
          await text("What’s set below still applies.").waitFor();
          await shot("preset");
          await root.getByText("Computer Use", { exact: true }).click();
          await text("Specific apps").waitFor();
          await shot("computer-use");
          await text("Specific apps").click();
          await text("Choose apps").click();
          const search = page.getByRole("searchbox", { name: /Search apps on/ });
          await button("Next").waitFor();
          await shot("choose-apps");
          await button("Next").click();
          await page.getByText(/^51–100 of/).waitFor();
          await shot("more-apps");
          await search.fill("No such application");
          await page.getByText(/No app called/).waitFor();
          await shot("empty");
          await search.fill("fig");
          const figma = page.getByRole("checkbox", { name: "Figma" });
          await figma.waitFor();
          await figma.press("Space");
          await shot("search");
          await page
            .getByRole("dialog", { name: "Choose apps", exact: true })
            .getByRole("button", { name: "Done", exact: true })
            .click();
          await page.getByRole("combobox", { name: "Figma" }).waitFor();
          await shot("specific-apps");
          await root.locator(".plugins-back").click();
          await root.getByText("Files and commands", { exact: true }).click();
          await text("Specific folders").waitFor();
          await shot("files");
          await text("Specific folders").click();
          await text("Add a folder").click();
          await page.getByLabel(/Folder path on/).fill("/Users/alex/Documents");
          await shot("add-folder");
          await button("Add folder").click();
          await page.getByRole("combobox", { name: "Documents" }).selectOption("read-write");
          await shot("specific-folders");
          await text("Add a folder").click();
          await page.getByLabel(/Folder path on/).fill("/Users/alex/Documents/Taxes");
          await button("Add folder").click();
          await page
            .getByText(/which you already picked/)
            .first()
            .waitFor();
          await shot("overlap");
          await page.keyboard.press("Escape");
          await root.locator(".plugins-back").click();
          // Its plugins are the one list of plugins, narrowed to this Mac.
          await root.getByText("Plugins on this Mac", { exact: true }).click();
          await root.getByRole("link", { name: /^Calendar/ }).waitFor();
          assert.equal(await root.getByRole("link", { name: /^Gmail/ }).count(), 0);
          await shot("device-plugins");
          await root.getByRole("link", { name: /^Calendar/ }).click();
          await text("What agents can do").waitFor();
          await shot("calendar");
          await radio("Don’t allow").click();
          await page.goBack();
          await page.goBack();
          const reset = page.getByRole("button", { name: /^Reset \d+ settings?$/ });
          await reset.click();
          await page.getByText("Plugins: Calendar and Messages", { exact: true }).waitFor();
          await shot("reset");
          await page
            .getByRole("dialog")
            .getByRole("button", { name: "Reset", exact: true })
            .click();
          await reset.waitFor({ state: "detached" });
          await open("settings/plugins?mock-access");
          await root.getByRole("link", { name: /^Gmail/ }).waitFor();
          await shot("plugins");
          await root.getByRole("link", { name: /^Gmail/ }).click();
          await root.getByRole("button", { name: /^alex@work\.example/ }).click();
          await radio("Read-only tools").waitFor();
          await shot("account");
          await radio("Specific tools").click();
          await page.getByRole("checkbox", { name: /Write draft/ }).check();
          await shot("tools");
          await button("Remove Gmail").click();
          await page
            .getByRole("dialog")
            .getByRole("button", { name: "Remove", exact: true })
            .waitFor();
          await shot("remove");
          await page.keyboard.press("Escape");
          await open("settings/external-agents?mock-access");
          await root.getByText("Codex", { exact: true }).click();
          await text("Selected access").waitFor();
          await shot("agent");
          // Each change saves as it is made; taking most of its access away is asked first.
          const saved = () =>
            page.waitForFunction(
              () => !document.querySelector('.agent-grant__part[aria-busy="true"]'),
            );
          await text("Selected access").click();
          await button("Limit").waitFor();
          await shot("limit");
          await button("Limit").click();
          await saved();
          const gmail = root.locator(".rule-row", { hasText: "Gmail" });
          const morePlugins = root.locator(".rule-row", { hasText: /^\d+ plugins/u });
          await unfolded(gmail.or(morePlugins).first());
          if (!(await gmail.isVisible())) await morePlugins.click();
          await gmail.waitFor();
          await gmail.click();
          await text("Choose which accounts it can use.").waitFor();
          await shot("agent-plugin-accounts");
          await page.getByRole("checkbox", { name: /alex@work/ }).check();
          await saved();
          await shot("agent-plugin");
          const macSwitch = root.getByRole("switch", { name: "Alex's MacBook Pro", exact: true });
          const moreDevices = root.getByRole("button", { name: /^More devices/ });
          await macSwitch.or(moreDevices).first().waitFor();
          if (!(await macSwitch.isVisible())) await moreDevices.click();
          await macSwitch.check();
          await saved();
          await shot("agent-device");
          await radio("Ask me").click();
          await saved();
          await root.locator(".connected-agent__back").click();
          await button("Connect an agent").waitFor();
          await shot("agents");
          await button("Connect an agent").click();
          await page.getByRole("button", { name: "Another agent" }).click();
          await page.getByRole("tab").first().waitFor();
          await shot("connect");
          await page.getByRole("tab").last().click();
          await text("Selected access").waitFor();
          await shot("token");
          await open(
            "mcp-authorization?request=mockconsentrequest0000000000000000000000000&mock-agents=pair&mock-access",
          );
          await unfolded(text("Selected access"));
          await shot("consent");
          if (colorScheme === "light")
            assert.equal(
              await page
                .locator(".settings--alone")
                .evaluate((el) => getComputedStyle(el).backgroundColor),
              "rgb(248, 247, 245)",
            );
          // Add this computer: Full access unless changed, and what was changed comes with it.
          await open("?mock-access&mock-desktop=new-mac");
          const addComputer = button("Add this computer");
          await addComputer.waitFor();
          const summary = page.locator(".join-access__summary");
          assert.equal(await summary.innerText(), "Full access");
          await shot("setup");
          await page.locator(".join-access__pick").click();
          const choose = page.getByRole("dialog");
          await choose.getByRole("radio", { name: /^Full access/ }).waitFor();
          await shot("customize");
          await choose.getByRole("combobox", { name: "Other apps" }).selectOption("refuse");
          await choose.getByRole("searchbox", { name: "Search apps" }).fill("Figma");
          await choose.getByRole("combobox", { name: "Figma", exact: true }).selectOption("allow");
          await shot("draft-apps");
          await choose.getByRole("tab", { name: /^Files and commands/ }).click();
          assert(await choose.getByRole("switch", { name: "Run tasks here" }).isChecked());
          await shot("draft-files");
          await choose.getByRole("radio", { name: /^Only these folders/ }).check();
          await choose.getByRole("button", { name: /Add a folder/ }).click();
          await choose.getByRole("combobox", { name: "Documents" }).waitFor();
          await shot("draft-folder");
          await choose.getByRole("button", { name: "Done", exact: true }).click();
          await choose.waitFor({ state: "detached" });
          assert.equal(await summary.innerText(), "Custom");
          const enrolled = () =>
            page.evaluate(async () => {
              const host = (window as unknown as { opensteerMock: MockHostClient }).opensteerMock;
              return (await host.getAccess()).devices.find((d) => d.name === "Preview MacBook");
            });
          assert.equal(await enrolled(), undefined);
          await addComputer.click();
          await text("Allow Computer Use").waitFor();
          await button("Skip for now").waitFor();
          await button("Turn on").waitFor();
          await shot("macos");
          const mac = await enrolled();
          assert.equal(mac?.apps?.rule, "selected");
          assert.equal(mac.apps.set[0]?.app.displayName, "Figma");
          assert.equal(mac.files?.folders[0]?.path, "/Users/alex/Documents");
          assert.equal(mac.files?.rule, "selected");
          // Once macOS allows it the step says so itself, and the same place goes on.
          await button("Turn on").click();
          await button("Continue").waitFor();
          assert.equal(await button("Skip for now").count(), 0);
          await shot("macos-on");
          await button("Continue").click();
          await text("Allow Computer Use").waitFor({ state: "detached" });
          // The computer the agents run on: its files stay on, so there's no No access.
          await open("get-started?mock-access&mock-desktop=home");
          await text("What can agents use on this computer?").waitFor();
          await text(
            "Files and commands are always on here, because your tasks run here.",
          ).waitFor();
          const presets = page.locator("fieldset.access-presets");
          await presets.getByRole("radio", { name: "Full access", exact: true }).waitFor();
          assert.equal(
            await presets.getByRole("radio", { name: "No access", exact: true }).count(),
            0,
          );
          assert.equal(await page.getByRole("tab", { name: /^Files and commands/ }).count(), 0);
          await shot("first-mac");
          await button("Continue").click();
          await text("Allow Computer Use").waitFor();
          await shot("first-macos");
          await button("Skip for now").click();
          await text("Allow Computer Use").waitFor({ state: "detached" });
          assert.deepEqual(errors, []);
          return { screens: count };
        } catch (e) {
          console.error(label, errors, (await page.locator("body").innerText()).slice(-1300));
          throw e;
        } finally {
          await page.close();
        }
      });
      if (checks.at(-1)?.status === "failed") break;
    }
} finally {
  await web.close();
}
await finishJourney(directory, checks);
