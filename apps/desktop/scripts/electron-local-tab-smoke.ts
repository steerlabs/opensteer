import { app, type WebContents } from "electron";
import { sessionFilesRoot, type BrowserPage } from "@opensteer/browser-runtime-core";
import {
  FakeSink,
  FakeTicketVerifier,
  validClaims,
} from "@opensteer/browser-runtime-core/test-support";
import { createId, createLocalTabId } from "@opensteer/core";
import { BrowserSessionIdSchema } from "@opensteer/protocol";
import type { BrowserSurfaceId, LocalProfileBinding } from "@opensteer/protocol/browser";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { configureDesktopApplicationPaths } from "../src/app/application-paths.js";
import {
  ElectronBrowserLauncher,
  electronPagePresentation,
} from "../src/browser/electron-browser-launcher.js";
import type { LocalDesktopPage } from "../src/browser/local-desktop-page.js";
import { profileFailureDiagnostic } from "../src/browser/profile-failure-diagnostic.js";
import { DesktopBrowserRuntime } from "../src/supervisor/local-browser-runtime.js";
import { smokeDesktopDownloads } from "./test-support/smoke-downloads.js";
import { installSmokeGuard } from "./test-support/smoke-guard.js";

/**
 * Links clicked in the desktop's own tabs, in real Electron. The desktop opens each tab at once and
 * a Home attaches a session to it after, so a tab a link opens joins its own session while the tab
 * it came from still holds one: Guest and saved profile, foreground, background and script-opened.
 */
installSmokeGuard("local-tab", 120_000);

const root = realpathSync(mkdtempSync(path.join(tmpdir(), "opensteer-local-tab-smoke-")));
const userData = path.join(root, "user-data");
mkdirSync(path.join(userData, "session"), { recursive: true });
configureDesktopApplicationPaths(app, userData);
app.commandLine.appendSwitch("headless");
// What a saved profile encrypts here is this run's alone; it never needs the login keychain.
app.commandLine.appendSwitch("use-mock-keychain");
app.on("window-all-closed", () => undefined);
const pass = (check: string) => console.log(`[local-tab-smoke] ✓ ${check}`);

type Kind = "guest" | "profile";
interface Tab {
  readonly local: LocalDesktopPage;
  /** Tabs its page opened, in order. */
  readonly opened: LocalDesktopPage[];
  /** What an agent working through this tab's session can list. */
  targets(): Promise<string[]>;
  detach(): Promise<void>;
}

void run().then(
  () => finish(),
  (error: unknown) => finish(error),
);

async function run() {
  await app.whenReady();
  const server = createServer((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    const link = (id: string, top: number, attributes: string, text: string) =>
      `<a id="${id}" style="position:absolute;left:20px;top:${top}px;font-size:24px" ${attributes}>${text}</a>`;
    response.end(
      `<!doctype html><title>${request.url}</title><body>` +
        link("blank", 20, `href="/blank" target="_blank"`, "Opens a new tab") +
        link("opener", 80, `href="/opener" target="_blank" rel="opener"`, "Keeps its opener") +
        link("plain", 140, `href="/plain"`, "Goes there") +
        link("script", 200, `href="#" onclick="window.open('/script'); return false"`, "Opens it"),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Fixture server did not bind");
  try {
    for (const kind of ["guest", "profile"] as const)
      await journey(kind, `http://127.0.0.1:${address.port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function journey(kind: Kind, origin: string) {
  const profileRoot = path.join(userData, "session", `browser-profiles-${kind}`);
  mkdirSync(profileRoot, { recursive: true, mode: 0o700 });
  const scope = new AsyncLocalStorage<{ id?: BrowserSurfaceId }>();
  const launcher = new ElectronBrowserLauncher({
    downloads: smokeDesktopDownloads(),
    initialSurface: () => scope.getStore()?.id,
    localProfileRoot: profileRoot,
    pagePolicyPreloadPath: path.join(import.meta.dirname, "browser-page-preload.cjs"),
  });
  await launcher.prepare();
  const verifier = new FakeTicketVerifier();
  const runtime = new DesktopBrowserRuntime(
    {
      launcher,
      localProfiles: { root: profileRoot },
      runtimeId: "runtime_test",
      sessionFilesRoot: sessionFilesRoot(profileRoot),
      ticketVerifier: verifier,
    },
    scope,
  );
  try {
    await runtime.prepare();
    const binding: LocalProfileBinding = {
      version: 1,
      deploymentId: createId("deployment"),
      profileId: createId("browserProfile"),
      runnerId: createId("runner"),
      bindingId: randomUUID(),
      storageInstanceId: runtime.localProfileStorage!.storageInstanceId,
      engine: "electron",
    };
    const identity = (initialized: boolean) =>
      kind === "guest"
        ? { kind: "fresh" as const }
        : {
            kind: "profile-local" as const,
            binding,
            initialized,
            readyUrl: "https://host.test/ready",
          };
    if (kind === "profile") {
      verifier.setClaims("provision", validClaims({ identity: identity(false) }));
      await (await runtime.attach("provision", new FakeSink())).close();
    }

    /** The Home gives a tab the window already shows a session of its own. */
    const attach = async (local: LocalDesktopPage, url: string): Promise<Tab> => {
      const opened: LocalDesktopPage[] = [];
      local.onPopup = (child) => opened.push(child);
      const claims = validClaims({
        sessionId: BrowserSessionIdSchema.parse(`bsn_${randomUUID()}`),
        creationOrigin: "person",
        identity: identity(true),
        tabRestoreVersion: 1,
        initialSurfaceId: local.tabId,
        initialNavigation: { operationKey: randomUUID(), url },
      });
      const token = randomUUID();
      verifier.setClaims(token, claims);
      const sink = new FakeSink();
      const attachment = await runtime.attach(token, sink);
      const shown = runtime.presentSurface(claims.sessionId, local.tabId);
      assert(shown?.page === local.page, `${kind}: the session shows another page`);
      shown.release();
      return {
        local,
        opened,
        async targets() {
          const requestId = randomUUID();
          await attachment.handle(
            JSON.stringify({
              type: "cdp.command",
              requestId,
              command: { method: "Target.getTargets" },
            }),
          );
          const answer = JSON.stringify(
            sink.messages.filter(
              (message) => "requestId" in message && message.requestId === requestId,
            ),
          );
          return [...answer.matchAll(/"targetId":"([^"]+)"/gu)].map((match) => match[1]!);
        },
        detach: () => attachment.close(),
      };
    };
    /** Clicks the link, and has the Home attach the tab it opens, as it does: at once. */
    const follow = async (from: Tab, id: string, pathname: string, modifiers: "meta"[] = []) => {
      const before = from.opened.length;
      await click(from.local.page, id, modifiers);
      const child = await waitFor(() => from.opened[before], `${kind} ${id}: no tab opened`);
      const tab = await attach(child, `${origin}${pathname}`);
      await shows(child.page, `${origin}${pathname}`, `${kind} ${id}`);
      return tab;
    };

    const start = await runtime.openLocalPage({
      type: "open",
      deploymentId: binding.deploymentId,
      runnerId: binding.runnerId,
      profileId: kind === "profile" ? binding.profileId : null,
      tabId: createLocalTabId(),
      url: `${origin}/start`,
    });
    await shows(start.page, `${origin}/start`, `${kind} start`);
    const first = await attach(start, `${origin}/start`);

    const tabs = [first];
    tabs.push(await follow(first, "blank", "/blank"));
    pass(`${kind}: a link to a new tab opens it, beside the tab it came from`);
    tabs.push(await follow(first, "opener", "/opener"));
    pass(`${kind}: so does one whose page keeps its opener`);
    tabs.push(await follow(first, "script", "/script"));
    pass(`${kind}: so does a page's own window.open`);
    const behind = await follow(first, "plain", "/plain", ["meta"]);
    assert(behind.local.page.openedInBackground === true, `${kind}: the tab did not open behind`);
    tabs.push(behind);
    pass(`${kind}: so does Command-click, behind`);
    tabs.push(await follow(tabs[1]!, "blank", "/blank"));
    pass(`${kind}: so does a link in a tab a link opened`);

    const own = await Promise.all(tabs.map((tab) => tab.local.page.targetId()));
    assert(new Set(own).size === tabs.length, `${kind}: two tabs share a target`);
    const reach = async (live: readonly Tab[]) => {
      for (const tab of live) {
        const targets = await tab.targets();
        assert(
          targets.length === 1 && targets[0] === (await tab.local.page.targetId()),
          `${kind}: a session lists ${targets.length} tabs, not its own one`,
        );
      }
    };
    await reach(tabs);
    pass(`${kind}: every session reaches its own tab and no other`);

    await click(start.page, "plain");
    await shows(start.page, `${origin}/plain`, `${kind} plain`);
    await reach(tabs);
    pass(`${kind}: a plain link goes there in its own tab`);

    // The tab they came from goes first; what it opened stays, and takes a session again.
    await first.detach();
    await start.page.close();
    await reach(tabs.slice(1));
    await tabs[1]!.detach();
    assert(!tabs[1]!.local.page.isClosed(), `${kind}: the window lost a tab with its session`);
    const again = await attach(tabs[1]!.local, `${origin}/blank`);
    await reach([again, ...tabs.slice(2)]);
    pass(`${kind}: the tabs outlive the one they came from, and their own sessions`);
  } finally {
    await runtime.shutdown();
    launcher.close();
  }
}

/** A real click where the link is drawn, once it is drawn: Chromium drops input before that. */
async function click(page: BrowserPage, id: string, modifiers: "meta"[] = []) {
  await electronPagePresentation(page)!.waitForPaint();
  const { x, y } = (await contents(page).executeJavaScript(
    `(() => { const box = document.getElementById(${JSON.stringify(id)}).getBoundingClientRect(); return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) }; })()`,
  )) as { x: number; y: number };
  for (const type of ["mouseMove", "mouseDown", "mouseUp"] as const)
    contents(page).sendInputEvent({
      type,
      x,
      y,
      modifiers,
      ...(type === "mouseMove" ? {} : { button: "left" as const, clickCount: 1 }),
    });
}

async function shows(page: BrowserPage, url: string, label: string) {
  await waitFor(
    () => (page.url() === url && !contents(page).isLoading() ? true : undefined),
    () => `${label}: shows ${page.url()}, not ${url}`,
  );
}

function contents(page: BrowserPage): WebContents {
  const presentation = electronPagePresentation(page);
  if (!presentation) throw new Error("The page is not an Electron page.");
  return presentation.view.webContents;
}

async function waitFor<T>(
  read: () => T | undefined,
  failure: string | (() => string),
  ms = 10_000,
): Promise<T> {
  return withTimeout(
    (async () => {
      for (;;) {
        const value = read();
        if (value !== undefined) return value;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    })(),
    ms,
    { timeoutError: () => new Error(typeof failure === "string" ? failure : failure()) },
  );
}

function assert(value: boolean, message: string): asserts value {
  if (!value) throw new Error(message);
}

async function finish(error?: unknown) {
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
  process.stdout.write(
    `${JSON.stringify(
      error
        ? {
            event: "electron-local-tab-smoke.failed",
            error: error instanceof Error ? error.message : String(error),
            diagnostic: profileFailureDiagnostic(error),
          }
        : { event: "electron-local-tab-smoke.passed" },
    )}\n`,
  );
  app.exit(error ? 1 : 0);
}
