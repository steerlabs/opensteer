import Fastify from "fastify";
import sharp from "sharp";
import { chromium } from "playwright-core";
import { createId } from "@opensteer/core";
import { visualMediaType } from "@opensteer/shared/transcriptMedia";
import { AssetService } from "../assets/asset-service.js";
import { installHostHttpBoundary } from "../server/host-http-boundary.js";
import { applyStaticSecurityHeaders } from "../server/static-distribution.js";
import type { TranscriptFileAccess } from "../threads/transcript-file-access.js";
import { expect, it, vi } from "vitest";
import { prepareVisual } from "./document.js";
import { previewVisual } from "./preview.js";

it("reports a missing configured browser without launching another installation", async () => {
  const missing = chromium.executablePath() + ".missing";
  vi.stubEnv("OPENSTEER_CHROMIUM_EXECUTABLE", missing);
  try {
    await expect(previewVisual("<p>Test</p>")).rejects.toMatchObject({
      code: "conflict",
      cause: { message: expect.stringContaining(missing) },
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("renders a real isolated PNG with JavaScript but no network", async () => {
  const html = await prepareVisual(
    {
      html: '<div style="height:135px">Chart</div><script>console.log("chart-ready");fetch("http://127.0.0.1:9999").catch(()=>console.log("blocked"))</script>',
    },
    vi.fn(),
  );
  const result = await previewVisual(html, 375);
  // The page's own 135px and the 8px gutter around it.
  expect(result.structuredContent).toMatchObject({ contentHeight: 151, width: 375 });
  const png = sharp(Buffer.from(result.content[1]!.data!, "base64"));
  expect(await png.metadata()).toMatchObject({ format: "png", width: 375, height: 151 });
  // Transparent, as it is served, on the conversation's ground.
  const { channels } = await png.stats();
  expect(channels.slice(0, 3).map(({ min }) => min)).toEqual([8, 8, 8]);
  expect(result.structuredContent.consoleMessages.join(" ")).toContain("chart-ready");
  expect(result.structuredContent.consoleMessages.join(" ")).toContain("blocked");
});

it("waits for layout a page finishes late, at the conversation's width", async () => {
  const result = await previewVisual(
    '<div id="chart"></div><script>document.fonts.ready.then(()=>requestAnimationFrame(()=>{chart.style.height=innerWidth+"px"}))</script>',
  );
  expect(result.structuredContent).toMatchObject({ contentHeight: 724 + 16, width: 724 });
});

it("runs signed visuals under the Home frame policy without allowing outside navigation", async () => {
  const app = Fastify({ routerOptions: { maxParamLength: 8192 } });
  installHostHttpBoundary(app);
  const bytes = Buffer.from(
    await prepareVisual(
      {
        html: '<div style="height:120px"><button onclick="this.textContent=42">Calculate</button><a href="https://example.invalid/">Source</a><button onclick="location.href=this.previousElementSibling.href">Navigate</button></div>',
      },
      vi.fn(),
    ),
  );
  const name = "example.html";
  const service = new AssetService({
    deploymentId: createId("deployment"),
    dataDirectory: ".",
    authSecret: "fixture",
    authorizeMedia: async () => true,
    access: {
      read: async () => ({
        name,
        mediaType: visualMediaType,
        bytes,
        metadata: { sizeBytes: bytes.length },
      }),
    } as unknown as TranscriptFileAccess,
  });
  service.register(app);
  const url = await service.urlForResource(
    {
      name,
      mediaType: visualMediaType,
      sizeBytes: bytes.length,
      resource: { kind: "attachment", attachmentId: createId("attachment"), revision: "test" },
    },
    "media",
    { userId: createId("user"), sessionId: "fixture" },
    null,
  );
  if (url.status !== "ok") throw Error("Missing signed visual");
  app.get("/", async (_request, reply) => {
    applyStaticSecurityHeaders(reply);
    return reply
      .type("text/html")
      .send('<iframe sandbox="allow-scripts" src="' + url.url + '"></iframe>');
  });
  const browser = await chromium.launch({
    executablePath: process.env.OPENSTEER_CHROMIUM_EXECUTABLE?.trim() || chromium.executablePath(),
    chromiumSandbox: true,
  });
  try {
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const page = await browser.newPage();
    const outbound: string[] = [];
    await page.route("https://**", (r) => {
      outbound.push(r.request().url());
      return r.abort();
    });
    await page.addInitScript(() => {
      window.addEventListener("message", (event) => {
        if (
          event.origin === "null" &&
          event.source === document.querySelector("iframe")?.contentWindow
        )
          document.documentElement.dataset[event.data.type === "visual-link" ? "link" : "height"] =
            String(event.data.url ?? event.data.height);
      });
    });
    await page.goto(origin);
    const inner = page.frameLocator("iframe").frameLocator("iframe");
    await inner.getByText("Calculate").click({ timeout: 5000 });
    expect(await inner.getByText("42").count()).toBe(1);
    expect(await page.locator("html").getAttribute("data-height")).toBe("136");
    await inner.getByText("Source").click();
    await page.waitForSelector("html[data-link]", { state: "attached", timeout: 3000 });
    expect(await page.locator("html").getAttribute("data-link")).toBe("https://example.invalid/");
    const blocked = page.waitForEvent("console", {
      predicate: (message) => message.text().includes("frame-src"),
      timeout: 3000,
    });
    await inner.getByText("Navigate").click();
    await blocked;
    expect(outbound).toEqual([]);
  } finally {
    await browser.close();
    await app.close();
  }
});
