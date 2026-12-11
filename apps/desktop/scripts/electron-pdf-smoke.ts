import { app, type WebContents } from "electron";
import { SessionCdpRouter, type CdpParameters } from "@opensteer/browser-core";
import type { BrowserPage } from "@opensteer/browser-runtime-core";
import { BrowserSessionIdSchema } from "@opensteer/protocol";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ElectronBrowserLauncher,
  electronPagePresentation,
} from "../src/browser/electron-browser-launcher.js";
import { smokeDesktopDownloads } from "./test-support/smoke-downloads.js";
import { installSmokeGuard } from "./test-support/smoke-guard.js";

/**
 * Electron's built-in PDF viewer shows a PDF in a person's page and in a page a connected agent
 * controls, as an address and embedded; the agent's CDP view names none of the viewer's frames;
 * and no page reaches the viewer or the browser's own `chrome:` resources by itself.
 */
installSmokeGuard("pdf", 120_000);

const pdfViewer = "chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai";
const root = await mkdtemp(path.join(tmpdir(), "opensteer-pdf-smoke-"));
app.setPath("userData", root);
app.commandLine.appendSwitch("headless");
app.on("window-all-closed", () => undefined);
const shots = process.env.OPENSTEER_PDF_SMOKE_SHOTS;
const checks: string[] = [];
// Each check reports as it passes, so a hang names the step after the last one.
const pass = (check: string) => {
  checks.push(check);
  console.log(`[pdf-smoke] ✓ ${check}`);
};

void run().then(
  () => finish(),
  (error: unknown) => finish(error),
);

async function run() {
  await app.whenReady();
  const server = createServer((request, response) => {
    if (request.url === "/doc.pdf") {
      response.writeHead(200, { "content-type": "application/pdf" });
      response.end(fixturePdf());
      return;
    }
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      request.url === "/embed"
        ? `<!doctype html><title>Embed</title><body style="margin:0"><embed src="/doc.pdf" type="application/pdf" style="width:100vw;height:100vh">`
        : `<!doctype html><title>Page</title><p>page</p>`,
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server did not bind");
  const origin = `http://127.0.0.1:${address.port}`;
  const launcher = new ElectronBrowserLauncher({
    downloads: smokeDesktopDownloads(),
    pagePolicyPreloadPath: path.join(import.meta.dirname, "browser-page-preload.cjs"),
  });
  const sessionId = BrowserSessionIdSchema.parse("bsn_00000000-0000-4000-8000-000000000401");
  const browser = await launcher.launch({
    initialViewport: { devicePixelRatio: 1, width: 800, height: 600 },
    partitionKey: `session:${sessionId}`,
    sessionId,
    storage: { kind: "guest" },
  });
  const router = new SessionCdpRouter(browser.cdp);
  try {
    const page = browser.context.pages()[0]!;
    const targetId = await page.targetId();
    router.registerSession(sessionId, targetId, async () => true, path.join(root, "files"));

    // The person's own page.
    for (const pathname of ["/doc.pdf", "/embed"]) {
      await contents(page).loadURL(`${origin}${pathname}`);
      await shown(page, `person ${pathname}`);
    }
    // The tab names the document, as Chrome's does.
    await contents(page).loadURL(`${origin}/doc.pdf`);
    await waitFor(async () => (contents(page).getTitle() === "doc.pdf" ? true : undefined)).catch(
      () => {
        throw new Error(`The PDF's tab is titled ${JSON.stringify(contents(page).getTitle())}`);
      },
    );
    pass("person /doc.pdf: the tab is titled doc.pdf");
    await contents(page).loadURL(`${origin}/page`);
    await refusesViewerAndBrowserResources(
      (expression) => contents(page).executeJavaScript(expression) as Promise<unknown>,
      page,
      "person",
    );

    // A page a connected agent controls, driven over the agent's own CDP channel.
    const agent = router.openStandardClient(sessionId, {
      wholeContext: false,
      connection: true,
      lineage: { attachmentId: "pdf-smoke-agent", seedTargetId: targetId },
    });
    const { sessionId: agentSession } = (await agent.send({
      method: "Target.attachToTarget",
      parameters: { targetId, flatten: true },
    })) as { sessionId: string };
    const send = (method: string, parameters: CdpParameters = {}) =>
      agent.send({ method, parameters, sessionId: agentSession });
    let loads = 0;
    const heard: string[] = [];
    agent.onEvent((event) => {
      if (event.method === "Page.loadEventFired") loads += 1;
      heard.push(JSON.stringify(event));
    });
    /** Navigates as the agent and waits for the new document's load, not the last one's frames. */
    const navigate = async (pathname: string) => {
      const before = loads;
      await send("Page.navigate", { url: `${origin}${pathname}` });
      await waitFor(async () => (loads > before ? true : undefined));
    };
    await send("Page.enable");
    await send("Runtime.enable");
    // As CDP clients attach: every out-of-process frame, each held until the client resumes it.
    await send("Target.setAutoAttach", {
      autoAttach: true,
      waitForDebuggerOnStart: true,
      flatten: true,
    });
    // One PDF after another too: the next document's viewer, not the last one's.
    for (const pathname of ["/doc.pdf", "/embed", "/doc.pdf"]) {
      await navigate(pathname);
      await shown(page, `agent ${pathname}`);
      const views = JSON.stringify([
        await send("Page.getFrameTree"),
        await send("Target.getTargets"),
      ]);
      assert(
        !/chrome-extension:|chrome:\/\/|mhjfbmdgcfjbbpaeojofohoefgiehjai/u.test(
          views + heard.join(""),
        ),
        `the agent saw the viewer on ${pathname}`,
      );
      const evaluated = (await send("Runtime.evaluate", {
        expression: "location.pathname",
        returnByValue: true,
      })) as { result: { value: unknown } };
      assert(evaluated.result.value === pathname, `the agent's channel ended on ${pathname}`);
      const picture = (await send("Page.captureScreenshot")) as { data: string };
      if (shots)
        await writeFile(
          path.join(shots, `agent-own-cdp${pathname.replace(/\W+/gu, "-")}.png`),
          Buffer.from(picture.data, "base64"),
        );
      pass(`agent ${pathname}: viewer hidden from CDP, channel and screenshot work`);
    }
    await navigate("/page");
    await refusesViewerAndBrowserResources(
      async (expression) =>
        (
          (await send("Runtime.evaluate", {
            expression,
            awaitPromise: true,
            returnByValue: true,
          })) as { result: { value: unknown } }
        ).result.value,
      page,
      "agent",
    );
    agent.close();
  } finally {
    await router.close();
    await browser.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** The viewer drew the PDF: its plugin frame stands under the viewer's frame. */
async function shown(page: BrowserPage, label: string): Promise<void> {
  await waitFor(async () =>
    contents(page).mainFrame.framesInSubtree.some((frame) => frame.parent?.origin === pdfViewer)
      ? true
      : undefined,
  ).catch(() => {
    throw new Error(`${label}: the PDF viewer did not show the PDF`);
  });
  if (shots)
    await writeFile(
      path.join(shots, `${label.replace(/\W+/gu, "-")}.png`),
      Buffer.from(
        ((await (await page.cdp()).send("Page.captureScreenshot", {})) as { data: string }).data,
        "base64",
      ),
    );
  pass(`${label}: the PDF shows`);
}

/** A page reaches neither the viewer nor the browser's own resources by itself. */
async function refusesViewerAndBrowserResources(
  evaluate: (expression: string) => Promise<unknown>,
  page: BrowserPage,
  label: string,
): Promise<void> {
  for (const url of [`${pdfViewer}/index.html`, "chrome://resources/js/assert.js"]) {
    const outcome = await evaluate(
      `fetch(${JSON.stringify(url)}).then(() => "loaded", () => "refused")`,
    );
    assert(outcome === "refused", `${label}: the page fetched ${url}`);
  }
  await evaluate(
    `(() => { const frame = document.createElement("iframe"); frame.src = ${JSON.stringify(`${pdfViewer}/index.html`)}; document.body.append(frame); })()`,
  );
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert(
    !contents(page).mainFrame.framesInSubtree.some((frame) => frame.origin === pdfViewer),
    `${label}: the page framed the viewer`,
  );
  pass(`${label}: no page reaches the viewer or chrome: by itself`);
}

function contents(page: BrowserPage): WebContents {
  const presentation = electronPagePresentation(page);
  if (!presentation) throw new Error("The page is not an Electron page.");
  return presentation.view.webContents;
}

async function waitFor<T>(read: () => Promise<T | undefined>, ms = 8000): Promise<T> {
  return withTimeout(
    (async () => {
      for (;;) {
        const value = await read();
        if (value !== undefined) return value;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    })(),
    ms,
    { timeoutError: () => new Error("Timed out") },
  );
}

function assert(value: boolean, message: string): asserts value {
  if (!value) throw new Error(message);
}

function fixturePdf(): Buffer {
  const text = "BT /F1 24 Tf 40 100 Td (Hello PDF) Tj ET";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${text.length} >>\nstream\n${text}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, "0")} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, "latin1");
}

async function finish(error?: unknown) {
  await rm(root, { recursive: true, force: true });
  process.stdout.write(
    `${JSON.stringify({ event: error ? "electron-pdf-smoke.failed" : "electron-pdf-smoke.passed", ...(error ? { error: error instanceof Error ? error.message : String(error) } : {}) })}\n`,
  );
  app.exit(error ? 1 : 0);
}
