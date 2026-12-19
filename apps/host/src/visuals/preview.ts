import { OpensteerError } from "@opensteer/core";
import { visualCsp } from "@opensteer/shared/transcriptMedia";

/** A fresh, sandboxed browser. No personal browser context or network access. */
export async function previewVisual(
  html: string,
  width = 728,
  theme: "light" | "dark" = "light",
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
      colorScheme: theme,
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
            body: html,
          })
        : route.abort(),
    );
    await page.goto(url, { timeout: 6000 });
    const dimensions = (await page.evaluate(
      `(async()=>{await document.fonts.ready; return {contentHeight:Math.ceil(Math.max(document.body.scrollHeight,document.body.getBoundingClientRect().height)),missingImages:[...document.images].filter(i=>!i.naturalWidth).map(i=>i.alt||"Image").slice(0,20)}})()`,
    )) as { contentHeight: number; missingImages: string[] };
    await page.setViewportSize({
      width,
      height: Math.min(2000, Math.max(80, dimensions.contentHeight)),
    });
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
