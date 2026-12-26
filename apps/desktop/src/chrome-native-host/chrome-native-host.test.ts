import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { arch, platform } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BrowserSourceIdSchema, DeploymentIdSchema } from "@opensteer/core";
import {
  ChromeNativeRequestSchema,
  opensteerChromeExtensionOrigin,
  opensteerChromeNativeHostName,
} from "@opensteer/protocol/browser-sources";
import { encodeLengthPrefixedJson } from "@opensteer/shared/lengthPrefixedJson";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopHostApiError } from "../connections/desktop-host-api.js";
import {
  bundledChromeNativeHostPath,
  chromeNativeHostManifestFilename,
  chromeNativeHostSocketPath,
  registerChromeNativeMessagingManifests,
  removeChromeNativeMessagingManifests,
} from "./manifest.js";
import { createChromeNativeConnectHandler } from "./pairing.js";
import { ChromeNativeHostServer } from "./server.js";

const desktopRoot = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const repoRoot = path.resolve(desktopRoot, "../..");
const cleanupDirs: string[] = [];

afterEach(async () => {
  await Promise.all(cleanupDirs.splice(0).map((dir) => rm(dir, { force: true, recursive: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join("/tmp", prefix));
  cleanupDirs.push(dir);
  return dir;
}

function encodeChromeNativeFrame(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.byteLength, 0);
  return Buffer.concat([header, body]);
}

describe("chrome native messaging manifests", () => {
  it("registers Chrome and present Chromium browsers idempotently with only Opensteer's extension origin", async () => {
    const home = await tempDir("os-nm-home-");
    const appRoot = await tempDir("os-nm-apps-");
    const helperDir = await tempDir("os-nm-bin-");
    const helperPath = path.join(helperDir, "opensteer-chrome-native-host");
    await writeFile(helperPath, "#!/bin/sh\n", { mode: 0o755 });

    // Create an Arc profile dir and a Brave.app to verify detection by both profile dir and app bundle.
    await mkdir(path.join(home, "Library", "Application Support", "Arc", "User Data"), {
      recursive: true,
    });
    await mkdir(path.join(appRoot, "Brave Browser.app"), { recursive: true });

    const first = await registerChromeNativeMessagingManifests({
      appRoots: [appRoot],
      helperPath,
      homeDirectory: home,
      platform: "darwin",
    });
    expect(first).toEqual([
      path.join(
        home,
        "Library",
        "Application Support",
        "Google",
        "Chrome",
        "NativeMessagingHosts",
        chromeNativeHostManifestFilename,
      ),
      path.join(
        home,
        "Library",
        "Application Support",
        "BraveSoftware",
        "Brave-Browser",
        "NativeMessagingHosts",
        chromeNativeHostManifestFilename,
      ),
      path.join(
        home,
        "Library",
        "Application Support",
        "Arc",
        "User Data",
        "NativeMessagingHosts",
        chromeNativeHostManifestFilename,
      ),
    ]);

    const parsed = JSON.parse(await readFile(first[0]!, "utf8")) as {
      allowed_origins: string[];
      name: string;
      path: string;
      type: string;
    };
    expect(parsed.name).toBe(opensteerChromeNativeHostName);
    expect(parsed.type).toBe("stdio");
    expect(parsed.allowed_origins).toEqual([opensteerChromeExtensionOrigin]);

    // Idempotent: mtime stays untouched when content is unchanged.
    const before = await stat(first[0]!);
    await registerChromeNativeMessagingManifests({
      appRoots: [appRoot],
      helperPath,
      homeDirectory: home,
      platform: "darwin",
    });
    const after = await stat(first[0]!);
    expect(after.mtimeMs).toBe(before.mtimeMs);

    const removed = await removeChromeNativeMessagingManifests({
      homeDirectory: home,
      platform: "darwin",
    });
    expect(removed).toEqual(first);
  });

  it("refuses a symlink manifest target", async () => {
    const home = await tempDir("os-nm-sym-");
    const helperDir = await tempDir("os-nm-sbin-");
    const helperPath = path.join(helperDir, "opensteer-chrome-native-host");
    await writeFile(helperPath, "#!/bin/sh\n", { mode: 0o755 });
    const dir = path.join(
      home,
      "Library",
      "Application Support",
      "Google",
      "Chrome",
      "NativeMessagingHosts",
    );
    await mkdir(dir, { recursive: true });
    await symlink("/tmp/elsewhere", path.join(dir, chromeNativeHostManifestFilename));

    await expect(
      registerChromeNativeMessagingManifests({
        appRoots: [],
        helperPath,
        homeDirectory: home,
        platform: "darwin",
      }),
    ).rejects.toThrow("non-regular");
  });
});

describe("createChromeNativeConnectHandler", () => {
  const deploymentId = DeploymentIdSchema.parse("dep_11111111-1111-4111-8111-111111111111");
  const bindDeviceSession = vi.fn(async () => {});

  it("refuses when signed out or not connected to Opensteer", async () => {
    const pair = vi.fn();
    const signedOut = createChromeNativeConnectHandler({
      sources: vi.fn(),
      bindDeviceSession,
      computerName: async () => "Test Mac",
      isSignedIn: async () => false,
      pair,
      resolveLocalTarget: async () => ({ deploymentId, place: "device" as const }),
    });
    expect(await signedOut()).toEqual({ ok: false, reason: "not-signed-in" });
    expect(pair).not.toHaveBeenCalled();

    const disconnected = createChromeNativeConnectHandler({
      sources: vi.fn(),
      bindDeviceSession,
      computerName: async () => "Test Mac",
      isSignedIn: async () => true,
      pair,
      resolveLocalTarget: async () => null,
    });
    expect(await disconnected()).toEqual({ ok: false, reason: "not-connected" });
    expect(pair).not.toHaveBeenCalled();
  });

  it("binds a device Mac's sign-in, then dispatches browser.source.pair naming no device", async () => {
    const pair = vi.fn(async () => ({ invitation: "opensteer-browser-source:signed-inv" }));
    const handler = createChromeNativeConnectHandler({
      sources: vi.fn(),
      bindDeviceSession,
      computerName: async () => "Tim's MacBook Pro",
      isSignedIn: async () => true,
      pair,
      resolveLocalTarget: async () => ({ deploymentId, place: "device" as const }),
    });
    expect(await handler()).toEqual({
      defaultName: "Chrome on Tim's MacBook Pro",
      invitation: "opensteer-browser-source:signed-inv",
      ok: true,
    });
    expect(pair).toHaveBeenCalledWith({
      deploymentId,
      idempotencyKey: expect.stringMatching(/^chrome-native:/u),
    });
    expect(bindDeviceSession).toHaveBeenCalledWith(deploymentId);
    expect(bindDeviceSession.mock.invocationCallOrder[0]!).toBeLessThan(
      pair.mock.invocationCallOrder[0]!,
    );
  });

  it("targets only an existing profile on this signed-in desktop's Opensteer after a move", async () => {
    const pair = vi.fn(async () => ({ invitation: "replacement" }));
    const handler = createChromeNativeConnectHandler({
      sources: vi.fn(),
      bindDeviceSession,
      computerName: async () => "Mac",
      isSignedIn: async () => true,
      pair,
      resolveLocalTarget: async () => ({ deploymentId, place: "device" }),
    });
    const sourceId = "bsr_11111111-1111-4111-8111-111111111111";
    const request = (id: string) =>
      ChromeNativeRequestSchema.parse({
        type: "connect",
        version: 1,
        profiles: [{ deploymentId: id, sourceId }],
      });
    await expect(
      handler(request("dep_22222222-2222-4222-8222-222222222222")),
    ).resolves.not.toHaveProperty("replaces");
    expect(pair).toHaveBeenCalledWith({ deploymentId, idempotencyKey: expect.any(String) });
    await expect(handler(request(deploymentId))).resolves.toMatchObject({
      ok: true,
      replaces: sourceId,
    });
    expect(pair).toHaveBeenCalledWith(
      expect.objectContaining({
        deploymentId,
        replaceSourceId: "bsr_11111111-1111-4111-8111-111111111111",
      }),
    );
  });

  it("uses only the source created by the lost pairing or its still-live target on retry", async () => {
    const sourceId = BrowserSourceIdSchema.parse("bsr_11111111-1111-4111-8111-111111111111");
    const replacement = BrowserSourceIdSchema.parse("bsr_22222222-2222-4222-8222-222222222222");
    const pair = vi.fn(async () => ({ invitation: "recovery", pairingId: "next" }));
    const sources = vi.fn(async () => [{ id: replacement, pairingId: "first" }]);
    const handler = createChromeNativeConnectHandler({
      bindDeviceSession,
      computerName: async () => "Mac",
      isSignedIn: async () => true,
      pair,
      sources,
      resolveLocalTarget: async () => ({ deploymentId, place: "device" }),
    });
    const pending = { targetId: sourceId, pairingId: "first" };
    const request = ChromeNativeRequestSchema.parse({
      type: "connect",
      version: 1,
      profiles: [{ deploymentId, sourceId, pending }],
    });
    await expect(handler(request)).resolves.toMatchObject({
      ok: true,
      replaces: sourceId,
      pending: { targetId: replacement, pairingId: "next" },
    });
    expect(pair).toHaveBeenLastCalledWith(
      expect.objectContaining({ replaceSourceId: replacement }),
    );
    sources.mockResolvedValueOnce([{ id: sourceId, pairingId: "older" }]);
    await expect(handler(request)).resolves.toMatchObject({
      ok: true,
      pending: { targetId: sourceId },
    });
    expect(pair).toHaveBeenLastCalledWith(expect.objectContaining({ replaceSourceId: sourceId }));
    sources.mockResolvedValueOnce([{ id: replacement, pairingId: "unrelated" }]);
    await expect(handler(request)).resolves.toEqual({ ok: false, reason: "not-connected" });
    sources.mockResolvedValueOnce([
      { id: sourceId, pairingId: "older" },
      { id: replacement, pairingId: "first" },
    ]);
    await expect(handler(request)).resolves.toEqual({ ok: false, reason: "not-connected" });
    expect(pair).toHaveBeenCalledTimes(2);
  });

  it("never falls back to a fresh invitation when the Home refuses a replacement", async () => {
    const handler = createChromeNativeConnectHandler({
      sources: vi.fn(),
      bindDeviceSession,
      computerName: async () => "Mac",
      isSignedIn: async () => true,
      pair: async () => {
        throw new Error("No longer live");
      },
      resolveLocalTarget: async () => ({ deploymentId, place: "device" }),
    });
    const request = ChromeNativeRequestSchema.parse({
      type: "connect",
      version: 1,
      profiles: [{ deploymentId, sourceId: "bsr_11111111-1111-4111-8111-111111111111" }],
    });
    await expect(handler(request)).resolves.toEqual({ ok: false, reason: "not-connected" });
  });

  it("asks the main computer's Home without binding: it is on this Mac", async () => {
    const bind = vi.fn(async () => {});
    const pair = vi.fn(async () => ({ invitation: "opensteer-browser-source:main" }));
    const handler = createChromeNativeConnectHandler({
      sources: vi.fn(),
      bindDeviceSession: bind,
      computerName: async () => "Mac",
      isSignedIn: async () => true,
      pair,
      resolveLocalTarget: async () => ({ deploymentId, place: "main" }),
    });
    expect(await handler()).toMatchObject({ ok: true });
    expect(bind).not.toHaveBeenCalled();
  });

  it("maps unauthorized errors to not-signed-in and other errors to unavailable", async () => {
    const unauthorized = createChromeNativeConnectHandler({
      sources: vi.fn(),
      bindDeviceSession,
      computerName: async () => "Mac",
      isSignedIn: async () => true,
      pair: async () => {
        throw new DesktopHostApiError({
          code: "unauthorized",
          message: "Sign in required",
          retryable: false,
        });
      },
      resolveLocalTarget: async () => ({ deploymentId, place: "device" as const }),
    });
    expect(await unauthorized()).toEqual({ ok: false, reason: "not-signed-in" });

    const offline = createChromeNativeConnectHandler({
      sources: vi.fn(),
      bindDeviceSession,
      computerName: async () => "Mac",
      isSignedIn: async () => true,
      pair: async () => {
        throw new Error("Host unreachable");
      },
      resolveLocalTarget: async () => ({ deploymentId, place: "device" as const }),
    });
    expect(await offline()).toEqual({ ok: false, reason: "unavailable" });
  });
});

describe.skipIf(platform() !== "darwin")("ChromeNativeHostServer with real macOS helper", () => {
  it("serves a 0600 socket that refuses other local processes and a helper no browser started", async () => {
    const helperPath = bundledChromeNativeHostPath({
      arch: arch(),
      developmentRoot: repoRoot,
      packaged: false,
    });
    expect(helperPath).not.toBeNull();
    const dataDir = await tempDir("os-cns-");
    const socketPath = chromeNativeHostSocketPath(dataDir);
    const onConnect = vi.fn(async () => ({
      defaultName: "Chrome on Test Mac",
      invitation: "opensteer-browser-source:real-helper-ok",
      ok: true as const,
    }));
    const rejected: string[] = [];
    const server = new ChromeNativeHostServer({
      helperPath: helperPath!,
      log: (event, fields) => {
        if (event === "desktop.chrome-native-host.peer-rejected") {
          rejected.push(fields?.message ?? "");
        }
      },
      onConnect,
      socketPath,
    });
    await server.start();
    try {
      const socketStat = await stat(socketPath);
      expect(socketStat.mode & 0o777).toBe(0o600);

      // 1. Direct connection from this Node process (not the registered helper) must be rejected.
      const directResult = await new Promise<{ closed: boolean; receivedBytes: number }>(
        (resolve) => {
          const client = connect(socketPath);
          let receivedBytes = 0;
          client.on("connect", () => {
            client.write(encodeLengthPrefixedJson({ type: "connect", version: 1 }, 16_384));
          });
          client.on("data", (chunk: Buffer) => {
            receivedBytes += chunk.byteLength;
          });
          client.on("error", () => undefined);
          client.on("close", () => resolve({ closed: true, receivedBytes }));
        },
      );
      expect(directResult).toEqual({ closed: true, receivedBytes: 0 });
      expect(onConnect).not.toHaveBeenCalled();
      expect(rejected.length).toBe(1);

      // 2. The real helper, started by this Node process rather than a browser, relays nothing:
      // a same-user process cannot obtain an invitation by launching it. (A browser-started
      // helper is proved end to end by the Chrome journey test.)
      const refusal = await new Promise<{ code: number | null; stderr: string; out: number }>(
        (resolve, reject) => {
          const child = spawn(helperPath!, [opensteerChromeExtensionOrigin], {
            env: { ...process.env, OPENSTEER_CHROME_NATIVE_SOCKET: socketPath },
            stdio: ["pipe", "pipe", "pipe"],
          });
          const stdoutChunks: Buffer[] = [];
          let stderr = "";
          child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          child.once("error", reject);
          // Refusal can close stdin before the frame is written. The exit
          // code, refusal message and empty output below must still match.
          child.stdin.once("error", (error: NodeJS.ErrnoException) => {
            if (error.code !== "EPIPE") reject(error);
          });
          child.once("close", (code) =>
            resolve({ code, stderr, out: Buffer.concat(stdoutChunks).byteLength }),
          );
          child.stdin.end(encodeChromeNativeFrame({ type: "connect", version: 1 }));
        },
      );
      expect(refusal.code).toBe(1);
      expect(refusal.stderr).toContain("not a supported browser");
      expect(refusal.out).toBe(0);
      expect(onConnect).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });
});
