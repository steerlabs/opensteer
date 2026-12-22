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
 * 3. electron-updater's own `downloadUpdate()` moves a small update over several connections that
 *    share no socket, through a dropped connection and a silent one: Chromium must resume, close
 *    and reopen them as unit tests assume. A host without range requests still serves it whole.
 *
 * Runs on macOS and headless Linux (`xvfb-run -a`).
 */

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { app, net, session } from "electron";
import { NsisUpdater } from "electron-updater";
import { ElectronHttpExecutor } from "electron-updater/out/electronHttpExecutor.js";
import { updateFeedFetch } from "../src/app/electron-update-network.js";
import { installUpdateTransfer } from "../src/app/electron-update-transfer.js";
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

/** electron-updater's Windows updater, whose download code is every platform's, on a cache here. */
async function download(directory: string, feedUrl: string) {
  const appUpdateConfigPath = path.join(directory, "app-update.yml");
  await writeFile(
    appUpdateConfigPath,
    `provider: generic\nurl: ${feedUrl}\nupdaterCacheDirName: cache\n`,
  );
  const updater = new NsisUpdater(null, {
    version: "1.0.0",
    name: "opensteer",
    isPackaged: true,
    appUpdateConfigPath,
    userDataPath: directory,
    baseCachePath: directory,
    whenReady: () => app.whenReady(),
    relaunch: () => undefined,
    quit: () => undefined,
    onQuit: () => undefined,
  });
  Object.assign(updater, { httpExecutor: new ElectronHttpExecutor() });
  updater.logger = null;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  const transfers: object[] = [];
  installUpdateTransfer(updater, {
    log: (_event, fields) => transfers.push(fields ?? {}),
    tuning: { maxRequestBytes: 512 * 1024, silentMs: 1_000 },
  });
  await updater.checkForUpdates();
  const [file] = await updater.downloadUpdate();
  return { archive: await readFile(file!), transfers };
}

/** An update that loses one connection halfway and has another fall silent, then one sent whole. */
async function updateOverRealConnections(): Promise<void> {
  const kept = randomBytes(3 * 1024 * 1024);
  const [before, after] = [randomBytes(1024 * 1024), randomBytes(8 * 1024 * 1024)];
  const archive = Buffer.concat([kept, after]);
  const map = (blocks: readonly Buffer[]) => ({
    version: "2",
    files: [
      {
        name: "file",
        offset: 0,
        checksums: blocks.map((block) => createHash("sha256").update(block).digest("base64")),
        sizes: blocks.map(({ length }) => length),
      },
    ],
  });
  const sockets = new Set<Socket>();
  const faults = ["drop", "silence"];
  let ranges = true;
  let releaseRequests = 0;
  const assets = createServer((request, response) => {
    const file = request.url?.startsWith("/map")
      ? gzipSync(JSON.stringify(map([kept, after])))
      : archive;
    const [, first, last] = /^bytes=(\d+)-(\d+)$/u.exec(request.headers.range ?? "") ?? [];
    if (!first || !ranges) {
      response.writeHead(200, { "content-length": file.length });
      response.end(file);
      return;
    }
    sockets.add(request.socket);
    const body = file.subarray(Number(first), Number(last) + 1);
    response.writeHead(206, {
      "content-length": body.length,
      "content-range": `bytes ${first}-${last}/${file.length}`,
    });
    // The first reply is whole, so the others are under way when the faults come.
    const fault = Number(first) === kept.length ? undefined : faults.shift();
    if (!fault) response.end(body);
    else
      response.write(body.subarray(0, body.length / 2), () => {
        if (fault === "drop") response.destroy();
      });
  });
  const assetPort = await listen(assets);
  const release = createServer((request, response) => {
    const file = path.basename(new URL(request.url ?? "", "http://127.0.0.1").pathname);
    if (file.endsWith(".yml")) {
      const sha512 = createHash("sha512").update(archive).digest("base64");
      const files = [{ url: "Opensteer-2.0.0.exe", sha512, size: archive.length }];
      response.end(JSON.stringify({ version: "2.0.0", files }));
      return;
    }
    const isMap = file.endsWith(".blockmap");
    if (!isMap) releaseRequests += 1;
    const asset = isMap ? "map" : "archive";
    response.writeHead(302, { location: `http://localhost:${assetPort}/${asset}?sig=fixture` });
    response.end();
  });
  const feedUrl = `http://127.0.0.1:${await listen(release)}/`;
  const directory = await mkdtemp(path.join(tmpdir(), "opensteer-update-transfer-"));
  try {
    const cache = path.join(directory, "changes", "cache");
    await mkdir(cache, { recursive: true });
    await writeFile(path.join(cache, "installer.exe"), Buffer.concat([before, kept]));
    await writeFile(
      path.join(cache, "current.blockmap"),
      gzipSync(JSON.stringify(map([before, kept]))),
    );
    const changes = await download(path.dirname(cache), feedUrl);
    assert.ok(changes.archive.equals(archive));
    assert.deepEqual(faults, [], "both faults were met");
    assert.partialDeepStrictEqual(
      changes.transfers,
      [{ kind: "changes", receivedBytes: after.length, resumedBytes: 0 }],
      "only what changed arrived, and nothing twice",
    );
    assert.equal(releaseRequests, 1, "later requests go straight to the asset host");
    assert.ok(sockets.size >= 6, `expected separate connections, got ${sockets.size}`);

    ranges = false;
    const whole = path.join(directory, "whole");
    await mkdir(whole);
    const plain = await download(whole, feedUrl);
    assert.ok(plain.archive.equals(archive));
    assert.partialDeepStrictEqual(plain.transfers, [{ kind: "plain" }]);
  } finally {
    for (const server of [assets, release]) {
      server.closeAllConnections();
      server.close();
    }
    await rm(directory, { recursive: true, force: true });
  }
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
    process.stdout.write("[smoke] electron-update-network: feed resolved\n");

    // 3. The archive itself.
    await updateOverRealConnections();
    assert.equal(refusals.length, 1, "the download stayed off the window");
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
