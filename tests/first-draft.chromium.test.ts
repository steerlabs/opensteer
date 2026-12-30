import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Page } from "playwright-core";
import { beforeAll, expect, it, onTestFinished } from "vitest";
import { CloudComputerIdSchema } from "../packages/control-plane-protocol/src/index.js";
import { cloudComputerSetupBody } from "../apps/control-plane/src/cloud-computers/portal-pages.js";
import { firstTaskKey } from "../apps/control-plane/src/portal/pages.js";

const draft = "Plan a garden";
const origin = "https://home.invalid";
async function openTab() {
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  page.on("pageerror", (error) => console.error(error));
  return page;
}

async function checkAgain(page: Page, check: () => Promise<void>) {
  await check();
  await page.goto(origin + "/other");
  await page.goBack();
  await check();
  await page.reload();
  await check();
}

let homeScript: string;
beforeAll(async () => {
  const bundle = await build({
    entryPoints: [
      fileURLToPath(
        new URL("../apps/web/src/components/home/first-draft.test-support.tsx", import.meta.url),
      ),
    ],
    bundle: true,
    write: false,
    jsx: "automatic",
    define: { "import.meta.env": "{}", "process.env.NODE_ENV": '"production"' },
    format: "esm",
    loader: { ".css": "empty", ".webp": "empty", ".png": "empty", ".py": "text" },
  });
  homeScript = bundle.outputFiles[0]!.text;
});

it("opens Home for each person in the same tab, including Back and reload", async () => {
  const page = await openTab();
  let person = "first";
  await page.route("**/*", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/app.js")
      return route.fulfill({ contentType: "text/javascript", body: homeScript });
    return route.fulfill({
      contentType: "text/html",
      body:
        pathname === "/"
          ? `<body data-person="${person}"><div id="root"></div><script type="module" src="/app.js"></script></body>`
          : "Other",
    });
  });
  await page.goto(origin + "/#job=" + encodeURIComponent(draft));
  const offer = page.getByText("This link brought a draft.", { exact: true });
  await offer.waitFor();
  await page.getByRole("button", { name: "Account", exact: true }).click();
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page.locator("button:disabled", { hasText: "Account" }).waitFor();
  person = "second";
  await page.reload();
  await checkAgain(page, async () => {
    const field = page.locator(".composer-editor__field").first();
    await field.waitFor({ state: "attached" });
    expect(page.url()).toBe(origin + "/");
    expect(await field.textContent()).toBe("");
    expect(await offer.count()).toBe(0);
    expect(await page.locator("body").innerText()).not.toContain(draft);
  });
});

it("switches people on the waiting page in one tab, including Back and reload", async () => {
  const page = await openTab();
  let person = "first";
  await page.route("**/*", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/auth/sign-out") person = "second";
    if (pathname === "/state") return route.fulfill({ json: { making: "Starting" } });
    if (pathname === "/other") return route.fulfill({ contentType: "text/html", body: "Other" });
    return route.fulfill({
      contentType: "text/html",
      body: cloudComputerSetupBody({
        account: {
          email: person + "@example.test",
          signOutAction: "/auth/sign-out",
          accountHref: "/account",
        },
        computer: {
          id: CloudComputerIdSchema.parse("cc_00000000-0000-4000-8000-000000000001"),
          egress: "pending",
          status: "preparing",
        },
        firstTask: { key: firstTaskKey(person), nonce: "waiting", statePath: "/state" },
      }),
    });
  });
  await page.goto(origin + "/#job=Welcome");
  await page.locator("#job").fill(draft);
  const saved = () => page.evaluate((key) => sessionStorage.getItem(key), firstTaskKey("first"));
  expect(await saved()).toBe(draft);
  await page.getByRole("button", { name: "Switch account" }).click();
  await page.getByText("second@example.test").waitFor();
  await page.goBack();
  await checkAgain(page, async () => {
    await page.getByText("second@example.test").waitFor();
    expect(page.url()).toBe(origin + "/");
    expect(await page.locator("#job").inputValue()).toBe("");
    expect(await saved()).toBeNull();
    expect(await page.locator("body").innerText()).not.toContain(draft);
  });
});

const homePage = (person: string, lifecycle: string) =>
  `<body data-person="${person}" data-lifecycle="${lifecycle}"><div id="root"></div><script type="module" src="/app.js"></script></body>`;

it("ends the draft when Home wakes to an ended session", async () => {
  const page = await openTab();
  let person = "first";
  await page.route("**/*", (route) =>
    route.request().url().endsWith("/app.js")
      ? route.fulfill({ contentType: "text/javascript", body: homeScript })
      : route.fulfill({ contentType: "text/html", body: homePage(person, "sleep") }),
  );
  await page.goto(origin + "/#job=Welcome");
  const offer = page.getByText("This link brought a draft.", { exact: true });
  await offer.waitFor();
  const tab = await page.context().newCDPSession(page);
  await tab.send("Page.setWebLifecycleState", { state: "frozen" });
  await tab.send("Page.setWebLifecycleState", { state: "active" });
  await page.evaluate(() => document.dispatchEvent(new Event("session-checked")));
  await offer.waitFor({ state: "detached" });
  await page.waitForURL(origin + "/");
  person = "second";
  await page.reload();
  await page.locator(".composer-editor__field").first().waitFor({ state: "attached" });
  expect(await offer.count()).toBe(0);
  expect(page.url()).toBe(origin + "/");
});

it.each(["first", "ended", "second"])(
  "opens a restored tab for its current session (%s)",
  async (after) => {
    let person = "first";
    const server = createServer((request, response) => {
      const script = request.url === "/app.js";
      response.setHeader("content-type", script ? "text/javascript" : "text/html");
      response.setHeader("cache-control", "no-store");
      response.end(script ? homeScript : homePage(person, "restore"));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const home = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const profile = await mkdtemp(join(tmpdir(), "opensteer-first-draft-"));
    const open = () =>
      chromium.launchPersistentContext(profile, {
        channel: "chromium",
        args: ["--restore-last-session"],
      });
    onTestFinished(async () => {
      server.closeAllConnections();
      server.close();
      await rm(profile, { recursive: true, force: true });
    });
    const initial = await open();
    try {
      const tab = initial.pages()[0]!;
      await tab.goto(home + "#job=Welcome");
      await tab
        .getByText("This link brought a draft.", { exact: true })
        .waitFor({ timeout: 8_000 });
    } finally {
      await initial.close();
    }
    person = after;
    const restored = await open();
    try {
      await expect
        .poll(
          () =>
            restored
              .pages()
              .find((p) => p.url().startsWith(home))
              ?.url(),
          { timeout: 8_000 },
        )
        .toBeDefined();
      const tab = restored.pages().find((p) => p.url().startsWith(home))!;
      tab.setDefaultTimeout(8_000);
      tab.on("pageerror", (error) => console.error(error));
      await tab.bringToFront();
      await tab.locator("#root > *").first().waitFor({ state: "attached" });
      if (after === "first") {
        await tab.getByText("This link brought a draft.", { exact: true }).waitFor();
        expect(tab.url()).toBe(home + "#job=Welcome");
        return;
      }
      if (after === "ended") {
        await expect.poll(() => tab.url()).toBe(home);
        person = "second";
        await tab.reload();
      }
      const field = tab.locator(".composer-editor__field").first();
      await field.waitFor({ state: "attached" });
      await expect.poll(() => tab.url()).toBe(home);
      expect(await field.textContent()).toBe("");
      expect(await tab.getByText("This link brought a draft.", { exact: true }).count()).toBe(0);
    } finally {
      await restored.close();
    }
  },
);
