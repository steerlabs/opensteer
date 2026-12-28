/**
 * What every web journey stands on: the production web build against the mock
 * Host, served from the build by Playwright, driven in headless Chromium, and
 * checks that keep what they observed for `result.json`. Chromium is
 * Playwright's (`playwright-core install chromium`) unless
 * OPENSTEER_CHROMIUM_EXECUTABLE names another, or WebKit with
 * OPENSTEER_JOURNEY_BROWSER=webkit.
 */
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { chromium, webkit, type Browser, type BrowserContext, type Locator } from "playwright-core";
import { build } from "vite";

const webRoot = path.resolve(import.meta.dirname, "..");

export interface MockWeb {
  readonly browser: Pick<Browser, "newContext" | "newPage">;
  readonly origin: string;
  /** Closes the browser and the server, and removes the build. */
  close(): Promise<void>;
}

/**
 * Builds the web app against the mock Host into a temporary `name-*` directory,
 * serves it and starts Chromium.
 */
export async function openMockWeb(
  name: string,
  options: {
    /** Extra Chromium switches, for a journey whose measure depends on how Chromium draws. */
    readonly chromiumArgs?: readonly string[];
  } = {},
): Promise<MockWeb> {
  const buildDirectory = await mkdtemp(path.join(tmpdir(), `${name}-`));
  const server = createServer((request, response) => {
    void serve(buildDirectory, request, response);
  });
  try {
    await buildMockWeb(buildDirectory);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The web server has no port.");
    const executablePath = process.env.OPENSTEER_CHROMIUM_EXECUTABLE;
    // `OPENSTEER_JOURNEY_BROWSER=webkit` runs a journey in Playwright's WebKit instead.
    const browser =
      process.env.OPENSTEER_JOURNEY_BROWSER === "webkit"
        ? await webkit.launch({ headless: true })
        : await chromium.launch({
            args: [...(options.chromiumArgs ?? [])],
            headless: true,
            ...(executablePath ? { executablePath } : {}),
          });
    const origin = `http://127.0.0.1:${address.port}`;
    // Linux network changes can abort even loopback script loads in Chromium.
    async function routeBuild(context: BrowserContext): Promise<void> {
      try {
        await context.route(
          (url) => url.origin === origin,
          async (route) => {
            const served = await readServed(buildDirectory, route.request().url());
            await route.fulfill(served);
          },
        );
      } catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
    }
    return {
      browser: {
        async newContext(contextOptions) {
          const context = await browser.newContext(contextOptions);
          await routeBuild(context);
          return context;
        },
        async newPage(contextOptions) {
          const page = await browser.newPage(contextOptions);
          await routeBuild(page.context());
          return page;
        },
      },
      origin,
      async close() {
        await browser.close();
        server.close();
        await rm(buildDirectory, { force: true, recursive: true });
      },
    };
  } catch (error) {
    server.close();
    await rm(buildDirectory, { force: true, recursive: true });
    throw error;
  }
}

export interface CheckRecord {
  readonly name: string;
  readonly status: "passed" | "failed";
  readonly observed: Record<string, unknown>;
  readonly error?: string;
}

/** A failed expectation, carrying what the journey saw. */
export class JourneyFailure extends Error {
  readonly observed: Record<string, unknown>;

  constructor(message: string, observed: Record<string, unknown>) {
    super(message);
    this.observed = observed;
  }
}

export function expectThat(observed: Record<string, unknown>, condition: boolean, failure: string) {
  if (!condition) throw new JourneyFailure(failure, observed);
}

/** Presses an answer until it counts: a press in the first second after its card is drawn does not. */
export async function pressAnswer(answer: Locator, done: Locator): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    await answer.click({ timeout: 1_000 }).catch(() => undefined);
    try {
      return await done.waitFor({ timeout: 1_000 });
    } catch (error) {
      if (Date.now() > deadline) throw error;
    }
  }
}

/** A journey's checks: each runs once and is kept, passed or failed, with what it observed. */
export function journeyChecks() {
  const checks: CheckRecord[] = [];
  return {
    checks,
    async check(name: string, run: () => Promise<Record<string, unknown>>): Promise<void> {
      try {
        checks.push({ name, observed: await run(), status: "passed" });
      } catch (error) {
        const observed = error instanceof JourneyFailure ? error.observed : {};
        checks.push({ error: errorText(error), name, observed, status: "failed" });
      }
    },
    /** The journey itself stopped: kept as one more failed check. */
    abort(error: unknown): void {
      checks.push({ error: errorText(error), name: "journey", observed: {}, status: "failed" });
    },
  };
}

/** Writes `result.json` beside the journey's other evidence, prints each check and sets the exit code. */
export async function finishJourney(
  artifactDirectory: string,
  checks: readonly CheckRecord[],
  extra: Record<string, unknown> = {},
): Promise<void> {
  const passed = checks.every(({ status }) => status === "passed");
  await writeFile(
    path.join(artifactDirectory, "result.json"),
    `${JSON.stringify({ checks, ...extra, passed, finishedAt: new Date().toISOString() }, null, 2)}\n`,
  );
  for (const { name, status, error } of checks)
    process.stdout.write(
      `${status === "passed" ? "ok  " : "FAIL"} ${name}${error ? `: ${error}` : ""}\n`,
    );
  process.stdout.write(`${JSON.stringify({ artifactDirectory, passed })}\n`);
  process.exitCode = passed ? 0 : 1;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function buildMockWeb(outDir: string): Promise<void> {
  process.env.VITE_OPENSTEER_USE_MOCK = "true";
  // Named as a release is, so a journey sees what ships (`standard-interface.ts`).
  process.env.OPENSTEER_SOURCE_REVISION ??= "0".repeat(40);
  await build({
    build: {
      emptyOutDir: true,
      outDir,
      sourcemap: false,
      rollupOptions: {
        input: {
          main: path.join(webRoot, "index.html"),
          composer: path.join(webRoot, "composer-visual.html"),
          dictation: path.join(webRoot, "dictation-visual.html"),
        },
      },
    },
    configFile: path.join(webRoot, "vite.config.ts"),
    logLevel: "error",
    mode: "production",
    root: webRoot,
  });
}

async function readServed(
  root: string,
  requestUrl: string,
): Promise<{
  readonly body: Buffer | string;
  readonly contentType: string;
  readonly status: number;
}> {
  const url = new URL(requestUrl, "http://127.0.0.1");
  const relative = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/u, "");
  const candidate = path.join(root, relative);
  const inside = candidate === root || candidate.startsWith(`${root}${path.sep}`);
  const file = inside && (await isFile(candidate)) ? candidate : null;
  const target = file ?? (path.extname(relative) ? null : path.join(root, "index.html"));
  if (!target) {
    return { body: "Not Found", contentType: "text/plain; charset=utf-8", status: 404 };
  }
  return { body: await readFile(target), contentType: contentType(target), status: 200 };
}

/** Files from the build, and the app for any route; as a Host serves its web app. */
async function serve(root: string, request: IncomingMessage, response: ServerResponse) {
  const served = await readServed(root, request.url ?? "/");
  response.writeHead(served.status, { "content-type": served.contentType });
  response.end(served.body);
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

function contentType(file: string): string {
  switch (path.extname(file)) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".js":
      return "text/javascript; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".woff2":
      return "font/woff2";
    case ".json":
      return "application/json";
    default:
      return "application/octet-stream";
  }
}
