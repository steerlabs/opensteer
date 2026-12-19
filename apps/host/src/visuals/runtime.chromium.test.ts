import { chromium, type Browser, type Frame } from "playwright-core";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { visualCsp, visualEvent } from "@opensteer/shared/transcriptMedia";
import { bakedVisual } from "./baked-visual.test-support.js";
import { prepareVisual } from "./document.js";
import { visualFrame } from "./frame.js";
import { composeVisual } from "./runtime.js";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({
    executablePath: process.env.OPENSTEER_CHROMIUM_EXECUTABLE?.trim() || chromium.executablePath(),
    chromiumSandbox: true,
  });
});
afterAll(() => browser.close());

const origin = "https://conversation.invalid/";

/** Long enough for a resize to reach the page that owns the frame and come back, several times. */
async function settle(visual: Frame) {
  for (const frame of [visual, visual.page().mainFrame()])
    await frame.evaluate(`new Promise(settled => {
      let frames = 10;
      const next = () => (frames-- ? requestAnimationFrame(next) : settled());
      next();
    })`);
}

/** A visual in a dark conversation: the frame the app puts it in, sized by what the page reports. */
async function conversation(
  stored: string,
  { ground = "#080808", scheme = "dark" as "light" | "dark" } = {},
) {
  const context = await browser.newContext({
    offline: true,
    colorScheme: scheme,
    viewport: { width: 724, height: 600 },
  });
  await context.route("**/*", (route) =>
    route.fulfill(
      route.request().url() === origin
        ? {
            contentType: "text/html",
            body: `<!doctype html><style>:root{color-scheme:dark;background:${ground}}body{margin:0}iframe{display:block;width:100%;border:0}</style>`,
          }
        : {
            contentType: "text/html",
            headers: { "content-security-policy": visualCsp },
            body: visualFrame(composeVisual(stored)),
          },
    ),
  );
  const page = await context.newPage();
  const events: NonNullable<ReturnType<typeof visualEvent>>[] = [];
  await page.exposeFunction("received", (value: unknown) => {
    const event = visualEvent(value);
    if (event) events.push(event);
    return event?.type === "height" ? event.height : null;
  });
  await page.goto(origin);
  return {
    page,
    events,
    heights: () => events.flatMap((event) => (event.type === "height" ? [event.height] : [])),
    show: async () => {
      await page.evaluate(`new Promise(loaded => {
        const frame = document.createElement("iframe");
        frame.sandbox = "allow-scripts";
        frame.height = 320;
        addEventListener("message", async ({data, source}) => {
          if (source !== frame.contentWindow) return;
          const height = await received(data);
          if (height) frame.height = height;
        });
        frame.onload = loaded;
        frame.src = "/visual";
        document.body.append(frame);
      })`);
      const frame = page.frames().find((candidate) => candidate.url() === "about:srcdoc")!;
      await settle(frame);
      return frame;
    },
  };
}

it.each([
  ["a page that fills its frame", "<style>html,body{height:100%}</style>", 216],
  ["a page at least as tall as its frame", "<style>html,body{min-height:100%}</style>", 320],
  ["margins and a border-box reset", "<style>*{margin:0}body{margin:20px}</style>", 256],
])("settles on one height for %s", async (_, style, height) => {
  const visual = await conversation(
    await prepareVisual({ html: `${style}<div style="height:200px">Chart</div>` }, vi.fn()),
  );
  const frame = await visual.show();
  const settled = visual.heights();
  expect(settled.at(-1)).toBe(height);
  expect(settled.length).toBeLessThanOrEqual(3);
  await settle(frame);
  expect(visual.heights()).toEqual(settled);
});

it("fits a page taller than an agent may ask for, and follows it as it shrinks", async () => {
  const visual = await conversation(
    await prepareVisual({ html: '<div id="chart" style="height:5000px"></div>' }, vi.fn()),
  );
  const frame = await visual.show();
  expect(visual.heights().at(-1)).toBe(5016);
  await frame.evaluate('document.getElementById("chart").style.height="100px"');
  await settle(frame);
  expect(visual.heights().at(-1)).toBe(116);
});

it("gives a page with nothing in flow the height its author asked for", async () => {
  const visual = await conversation(
    await prepareVisual(
      { html: '<div style="position:absolute;height:200px">Chart</div>', height: 240 },
      vi.fn(),
    ),
  );
  await visual.show();
  expect(visual.heights().at(-1)).toBe(240);
});

const blank = '<div style="height:200px"></div>';
it.each(
  (["light", "dark"] as const).flatMap((scheme) =>
    ["#080808", "#0e0e0e"].map((ground) => [scheme, ground] as const),
  ),
)("shows the ground and never a flash, preferring %s on %s", async (scheme, ground) => {
  for (const stored of [
    await prepareVisual({ html: blank }, vi.fn()),
    await prepareVisual({ html: `<style>:root{color-scheme:light dark}</style>${blank}` }, vi.fn()),
    bakedVisual("", blank),
  ]) {
    const visual = await conversation(stored, { ground, scheme });
    // Every frame the compositor draws from before the visual exists until it has settled.
    const drawn: Buffer[] = [];
    const devtools = await visual.page.context().newCDPSession(visual.page);
    devtools.on("Page.screencastFrame", ({ data, sessionId }) => {
      drawn.push(Buffer.from(data, "base64"));
      void devtools.send("Page.screencastFrameAck", { sessionId }).catch(() => undefined);
    });
    await devtools.send("Page.startScreencast", { format: "png" });
    await visual.show();
    drawn.push(await visual.page.screenshot());
    expect(drawn.length).toBeGreaterThan(1);
    const level = Number.parseInt(ground.slice(1, 3), 16);
    for (const png of drawn) {
      const { channels } = await sharp(png).removeAlpha().stats();
      expect(channels.map(({ min, max }) => [min, max])).toEqual(Array(3).fill([level, level]));
    }
    await visual.page.context().close();
  }
});

it("loads its typeface offline and leaves a page free to choose another", async () => {
  const visual = await conversation(
    await prepareVisual(
      { html: "<style>h1{font-family:serif}</style><h1>A</h1><p>B</p>" },
      vi.fn(),
    ),
  );
  const frame = await visual.show();
  expect(
    await frame.evaluate(
      `[...document.fonts].map(font => [font.family.replaceAll('"', ""), font.status])`,
    ),
  ).toEqual([["Inter Variable", "loaded"]]);
  expect(await frame.evaluate('getComputedStyle(document.querySelector("h1")).fontFamily')).toBe(
    "serif",
  );
});

it("reports Escape only when the page had no use for it", async () => {
  const visual = await conversation(
    await prepareVisual(
      {
        html: `<button id="plain">Plain</button><button id="menu">Menu</button><dialog>Open</dialog><script>
          addEventListener("keydown", event => { if (document.activeElement.id === "menu") event.preventDefault(); });
        </script>`,
      },
      vi.fn(),
    ),
  );
  const frame = await visual.show();
  const escapes = async () => {
    await visual.page.keyboard.press("Escape");
    await settle(frame);
    return visual.events.filter((event) => event.type === "escape").length;
  };
  await frame.locator("#menu").focus();
  expect(await escapes()).toBe(0);
  await frame.evaluate('document.querySelector("dialog").showModal()');
  expect(await escapes()).toBe(0);
  await frame.locator("#plain").focus();
  await frame.evaluate('dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))');
  await visual.page.keyboard.press("a");
  expect(await escapes()).toBe(1);
});

it("reports links a person follows, not those a script clicks, and keeps in-page links in the page", async () => {
  const visual = await conversation(
    await prepareVisual(
      {
        html: '<a id="out" href="https://example.invalid/a"><b>Out</b></a> <a id="in" href="#end">In</a><p id="end">End</p>',
      },
      vi.fn(),
    ),
  );
  const frame = await visual.show();
  await frame.evaluate('document.getElementById("out").click()');
  await frame.locator("#in").click();
  await frame.locator("#out b").click();
  await settle(frame);
  expect(visual.events.filter((event) => event.type === "link")).toEqual([
    { type: "link", url: "https://example.invalid/a" },
  ]);
  expect(await frame.evaluate("location.href")).toBe("about:srcdoc#end");
});
