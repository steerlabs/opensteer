import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import type { MockHostClient } from "@opensteer/client/mock";
import type { Locator } from "playwright-core";
import { openMockWeb, journeyChecks, finishJourney } from "./mock-web-journey.js";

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

          await page.screenshot({
            path: path.join(
              directory,
              label + "-" + String(++count).padStart(2, "0") + "-" + name + ".png",
            ),
            animations: "disabled",
          });
          assert.deepEqual(overflow, []);
        }
        try {
          const task = "tasks/thr_00000000-0000-4000-8000-000000000008?mock-access";
          const agent = "?mock-access&needs-you=req_00000000-0000-4000-8000-000000000082";
          await open(task + "&requestId=req_00000000-0000-4000-8000-000000000081");
          await text("Let this task use Keynote on MacBook Air?").first().waitFor();
          await page.getByRole("link", { name: "Open Messages" }).waitFor();
          const allow = button("Always allow");
          await allow.click({ trial: true });
          await shot("task-ask");
          await allow.click();
          const setting = page.getByRole("link", { name: "See the setting" });
          await setting.waitFor();
          assert.match(
            await page.locator("body").innerText(),
            /Keynote on MacBook Air is now set to Allow/,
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
          await open(agent);
          await text(
            "Always allow saves this for next time. It also covers your tasks and Codex.",
          ).waitFor();
          await allow.click({ trial: true });
          await shot("agent-ask");
          await button("Not now").click();
          await text("Nothing was saved. It can ask again next time.").waitFor();
          await shot("agent-declined");
          await open(task);
          await page.getByRole("link", { name: "Open Messages" }).click();
          await root.getByText("Don’t allow", { exact: true }).first().waitFor();
          assert.match(page.url(), /apple-messages\?device=/);
          await shot("refused-setting");
          await open("settings/devices?mock-access");
          await root.getByText("Full access", { exact: true }).first().waitFor();
          await shot("devices");
          await root.getByText("Studio Mac", { exact: true }).first().click();
          await button("Reset 4 changed").waitFor();
          assert.equal(await radio("No access").count(), 0);
          await shot("main");
          await button("Reset 4 changed").click();
          await button("Reset 4 changed").waitFor({ state: "detached" });
          await shot("reset");
          await open("settings/devices?mock-access");
          await root.getByText("Tim’s iPhone", { exact: true }).click();
          await radio("No access").waitFor();
          await shot("phone");
          await radio("No access").click();
          await shot("no-access");
          await open("settings/devices?mock-access");
          await root.getByText("MacBook Air", { exact: true }).click();
          await radio("Ask first").waitFor();
          await shot("device");
          await radio("Ask first").click();
          await text("Your changes below still apply.").waitFor();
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
          await button("Done").click();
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
          await root.getByText("Plugins", { exact: true }).click();
          await text("See all plugins").waitFor();
          await shot("device-plugins");
          await root.getByText("Calendar", { exact: true }).click();
          await text("Specific tools").waitFor();
          await shot("calendar");
          await root.locator(".plugins-back").click();
          await text("See all plugins").click();
          await root.getByText("Gmail", { exact: true }).waitFor();
          await shot("plugins");
          await root.getByText("Gmail", { exact: true }).click();
          await root.locator(".rule-row").getByText("tim@work.example", { exact: true }).click();
          await radio("Read-only tools").waitFor();
          await shot("account");
          await radio("Specific tools").click();
          await page.getByRole("checkbox", { name: /Write draft/ }).check();
          await shot("tools");
          await root.getByText("Codex", { exact: true }).click();
          await text("Selected access").waitFor();
          await shot("agent");
          await text("Selected access").click();
          await page.getByRole("switch", { name: "Use Gmail" }).check();
          await page.getByRole("checkbox", { name: /tim@example/ }).uncheck();
          await radio("Read-only tools").click();
          await shot("agent-plugin");
          await root.getByText("MacBook Air", { exact: true }).click();
          await page.getByRole("switch", { name: "Computer Use" }).check();
          await shot("agent-device");
          await radio("Ask me").click();
          await button("Save").click();
          await button("Limit").waitFor();
          await shot("limit");
          await button("Limit").click();
          await page.getByText(/uses this from its next action/).waitFor();
          await root.locator(".connected-agent__back").click();
          await button("Connect an agent").waitFor();
          await shot("agents");
          await button("Connect an agent").click();
          await page.getByRole("tab").first().waitFor();
          await shot("connect");
          await page.getByRole("tab").last().click();
          await text("Selected access").waitFor();
          await shot("token");
          await open(
            "mcp-authorization?request=mockconsentrequest0000000000000000000000000&mock-agents=pair&mock-access",
          );
          await text("Selected access").waitFor();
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
          assert.equal(await text("No access").count(), 0);
          await shot("first-mac");
          await button("Continue").click();
          await text("Allow Computer Use").waitFor();
          await shot("first-macos");
          await button("Skip for now").click();
          await text("Allow Computer Use").waitFor({ state: "detached" });
          // However many plugins a device has, its page gives them one line; their own page finds one.
          await open("settings/devices?mock-access=many");
          await root.getByText("MacBook Air", { exact: true }).click();
          const pluginsRow = root.locator(".rule-row", { hasText: "Plugins" });
          await pluginsRow.getByText("All 25 allowed").waitFor();
          await shot("many-plugins-device");
          const height = async (row: Locator) => (await row.boundingBox())!.height;
          const usual = await height(root.locator(".rule-row", { hasText: "Computer Use" }));
          // A row under another has the line between them too.
          assert.ok(Math.abs((await height(pluginsRow)) - usual) <= 1);
          await pluginsRow.hover();
          assert.equal(
            await pluginsRow.evaluate((row) => getComputedStyle(row).textDecorationLine),
            "none",
          );
          await pluginsRow.click();
          await page.getByRole("heading", { name: "Installed by you 21" }).waitFor();
          await page.getByRole("combobox", { name: "Messages" }).selectOption("ask");
          await page.getByRole("combobox", { name: "Budget 2026" }).selectOption("refuse");
          await shot("many-plugins");
          const find = page.getByRole("searchbox", { name: "Search 25 plugins" });
          await find.fill("northwind");
          await page.getByRole("combobox", { name: /^Northwind/ }).waitFor();
          assert.equal(await page.getByRole("combobox").count(), 1);
          await shot("many-plugins-search");
          await find.fill("no such plugin");
          await text("No plugins match your search.").waitFor();
          await find.fill("");
          // Anywhere in the row but its choice opens the plugin: its link lies over its arrow too.
          const recipe = root.locator(".rule-row", { hasText: "Recipe Box" });
          await recipe.locator("svg").last().click({ force: true });
          await page.waitForURL(/plg_recipe_box\?device=/);
          await root.locator(".plugins-back").click();
          await root.locator(".plugins-back").click();
          await pluginsRow.getByText("23 of 25 allowed").waitFor();
          await pluginsRow.getByText("1 asks first, 1 not allowed").waitFor();
          await shot("many-plugins-changed");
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
