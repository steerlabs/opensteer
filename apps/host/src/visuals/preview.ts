import { OpensteerError } from "@opensteer/core";
import {
  VISUAL_DEFAULT_HEIGHT,
  VISUAL_DESKTOP_WIDTH,
  VISUAL_MAX_HEIGHT,
  VISUAL_MIN_HEIGHT,
  visualCsp,
} from "@opensteer/shared/transcriptMedia";
import { visualTheme } from "@opensteer/shared/visualTheme";
import { visualFrame } from "./frame.js";
import { composeVisual, visualHeightExpression } from "./runtime.js";

// Adapted from T3 Code, MIT, Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
const settled =
  "document.fonts.ready.then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))))";

/**
 * The document a conversation is served, on the conversation's ground. A fresh, sandboxed
 * browser: no personal browser context or network access.
 */
export async function previewVisual(
  html: string,
  width = VISUAL_DESKTOP_WIDTH,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const { chromium } = await import("playwright-core");
  const launch = {
    headless: true,
    chromiumSandbox: true,
    timeout: 10_000,
    args: [
      "--disable-background-networking",
      "--disable-extensions",
      "--hide-scrollbars",
      "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
  };
  const executablePath = process.env.OPENSTEER_CHROMIUM_EXECUTABLE?.trim();
  const browser = await (
    executablePath
      ? chromium.launch({ ...launch, executablePath })
      : chromium.launch(launch).catch(() => chromium.launch({ ...launch, channel: "chrome" }))
  ).catch((cause: unknown) => {
    throw new OpensteerError({
      code: "conflict",
      message: "Chrome or Chromium is unavailable for preview. html_render still works.",
      cause,
    });
  });
  const close = () => void browser.close().catch(() => undefined);
  const timer = setTimeout(close, 15_000);
  signal?.addEventListener("abort", close, { once: true });
  try {
    signal?.throwIfAborted();
    const context = await browser.newContext({
      viewport: { width, height: 600 },
      colorScheme: "dark",
      acceptDownloads: false,
      offline: true,
    });
    const page = await context.newPage();
    const messages: string[] = [];
    const capture = (text: string) => {
      if (messages.length < 20) messages.push(text.slice(0, 500));
    };
    page.on("pageerror", (error) => capture(error.message));
    page.on("console", (msg) => capture(msg.type() + ": " + msg.text()));
    const url = "https://preview.invalid/";
    await context.route("**/*", (route) =>
      route.request().url() === url && route.request().isNavigationRequest()
        ? route.fulfill({
            contentType: "text/html",
            headers: { "content-security-policy": visualCsp },
            body: visualFrame(composeVisual(html)),
          })
        : route.abort(),
    );
    await page.goto(url, { timeout: 6000 });
    // The document is transparent, so it stands on the ground it will have in the conversation.
    await page.evaluate(
      `document.documentElement.style.background=${JSON.stringify(visualTheme["--background"])}`,
    );
    const visual = page.mainFrame().childFrames()[0]!;
    await visual.evaluate(settled);
    const dimensions = (await visual.evaluate(
      `({contentHeight:${visualHeightExpression(VISUAL_DEFAULT_HEIGHT)},missingImages:[...document.images].filter(i=>!i.naturalWidth).map(i=>i.alt||"Image").slice(0,20)})`,
    )) as { contentHeight: number; missingImages: string[] };
    await page.setViewportSize({
      width,
      height: Math.min(VISUAL_MAX_HEIGHT, Math.max(VISUAL_MIN_HEIGHT, dimensions.contentHeight)),
    });
    await visual.evaluate(settled);
    const shot = await page.screenshot({ type: "png", animations: "disabled", timeout: 6000 });
    const diagnostics = { ...dimensions, width, consoleMessages: messages };
    return {
      content: [
        { type: "text", text: JSON.stringify(diagnostics) },
        { type: "image", mimeType: "image/png", data: shot.toString("base64") },
      ],
      structuredContent: diagnostics,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", close);
    await browser.close();
  }
}
