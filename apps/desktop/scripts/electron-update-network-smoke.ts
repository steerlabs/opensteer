/**
 * Real-Electron contract for the update feed's transport.
 *
 * Beta 0.1.981-0.1.992 read GitHub's `releases.atom` with `net.fetch`, which travels Electron's
 * default session: the app window's, whose request policy refuses every request no window made.
 * Every Beta check failed in milliseconds with `net::ERR_BLOCKED_BY_CLIENT` ("Couldn't check for
 * updates"), while unit tests passed against a mocked `net.fetch`. This smoke runs the real
 * resolver over real Chromium sessions, with the window policy installed exactly as `main.ts`
 * installs it, against a loopback stand-in for GitHub whose release download redirects to
 * another origin as GitHub's asset host does:
 * 1. The default session (the shipped bug) is refused, and the window policy reports it.
 * 2. The update feed's transport (`updateFeedFetch`) resolves the newest release whose platform
 *    feed exists, following the cross-origin asset redirect.
 *
 * Runs on macOS and headless Linux (`xvfb-run -a`).
 */

import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { app, net, session } from "electron";
import { updateFeedFetch } from "../src/app/electron-update-network.js";
import { configureDesktopSession } from "../src/app/electron-window.js";
import { resolvePlatformInsiderVersion, type InsiderFetch } from "../src/app/insider-release.js";
import { DesktopAppOriginPolicy } from "../src/app/navigation-policy.js";
import { installSmokeGuard } from "./test-support/smoke-guard.js";

const releaseSmokeGuard = installSmokeGuard("electron-update-network", 60_000);
const updates = { owner: "steerlabs", repo: "opensteer", host: "github.test" } as const;

/** Patch-level comparison is all these fixture versions need. */
function compareFixtureVersions(left: string, right: string): number | null {
  const parse = (value: string) => /^(\d+)\.(\d+)\.(\d+)(?:-insider)?$/u.exec(value)?.slice(1, 4);
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  for (let index = 0; index < 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
  });
}

async function run(): Promise<void> {
  await app.whenReady();
  app.dock?.hide();
  const assetRequests: string[] = [];
  // GitHub's release asset host: a different origin from the feed's.
  const assets = createServer((request, response) => {
    assetRequests.push(request.url ?? "");
    response.writeHead(200, { "content-type": "application/octet-stream" });
    response.end("version: 0.2.0-insider\n");
  });
  const assetPort = await listen(assets);
  let feedPort = 0;
  const feed = createServer((request, response) => {
    const url = request.url ?? "";
    if (url === "/steerlabs/opensteer/releases.atom") {
      const entry = (tag: string) =>
        `<entry><id>tag:github.com,2008:Repository/1/${tag}</id><link rel="alternate" type="text/html" href="https://github.test/steerlabs/opensteer/releases/tag/${tag}"/></entry>`;
      response.writeHead(200, { "content-type": "application/atom+xml" });
      response.end(
        `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">${entry("v0.2.1-insider")}${entry("v0.2.0-insider")}${entry("v0.1.0-insider")}</feed>`,
      );
      return;
    }
    // v0.2.1 shipped no macOS feed yet; v0.2.0's redirects to the asset host, as GitHub does.
    if (url === "/steerlabs/opensteer/releases/download/v0.2.0-insider/insider-mac.yml") {
      response.writeHead(302, {
        location: `http://localhost:${assetPort}/release-asset/insider-mac.yml?sig=fixture`,
      });
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  feedPort = await listen(feed);

  // The window policy on the default session, as main.ts installs it.
  const refusals: string[] = [];
  configureDesktopSession(
    session.defaultSession,
    new DesktopAppOriginPolicy(),
    null,
    { accept: () => undefined },
    undefined,
    undefined,
    (origin) => refusals.push(origin),
  );
  // The resolver always asks for https://<host>/...; point that host at the loopback stand-in.
  const viaFixture =
    (transport: (url: string, init?: RequestInit) => Promise<Response>): InsiderFetch =>
    (url, init) =>
      transport(url.replace("https://github.test/", `http://127.0.0.1:${feedPort}/`), init);
  const resolve = (transport: (url: string, init?: RequestInit) => Promise<Response>) =>
    resolvePlatformInsiderVersion({
      updates,
      currentVersion: "0.1.0-insider",
      compareSemver: compareFixtureVersions,
      fetchImpl: viaFixture(transport),
      platform: "darwin",
      arch: "arm64",
      timeoutMs: 10_000,
    });

  try {
    // 1. The shipped transport: the window's session refuses it, and the policy says so.
    await assert.rejects(
      resolve((url, init) => net.fetch(url, init)),
      /net::ERR_BLOCKED_BY_CLIENT/u,
    );
    assert.deepEqual(refusals, [`http://127.0.0.1:${feedPort}`]);
    process.stdout.write("[smoke] electron-update-network: default session refused (expected)\n");

    // 2. The update feed's transport reaches the feed and follows the asset-host redirect.
    const resolved = await resolve(updateFeedFetch);
    assert.deepEqual(resolved, {
      version: "0.2.0-insider",
      latestObservedVersion: "0.2.1-insider",
    });
    assert.deepEqual(assetRequests, ["/release-asset/insider-mac.yml?sig=fixture"]);
    assert.deepEqual(refusals, [`http://127.0.0.1:${feedPort}`], "the feed stayed off the window");
    process.stdout.write("[smoke] electron-update-network: passed\n");
  } finally {
    await Promise.all(
      [feed, assets].map((server) => new Promise<void>((done) => server.close(() => done()))),
    );
  }
}

void withTimeout(run(), 45_000, {
  timeoutError: () => new Error("Electron update network smoke stalled"),
}).then(
  () => {
    releaseSmokeGuard();
    app.exit(0);
  },
  (error: unknown) => {
    releaseSmokeGuard();
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    app.exit(1);
  },
);
