/**
 * End-to-end check of the built extension in a real MV3 service worker, in a
 * throwaway Chromium profile, against a synthetic Opensteer that signs with
 * the real deployment-authority formats and the real Chrome native messaging
 * host binary (`apps/desktop/chrome-native-host`). Every cookie and credential
 * is fake.
 *
 * Ways this could fail, each covered below:
 *  1. A web page cannot detect the extension (probe not web-accessible, key → ID drift).
 *  2. Native messaging host framing or manifest registration fails when Opensteer
 *     is not signed in or returns a signed invitation.
 *  3. An expired or tampered invitation spends the pairing code.
 *  4. Pairing dials an unreachable or impostor address instead of the first live match,
 *     or sends the code to a squatter replaying the public discovery document
 *     without signing a fresh pair challenge.
 *  5. The token leaves before the Host proves its identity, or a proof for another
 *     route generation is accepted.
 *  6. Export leaks cookies outside the site: sibling private-suffix subdomains, other
 *     partitions, secure cookies to an http site, lookalike domains, public suffixes,
 *     loopback, or the site of a connected Opensteer itself.
 *  7. Export drops in-scope cookies: host-only subdomains, partitioned cookies.
 *  8. Stopped sites still export, including when stopped during the cookie read.
 *  9. Sharing more than 20 new sites in a day works without an artificial budget cap.
 * 10. Chrome's own site-access setting is ignored.
 * 11. Inspect leaks values; no-state and available are confused.
 * 12. The first share has no notification, or repeats notify again; a share whose
 *     socket was replaced during the read is still recorded.
 * 13. Reconnecting creates a duplicate instead of sending `replaces`, loses the
 *     person's sharing choices, or sends `replaces` to another Deployment.
 * 14. Connecting while already healthy leaves Opensteer waiting instead of pairing
 *     again with `replaces`.
 * 15. A pre-proof `source-unauthorized` or unsigned `route-changed` ends the
 *     connection; proven refusals keep retrying; a signed pre-proof
 *     `route-changed` is ignored.
 * 16. The popup shows the wrong state, jargon, or no fix, or offers an older
 *     Opensteer's extension as an "update".
 * 17. Wire-4 pairing fallback changes the body or spends the one-use code.
 * 18. Wire-5 fields or unknown operations cause a disconnect or cookie export.
 * 19. Old storage loses tokens or stops, or unreadable records disappear.
 * 20. Cookies leave before the share record is stored.
 * 21. Replacing unpacked files fails to reload, loses storage or fails to reconnect.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { WebSocketServer } from "ws";
import {
  browserSourceChallengeBytes,
  browserSourceInvitationSigningBytes,
  browserSourcePairChallengeBytes,
  browserSourceRouteChangedBytes,
  encodeBrowserSourceInvitation,
  hostApiVersion,
  hostDiscoverySigningBytes,
  personalHostAccessRouteSigningBytes,
} from "../../../packages/deployment-authority/src/index.ts";
import { BrowserSourceClientMessageV4Schema } from "@opensteer/browser-source-wire/frames";
import {
  ChromeNativeRequestSchema,
  ChromeNativeResponseSchema,
  chromeNativeMaxRequestBytes,
  chromeNativeMaxResponseBytes,
  opensteerChromeExtensionOrigin,
  opensteerChromeNativeHostName,
} from "@opensteer/browser-source-wire/native";
import {
  encodeLengthPrefixedJson,
  LengthPrefixedJsonReader,
} from "@opensteer/shared/lengthPrefixedJson";
import { setFileMode } from "@opensteer/shared/privateFiles";
import {
  browserSourceProtocolVersion,
  opensteerChromeExtensionId,
} from "../../../packages/protocol/src/browser-sources.ts";

const usage = `Usage: pnpm --filter @opensteer/browser-extension test:integration [--help]

Drives the built MV3 Chrome extension (apps/browser-extension/dist/) in a throwaway
Chromium profile against a synthetic Opensteer Host. Build the extension first:
  pnpm --filter @opensteer/browser-extension build

Environment variables:
  OPENSTEER_EXTENSION_SCREENSHOTS  Optional directory to save screenshots of each state
  OPENSTEER_EXTENSION_REPORT       JSON report file path (default in $TMPDIR)
`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  process.stdout.write(usage);
  process.exit(0);
}

const builtExtension = fileURLToPath(new URL("../dist/", import.meta.url));
try {
  await stat(builtExtension);
} catch {
  throw new Error(
    `Built extension not found at ${builtExtension}; run \`pnpm --filter @opensteer/browser-extension build\` first.`,
  );
}
const screenshotDirectory = process.env.OPENSTEER_EXTENSION_SCREENSHOTS ?? null;
const reportPath =
  process.env.OPENSTEER_EXTENSION_REPORT ??
  path.join(tmpdir(), `opensteer-browser-extension-e2e-${process.pid}.json`);
await rm(reportPath, { force: true });
if (screenshotDirectory) await mkdir(screenshotDirectory, { recursive: true });

const profile = await mkdtemp(path.join(tmpdir(), "opensteer-extension-test-"));
const extensionDirectory = path.join(profile, "extension");
await cp(builtExtension, extensionDirectory, { recursive: true });
const nativeHostSourceDir = fileURLToPath(
  new URL("../../desktop/chrome-native-host", import.meta.url),
);
const nativeHostTarget = `${process.platform === "win32" ? "windows" : process.platform}-${process.arch === "x64" ? "amd64" : process.arch}`;
const nativeHostDirectory = path.join(profile, "generated-native", nativeHostTarget);
await mkdir(nativeHostDirectory, { recursive: true });
const nativeHostBinary = path.join(
  nativeHostDirectory,
  process.platform === "win32"
    ? "opensteer-chrome-native-host.exe"
    : "opensteer-chrome-native-host",
);
if (process.platform !== "darwin") {
  const fakeElectronDirectory = path.join(profile, "node_modules", "electron", "dist");
  await mkdir(fakeElectronDirectory, { recursive: true });
  await symlink(
    process.execPath,
    path.join(fakeElectronDirectory, process.platform === "win32" ? "electron.exe" : "electron"),
  );
}
execFileSync("go", ["build", "-o", nativeHostBinary, "."], {
  cwd: nativeHostSourceDir,
  stdio: "pipe",
  timeout: 120_000,
});
// Keep Unix socket path short for macOS sun_path (104 bytes).
const nativeSocketDirectory = await mkdtemp(path.join("/tmp", "os-ext-cn-"));
const nativeSocketPath = path.join(nativeSocketDirectory, "chrome-native.sock");
const nativeHost = {
  calls: 0,
  legacy: false,
  next: null,
};
const nativeSockets = new Set();
const nativeServer = createNetServer((socket) => {
  nativeSockets.add(socket);
  socket.pause();
  socket.once("close", () => nativeSockets.delete(socket));
  socket.once("error", () => socket.destroy());
  void (async () => {
    if (process.platform === "darwin" || process.platform === "linux") {
      await new Promise((resolve, reject) => {
        const child = spawn(nativeHostBinary, ["--verify-peer", nativeHostBinary], {
          stdio: ["ignore", "ignore", "pipe", socket],
        });
        let stderr = "";
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk) => {
          stderr += chunk;
        });
        child.once("error", reject);
        child.once("close", (code) => {
          if (code === 0) resolve();
          else reject(new Error(stderr.trim() || `peer verify exited ${String(code)}`));
        });
      });
    }
    if (socket.destroyed) return;
    const reader = new LengthPrefixedJsonReader(chromeNativeMaxRequestBytes);
    let handled = false;
    const onData = (chunk) => {
      if (handled || socket.destroyed) return;
      let messages;
      try {
        messages = reader.push(chunk);
      } catch {
        socket.destroy();
        return;
      }
      if (messages.length === 0) return;
      handled = true;
      socket.off("data", onData);
      const parsed = ChromeNativeRequestSchema.safeParse(messages[0]);
      if (!parsed.success || (nativeHost.legacy && parsed.data.profiles)) {
        socket.destroy();
        return;
      }
      nativeHost.calls += 1;
      const queued = nativeHost.next;
      nativeHost.next = null;
      const reply = ChromeNativeResponseSchema.parse(
        queued ?? { ok: false, reason: "not-signed-in" },
      );
      if (!socket.destroyed) {
        socket.end(encodeLengthPrefixedJson(reply, chromeNativeMaxResponseBytes));
      }
    };
    socket.on("data", onData);
    socket.resume();
  })().catch(() => socket.destroy());
});
await new Promise((resolve, reject) => {
  nativeServer.once("error", reject);
  nativeServer.listen(nativeSocketPath, () => {
    nativeServer.off("error", reject);
    resolve();
  });
});
await setFileMode(nativeSocketPath, 0o600);
await mkdir(path.join(profile, "NativeMessagingHosts"), { recursive: true });
await writeFile(
  path.join(profile, "NativeMessagingHosts", `${opensteerChromeNativeHostName}.json`),
  `${JSON.stringify(
    {
      name: opensteerChromeNativeHostName,
      description: "Opensteer Chrome sign-ins bridge",
      path: nativeHostBinary,
      type: "stdio",
      allowed_origins: [opensteerChromeExtensionOrigin],
    },
    null,
    2,
  )}\n`,
);
const certificatePath = path.join(profile, "remote.crt");
const privateKeyPath = path.join(profile, "remote.key");
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-keyout",
    privateKeyPath,
    "-out",
    certificatePath,
    "-subj",
    "/CN=remote.opensteer.test",
    "-addext",
    "subjectAltName=DNS:remote.opensteer.test",
  ],
  { stdio: "ignore" },
);

// ---- Synthetic Opensteer ----

const hostKey = generateKeyPairSync("ed25519");
const impostorKey = generateKeyPairSync("ed25519");
const officeKey = generateKeyPairSync("ed25519");
const remoteHost = "remote.opensteer.test";
const routeGeneration = 7;
const deploymentName = "Home";
const spki = (key) => key.publicKey.export({ format: "der", type: "spki" }).toString("base64url");
const signed = (bytes, key = hostKey) => sign(null, bytes, key.privateKey).toString("base64url");

const host = {
  // impostor: another identity; squatter: replays this Deployment's public
  // discovery document but cannot sign; other: a different, honest Deployment.
  wire: 4,
  // When set, every hello is refused as unsupported with this supported version.
  refuseVersion: null,
  pairAttempts: [],
  loopbackMode: "down", // "down" | "impostor" | "squatter" | "other" | "up"
  remoteDown: false,
  // One-shot modes reset to "valid" after answering one challenge.
  proofMode: "valid", // "valid" | "wrong-generation" | "pre-proof-unauthorized" | "route-changed-unsigned" | "route-changed-forged" | "route-changed-signed"
  validCodes: new Set(),
  pairChallenges: [],
  pairRequests: [],
  sources: new Map(),
  frames: [],
  clients: new Map(),
  disconnected: [],
};
let loopbackOrigin;
let remoteOrigin;

function discoveryDocument(key = hostKey) {
  return {
    canonicalOrigin: loopbackOrigin,
    deploymentId:
      key === officeKey
        ? "dep_33333333-3333-4333-8333-333333333333"
        : "dep_11111111-1111-4111-8111-111111111111",
    hostInstanceId:
      key === officeKey
        ? "hst_44444444-4444-4444-8444-444444444444"
        : "hst_22222222-2222-4222-8222-222222222222",
    hostKey: { algorithm: "Ed25519" },
    deploymentShape: { kind: "personal" },
  };
}

function authority(key = hostKey) {
  const document = discoveryDocument(key);
  return {
    document,
    publicKey: { algorithm: "Ed25519", spki: spki(key) },
    signature: signed(hostDiscoverySigningBytes(document), key),
  };
}

function route() {
  const document = {
    authority: discoveryDocument(),
    documentVersion: 2,
    purpose: "opensteer-personal-access-route",
    route: { generation: routeGeneration, kind: "private", origin: remoteOrigin },
  };
  return {
    document,
    publicKey: { algorithm: "Ed25519", spki: spki(hostKey) },
    schemaVersion: 1,
    signature: signed(personalHostAccessRouteSigningBytes(document)),
  };
}

function invitation({
  order = "loopback-first",
  expiresInMs = 15 * 60_000,
  key = hostKey,
  name = deploymentName,
} = {}) {
  const code = `code-${randomBytes(24).toString("base64url")}`;
  host.validCodes.add(code);
  const loopback = { origin: loopbackOrigin, route: null };
  const remote = { origin: remoteOrigin, route: route() };
  const document = {
    version: 2,
    destinations:
      order === "loopback-only"
        ? [loopback]
        : order === "loopback-first"
          ? [loopback, remote]
          : [remote, loopback],
    deploymentName: name,
    code,
    expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    authority: authority(key),
  };
  return {
    code,
    text: encodeBrowserSourceInvitation({
      ...document,
      signature: signed(browserSourceInvitationSigningBytes(document), key),
    }),
  };
}

/** The key the Deployment answering on `origin` holds, and the one its discovery document shows. */
function keysAt(origin) {
  if (origin !== loopbackOrigin) return { discovery: hostKey, signing: hostKey };
  if (host.loopbackMode === "squatter") return { discovery: hostKey, signing: impostorKey };
  if (host.loopbackMode === "impostor") return { discovery: impostorKey, signing: impostorKey };
  if (host.loopbackMode === "other") return { discovery: officeKey, signing: officeKey };
  return { discovery: hostKey, signing: hostKey };
}

function readJson(request) {
  return new Promise((resolve) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => resolve(JSON.parse(body)));
  });
}

function hostRequest(origin, request, response) {
  if (origin === loopbackOrigin && host.loopbackMode === "down") {
    request.socket.destroy();
    return;
  }
  if (origin === remoteOrigin && host.remoteDown) {
    request.socket.destroy();
    return;
  }
  if (request.url === "/.well-known/opensteer" && request.method === "GET") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        kind: "personal",
        apiVersion: hostApiVersion,
        authority: authority(keysAt(origin).discovery),
        bootstrapMethods: ["pairing-code"],
        capabilities: [],
      }),
    );
    return;
  }
  if (request.url === "/internal/v1/browser-sources/pair/challenge" && request.method === "POST") {
    void readJson(request).then((payload) => {
      host.pairChallenges.push({ ...payload, dialed: origin, at: host.pairRequests.length });
      const signature = signed(
        browserSourcePairChallengeBytes({
          nonce: payload.nonce,
          origin: payload.origin,
          routeGeneration: payload.routeGeneration,
        }),
        keysAt(origin).signing,
      );
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ signature }));
    });
    return;
  }
  if (request.url === "/internal/v1/browser-sources/pair" && request.method === "POST") {
    void readJson(request).then((payload) => {
      host.pairAttempts.push(payload);
      const refuse = (reason) => {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "bad_request", reason, message: reason } }));
      };
      if (payload.version !== host.wire) return refuse("unsupported-version");
      host.pairRequests.push({ ...payload, dialed: origin });
      if (!host.validCodes.delete(payload.code)) return refuse("code");
      if (payload.origin !== origin) return refuse("origin");
      if (payload.routeGeneration !== (origin === remoteOrigin ? routeGeneration : null)) {
        return refuse("route");
      }
      if (payload.replaces) {
        const old = host.sources.get(payload.replaces.sourceId);
        if (!old || old.token !== payload.replaces.token) return refuse("replaces");
        old.revoked = true;
      }
      const sourceId = `bsr_${randomUUID()}`;
      const token = randomBytes(32).toString("base64url");
      host.sources.set(sourceId, {
        name: payload.name,
        origin,
        routeGeneration: payload.routeGeneration,
        token,
      });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ sourceId, token }));
    });
    return;
  }
  if (request.url === "/app") {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(
      `<!doctype html><title>Opensteer</title><button id="connect">Connect Chrome</button>`,
    );
    return;
  }
  response.writeHead(404).end();
}

function acceptSocket(origin, client) {
  const log = { origin, sourceId: null, messages: [] };
  host.frames.push(log);
  client.on("message", (raw) => {
    const message = JSON.parse(String(raw));
    if (host.wire === 4) BrowserSourceClientMessageV4Schema.parse(message);
    log.messages.push(message.type);
    if (message.type === "source.hello") {
      if (host.wire === 4) {
        assert.deepEqual(Object.keys(message).sort(), ["sourceId", "token", "type", "version"]);
      } else {
        assert.deepEqual(
          Object.keys(message)
            .filter(
              (key) =>
                key !== "extensionVersion" &&
                key !== "installType" &&
                key !== "canConnectAgain" &&
                key !== "canListSites",
            )
            .sort(),
          ["sourceId", "token", "type", "version"],
        );
        assert.equal(message.canConnectAgain, true);
        assert.equal(typeof message.extensionVersion, "string");
        assert.ok(message.extensionVersion.length > 0);
      }
      assert.equal(message.version, host.wire === 4 ? 4 : host.wire);
    }
    if (message.type === "source.challenge") {
      log.sourceId = message.sourceId;
      assert.equal(message.origin, origin);
      if (host.proofMode === "pre-proof-unauthorized") {
        host.proofMode = "valid";
        client.send(JSON.stringify({ type: "source.error", code: "source-unauthorized" }));
        return;
      }
      if (host.proofMode.startsWith("route-changed-")) {
        const mode = host.proofMode;
        host.proofMode = "valid";
        const bytes = browserSourceRouteChangedBytes({
          nonce: message.nonce,
          origin,
          routeGeneration: message.routeGeneration,
          sourceId: message.sourceId,
        });
        client.send(
          JSON.stringify({
            type: "source.error",
            code: "route-changed",
            ...(mode === "route-changed-unsigned"
              ? {}
              : {
                  signature: signed(bytes, mode === "route-changed-forged" ? impostorKey : hostKey),
                }),
          }),
        );
        return;
      }
      const generation =
        host.proofMode === "wrong-generation"
          ? routeGeneration + 1
          : origin === remoteOrigin
            ? routeGeneration
            : null;
      const signature = signed(
        browserSourceChallengeBytes({
          nonce: message.nonce,
          origin,
          routeGeneration: generation,
          sourceId: message.sourceId,
        }),
        keysAt(origin).signing,
      );
      client.send(
        JSON.stringify({
          type: "source.proof",
          nonce: message.nonce,
          signature,
          ...(host.wire === 4 ? {} : { wire: host.wire, future: true }),
        }),
      );
      return;
    }
    if (message.type === "source.check") {
      const source = host.sources.get(message.sourceId);
      assert.equal(source.token, message.token);
      client.send(
        JSON.stringify({
          type: "source.error",
          code: "source-unauthorized",
          ...(source.retiredByUpgrade ? { connectAgain: true } : {}),
        }),
      );
      client.close(1008, "Connection ended");
      return;
    }
    if (message.type === "source.hello" && host.refuseVersion !== null) {
      client.send(
        JSON.stringify({
          type: "source.error",
          code: "unsupported-version",
          supportedVersion: host.refuseVersion,
        }),
      );
      client.close(1008, "Browser extension update required");
      return;
    }
    if (message.type === "source.hello") {
      const source = host.sources.get(message.sourceId);
      if (!source || source.revoked || source.token !== message.token) {
        client.send(JSON.stringify({ type: "source.error", code: "source-unauthorized" }));
        return;
      }
      host.clients.set(message.sourceId, client);
      client.send(
        JSON.stringify({
          type: "source.ready",
          sourceId: message.sourceId,
          ...(host.wire === 4 ? {} : { future: true }),
        }),
      );
      return;
    }
    if (message.type === "source.disconnect") {
      const source = host.sources.get(log.sourceId);
      if (source) source.revoked = true;
      host.disconnected.push(log.sourceId);
      client.close(1000, "Disconnected");
      return;
    }
    const resolve = host.pending.get(message.operationId);
    if (resolve) {
      host.pending.delete(message.operationId);
      resolve(message);
    }
  });
}
host.pending = new Map();

const loopbackServer = createHttpServer((request, response) =>
  hostRequest(loopbackOrigin, request, response),
);
const remoteServer = createHttpsServer(
  { cert: await readFile(certificatePath), key: await readFile(privateKeyPath) },
  (request, response) => hostRequest(remoteOrigin, request, response),
);
const sockets = new WebSocketServer({ noServer: true });
for (const [server, origin] of [
  [loopbackServer, () => loopbackOrigin],
  [remoteServer, () => remoteOrigin],
]) {
  server.on("upgrade", (request, socket, head) => {
    const down =
      (origin() === loopbackOrigin && !["up", "other"].includes(host.loopbackMode)) ||
      (origin() === remoteOrigin && host.remoteDown);
    if (
      new URL(request.url, origin()).pathname !== "/internal/v1/browser-sources/connect" ||
      down
    ) {
      socket.destroy();
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => acceptSocket(origin(), client));
  });
}
await new Promise((resolve) => loopbackServer.listen(0, "127.0.0.1", resolve));
await new Promise((resolve) => remoteServer.listen(0, "127.0.0.1", resolve));
loopbackOrigin = `http://127.0.0.1:${loopbackServer.address().port}`;
remoteOrigin = `https://${remoteHost}:${remoteServer.address().port}`;

// ---- Helpers ----

async function waitUntil(predicate, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${label}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function operation(sourceId, type, site) {
  const client = host.clients.get(sourceId);
  assert.ok(client, `no live connection for ${sourceId}`);
  const operationId = randomUUID();
  const reply = new Promise((resolve) => host.pending.set(operationId, resolve));
  client.send(JSON.stringify({ type, operationId, site }));
  let timer;
  return await Promise.race([
    reply,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Timed out: ${type} ${site}`)), 15_000);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function exported(sourceId, site) {
  const reply = await operation(sourceId, "source.export", site);
  return reply.result.status === "exported"
    ? reply.result.snapshot.cookies.map((cookie) => cookie.name).sort()
    : reply.result.status;
}

const checks = [];
function passed(check) {
  checks.push(check);
  console.log(`  ok  ${check}`);
}

let context;
const shots = [];
async function shoot(page, name, selector = null) {
  if (!screenshotDirectory) return;
  const file = path.join(screenshotDirectory, `${name}.png`);
  if (selector) await page.locator(selector).screenshot({ path: file, animations: "disabled" });
  else await page.screenshot({ path: file, animations: "disabled" });
  shots.push(file);
}

/** Where a failure is shown in CI, with the command that reruns it. */
async function summarize(reason) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  await appendFile(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "### Failed browser extension journey",
      "",
      `${reason} (after ${checks.length} passed checks, the last: ${checks.at(-1) ?? "none"})`,
      "",
      "Reproduce locally:",
      "```sh",
      "pnpm --filter @opensteer/browser-extension build && pnpm --filter @opensteer/browser-extension test:integration",
      "```",
      "",
    ].join("\n"),
  );
}

// The journey takes one to two minutes; a hung browser fails it at five, not at the job's limit.
// Exiting closes Playwright's pipe, which ends the browser.
const bound = setTimeout(() => {
  const reason = `The journey passed its 5-minute bound`;
  console.error(`${reason} after ${checks.length} checks (last: ${checks.at(-1) ?? "none"}).`);
  void summarize(reason)
    .then(() => rm(profile, { recursive: true, force: true }))
    .finally(() => process.exit(1));
}, 300_000);
bound.unref();

try {
  context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    deviceScaleFactor: 2,
    env: { ...process.env, OPENSTEER_CHROME_NATIVE_SOCKET: nativeSocketPath },
    ignoreDefaultArgs: ["--disable-background-networking"],
    ignoreHTTPSErrors: true,
    viewport: { width: 760, height: 720 },
    args: [
      "--ignore-certificate-errors",
      ...(process.platform === "darwin"
        ? ["--enable-features=CDPScreenshotNewSurface,ExtensionServiceWorkerVoter"]
        : []),
      `--host-resolver-rules=MAP ${remoteHost} 127.0.0.1`,
      `--disable-extensions-except=${extensionDirectory}`,
      `--load-extension=${extensionDirectory}`,
    ],
  });
  const developerSettings = await context.newPage();
  await developerSettings.goto("chrome://extensions");
  await developerSettings.evaluate(() =>
    chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }),
  );
  await developerSettings.close();
  let worker =
    context.serviceWorkers()[0] ??
    (await context.waitForEvent("serviceworker", { timeout: 15_000 }));
  worker.on("console", (message) => console.error("worker:", message.text()));
  const extensionId = new URL(worker.url()).host;
  assert.equal(extensionId, opensteerChromeExtensionId);
  passed("manifest key loads as the ID Opensteer pages look for");
  const extensionUrl = (file) => `chrome-extension://${extensionId}/${file}`;
  const storage = () => worker.evaluate(() => chrome.storage.local.get(null));
  const connections = async () => (await storage()).connections ?? [];

  let popup = await context.newPage();
  await popup.setViewportSize({ width: 340, height: 600 });
  const openPopup = async () => {
    await popup.goto(
      extensionUrl(
        JSON.parse(await readFile(path.join(extensionDirectory, "manifest.json"), "utf8")).action
          .default_popup,
      ),
    );
    await popup.locator("#popup[aria-busy='false']").waitFor();
  };
  await openPopup();
  await waitUntil(() => nativeHost.calls >= 1, "startup native messaging attempt");
  await waitUntil(
    async () =>
      (await popup.evaluate(() => chrome.runtime.sendMessage({ type: "ui.status" }))).value
        .nativeState === "needs-desktop",
    "startup native connect settled as needs-desktop",
  );
  await popup.getByText(/Open Opensteer on this (Mac|computer) and sign in\./).waitFor();
  await popup.getByRole("button", { name: "Try again" }).waitFor();
  await shoot(popup, "popup-not-connected", "body");
  passed("popup asks to open Opensteer and sign in when the native host refuses");

  // 1-4: detection, framing, handoff.
  const app = await context.newPage();
  await app.goto(`${remoteOrigin}/app`);
  const probe = (file) =>
    app.evaluate(
      (url) =>
        new Promise((resolve) => {
          const image = new Image();
          image.onload = () => resolve(true);
          image.onerror = () => resolve(false);
          image.src = url;
        }),
      extensionUrl(file),
    );
  assert.equal(await probe("icons/probe.png"), true);
  assert.equal(await probe("icons/icon-16.png"), false);
  passed("web page detects the extension through probe.png and nothing else");

  const connectViaNative = async (reply) => {
    nativeHost.next = reply;
    return await popup.evaluate(() => chrome.runtime.sendMessage({ type: "ui.connect.local" }));
  };
  const challengedBeforePairing = (request) =>
    host.pairChallenges.some(
      (challenge) =>
        challenge.dialed === request.dialed &&
        challenge.at === host.pairRequests.indexOf(request) &&
        challenge.origin === request.origin,
    );

  // 4: a squatter on loopback replays the public discovery document but cannot
  // sign a fresh challenge, so the signed remote route is chosen.
  host.loopbackMode = "squatter";
  const first = invitation();
  nativeHost.next = {
    defaultName: "Chrome on Test Mac",
    invitation: first.text,
    ok: true,
  };
  await popup.bringToFront();
  await popup.getByRole("button", { name: "Try again" }).click();
  await popup.getByText("Connected", { exact: true }).waitFor({ timeout: 15_000 });
  passed("Try again connects over the real native messaging host without opening a page");
  assert.equal(host.pairRequests.length, 1);
  assert.equal(host.pairRequests[0].dialed, remoteOrigin);
  assert.equal(host.pairRequests[0].routeGeneration, routeGeneration);
  assert.equal(host.pairRequests[0].replaces, null);
  assert.equal(host.pairRequests[0].name, "Chrome on Test Mac");
  assert.ok(host.pairChallenges.some((challenge) => challenge.dialed === loopbackOrigin));
  assert.ok(challengedBeforePairing(host.pairRequests[0]));
  passed(
    "pairing challenges each address, skips a loopback squatter that cannot sign, and pairs over the signed remote route",
  );
  let [connection] = await connections();
  let sourceId = connection.sourceId;
  const firstFrames = host.frames.filter((log) => log.sourceId === sourceId);
  assert.deepEqual(firstFrames.at(-1).messages.slice(0, 2), ["source.challenge", "source.hello"]);
  passed("the token is sent only after the signed challenge is answered");
  assert.deepEqual(
    host.pairAttempts.slice(0, 2).map((item) => item.version),
    [5, 4],
  );
  assert.deepEqual({ ...host.pairAttempts[0], version: 4 }, host.pairAttempts[1]);
  passed("wire-4 Host pairs via one identical-body fallback and connects without proof.wire");
  host.wire = 5;
  host.clients.get(sourceId).terminate();
  await waitUntil(
    () =>
      host.frames.at(-1).messages.includes("source.hello") &&
      host.clients.get(sourceId)?.readyState === 1,
    "wire-5 reconnect",
  );
  const exportRepliesBeforeUnknown = host.frames
    .at(-1)
    .messages.filter((type) => type === "source.export.result").length;
  const unknownId = randomUUID();
  host.clients.get(sourceId).send(
    JSON.stringify({
      type: "future.operation",
      site: "https://example.com",
      operationId: unknownId,
    }),
  );
  assert.equal(
    (await operation(sourceId, "source.inspect", "https://example.com")).status,
    "no-state",
  );
  assert.equal(
    host.frames.at(-1).messages.filter((type) => type === "source.export.result").length,
    exportRepliesBeforeUnknown,
  );
  assert.deepEqual((await connections())[0].sharedSites, {});
  passed("wire-5 proof and ready tolerate unknown fields; unknown operation never exports");

  // 3: expired and tampered invitations from the native host never spend a code.
  const expired = invitation({ expiresInMs: -1_000 });
  const expiredStatus = await connectViaNative({ invitation: expired.text, ok: true });
  assert.equal(expiredStatus.value.nativeState, "needs-desktop");
  const tamperedSource = invitation();
  const tampered = JSON.parse(
    Buffer.from(tamperedSource.text.split(":")[1], "base64url").toString("utf8"),
  );
  tampered.deploymentName = "Not Home";
  const tamperedStatus = await connectViaNative({
    invitation: `opensteer-browser-source:${Buffer.from(JSON.stringify(tampered)).toString("base64url")}`,
    ok: true,
  });
  assert.equal(tamperedStatus.value.nativeState, "needs-desktop");
  assert.equal(host.pairRequests.length, 1);
  passed("expired and tampered invitations fail safely and never spend a code");

  // 14: a second native connect while healthy pairs again, replacing the live connection.
  const again = invitation();
  const healthyToken = (await connections())[0].token;
  await connectViaNative({ invitation: again.text, ok: true });
  assert.equal(host.pairRequests.length, 2);
  assert.deepEqual(host.pairRequests[1].replaces, { sourceId, token: healthyToken });
  assert.ok(challengedBeforePairing(host.pairRequests[1]));
  assert.equal(host.sources.get(sourceId).revoked, true);
  [connection] = await connections();
  assert.equal((await connections()).length, 1);
  assert.notEqual(connection.sourceId, sourceId);
  sourceId = connection.sourceId;
  await waitUntil(() => host.clients.get(sourceId)?.readyState === 1, "replacement connected");
  passed("connecting while healthy pairs again with replaces");

  // An honest Opensteer that is not the one this invitation names.
  host.remoteDown = true;
  host.loopbackMode = "impostor";
  const mismatchStatus = await connectViaNative({ invitation: invitation().text, ok: true });
  assert.equal(mismatchStatus.value.nativeState, "needs-desktop");
  assert.equal(host.pairRequests.length, 2);
  passed("an address answering with another identity is refused without pairing");

  host.loopbackMode = "down";
  const unreachable = invitation();
  host.clients.get(sourceId)?.terminate();
  await waitUntil(
    async () =>
      (await popup.evaluate(() => chrome.runtime.sendMessage({ type: "ui.status" }))).value
        .connections[0].state === "offline",
    "offline after the remote route drops",
  );
  await openPopup();
  await popup.getByText("Offline — Chrome keeps trying").waitFor();
  await shoot(popup, "popup-offline", "body");
  passed("popup shows Offline with the fix while Opensteer is unreachable");
  const unreachableStatus = await connectViaNative({ invitation: unreachable.text, ok: true });
  assert.equal(unreachableStatus.value.nativeState, "needs-desktop");
  assert.equal(host.pairRequests.length, 2);
  passed("unreachable Opensteer leaves pairing unspent");
  await popup.bringToFront();
  const tryNow = popup.getByRole("button", { name: "Try now" });
  await tryNow.waitFor();
  host.remoteDown = false;
  await tryNow.click();
  await popup.getByText("Connected", { exact: true }).waitFor();
  passed("Try now reconnects from the popup");

  // 8-9, 13-14: export scope, inspect and the first-share notification.
  // A value no stored token or id can contain by chance: storage and inspect
  // results are searched for it, and random base64url sometimes spells "v1".
  const rootHostValue = "root-host-cookie-value-never-stored";
  await context.addCookies([
    { name: "root-host", value: rootHostValue, url: "https://example.com/", secure: true },
    { name: "parent", value: "v2", domain: ".example.com", path: "/account", secure: true },
    { name: "sub-host", value: "v3", url: "https://app.example.com/" },
    {
      name: "part-in",
      value: "v4",
      domain: "app.example.com",
      path: "/",
      secure: true,
      sameSite: "None",
      partitionKey: "https://example.com",
    },
    {
      name: "part-out",
      value: "v5",
      domain: "app.example.com",
      path: "/",
      secure: true,
      sameSite: "None",
      partitionKey: "https://other.test",
    },
    { name: "lookalike", value: "v6", url: "https://notexample.com/" },
    { name: "alice", value: "v7", url: "https://alice.github.io/" },
    { name: "bob", value: "v8", url: "https://bob.github.io/" },
    { name: "plain-net", value: "v9", url: "http://example.net/" },
    { name: "secure-net", value: "v10", domain: "example.net", path: "/", secure: true },
    { name: "loopback-ip", value: "v11", url: "http://127.0.0.1/" },
    { name: "loopback-name", value: "v12", url: "http://localhost/" },
    { name: "opensteer-own", value: "v13", url: `https://${remoteHost}/` },
    { name: "suffix", value: "v14", domain: "github.io", path: "/" },
  ]);
  await worker.evaluate(async () => {
    for (const id of Object.keys(await chrome.notifications.getAll())) {
      await chrome.notifications.clear(id);
    }
  });
  const inspect = await operation(sourceId, "source.inspect", "https://example.com");
  assert.equal(inspect.status, "available");
  assert.equal(JSON.stringify(inspect).includes(rootHostValue), false);
  assert.deepEqual(Object.keys(await worker.evaluate(() => chrome.notifications.getAll())), []);
  assert.deepEqual((await connections())[0].sharedSites, {});
  passed("inspect reports available without values, sharing, or notifying");

  await worker.evaluate(() => {
    const set = chrome.storage.local.set.bind(chrome.storage.local);
    globalThis.__reservationWaiting = false;
    chrome.storage.local.set = async (items) => {
      if (items.connections?.some((item) => item.sharedSites["https://example.com"])) {
        globalThis.__reservationWaiting = true;
        await new Promise((resolve) => {
          globalThis.__releaseReservation = resolve;
        });
        chrome.storage.local.set = set;
      }
      return await set(items);
    };
  });
  let exportedBeforeReservation = false;
  const examplePromise = operation(sourceId, "source.export", "https://example.com").then(
    (result) => {
      exportedBeforeReservation = true;
      return result;
    },
  );
  await waitUntil(
    () => worker.evaluate(() => globalThis.__reservationWaiting),
    "reservation write reached",
  );
  assert.equal(exportedBeforeReservation, false);
  await worker.evaluate(() => globalThis.__releaseReservation());
  const example = await examplePromise;
  passed("cookies cannot leave until the share record storage write completes");
  assert.equal(example.result.status, "exported");
  assert.deepEqual(example.result.snapshot.cookies.map((cookie) => cookie.name).sort(), [
    "parent",
    "part-in",
    "root-host",
    "sub-host",
  ]);
  const partIn = example.result.snapshot.cookies.find((cookie) => cookie.name === "part-in");
  assert.equal(partIn.partitionKey, "https://example.com");
  assert.equal(typeof partIn.partitionKeyHasCrossSiteAncestor, "boolean");
  passed("export keeps host-only subdomain, parent and same-site partitioned cookies only");
  assert.deepEqual(await exported(sourceId, "https://alice.github.io"), ["alice"]);
  passed("a private-suffix site never exports its sibling's cookies");
  assert.deepEqual(await exported(sourceId, "http://example.net"), ["plain-net"]);
  passed("an http site never receives secure cookies");
  for (const site of [
    "http://127.0.0.1",
    "http://localhost",
    "http://app.localhost",
    "https://opensteer.test",
    "http://opensteer.test",
    "https://github.io",
  ]) {
    assert.equal(await exported(sourceId, site), "unsupported", site);
    assert.equal((await operation(sourceId, "source.inspect", site)).status, "unsupported", site);
  }
  passed(
    "loopback, a public suffix and the connected Opensteer's own site are never inspected or shared",
  );
  assert.equal(await exported(sourceId, "https://example.org"), "no-state");
  assert.equal(
    (await operation(sourceId, "source.inspect", "https://example.org")).status,
    "no-state",
  );
  passed("a site without cookies is no-state and is not recorded as shared");
  assert.equal(await exported(sourceId, "https://www.example.org"), "unsupported");
  passed("a scope that is not a registrable site is refused");

  const notificationIds = Object.keys(await worker.evaluate(() => chrome.notifications.getAll()));
  assert.deepEqual(notificationIds.sort(), [
    `share\n${sourceId}\nhttp://example.net`,
    `share\n${sourceId}\nhttps://alice.github.io`,
    `share\n${sourceId}\nhttps://example.com`,
  ]);
  await worker.evaluate(async () => {
    for (const id of Object.keys(await chrome.notifications.getAll())) {
      await chrome.notifications.clear(id);
    }
  });
  assert.equal(
    (await operation(sourceId, "source.export", "https://example.com")).result.status,
    "exported",
  );
  assert.deepEqual(Object.keys(await worker.evaluate(() => chrome.notifications.getAll())), []);
  passed("each first share notifies once; sharing again stays quiet");
  assert.equal(JSON.stringify(await storage()).includes(rootHostValue), false);
  passed("storage keeps sites and times, never cookie values");

  // L5: the socket is replaced while cookies are read; nothing may be recorded.
  await context.addCookies([{ name: "late", value: "x", url: "https://late.test/" }]);
  const hookRead = () =>
    worker.evaluate(() => {
      const original = chrome.cookies.getAll;
      globalThis.__readStarted = false;
      const gate = new Promise((resolve) => {
        globalThis.__releaseRead = () => {
          chrome.cookies.getAll = original;
          resolve();
        };
      });
      chrome.cookies.getAll = async function (details) {
        globalThis.__readStarted = true;
        await gate;
        return original.call(chrome.cookies, details);
      };
    });
  await hookRead();
  const dropped = host.clients.get(sourceId);
  dropped.send(
    JSON.stringify({ type: "source.export", operationId: randomUUID(), site: "https://late.test" }),
  );
  await waitUntil(
    () => worker.evaluate(() => globalThis.__readStarted),
    "late cookie read started",
  );
  dropped.terminate();
  await waitUntil(
    () => host.clients.get(sourceId) !== dropped && host.clients.get(sourceId)?.readyState === 1,
    "reconnect after the socket dropped mid-read",
  );
  await worker.evaluate(() => globalThis.__releaseRead());
  await sleep(500);
  const afterDrop = (await connections())[0];
  assert.equal(afterDrop.sharedSites["https://late.test"], undefined);
  assert.deepEqual(Object.keys(await worker.evaluate(() => chrome.notifications.getAll())), []);
  passed("a share whose socket was replaced during the read is not recorded or notified");

  await openPopup();
  await popup.getByText("example.com", { exact: true }).waitFor();
  await shoot(popup, "popup-connected-sites", "body");

  // 10: stop sharing, including during an in-flight read.
  await popup.getByRole("button", { name: "Stop sharing example.com" }).click();
  await popup.getByRole("button", { name: "Share example.com again" }).waitFor();
  assert.equal(await exported(sourceId, "https://example.com"), "stopped");
  assert.equal(
    (await operation(sourceId, "source.inspect", "https://example.com")).status,
    "stopped",
  );
  await popup.getByRole("button", { name: "Share example.com again" }).click();
  await popup.getByRole("button", { name: "Stop sharing example.com" }).waitFor();
  assert.equal(
    (await operation(sourceId, "source.export", "https://example.com")).result.status,
    "exported",
  );
  passed("Stop sharing blocks export and inspect; Share again restores it");
  await hookRead();
  const inFlight = operation(sourceId, "source.export", "https://example.com");
  await waitUntil(() => worker.evaluate(() => globalThis.__readStarted), "cookie read started");
  await popup.getByRole("button", { name: "Stop sharing example.com" }).click();
  await popup.getByRole("button", { name: "Share example.com again" }).waitFor();
  await worker.evaluate(() => globalThis.__releaseRead());
  assert.equal((await inFlight).result.status, "stopped");
  passed("stopping during a cookie read still refuses that export");
  await popup.getByRole("button", { name: "Share example.com again" }).click();
  await popup.getByRole("button", { name: "Stop sharing example.com" }).waitFor();

  // 11: bulk copy of >20 new sites works without an artificial daily budget cap,
  // notifies once with a concise title, and the popup stays free of horizontal overflow.
  const bulkSites = Array.from({ length: 22 }, (_, index) => `https://bulk${index + 1}.com`);
  await context.addCookies(
    bulkSites.map((site, index) => ({ name: `b${index}`, value: "x", url: `${site}/` })),
  );
  for (const site of bulkSites) {
    assert.equal((await operation(sourceId, "source.export", site)).result.status, "exported");
  }
  const bulkNotifications = Object.keys(await worker.evaluate(() => chrome.notifications.getAll()));
  assert.ok(
    bulkNotifications.includes(`copy\n${sourceId}`),
    `expected copy notification, got ${bulkNotifications.join(", ")}`,
  );
  await openPopup();
  await popup.getByText("bulk22.com", { exact: true }).waitFor();
  const listMetrics = await popup.evaluate(() => {
    const list = document.querySelector(".sites__list");
    const firstAction = list?.querySelector(".site__action");
    if (!list || !firstAction) return null;
    const listRect = list.getBoundingClientRect();
    const actionRect = firstAction.getBoundingClientRect();
    return {
      clientWidth: list.clientWidth,
      scrollWidth: list.scrollWidth,
      actionRight: actionRect.right,
      listRight: listRect.right,
    };
  });
  assert.ok(listMetrics, "expected rendered shared-sites list");
  assert.ok(
    listMetrics.scrollWidth <= listMetrics.clientWidth,
    `expected no horizontal scrollbar in popup sites list (${listMetrics.scrollWidth} > ${listMetrics.clientWidth})`,
  );
  assert.ok(
    listMetrics.actionRight <= listMetrics.listRight + 0.5,
    `expected Stop sharing to stay inside the list (${listMetrics.actionRight} > ${listMetrics.listRight})`,
  );
  await shoot(popup, "popup-connected-bulk-sites", "body");
  passed("more than 20 new sites can be shared in one transfer without a daily limit");

  // 12: Chrome's own site access withheld for a site, and partialPermissions flagged under On specific sites.
  const settings = await context.newPage();
  await settings.goto("chrome://extensions");
  const setAccess = (hostAccess, hosts = []) =>
    settings.evaluate(
      async ({ id, hostAccess, hosts }) => {
        await chrome.developerPrivate.updateExtensionConfiguration({ extensionId: id, hostAccess });
        for (const pattern of hosts) await chrome.developerPrivate.addHostPermission(id, pattern);
      },
      { id: extensionId, hostAccess, hosts },
    );
  await setAccess("ON_SPECIFIC_SITES", ["https://example.com/*", `https://${remoteHost}/*`]);
  assert.equal(
    (await operation(sourceId, "source.inspect", "https://alice.github.io")).status,
    "chrome-blocked",
  );
  assert.equal(await exported(sourceId, "https://alice.github.io"), "chrome-blocked");
  const limitedExport = await operation(sourceId, "source.export", "https://example.com");
  assert.equal(limitedExport.result.status, "exported");
  assert.equal(limitedExport.result.partialPermissions, true);
  await setAccess("ON_ALL_SITES");
  assert.equal(
    (await operation(sourceId, "source.inspect", "https://alice.github.io")).status,
    "available",
  );
  const fullExport = await operation(sourceId, "source.export", "https://example.com");
  assert.equal(fullExport.result.status, "exported");
  assert.equal(fullExport.result.partialPermissions, undefined);
  await settings.close();
  passed("Chrome's Site access setting is honoured as chrome-blocked and flags partialPermissions");

  // 7, 17: wrong proof, pre-proof refusal, then the proven refusals.
  host.proofMode = "wrong-generation";
  const framesBefore = host.frames.length;
  host.clients.get(sourceId).terminate();
  await waitUntil(() => host.frames.length > framesBefore, "reconnect attempt");
  await waitUntil(
    () => host.frames.at(-1).messages.includes("source.challenge"),
    "challenge after reconnect",
  );
  await sleep(300);
  assert.deepEqual(host.frames.at(-1).messages, ["source.challenge"]);
  passed("a proof signed for another route generation is refused before the token is sent");
  await waitUntil(
    async () =>
      (await popup.evaluate(() => chrome.runtime.sendMessage({ type: "ui.status" }))).value
        .connections[0].state === "different-opensteer",
    "failed pinned proof held",
  );
  await openPopup();
  await popup
    .getByText("A different Opensteer answered at this address.", { exact: false })
    .waitFor();
  assert.equal((await connections())[0].held, undefined);
  const retriesBefore = host.frames.length;
  await waitUntil(
    () => host.frames.length > retriesBefore,
    "retry after a wrong-key proof",
    30_000,
  );
  assert.ok(
    host.frames.slice(framesBefore).every((frame) => !frame.messages.includes("source.hello")),
  );
  passed("a wrong-key proof shows different-opensteer and keeps retrying, never sending the token");
  host.proofMode = "pre-proof-unauthorized";
  await popup.evaluate(
    (sourceId) => chrome.runtime.sendMessage({ type: "ui.retry", sourceId }),
    sourceId,
  );
  await waitUntil(() => host.proofMode === "valid", "pre-proof refusal sent", 30_000);
  await waitUntil(
    async () => {
      const [item] = await connections();
      return (
        item.held?.state !== "ended" &&
        host.clients.get(sourceId)?.readyState === 1 &&
        host.frames.at(-1).messages.includes("source.hello")
      );
    },
    "reconnect after a pre-proof refusal",
    30_000,
  );
  passed("an unproven source-unauthorized does not end the connection");

  const status = () => popup.evaluate(() => chrome.runtime.sendMessage({ type: "ui.status" }));
  host.clients
    .get(sourceId)
    .send(
      JSON.stringify({ type: "source.error", code: "unsupported-version", supportedVersion: 99 }),
    );
  await waitUntil(
    async () => (await status()).value.connections[0].state === "update-required",
    "update needed",
  );
  assert.equal((await connections())[0].held.version, 5);
  let framesNow = host.frames.length;
  await sleep(2_500);
  assert.equal(host.frames.length, framesNow);
  await openPopup();
  await popup.getByText("Extension update needed").waitFor();
  await popup
    .getByText("Extensions loaded from Opensteer’s folder update automatically.")
    .waitFor();
  const download = popup.getByRole("link", { name: "Download update" });
  assert.equal(await download.isVisible(), false);
  await shoot(popup, "popup-extension-outdated", "body");
  await popup.getByText("Installed from a ZIP?").click();
  await download.waitFor();
  assert.equal(
    await download.getAttribute("href"),
    new URL("/browser-extension.zip", (await connections())[0].origin).href,
  );
  await shoot(popup, "popup-zip-update", "body");
  passed("managed updates need no download and a ZIP install still has a manual update");
  await popup.getByRole("button", { name: "Try again" }).click();
  await popup.getByText("Connected", { exact: true }).waitFor();
  passed("a newer Opensteer asks to update the extension from it, until Try again");

  host.refuseVersion = browserSourceProtocolVersion - 1;
  host.clients.get(sourceId).terminate();
  await waitUntil(
    async () => (await status()).value.connections[0].state === "host-outdated",
    "Opensteer update needed",
  );
  assert.equal((await connections())[0].held, undefined);
  await openPopup();
  await popup.getByText("Opensteer update needed").waitFor();
  await popup.getByText("This Opensteer needs an update").waitFor();
  assert.equal(await popup.getByRole("link", { name: "Download update" }).count(), 0);
  await shoot(popup, "popup-opensteer-outdated", "body");
  // Opensteer updates itself; the extension reconnects without anyone choosing Try again.
  host.refuseVersion = null;
  await popup.getByText("Connected", { exact: true }).waitFor({ timeout: 90_000 });
  passed(
    "an older Opensteer asks for an Opensteer update, never offers its extension, and reconnects once updated",
  );

  // A Host that moved says so before its proof; only its signature makes that count.
  const refuseBeforeProof = async (mode) => {
    host.proofMode = mode;
    const live = host.clients.get(sourceId);
    live.terminate();
    await waitUntil(() => host.proofMode === "valid", `${mode} sent`, 30_000);
  };
  for (const mode of ["route-changed-unsigned", "route-changed-forged"]) {
    await refuseBeforeProof(mode);
    await waitUntil(
      async () =>
        (await connections())[0].held?.state !== "route-changed" &&
        host.clients.get(sourceId)?.readyState === 1 &&
        host.frames.at(-1).messages.includes("source.hello"),
      `reconnect after ${mode}`,
      30_000,
    );
  }
  passed("an unsigned or wrongly signed route change before the proof is ignored");
  await refuseBeforeProof("route-changed-signed");
  await waitUntil(
    async () => (await status()).value.connections[0].state === "route-changed",
    "route changed",
  );
  assert.equal((await connections())[0].held.state, "route-changed");
  assert.deepEqual(host.frames.at(-1).messages, ["source.challenge"]);
  await openPopup();
  await popup.getByText("Reconnect needed").waitFor();
  framesNow = host.frames.length;
  await sleep(2_500);
  assert.equal(host.frames.length, framesNow);
  passed("a signed route change before the proof stops retrying and asks to reconnect");

  // 13: reconnecting sends replaces and keeps the person's choices. Loopback is
  // up and listed second: it still wins.
  host.loopbackMode = "up";
  await popup.getByRole("button", { name: "Stop sharing alice.github.io" }).click();
  await popup.getByRole("button", { name: "Share alice.github.io again" }).waitFor();
  const oldToken = (await connections())[0].token;
  const reconnect = invitation({ order: "remote-first" });
  nativeHost.next = { invitation: reconnect.text, ok: true };
  await popup.getByRole("button", { name: "Try again" }).click();
  await popup.getByText("Connected", { exact: true }).waitFor({ timeout: 15_000 });
  const replacing = host.pairRequests.at(-1);
  assert.equal(replacing.dialed, loopbackOrigin);
  assert.equal(replacing.routeGeneration, null);
  assert.deepEqual(replacing.replaces, { sourceId, token: oldToken });
  assert.equal(replacing.name, "Chrome on Test Mac");
  assert.ok(challengedBeforePairing(replacing));
  const afterReplace = await connections();
  assert.equal(afterReplace.length, 1);
  assert.notEqual(afterReplace[0].sourceId, sourceId);
  assert.ok(afterReplace[0].sharedSites["https://example.com"]);
  assert.deepEqual(afterReplace[0].stoppedSites, ["https://alice.github.io"]);
  sourceId = afterReplace[0].sourceId;
  await waitUntil(() => host.clients.get(sourceId)?.readyState === 1, "replacement connected");
  assert.equal(await exported(sourceId, "https://alice.github.io"), "stopped");
  passed("reconnecting prefers loopback, sends replaces, and keeps shared and stopped sites");

  host.clients
    .get(sourceId)
    .send(JSON.stringify({ type: "source.error", code: "source-unauthorized" }));
  await waitUntil(async () => (await status()).value.connections[0].state === "ended", "ended");
  assert.equal((await connections())[0].held.state, "ended");
  framesNow = host.frames.length;
  await sleep(2_500);
  assert.equal(host.frames.length, framesNow);
  await openPopup();
  await popup.getByText("Disconnected by Opensteer").waitFor();
  await shoot(popup, "popup-ended", "body");
  passed("a proven source-unauthorized ends the connection and stops retrying");

  await popup.getByRole("button", { name: "Disconnect", exact: true }).click();
  await popup.getByText("Disconnect Chrome from Home?").waitFor();
  await popup
    .getByText("Opensteer will show this Chrome as offline until you remove it there")
    .waitFor();
  await shoot(popup, "popup-disconnect-confirm", "body");
  const framesBeforeOfflineDisconnect = host.frames.length;
  await popup.getByRole("group").getByRole("button", { name: "Disconnect" }).click();
  await popup.getByText(/Open Opensteer on this (Mac|computer) and sign in\./).waitFor();
  // An ended connection's card already shows that sentence, so it is on screen before the worker
  // has forgotten anything: wait for what is being checked.
  await waitUntil(async () => (await connections()).length === 0, "forgotten locally");
  assert.equal(host.frames.length, framesBeforeOfflineDisconnect);
  assert.deepEqual(host.disconnected, []);
  passed("Disconnect while not connected confirms inline and forgets locally");

  // Online Disconnect asks Opensteer to retire this Chrome before forgetting it.
  const fresh = invitation();
  nativeHost.next = { invitation: fresh.text, ok: true };
  await popup.getByRole("button", { name: "Try again" }).click();
  await popup.getByText("Connected", { exact: true }).waitFor({ timeout: 15_000 });
  assert.equal(host.pairRequests.at(-1).replaces, null);
  const [online] = await connections();
  await waitUntil(() => host.clients.get(online.sourceId)?.readyState === 1, "fresh connection");

  // The same Deployment ID with a new key needs confirmation, even on an explicit request.
  host.loopbackMode = "down";
  host.clients.get(online.sourceId).terminate();
  await waitUntil(
    async () => (await status()).value.connections[0].state === "offline",
    "Home moved",
  );
  host.loopbackMode = "impostor";
  nativeHost.legacy = true;
  const beforeChange = host.pairAttempts.length;
  const unconfirmed = await connectViaNative({
    invitation: invitation({ order: "loopback-only", key: impostorKey }).text,
    ok: true,
  });
  nativeHost.legacy = false;
  assert.equal(unconfirmed.value.nativeState, "needs-desktop");
  assert.equal(host.pairAttempts.length, beforeChange);
  assert.deepEqual(await connections(), [online]);
  await openPopup();
  await popup.getByText("Move not confirmed", { exact: true }).waitFor();
  await popup
    .getByText(/Update Opensteer on this (Mac|computer), sign in, then choose Try again/)
    .waitFor();
  passed(
    "an older desktop after a move prompts for an update without replacing or duplicating Home",
  );

  // Another Deployment on loopback: its pairing never carries Home's token.
  host.loopbackMode = "other";
  await connectViaNative({
    invitation: invitation({ order: "loopback-only", key: officeKey, name: "Office" }).text,
    ok: true,
  });
  assert.equal(host.pairRequests.at(-1).replaces, null);
  assert.equal(host.pairRequests.at(-1).dialed, loopbackOrigin);
  const office = (await connections()).find((item) => item.deploymentName === "Office");
  assert.ok(office);
  assert.notEqual(office.deploymentId, online.deploymentId);
  assert.equal((await connections()).length, 2);
  assert.equal(host.sources.get(online.sourceId).revoked, undefined);
  passed("connecting another Deployment never sends replaces for Home's connection");
  await popup.evaluate(
    (id) => chrome.runtime.sendMessage({ sourceId: id, type: "ui.disconnect" }),
    office.sourceId,
  );
  await waitUntil(async () => (await connections()).length === 1, "Office forgotten");
  host.loopbackMode = "up";
  await openPopup();
  await popup.getByText("Connected", { exact: true }).waitFor();
  for (const deploymentShape of [
    { kind: "personal" },
    { kind: "personal", defaultWorkspaceBacking: "local" },
    { kind: "personal", backing: "local" },
  ]) {
    const [flat] = await connections();
    const legacy = {
      authority: { ...authority(), document: { ...discoveryDocument(), deploymentShape } },
      route: null,
      connectedAt: flat.connectedAt,
      deploymentName: flat.deploymentName,
      name: flat.name,
      origin: flat.origin,
      sourceId: flat.sourceId,
      token: flat.token,
      sharedSites: { "https://saved.test": { firstSharedAt: 1, lastSharedAt: 2 } },
      stoppedSites: ["https://saved.test"],
      newShares: [Date.now()],
    };
    const unreadable = {
      authority: { document: { deploymentId: flat.deploymentId } },
      stoppedSites: ["https://never.test"],
      token: "synthetic-unreadable",
    };
    await worker.evaluate((items) => chrome.storage.local.set(items), {
      connections: [legacy, unreadable],
    });
    await popup.evaluate(() => chrome.runtime.sendMessage({ type: "ui.status" }));
    const [migrated] = await connections();
    assert.equal(migrated.schema, 2);
    assert.equal(migrated.token, flat.token);
    assert.deepEqual(migrated.stoppedSites, legacy.stoppedSites);
    assert.deepEqual((await storage()).quarantined.at(-1).raw, unreadable);
  }
  await openPopup();
  await popup.getByText("A saved connection couldn't be read. Connect again.").first().waitFor();
  assert.equal(await popup.getByRole("button", { name: "Forget", exact: true }).count(), 3);
  passed(
    "0.1.565 and both pre-542 authority shapes migrate with token and stops; unreadable raw records appear with Forget",
  );
  console.log("  checking on-disk worker replacement");
  const socketBeforeReload = host.clients.get(online.sourceId);
  const beforeReload = await connections();
  const manifestPath = path.join(extensionDirectory, "manifest.json");
  const oldManifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const oldPrefix = path.posix.dirname(oldManifest.background.service_worker);
  const newId = createHash("sha256")
    .update(await readFile(path.join(extensionDirectory, oldManifest.background.service_worker)))
    .update("reload-proof")
    .digest("hex")
    .slice(0, 20);
  const newPrefix = `b/${newId}`;
  await cp(path.join(extensionDirectory, oldPrefix), path.join(extensionDirectory, newPrefix), {
    recursive: true,
  });
  await writeFile(
    path.join(extensionDirectory, newPrefix, "worker.js"),
    `${await readFile(path.join(extensionDirectory, oldManifest.background.service_worker), "utf8")}\nglobalThis.__reloadProof = true;\n`,
  );
  const reloadedWorker = context.waitForEvent("serviceworker", { timeout: 75_000 });
  void reloadedWorker.catch(() => undefined);
  let closeTimer;
  const workerClosed = Promise.race([
    new Promise((resolve) => worker.once("close", resolve)),
    new Promise((_, reject) => {
      closeTimer = setTimeout(
        () => reject(new Error("old worker did not close on reload")),
        70_000,
      );
    }),
  ]).finally(() => clearTimeout(closeTimer));
  const reloadStarted = Date.now();
  await writeFile(manifestPath, JSON.stringify(oldManifest).replaceAll(oldPrefix, newPrefix));
  await worker.evaluate(() => chrome.alarms.create("reconnect", { periodInMinutes: 0.5 }));
  await workerClosed;
  worker = await reloadedWorker;
  assert.ok(worker.url().endsWith(`${newPrefix}/worker.js`));
  await waitUntil(
    () => worker.evaluate(() => globalThis.__reloadProof === true),
    "new worker bytes executed",
  );
  assert.deepEqual(await connections(), beforeReload);
  await waitUntil(
    () =>
      host.clients.get(online.sourceId) !== socketBeforeReload &&
      host.clients.get(online.sourceId)?.readyState === 1,
    "replacement worker reconnects without opening a page",
  );
  popup = await context.newPage();
  await popup.setViewportSize({ width: 340, height: 600 });
  await openPopup();
  await popup.getByText("Connected", { exact: true }).waitFor();
  passed(
    `disk replacement self-reloads in ${Date.now() - reloadStarted}ms, executes new bytes, preserves storage and reconnects`,
  );
  host.wire = 3;
  host.clients.get(online.sourceId).terminate();
  await waitUntil(
    async () =>
      (await popup.evaluate(() => chrome.runtime.sendMessage({ type: "ui.status" }))).value
        .connections[0].state === "host-outdated",
    "proof negotiates below supported floor",
  );
  assert.equal(host.frames.at(-1).messages.includes("source.hello"), false);
  host.wire = 5;
  await popup.evaluate(
    (sourceId) => chrome.runtime.sendMessage({ type: "ui.retry", sourceId }),
    online.sourceId,
  );
  await openPopup();
  await popup.getByText("Connected", { exact: true }).waitFor();
  passed("proof below the supported floor shows host-outdated before sending the token");

  await popup.getByRole("button", { name: "Disconnect", exact: true }).click();
  await popup.getByText("Home removes this Chrome too.").waitFor();
  await shoot(popup, "popup-disconnect-confirm-online", "body");
  await popup.getByRole("group").getByRole("button", { name: "Disconnect" }).click();
  await popup.getByText(/Open Opensteer on this (Mac|computer) and sign in\./).waitFor();
  assert.deepEqual(host.disconnected, [office.sourceId, online.sourceId]);
  assert.equal(host.sources.get(online.sourceId).revoked, true);
  assert.deepEqual(await connections(), []);
  const framesAfterOnlineDisconnect = host.frames.length;
  await sleep(2_500);
  assert.equal(host.frames.length, framesAfterOnlineDisconnect);
  passed("Disconnect while connected sends source.disconnect, then forgets without reconnecting");

  // Reproduce the pre-Devices worker's saved end in a separate synthetic profile. Even a
  // schema-2 worker could have lost the reason before it understood connectAgain.
  const previous = {
    ...beforeReload[0],
    sourceId: `bsr_${randomUUID()}`,
    held: { state: "ended" },
  };
  host.sources.set(previous.sourceId, {
    token: previous.token,
    revoked: true,
    retiredByUpgrade: true,
  });
  const pairsBeforeUpgrade = host.pairRequests.length;
  const framesBeforeUpgrade = host.frames.length;
  nativeHost.next = { ok: true, invitation: invitation().text };
  await worker.evaluate(async (profile) => {
    await chrome.storage.local.set({ connections: [profile], disconnected: [], quarantined: [] });
    await chrome.alarms.create("reconnect", { when: Date.now() + 100 });
  }, previous);
  await waitUntil(async () => {
    const [replacement] = await connections();
    return replacement && host.clients.get(replacement.sourceId)?.readyState === 1;
  }, "automatic recovery of a saved legacy end");
  const [recovered] = await connections();
  assert.deepEqual(host.frames[framesBeforeUpgrade].messages, ["source.challenge", "source.check"]);
  assert.equal(host.pairRequests.length, pairsBeforeUpgrade + 1);
  assert.equal(host.pairRequests.at(-1).replaces.sourceId, previous.sourceId);
  assert.deepEqual(recovered.stoppedSites, previous.stoppedSites);
  assert.deepEqual(recovered.sharedSites, previous.sharedSites);
  assert.equal(recovered.held, undefined);
  passed("an upgrade recovers a saved end automatically and keeps site choices");

  const archive = await readFile(
    fileURLToPath(new URL("../../web/public/browser-extension.zip", import.meta.url)),
  );
  await writeFile(
    reportPath,
    `${JSON.stringify(
      {
        result: "passed",
        extensionId,
        protocolVersion: browserSourceProtocolVersion,
        checks,
        screenshots: shots,
        archiveSha256: createHash("sha256").update(archive).digest("hex"),
      },
      null,
      2,
    )}\n`,
  );
  console.log(`Chrome extension journey passed (${checks.length} checks). Report: ${reportPath}`);
} catch (error) {
  await summarize(error instanceof Error ? error.message : String(error));
  throw error;
} finally {
  clearTimeout(bound);
  for (const client of sockets.clients) client.terminate();
  if (context) await context.close();
  for (const socket of nativeSockets) socket.destroy();
  nativeSockets.clear();
  await new Promise((resolve) => nativeServer.close(resolve));
  sockets.close();
  loopbackServer.closeAllConnections();
  remoteServer.closeAllConnections();
  await new Promise((resolve) => loopbackServer.close(resolve));
  await new Promise((resolve) => remoteServer.close(resolve));
  await rm(nativeSocketDirectory, { recursive: true, force: true });
  await rm(profile, { recursive: true, force: true });
}
