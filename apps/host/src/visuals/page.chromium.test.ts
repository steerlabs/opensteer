import { chromium, type Browser } from "playwright-core";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pageCsp, pageFrame, readablePage } from "./page.js";

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({
    executablePath: process.env.OPENSTEER_CHROMIUM_EXECUTABLE?.trim() || chromium.executablePath(),
    chromiumSandbox: true,
  });
});
afterAll(() => browser.close());

const app = "https://app.invalid/";
const elsewhere = "https://elsewhere.invalid/";
const [green, blue, white] = [
  [0, 255, 0],
  [0, 0, 255],
  [255, 255, 255],
];

/* The page is green. Anything of it that runs turns it red; its box, once ticked, turns it blue. */
const ran = "document.body.className='ran'";
const page = (rest = "") => `<!doctype html><html><head><style>
  body{margin:0;background:#00ff00}
  body.ran{background:#ff0000}
  body:has(#box:checked){background:#0000ff}
  #box,#out,#send{position:absolute;left:10px;margin:0;width:100px;height:20px}
  #box{top:10px}#out{top:50px}#send{top:90px}
</style></head><body>
  <input id="box" type="checkbox"><a id="out" href="${elsewhere}link">Out</a>
  <form action="${elsewhere}form"><input name="word" value="b"><button id="send">Send</button></form>
  ${rest}</body></html>`;

/** Where the app shows a page: in its own frame, listening to what comes out of it. */
async function show(html: string) {
  const context = await browser.newContext({ viewport: { width: 724, height: 600 } });
  const asked: string[] = [];
  await context.route("**/*", (route) => {
    asked.push(route.request().url());
    return route.fulfill(
      route.request().url() === app
        ? {
            contentType: "text/html",
            body: "<!doctype html><style>:root{color-scheme:dark}body{margin:0}iframe{display:block;width:100%;height:600px;border:0}</style>",
          }
        : {
            contentType: "text/html",
            headers: { "content-security-policy": pageCsp, "x-dns-prefetch-control": "off" },
            body: pageFrame(html),
          },
    );
  });
  const window = await context.newPage();
  const said: unknown[] = [];
  await window.exposeFunction("received", (value: unknown) => void said.push(value));
  await window.goto(app);
  await window.evaluate(`new Promise(loaded => {
    addEventListener("message", ({data}) => received(data));
    const frame = document.createElement("iframe");
    frame.sandbox = "allow-scripts";
    frame.onload = loaded;
    frame.src = "/page";
    document.body.append(frame);
  })`);
  const settle = () => window.waitForTimeout(400);
  await settle();
  return {
    asked,
    context,
    said,
    settle,
    window,
    color: async () => {
      const pixel = await sharp(await window.screenshot())
        .extract({ left: 700, top: 560, width: 1, height: 1 })
        .removeAlpha()
        .raw()
        .toBuffer();
      return [...pixel];
    },
  };
}

// A file page fills its frame. At load, Chromium can still report a height of zero.
function expectPageReady(messages: readonly unknown[]) {
  const [message] = messages;
  expect.assert(typeof message === "object" && message !== null && "height" in message);
  const { height } = message;
  expect.assert(typeof height === "number" && Number.isFinite(height));
  expect(height).toBeGreaterThanOrEqual(0);
  expect(messages).toStrictEqual([{ type: "visual-height", height }]);
}

it("shows the page, and lets a box be ticked", async () => {
  const shown = await show(readablePage(page()));
  expect(await shown.color()).toEqual(green);
  await shown.window.mouse.click(20, 20);
  await shown.settle();
  expect(await shown.color()).toEqual(blue);
  expectPageReady(shown.said);
});

it("stands on paper where its author chose no ground", async () => {
  expect(await (await show(readablePage("<p>Words</p>"))).color()).toEqual(white);
});

/* Each wall by itself: first as served, then with nothing taken out of the page beforehand. */
describe.each([
  ["as it is served", readablePage],
  ["with nothing taken out of it", (html: string) => html],
])("the walls around a page, %s", (_, prepare) => {
  it.each([
    ["a script", `<script>${ran}</script>`],
    ["a module", `<script type="module">${ran}</script>`],
    ["an event", `<img src="data:," onerror="${ran}"><svg onload="${ran}"></svg>`],
    ["a frame in it", `<iframe srcdoc="<script>parent.${ran}</script>"></iframe>`],
    ["a call past HTTP", `<script>new RTCPeerConnection();${ran}</script>`],
    [
      "our own words for a visual",
      `<!--opensteer-visual-runtime height=9--><script>${ran}</script>`,
    ],
    [
      "words to the app",
      `<script>${ran};top.postMessage({type:"visual-link",url:"${elsewhere}"},"*")</script>`,
    ],
  ])("run nothing: %s", async (_name, rest) => {
    const shown = await show(prepare(page(rest)));
    expect(await shown.color()).toEqual(green);
    expectPageReady(shown.said);
  });

  it("ask nobody for anything", async () => {
    const shown = await show(
      prepare(
        page(`<img src="${elsewhere}img"><img srcset="${elsewhere}srcset 1x"><video src="${elsewhere}video" poster="${elsewhere}poster"></video>
          <link rel="stylesheet" href="${elsewhere}css"><link rel="prefetch" href="${elsewhere}prefetch"><link rel="preload" as="image" href="${elsewhere}preload">
          <style>@import "${elsewhere}import";@font-face{font-family:x;src:url(${elsewhere}font)}p{font-family:x;background:url(${elsewhere}url)}</style><p>Words</p>
          <iframe src="${elsewhere}frame"></iframe><object data="${elsewhere}object"></object><embed src="${elsewhere}embed">
          <svg><image href="${elsewhere}svg"/><use href="${elsewhere}use#a"/></svg><noscript><img src="${elsewhere}noscript"></noscript>
          <meta http-equiv="refresh" content="0;url=${elsewhere}refresh">`),
      ),
    );
    expect(shown.asked).toEqual([app, `${app}page`]);
    expect(await shown.color()).toEqual(green);
  });

  it("send no form, and open nothing", async () => {
    const shown = await show(prepare(page()));
    await shown.window.mouse.click(20, 100);
    await shown.settle();
    expect(await shown.color()).toEqual(green);
    await shown.window.mouse.click(20, 60);
    await shown.settle();
    expect(shown.asked).toEqual([app, `${app}page`]);
    expect(shown.window.url()).toBe(app);
    expect(shown.context.pages()).toHaveLength(1);
    expectPageReady(shown.said);
  });
});

it("stays there when a link in it is pressed", async () => {
  const shown = await show(readablePage(page()));
  await shown.window.mouse.click(20, 60);
  await shown.settle();
  expect(await shown.color()).toEqual(green);
});

it("has no origin of the app's, also when its address is opened by itself", async () => {
  const shown = await show(readablePage(page()));
  const alone = await shown.context.newPage();
  await alone.goto(`${app}page`);
  expect(await alone.evaluate("self.origin")).toBe("null");
  expect(
    await alone.evaluate("(()=>{try{return document.cookie}catch(error){return error.name}})()"),
  ).toBe("SecurityError");
});
