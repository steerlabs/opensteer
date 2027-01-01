import { withTimeout } from "@opensteer/shared/withTimeout";
import { trackSignInRenewal } from "@opensteer/harness";
import { inspectRunnerIdentity } from "@opensteer/runner-client";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { closeSync, openSync, statSync } from "node:fs";
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import {
  RunnerChallengeIdSchema,
  RunnerToHostMessageSchema,
  type RunnerDescriptor,
  type RunnerConnectionFence,
} from "@opensteer/protocol";
import { WebSocketServer, type WebSocket } from "ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  consumeRunnerConfig,
  machineAccessRuntimeOptions,
  runRunnerDaemon,
  runnerFinishingSignInReceipt,
  runnerReceiptHandlers,
  runnerRuntimeVersion,
} from "./main.js";
import { ReconnectingHostConnection } from "./host/host-connection.js";
import { RunnerRuntime } from "./runtime/runtime.js";
import { ExecutionContainment } from "./runtime/execution-containment.js";
import { PluginSyncManager } from "./skills/plugin-sync.js";
import { harnessLaunchValidationHook } from "./shell/machine-access-setup.js";

it.each([
  ["a temporary disconnect", false, true, "proven", [], false],
  ["an unconfirmed previous boot", true, false, "proven", [], false],
  ["an unknown shutdown", true, true, "unknown", [], false],
  ["a remaining scope", true, true, "proven", ["child"], false],
  ["a clean removal", true, true, "proven", [], true],
] as const)(
  "writes a removal receipt only after confirmed shutdown for %s",
  async (_case, revoked, earlierBootsContained, termination, scopes, removed) => {
    const directory = await temporaryDirectory();
    const receipt = join(directory, "control.json");
    const marker = join(directory, "removed");
    const hooks = runnerReceiptHandlers(receipt, marker);
    const ready = { port: 1, token: randomUUID(), earlierBootsContained };
    expect(hooks.started).toBe(false);
    await hooks.onStarted(ready);
    expect(hooks.started).toBe(true);
    expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual(ready);
    if (revoked) hooks.onRevoked();
    const proof = {
      bootId: "rbt_test",
      termination,
      unconfirmedScopes: [...scopes],
      processIdentities: [],
    };
    await hooks.onShutdown(proof);
    expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual(proof);
    if (removed) expect(await readFile(marker, "utf8")).toBe(proof.bootId);
    else await expect(readFile(marker)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("leaves the proof in the receipt even when a renewal of a sign-in ends at once", async () => {
  const receipt = join(await temporaryDirectory(), "control.json");
  const hooks = runnerReceiptHandlers(receipt);
  const proof = {
    bootId: "rbt_test",
    termination: "proven" as const,
    unconfirmedScopes: [],
    processIdentities: [],
  };
  hooks.onFinishingSignIn();
  await vi.waitFor(async () =>
    expect(await readFile(receipt, "utf8")).toBe(runnerFinishingSignInReceipt),
  );
  hooks.onFinishingSignIn();
  await hooks.onShutdown(proof);
  expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual(proof);
});

describe.runIf(process.platform === "darwin" || process.platform === "linux").each([true, false])(
  "Runner shutdown (receipt requested: %s)",
  (withReceipt) => {
    let directory: string;
    let receipt: string;
    let child: ChildProcess;
    let home: WebSocketServer;

    // Start the real entry point before timing Stop.
    beforeEach(async () => {
      directory = await temporaryDirectory();
      receipt = join(directory, "desktop.json");
      home = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await once(home, "listening");
      // Like getaddrinfo on an offline Mac, this native read cannot be cancelled by
      // aborting a fetch. Keep the other end open until the Runner has exited.
      const blocked = join(directory, "blocked.mjs");
      await writeFile(blocked, "import {readFile} from 'node:fs'; readFile(3, () => {});");
      child = spawn(
        process.execPath,
        ["--import", "tsx", "--import", blocked, join(import.meta.dirname, "main.ts")],
        {
          env: {
            HOME: await temporaryDirectory(),
            PATH: "/usr/bin:/bin",
            TMPDIR: await temporaryDirectory(),
            OPENSTEER_HOST_URL: `http://127.0.0.1:${(home.address() as AddressInfo).port}`,
            OPENSTEER_NODE_EXECUTABLE: process.execPath,
            OPENSTEER_RUNNER_DATA_DIR: directory,
            OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
            OPENSTEER_RUNNER_KIND: "local",
            OPENSTEER_RUNNER_MODULES: "agents",
            OPENSTEER_RUNNER_NAME: "Stop trial",
            ...(withReceipt ? { OPENSTEER_RUNNER_SHUTDOWN_RECEIPT: receipt } : {}),
          },
          stdio: ["ignore", "ignore", "inherit", "pipe"],
        },
      );
      await once(home, "connection");
    });

    afterEach(async () => {
      if (child?.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
      for (const client of home.clients) client.terminate();
      home.close();
    });

    it("releases the lock, writes any requested proof and exits while a native worker is blocked", async () => {
      if (withReceipt) await writeFile(receipt, "restarting");
      child.kill("SIGTERM");
      await expect(once(child, "exit")).resolves.toEqual([null, "SIGTERM"]);
      if (withReceipt) {
        expect(JSON.parse(await readFile(receipt, "utf8"))).toMatchObject({
          termination: "proven",
          unconfirmedScopes: [],
        });
      } else await expect(stat(receipt)).rejects.toMatchObject({ code: "ENOENT" });
      expect((await stat(join(directory, ".runner.lock"))).mtimeMs).toBe(0);
    });
  },
);

const canonicalHostKey =
  "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH";
/**
 * The helper this Runner would spawn, standing in for both verbs it calls at
 * startup. macOS asks it for the Full Disk Access answer as well as the host
 * key, so a stub that only knew one of them would fail there and nowhere else.
 */
const helperScript = `#!/bin/sh\nif [ "$1" = "full-disk-access" ]; then\n  echo denied\n  exit 0\nfi\necho "${canonicalHostKey}"\n`;
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { force: true, recursive: true })),
  );
});

describe("Runner machine access wiring", () => {
  // Setup refuses to hand a Run machine access it has not validated, so a
  // Runner started without the hook would silently omit access on every
  // sandboxed harness — the documented Claude cloud path.
  it("supplies the setup validation hook for every Runner kind", () => {
    const options = machineAccessRuntimeOptions("/opt/opensteer/opensteer-native-fs");

    expect(options.validationHook).toBe(harnessLaunchValidationHook);
    expect(options.helperBinary).toBe("/opt/opensteer/opensteer-native-fs");
  });
});

it("sets aside bare upload IDs before connecting and keeps earlier files and receipts", async () => {
  const directory = await temporaryDirectory();
  const incoming = join(directory, "brought-files");
  await mkdir(incoming);
  const id = randomUUID();
  const other = randomUUID();
  const visible = join(directory, "letter.txt");
  await writeFile(visible, "edited");
  await link(visible, join(incoming, id));
  await writeFile(join(incoming, other), "partial");
  await writeFile(join(incoming, id + ".done"), "receipt");
  await writeFile(join(incoming, other + ".part"), "current");
  const connect = vi
    .spyOn(ReconnectingHostConnection.prototype, "run")
    .mockImplementationOnce(async () => {
      const names = await readdir(incoming);
      expect(names).not.toContain(id);
      expect(names).not.toContain(other);
      expect(await readFile(visible, "utf8")).toBe("edited");
      expect(await readFile(join(incoming, id + ".done"), "utf8")).toBe("receipt");
      expect(await readFile(join(incoming, other + ".part"), "utf8")).toBe("current");
      expect(
        (await Promise.all(names.map((name) => readFile(join(incoming, name), "utf8")))).sort(),
      ).toEqual(["current", "edited", "partial", "receipt"]);
    });
  await runRunnerDaemon({
    ...configEnvironment(),
    OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
    OPENSTEER_NODE_EXECUTABLE: process.execPath,
    OPENSTEER_RUNNER_DATA_DIR: directory,
    OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
    OPENSTEER_RUNNER_MODULES: "agents",
  });
  expect(connect).toHaveBeenCalledOnce();
});

it("leaves an older Runner's readiness alone when its lease is renewing", async () => {
  const directory = await temporaryDirectory();
  const path = join(directory, ".runner.lock");
  const readiness = join(directory, "ready");
  const owner = JSON.stringify({ nonce: randomUUID(), pid: process.pid, startedAt: new Date() });
  await writeFile(path, owner, { mode: 0o600 });
  await writeFile(readiness, "connected", { mode: 0o600 });
  const renew = setInterval(() => {
    const now = new Date();
    void utimes(path, now, now);
  }, 100);
  try {
    await expect(
      runRunnerDaemon({
        ...configEnvironment(),
        OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
        OPENSTEER_NODE_EXECUTABLE: process.execPath,
        OPENSTEER_RUNNER_MODULES: "agents",
        OPENSTEER_RUNNER_DATA_DIR: directory,
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
        OPENSTEER_RUNNER_READINESS_PATH: readiness,
      }),
    ).rejects.toThrow("already using");
    expect(await readFile(readiness, "utf8")).toBe("connected");
    expect(await readFile(path, "utf8")).toBe(owner);
  } finally {
    clearInterval(renew);
  }
});

it("contains the Runner, reports shutdown proof, and releases the lock when plugin cleanup fails", async () => {
  const directory = await temporaryDirectory();
  const error = new Error("Plugin cache lock could not be acquired");
  const closePlugins = vi.spyOn(PluginSyncManager.prototype, "close").mockRejectedValueOnce(error);
  const closeRuntime = vi.spyOn(RunnerRuntime.prototype, "close");
  const connect = vi.spyOn(ReconnectingHostConnection.prototype, "run").mockResolvedValueOnce();
  const onShutdown = vi.fn();
  await expect(
    runRunnerDaemon(
      {
        ...configEnvironment(),
        OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
        OPENSTEER_NODE_EXECUTABLE: process.execPath,
        OPENSTEER_RUNNER_DATA_DIR: directory,
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
        OPENSTEER_RUNNER_MODULES: "agents",
      },
      undefined,
      { onShutdown },
    ),
  ).rejects.toBe(error);
  expect(connect).toHaveBeenCalledTimes(1);
  expect(closePlugins).toHaveBeenCalledTimes(1);
  expect(closeRuntime).toHaveBeenCalledExactlyOnceWith(true);
  expect(onShutdown).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ termination: "proven" }),
  );
  // Released: the next Runner, of this version or an earlier one, takes it for long abandoned.
  expect((await stat(join(directory, ".runner.lock"))).mtimeMs).toBe(0);
});

it.runIf(process.platform === "linux").each(["update", "restart-for-update"])(
  "hands the supervisor %s only after the Runner releases its folder",
  async (action) => {
    const directory = await temporaryDirectory();
    const receipt = join(directory, "control.json");
    const updated = vi.fn(() => {
      expect(statSync(join(directory, ".runner.lock")).mtimeMs).toBe(0);
    });
    const notice = Promise.withResolvers<void>();
    const planned = vi
      .spyOn(ReconnectingHostConnection.prototype, "notifyStopping")
      .mockReturnValue(notice.promise);
    const drain = vi.spyOn(RunnerRuntime.prototype, "drainTerminalJournals");
    const connected = vi
      .spyOn(ReconnectingHostConnection.prototype, "canPlanStop")
      .mockReturnValue(false);
    const idle = vi
      .spyOn(ExecutionContainment.prototype, "serviceCgroupOnlyContains")
      .mockReturnValue(false);
    vi.spyOn(ReconnectingHostConnection.prototype, "run").mockImplementationOnce(async (signal) => {
      const { port, token } = JSON.parse(await readFile(receipt, "utf8"));
      const update = () =>
        fetch(`http://127.0.0.1:${port}/${action}`, {
          method: "POST",
          headers: { authorization: "Bearer " + token },
        });
      expect((await update()).status).toBe(409);
      expect(signal.aborted).toBe(false);
      if (action === "update") idle.mockReturnValue(true);
      else connected.mockReturnValue(true);
      expect((await update()).status).toBe(204);
      expect(planned).toHaveBeenCalledExactlyOnceWith(true);
      expect(drain).not.toHaveBeenCalled();
      notice.resolve();
      await vi.waitFor(() => expect(signal.aborted).toBe(true));
      expect(drain).toHaveBeenCalledOnce();
      expect(updated).not.toHaveBeenCalled();
    });
    await runRunnerDaemon(
      {
        ...configEnvironment(),
        OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
        OPENSTEER_NODE_EXECUTABLE: process.execPath,
        OPENSTEER_RUNNER_DATA_DIR: directory,
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
        OPENSTEER_RUNNER_MODULES: "agents",
        OPENSTEER_RUNNER_WORKSPACE_MODE: "pcc",
      },
      undefined,
      { ...runnerReceiptHandlers(receipt), onUpdate: updated },
    );
    expect(updated).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(receipt, "utf8")).termination).toBe("proven");
  },
  15_000,
);

it("writes down a failure nobody waited for and goes on with its work", async () => {
  const directory = await temporaryDirectory();
  const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const before = process.listeners("unhandledRejection");
  const added = () =>
    process.listeners("unhandledRejection").filter((listener) => !before.includes(listener));
  vi.spyOn(ReconnectingHostConnection.prototype, "run").mockImplementationOnce(async () => {
    const [heard] = added();
    heard?.(new TypeError("os_secret_in_its_words"), Promise.resolve());
  });
  await runRunnerDaemon({
    ...configEnvironment(),
    OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
    OPENSTEER_NODE_EXECUTABLE: process.execPath,
    OPENSTEER_RUNNER_DATA_DIR: directory,
    OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
    OPENSTEER_RUNNER_MODULES: "agents",
  });
  const log = written.mock.calls.join("\n");
  expect(log).toContain("A failure nobody waited for");
  expect(log).toMatch(/TypeError.*main\.test\.ts/u);
  expect(log).not.toContain("in_its_words");
  expect(added()).toEqual([]);
});

it("stops work at once but stays connected until the Home records a planned stop", async () => {
  const directory = await temporaryDirectory();
  const order: string[] = [];
  const connected = Promise.withResolvers<AbortSignal>();
  const recorded = Promise.withResolvers<void>();
  vi.spyOn(ReconnectingHostConnection.prototype, "run").mockImplementationOnce(
    async (signal: AbortSignal) => {
      connected.resolve(signal);
      if (!signal.aborted)
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    },
  );
  vi.spyOn(ReconnectingHostConnection.prototype, "notifyStopping").mockImplementationOnce(
    async () => {
      order.push("stopping");
      await recorded.promise;
    },
  );
  vi.spyOn(RunnerRuntime.prototype, "drainTerminalJournals").mockImplementationOnce(async () => {
    order.push("work stopped");
  });
  const renewal = Promise.withResolvers<void>();
  void trackSignInRenewal(renewal.promise);
  const stop = new AbortController();
  const daemon = runRunnerDaemon(
    {
      ...configEnvironment(),
      OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
      OPENSTEER_NODE_EXECUTABLE: process.execPath,
      OPENSTEER_RUNNER_DATA_DIR: directory,
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
      OPENSTEER_RUNNER_MODULES: "agents",
    },
    stop.signal,
    { onFinishingSignIn: () => order.push("renewing a sign-in") },
  );
  const connection = await connected.promise;
  stop.abort();
  await new Promise((resolve) => setImmediate(resolve));
  // Whatever stops the Runner may otherwise not wait long enough.
  expect(order).toEqual(["renewing a sign-in", "stopping", "work stopped"]);
  // The Home counts a lost Run only once the Runner disconnects.
  expect(connection.aborted).toBe(false);
  recorded.resolve();
  renewal.resolve();
  await daemon;
  expect(connection.aborted).toBe(true);
});

describe("Runner configuration", () => {
  it("keeps every bridge token and the enrollment token only in memory once parsed", () => {
    const environment: NodeJS.ProcessEnv = {
      OPENSTEER_BROWSER_BRIDGE_TOKEN: "b".repeat(32),
      OPENSTEER_BROWSER_BRIDGE_URL: "ws://127.0.0.1:4401/v1/browser",
      OPENSTEER_BROWSER_RUNTIME_ID: "brt_local",
      OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: "c".repeat(32),
      OPENSTEER_COMPUTER_USE_BRIDGE_URL: "ws://127.0.0.1:4402/v1/computer-use",
      OPENSTEER_HOST_URL: "http://127.0.0.1:4400",
      OPENSTEER_LOCAL_WORKSPACE_REGISTRY_PATH: "/tmp/opensteer-runner/registry.json",
      OPENSTEER_LOCAL_WORKSPACE_ROOT: "/tmp/opensteer-runner/workspaces",
      OPENSTEER_RUNNER_DATA_DIR: "/tmp/opensteer-runner",
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
      OPENSTEER_RUNNER_KIND: "local",
      OPENSTEER_RUNNER_NAME: "Alex's Mac",
    };

    const config = consumeRunnerConfig(environment);

    expect(config.computerUseBridge?.token).toBe("c".repeat(32));
    expect(config.browserBridge?.bridgeToken).toBe("b".repeat(32));
    // A process that can read this one's environment — a child it spawns, a
    // debugger — finds no credential and no computer use endpoint in it.
    expect(Object.keys(environment).filter((name) => /TOKEN|COMPUTER_USE/u.test(name))).toEqual([]);
    expect(environment.OPENSTEER_HOST_URL).toBe("http://127.0.0.1:4400");
  });

  it("takes its credentials from the descriptor its supervisor names, never the environment", async () => {
    const directory = await temporaryDirectory();
    const secretsPath = join(directory, "secrets.json");
    await writeFile(
      secretsPath,
      JSON.stringify({
        OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: "c".repeat(32),
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
      }),
    );
    const descriptor = openSync(secretsPath, "r");
    const environment: NodeJS.ProcessEnv = {
      ...configEnvironment(),
      OPENSTEER_SECRETS_FD: String(descriptor),
    };

    try {
      const config = consumeRunnerConfig(environment);

      expect(config.computerUseBridge?.token).toBe("c".repeat(32));
      expect(config.enrollmentToken).toBe("s".repeat(32));
      expect(environment).not.toHaveProperty("OPENSTEER_SECRETS_FD");
    } finally {
      closeSync(descriptor);
    }
  });

  it("parses delivered credentials by the same rules as any other source", () => {
    // A bridge token delivered without its URL is refused as it would be in
    // the environment: a credential for nothing.
    expect(() =>
      consumeRunnerConfig(
        { ...configEnvironment(), OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined },
        { OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: "c".repeat(32) },
      ),
    ).toThrow(/URL and OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN together/u);
    // A name the Runner does not take as a secret is not smuggled in beside them.
    expect(() =>
      consumeRunnerConfig(configEnvironment(), { OPENSTEER_HOST_URL: "http://127.0.0.1:1" }),
    ).toThrow();
  });

  it("removes the credentials even when the configuration is refused", () => {
    const environment: NodeJS.ProcessEnv = {
      OPENSTEER_COMPUTER_USE_BRIDGE_TOKEN: "c".repeat(32),
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
    };

    expect(() => consumeRunnerConfig(environment)).toThrow();
    expect(environment).toEqual({});
  });
});

describe("reach-only Runner startup", () => {
  it("advertises and relays a browser without execution dependencies or an environment", async () => {
    const directory = await temporaryDirectory();
    const runtimeId = "browser-without-agents";
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ wireVersion: 2, runtimeId, state: "ready" }));
    });
    const webSockets = new WebSocketServer({ perMessageDeflate: false, server });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as AddressInfo;
    const abort = new AbortController();
    const relayed = Promise.withResolvers<unknown>();
    let descriptor: RunnerDescriptor | undefined;
    let connected: { environmentId: unknown; runnerId: unknown } | undefined;
    let fence: RunnerConnectionFence;
    let browserSocket: WebSocket | undefined;
    let browserStreamId: string | undefined;
    const attachKey = {
      keyId: "test",
      publicKeyPem: generateKeyPairSync("ed25519")
        .publicKey.export({ format: "pem", type: "spki" })
        .toString(),
    };
    webSockets.on("connection", (socket, request) => {
      if (request.url === "/v1/media") {
        // Loopback Browser Runtime media pipe; unused by this health-relay test.
        return;
      }
      if (request.url !== "/internal/v1/runners") {
        expect(request.url).toBe("/internal/v1/runners/auxiliary/browser");
        // A pong proves the client's socket opened before the auxiliary challenge.
        socket.once("pong", () =>
          socket.send(
            JSON.stringify({
              challengeId: `rch_${randomUUID()}`,
              expiresAt: new Date(Date.now() + 30_000).toISOString(),
              hostSessionId: randomUUID(),
              module: "browser",
              nonce: randomUUID(),
              type: "host.auxiliary.challenge",
            }),
          ),
        );
        socket.ping();
        const auxiliaryStreamId = `rax_${randomUUID()}`;
        browserSocket = socket;
        browserStreamId = auxiliaryStreamId;
        socket.on("message", (raw) => {
          const message = JSON.parse(raw.toString());
          if (message.type === "runner.auxiliary.authenticate") {
            socket.send(
              JSON.stringify({
                ...fence,
                auxiliaryStreamId,
                browserAttachPublicKeys: [attachKey],
                browserWireVersion: 2,
                heartbeatIntervalMs: 60_000,
                module: "browser",
                serverTime: new Date().toISOString(),
                streamLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
                type: "host.auxiliary.welcome",
              }),
            );
          }
          if (message.type === "browser.health") relayed.resolve(message.browserRuntime);
        });
        return;
      }
      socket.send(
        JSON.stringify({
          challengeId: `rch_${randomUUID()}`,
          expiresAt: new Date(Date.now() + 30_000).toISOString(),
          hostSessionId: randomUUID(),
          nonce: randomUUID(),
          proofFormatVersion: 2,
          type: "host.challenge",
        }),
      );
      socket.on("message", (raw) => {
        const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString()));
        if (message.type === "runner.enroll") {
          descriptor = message.descriptor;
          fence = {
            bootId: descriptor.bootId,
            connectionGeneration: 1,
            connectionId: `rcn_${randomUUID()}` as RunnerConnectionFence["connectionId"],
            connectionLeaseId: `rls_${randomUUID()}` as RunnerConnectionFence["connectionLeaseId"],
            runnerId: descriptor.runnerId,
          };
          socket.send(
            JSON.stringify({
              ...fence,
              allowedModules: ["browser"],
              environmentIds: [],
              heartbeatIntervalMs: 60_000,
              serverTime: new Date().toISOString(),
              connectionLeaseExpiresAt: new Date(Date.now() + 120_000).toISOString(),
              type: "host.welcome",
            }),
          );
        }
        if (message.type === "runner.modules.report") {
          browserSocket?.send(
            JSON.stringify({
              ...fence,
              auxiliaryStreamId: browserStreamId,
              module: "browser",
              requestId: "health-without-agents",
              type: "browser.health.request",
            }),
          );
        }
        if (message.type === "runner.auxiliary.ticket-request") {
          socket.send(
            JSON.stringify({
              ...fence,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              module: "browser",
              requestId: message.requestId,
              ticket: "ticket.for.browser",
              type: "host.auxiliary.ticket",
            }),
          );
        }
      });
    });
    const daemon = runRunnerDaemon(
      {
        OPENSTEER_AGENT_SKILLS_DIRECTORY: "/nonexistent/opensteer/agent-skills",
        OPENSTEER_BROWSER_HARNESS: "/nonexistent/opensteer/browser-harness.mjs",
        OPENSTEER_LOCAL_WORKSPACE_ROOT: "/nonexistent/opensteer/workspaces",
        OPENSTEER_NATIVE_FS_HELPER: "/nonexistent/opensteer/helper",
        OPENSTEER_NODE_EXECUTABLE: "/nonexistent/opensteer/node",
        OPENSTEER_HOST_URL: `http://127.0.0.1:${address.port}`,
        OPENSTEER_BROWSER_BRIDGE_URL: `http://127.0.0.1:${address.port}`,
        OPENSTEER_BROWSER_BRIDGE_TOKEN: "b".repeat(32),
        OPENSTEER_BROWSER_RUNTIME_ID: runtimeId,
        OPENSTEER_RUNNER_DATA_DIR: directory,
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
        OPENSTEER_RUNNER_KIND: "local",
        OPENSTEER_RUNNER_MODULES: "browser",
      },
      abort.signal,
      {
        onConnected: (identity) => {
          connected = identity;
        },
      },
    );
    try {
      await expect(
        withTimeout(relayed.promise, 3_000, {
          timeoutError: () => new Error("The browser-only Runner never relayed health"),
        }),
      ).resolves.toMatchObject({ runtimeId, state: "ready" });
      expect(Object.keys(descriptor!.modules)).toEqual(["browser"]);
      expect(descriptor?.modules.browser).toMatchObject({
        runtimeId,
        cdpBoundary: 1,
        sharedControl: 1,
        stateImport: true,
        fileStaging: true,
      });
      expect(descriptor?.modules.browser?.signIn).toBeUndefined();
      expect(connected).toEqual({ environmentId: null, runnerId: descriptor?.runnerId });
      await expect(inspectRunnerIdentity(directory)).resolves.toMatchObject({
        environmentId: null,
        enrolled: true,
      });
      expect(await readdir(directory)).toContain(".runner.lock");
    } finally {
      abort.abort();
      await daemon;
      for (const client of webSockets.clients) client.terminate();
      await new Promise<void>((resolve) => webSockets.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // Shutdown flushes the optional macOS hardware cache, including any pending rename.
    const files = (await readdir(directory)).filter((name) => !name.startsWith(".runner.lock"));
    if (process.platform === "darwin" && files.includes("private")) {
      expect(await readdir(join(directory, "private"))).toEqual(["startup-cache.v1.json"]);
      const cache = await readFile(join(directory, "private", "startup-cache.v1.json"), "utf8");
      expect(JSON.parse(cache)).toEqual({
        schemaVersion: 1,
        macDevice: { model: expect.any(String), form: expect.any(String) },
        cliVersions: {},
      });
      expect(files).toEqual(["identity.json", "private"]);
    } else {
      expect(files).toEqual(["identity.json"]);
    }
  });

  it.skipIf(process.platform === "win32")(
    "starts nothing but shell and advertises exactly that",
    async () => {
      const directory = await temporaryDirectory();
      const helperBinary = join(directory, "opensteer-native-fs");
      await writeFile(helperBinary, helperScript, "utf8");
      await chmod(helperBinary, 0o700);
      const server = createServer();
      const webSockets = new WebSocketServer({
        path: "/internal/v1/runners",
        perMessageDeflate: false,
        server,
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as AddressInfo;
      const abort = new AbortController();
      let descriptor: RunnerDescriptor | undefined;
      webSockets.on("connection", (socket) => {
        socket.send(
          JSON.stringify({
            challengeId: RunnerChallengeIdSchema.parse(`rch_${randomUUID()}`),
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
            hostSessionId: randomUUID(),
            nonce: randomUUID(),
            proofFormatVersion: 2,
            type: "host.challenge",
          }),
        );
        socket.once("message", (raw) => {
          const message = RunnerToHostMessageSchema.parse(JSON.parse(raw.toString("utf8")));
          if (message.type !== "runner.enroll" && message.type !== "runner.authenticate") return;
          descriptor = message.descriptor;
          abort.abort(new Error("descriptor captured"));
        });
      });

      try {
        // Every path an agents Runner would take is aimed at something that is
        // not there: verifying the Node executable, loading agent skills or
        // preparing a Workspace would all fail loudly. A reach-only Runner
        // starts none of them.
        await runRunnerDaemon(
          {
            OPENSTEER_AGENT_SKILLS_DIRECTORY: "/nonexistent/opensteer/agent-skills",
            OPENSTEER_BROWSER_HARNESS: "/nonexistent/opensteer/browser-harness.mjs",
            OPENSTEER_HOST_URL: `http://127.0.0.1:${address.port}`,
            OPENSTEER_LOCAL_WORKSPACE_REGISTRY_PATH: "/nonexistent/opensteer/registry.json",
            OPENSTEER_LOCAL_WORKSPACE_ROOT: "/nonexistent/opensteer/workspaces",
            OPENSTEER_NATIVE_FS_HELPER: helperBinary,
            OPENSTEER_NODE_EXECUTABLE: "/nonexistent/opensteer/node",
            OPENSTEER_RUNNER_DATA_DIR: directory,
            OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
            OPENSTEER_RUNNER_KIND: "local",
            OPENSTEER_RUNNER_MODULES: "shell",
            OPENSTEER_RUNNER_NAME: "Reachable Mac",
          },
          abort.signal,
        );

        expect(descriptor?.modules).toEqual({
          shell: {
            hostPublicKey: canonicalHostKey,
            platform: process.platform,
          },
        });
        // A reach-only computer names no work location, so the Host binds it to
        // no environment at all.
        expect(descriptor?.modules.agents).toBeUndefined();
      } finally {
        for (const client of webSockets.clients) client.terminate();
        await new Promise<void>((resolve) => webSockets.close(() => resolve()));
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
    // Startup launches native subprocesses alongside the full suite.
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "shuts down instead of reconnecting once the Deployment revokes it",
    async () => {
      const directory = await temporaryDirectory();
      const helperBinary = join(directory, "opensteer-native-fs");
      await writeFile(helperBinary, helperScript, "utf8");
      await chmod(helperBinary, 0o700);
      const server = createServer();
      const webSockets = new WebSocketServer({
        path: "/internal/v1/runners",
        perMessageDeflate: false,
        server,
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as AddressInfo;
      let attempts = 0;
      webSockets.on("connection", (socket) => {
        attempts += 1;
        socket.close(4010, "Runner identity was revoked");
      });
      let revocations = 0;

      try {
        // Nothing stops this daemon: being removed from the Deployment is what
        // ends it, and the promise resolving is the clean shutdown.
        await runRunnerDaemon(
          {
            OPENSTEER_HOST_URL: `http://127.0.0.1:${address.port}`,
            OPENSTEER_NATIVE_FS_HELPER: helperBinary,
            OPENSTEER_RUNNER_DATA_DIR: directory,
            OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
            OPENSTEER_RUNNER_KIND: "local",
            OPENSTEER_RUNNER_MODULES: "shell",
            OPENSTEER_RUNNER_NAME: "Reachable Mac",
          },
          undefined,
          {
            onRevoked: () => {
              revocations += 1;
            },
          },
        );

        expect(revocations).toBe(1);
        expect(attempts).toBe(1);
      } finally {
        for (const client of webSockets.clients) client.terminate();
        await new Promise<void>((resolve) => webSockets.close(() => resolve()));
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  );
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-runner-main-"));
  directories.push(directory);
  return directory;
}

/** A local Runner's environment with a computer use bridge and no credential. */
function configEnvironment(): NodeJS.ProcessEnv {
  return {
    OPENSTEER_COMPUTER_USE_BRIDGE_URL: "ws://127.0.0.1:4402/v1/computer-use",
    OPENSTEER_HOST_URL: "http://127.0.0.1:4400",
    OPENSTEER_LOCAL_WORKSPACE_REGISTRY_PATH: "/tmp/opensteer-runner/registry.json",
    OPENSTEER_LOCAL_WORKSPACE_ROOT: "/tmp/opensteer-runner/workspaces",
    OPENSTEER_RUNNER_DATA_DIR: "/tmp/opensteer-runner",
    OPENSTEER_RUNNER_KIND: "local",
    OPENSTEER_RUNNER_NAME: "Alex's Mac",
  };
}

describe("runnerRuntimeVersion", () => {
  it("reports the Opensteer app version it ships in, and 0.0.0 on its own", () => {
    expect(runnerRuntimeVersion({ OPENSTEER_APP_VERSION: "0.1.430-insider" })).toBe(
      "0.1.430-insider",
    );
    expect(runnerRuntimeVersion({ OPENSTEER_APP_VERSION: " 0.1.430 " })).toBe("0.1.430");
    expect(runnerRuntimeVersion({})).toBe("0.0.0");
    expect(runnerRuntimeVersion({ OPENSTEER_APP_VERSION: "  " })).toBe("0.0.0");
    expect(runnerRuntimeVersion({ OPENSTEER_APP_VERSION: "1".repeat(121) })).toBe("0.0.0");
  });
});
