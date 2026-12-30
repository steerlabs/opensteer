import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";

const files: Record<string, string> = {
  "/main.js": `import "/app.js"; document.documentElement.dataset.opensteerWebBuild = "1";
    document.getElementById("root").textContent = "Started";`,
  "/app.js": "export {};",
};
const server = createServer((request, response) => {
  const file = files[request.url ?? ""];
  // As strict about scripts and styles as the Host and the desktop app are.
  response.setHeader("content-security-policy", "default-src 'self'");
  response.setHeader(
    "content-type",
    `text/${file === undefined ? "html" : "javascript"}; charset=utf-8`,
  );
  response.end(
    file ??
      `<!doctype html><script src="/start-watch.js" async></script>
       <div id="root"><p>Opening…</p></div><script type="module" src="/main.js"></script>`,
  );
});
let browser: Browser;
let origin: string;

beforeAll(async () => {
  files["/start-watch.js"] = await readFile(new URL("./start-watch.js", import.meta.url), "utf8");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
  server.close();
});

/** Opens the page while `/app.js` is lost `times` times. */
async function open(times: number, html?: string) {
  const page = await browser.newPage();
  let visits = 0;
  await page.route(`${origin}/`, (route) => {
    visits += 1;
    return html === undefined
      ? route.continue()
      : route.fulfill({ body: html, contentType: "text/html" });
  });
  await page.route(`${origin}/app.js`, (route) =>
    times-- > 0 ? route.abort("connectionreset") : route.continue(),
  );
  await page.goto(origin).catch(() => undefined);
  return { page, visits: () => visits };
}

it("leaves a page that starts alone", async () => {
  const { page, visits } = await open(0);
  await page.getByText("Started").waitFor();
  expect(visits()).toBe(1);
  await page.close();
});

it("loads the page once more when one of its scripts is lost", async () => {
  const { page, visits } = await open(1);
  await page.getByText("Started").waitFor();
  expect(visits()).toBe(2);
  await page.close();
});

it("then says so and offers Reload, without a loop", async () => {
  const { page, visits } = await open(3);
  await page.getByRole("heading", { name: "Opensteer couldn’t load" }).waitFor();
  expect(visits()).toBe(2);
  // The start picture says it is opening, which it no longer is.
  expect(await page.getByText("Opening…").count()).toBe(0);
  const reload = page.getByRole("button", { name: "Reload" });
  await Promise.all([page.waitForEvent("load"), reload.click()]);
  await reload.waitFor();
  expect(visits()).toBe(3);
  await reload.click();
  await page.getByText("Started").waitFor();
  expect(visits()).toBe(4);
  await page.close();
});

it("leaves a person's own interface to who serves it", async () => {
  const { page, visits } = await open(
    2,
    `<!doctype html><html data-custom-interface="1.0"><script src="/start-watch.js" async></script>
     <div id="root"></div><script type="module" src="/main.js"></script>`,
  );
  // The script has run by the time the page has loaded.
  expect(await page.locator("#root > *").count()).toBe(0);
  expect(visits()).toBe(1);
  await page.close();
});
