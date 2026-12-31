import { createServer, type ServerResponse } from "node:http";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startPictureAfterMs, withStartPicture } from "./start-picture.js";

const built = `<!doctype html>
<html lang="en">
  <head>
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="color-scheme" content="light dark" />
    <title>Opensteer</title>
    <script type="module" crossorigin src="/app.js"></script>
    <link rel="stylesheet" crossorigin href="/app.css">
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;
/** The app's script and stylesheet, which never arrive. */
const waiting = new Set<ServerResponse>();
let page = built;
const server = createServer((request, response) => {
  if (request.url !== "/") {
    waiting.add(response);
    return;
  }
  // What the Host allows a page.
  response.setHeader(
    "content-security-policy",
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self'; script-src 'self'",
  );
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.end(page);
});
let browser: Browser;
let origin: string;

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  browser = await chromium.launch();
});
afterAll(async () => {
  await browser.close();
  for (const response of waiting) response.destroy();
  server.close();
});

/** Opens the page on a phone, and gives how much differs from its ground, by when. */
async function open(colorScheme: "light" | "dark") {
  const context = await browser.newContext({
    colorScheme,
    viewport: { height: 760, width: 393 },
  });
  const tab = await context.newPage();
  const refused: string[] = [];
  tab.on("console", (message) => refused.push(message.text()));
  await tab.goto(origin, { waitUntil: "commit" });
  const painted = () =>
    tab.evaluate(() => performance.getEntriesByName("first-contentful-paint").length > 0);
  return { close: () => context.close(), painted, refused, tab };
}

it.each(["light", "dark"] as const)(
  "is drawn in the middle while the app has not arrived, %s",
  async (colorScheme) => {
    page = withStartPicture(built);
    const { close, painted, refused, tab } = await open(colorScheme);
    await expect.poll(painted).toBe(true);
    const image = tab.getByRole("img", { name: "Opening Opensteer…" });
    // 52 of mark, 18 between and 20 of text, around the middle of 760 by 393.
    expect(await image.boundingBox()).toMatchObject({ x: 46.5, y: 335 });
    const first = await tab.screenshot();
    await tab.waitForTimeout(startPictureAfterMs + 400);
    expect((await tab.screenshot()).equals(first)).toBe(false);
    expect(refused).toEqual([]);
    await close();
  },
);

it("would not be seen with the app's stylesheet still in the head", async () => {
  const picture = withStartPicture(built);
  const sheet = '<link rel="stylesheet" crossorigin href="/app.css">';
  expect(picture.indexOf(sheet)).toBeGreaterThan(picture.indexOf("start-picture"));
  page = picture.replace(sheet, "").replace("<title>", `${sheet}<title>`);
  const { close, painted, tab } = await open("light");
  await tab.waitForTimeout(startPictureAfterMs + 400);
  expect(await painted()).toBe(false);
  await close();
});

it("refuses a page it has no place in", () => {
  expect(() => withStartPicture("<body></body>")).toThrow(/start picture/u);
});
