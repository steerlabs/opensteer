import { generateKeyPairSync } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createId, HarnessIdSchema } from "@opensteer/core";
import { HarnessRegistry, type HarnessDriver } from "@opensteer/harness";
import {
  RunnerBootIdSchema,
  RunnerConnectionIdSchema,
  RunnerConnectionLeaseIdSchema,
  type HostToRunnerMessage,
  type RunnerOperationalReport,
} from "@opensteer/protocol";
import {
  createHostTransport,
  providerContinuationIdentityProjector,
} from "@opensteer/runner-client";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { RunnerRuntime } from "./runtime.js";

const testNativeFsHelperBinary = fileURLToPath(
  new URL(
    `../../native-fs-helper/opensteer-native-fs${process.platform === "win32" ? ".exe" : ""}`,
    import.meta.url,
  ),
);

const testAgentSkills = {
  paths: {
    "opensteer:skills": "/runner/agent-skills/skills/skills",
    "opensteer:memory": "/runner/agent-skills/skills/memory",
    "opensteer:home-setup": "/runner/agent-skills/skills/home-setup",
    "opensteer:manager": "/runner/agent-skills/skills/manager",
    "opensteer:plugins": "/runner/agent-skills/skills/plugins",
    "opensteer:browser": "/runner/agent-skills/skills/browser",
    "opensteer:code": "/runner/agent-skills/skills/code",
    "opensteer:computer-use": "/runner/agent-skills/skills/computer-use",
    "opensteer:computers": "/runner/agent-skills/skills/computers",
    "opensteer:devices": "/runner/agent-skills/skills/devices",
    "opensteer:interface": "/runner/agent-skills/skills/interface",
    "opensteer:automations": "/runner/agent-skills/skills/automations",
    "opensteer:projects": "/runner/agent-skills/skills/projects",
  },
  rootPath: "/runner/agent-skills",
} as const;

const projectContinuationIdentity = providerContinuationIdentityProjector(
  generateKeyPairSync("ed25519").privateKey,
);

function createStubClaudeDriver(): HarnessDriver {
  return {
    accessModes: ["auto"],
    capabilities: {
      approvals: false,
      attachments: false,
      interruption: false,
      mcpImageContent: false,
      resume: false,
      steering: false,
      toolCalls: false,
      userInput: false,
    },
    configSchema: z.strictObject({}),
    create: async () => {
      throw new Error("Unexpected adapter creation");
    },
    kind: HarnessIdSchema.parse("claude"),
    sources: [
      {
        fields: [],
        kind: "first-party",
        label: "Claude",
        quota: "none",
        sourceId: "claude-code",
        stateKinds: ["isolated"],
      },
    ],
  };
}

function attachedFrame(): Extract<
  HostToRunnerMessage,
  { readonly type: "host.executions.attached" }
> {
  return {
    bootId: RunnerBootIdSchema.parse("rbt_00000000-0000-4000-8000-000000000001"),
    connectionGeneration: 1,
    connectionId: RunnerConnectionIdSchema.parse("rcn_00000000-0000-4000-8000-000000000001"),
    connectionLeaseId: RunnerConnectionLeaseIdSchema.parse(
      "rls_00000000-0000-4000-8000-000000000001",
    ),
    leaseMs: 30_000,
    results: [],
    runnerId: createId("runner"),
    type: "host.executions.attached",
  };
}

function createTestRuntime(root: string, privateStateDirectory: string, registry: HarnessRegistry) {
  return new RunnerRuntime({
    agentHome: {
      folder: async ({ path }) => path,
      prepare: async () => ({ instructions: undefined, path: root }),
    },
    agentSkills: testAgentSkills,
    bootId: "boot-driver-probe-test",
    browserHarnessExecutable: "/opt/opensteer/browser-harness",
    dataDirectory: root,
    deploymentShape: { kind: "personal" },
    environmentId: createId("environment"),
    harnesses: registry,
    hostTransport: createHostTransport({
      hostOrigin: new URL("http://127.0.0.1:1"),
      mode: "development",
    }),
    nativeFsHelperBinary: testNativeFsHelperBinary,
    nodeExecutable: process.execPath,
    privateStateDirectory,
    projectContinuationIdentity,
  });
}

describe("RunnerRuntime driver installation probes (M3 / M4)", () => {
  it("fences stale background Claude installation results and pending advertisements after failed foreground verification (M4)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-m4-fence-")));
    const privateStateDirectory = join(root, "private");
    await mkdir(privateStateDirectory, { recursive: true });
    const registry = new HarnessRegistry();
    registry.registerDriver(createStubClaudeDriver());
    const runtime = createTestRuntime(root, privateStateDirectory, registry);
    const published: RunnerOperationalReport[] = [];
    const sink = {
      send: async (message: RunnerOperationalReport) => {
        published.push(message);
      },
    };
    try {
      const staleBgStarted = Promise.withResolvers<AbortSignal | undefined>();
      const releaseStaleBg = Promise.withResolvers<{
        readonly descriptor: {
          readonly latestVersion: string | null;
          readonly scope: "all";
          readonly update: "available" | "unknown";
          readonly version: string;
        };
      }>();
      const installSpy = vi
        .spyOn(registry, "driverInstallation")
        .mockImplementationOnce((_kind, signal) => {
          staleBgStarted.resolve(signal);
          return releaseStaleBg.promise;
        });
      const versionSpy = vi
        .spyOn(registry, "driverLocalVersion")
        .mockResolvedValueOnce("2.1.300")
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined);

      // First discovery seeds version 2.1.300 and launches a slow background check.
      const first = await runtime.harnessDrivers();
      expect(first.find((d) => d.driverKind === "claude")?.installation?.version).toBe("2.1.300");
      const staleSignal = await staleBgStarted.promise;
      expect(staleSignal?.aborted).toBe(false);

      // Attach a live Host connection to verify no stale `runner.harness-installation` is published.
      await runtime.attach(attachedFrame(), sink);

      // Newer foreground verification fails (returns undefined) -> clears facts and aborts older background check.
      const second = await runtime.harnessDrivers();
      expect(second.find((d) => d.driverKind === "claude")?.installation).toBeUndefined();
      expect(staleSignal?.aborted).toBe(true);
      expect(installSpy).toHaveBeenCalledTimes(1);

      // Release the older background check with a stale descriptor anyway: must be fenced out.
      releaseStaleBg.resolve({
        descriptor: {
          latestVersion: "2.1.400",
          scope: "all",
          update: "available",
          version: "2.1.300",
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));

      const third = await runtime.harnessDrivers();
      expect(third.find((d) => d.driverKind === "claude")?.installation).toBeUndefined();
      expect(published.filter((m) => m.type === "runner.harness-installation")).toEqual([]);
      expect(versionSpy).toHaveBeenCalledTimes(3);
    } finally {
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("clears queued pending background advertisements when foreground verification fails before reconnect (M4)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-m4-replay-")));
    const privateStateDirectory = join(root, "private");
    await mkdir(privateStateDirectory, { recursive: true });
    const registry = new HarnessRegistry();
    registry.registerDriver(createStubClaudeDriver());
    const runtime = createTestRuntime(root, privateStateDirectory, registry);
    const published: RunnerOperationalReport[] = [];
    try {
      vi.spyOn(registry, "driverInstallation").mockResolvedValueOnce({
        descriptor: {
          latestVersion: "2.1.400",
          scope: "all",
          update: "available",
          version: "2.1.300",
        },
      });
      vi.spyOn(registry, "driverLocalVersion")
        .mockResolvedValueOnce("2.1.300")
        .mockResolvedValueOnce(undefined);

      // Background check completes while disconnected, queuing a pending advertisement.
      await runtime.harnessDrivers();
      await new Promise<void>((resolve) => setImmediate(resolve));

      // Before reconnecting, foreground verification fails -> clears both facts and pending advertisement.
      const cleared = await runtime.harnessDrivers();
      expect(cleared.find((d) => d.driverKind === "claude")?.installation).toBeUndefined();

      await runtime.attach(attachedFrame(), {
        send: async (message) => {
          published.push(message);
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(published.filter((m) => m.type === "runner.harness-installation")).toEqual([]);
    } finally {
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("drains aborted foreground and superseded background Claude installation probes on close() (M3)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-m3-drain-")));
    const privateStateDirectory = join(root, "private");
    await mkdir(privateStateDirectory, { recursive: true });
    const registry = new HarnessRegistry();
    registry.registerDriver(createStubClaudeDriver());
    const runtime = createTestRuntime(root, privateStateDirectory, registry);
    try {
      const probeStarted = Promise.withResolvers<AbortSignal | undefined>();
      const releaseProbe = Promise.withResolvers<string | undefined>();
      vi.spyOn(registry, "driverLocalVersion").mockImplementationOnce((_kind, signal) => {
        probeStarted.resolve(signal);
        return releaseProbe.promise;
      });

      const foregroundCall = runtime.harnessDrivers();
      const probeSignal = await probeStarted.promise;
      expect(probeSignal?.aborted).toBe(false);

      let closeFinished = false;
      const closing = runtime.close().then(() => {
        closeFinished = true;
      });
      await vi.waitFor(() => expect(probeSignal?.aborted).toBe(true));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closeFinished).toBe(false);

      releaseProbe.resolve(undefined);
      await Promise.all([closing, foregroundCall]);
      expect(closeFinished).toBe(true);
    } finally {
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("does not replay an older pending Claude advertisement after an external upgrade advances generation (M4)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-m4-upgrade-")));
    const privateStateDirectory = join(root, "private");
    await mkdir(privateStateDirectory, { recursive: true });
    const registry = new HarnessRegistry();
    registry.registerDriver(createStubClaudeDriver());
    const runtime = createTestRuntime(root, privateStateDirectory, registry);
    const published: RunnerOperationalReport[] = [];
    const secondBg = Promise.withResolvers<undefined>();
    try {
      vi.spyOn(registry, "driverInstallation")
        .mockResolvedValueOnce({
          descriptor: {
            latestVersion: "2.1.400",
            scope: "all",
            update: "available",
            version: "2.1.300",
          },
        })
        .mockImplementationOnce(() => secondBg.promise);
      vi.spyOn(registry, "driverLocalVersion")
        .mockResolvedValueOnce("2.1.300")
        .mockResolvedValueOnce("2.1.400");

      // Gen 1 background check queues pending 2.1.300 advertisement while disconnected.
      await runtime.harnessDrivers();
      await new Promise<void>((resolve) => setImmediate(resolve));

      // External upgrade to 2.1.400 advances generation and must clear the stale 2.1.300 pending replay.
      const upgraded = await runtime.harnessDrivers();
      expect(upgraded.find((d) => d.driverKind === "claude")?.installation?.version).toBe(
        "2.1.400",
      );

      await runtime.attach(attachedFrame(), {
        send: async (message) => {
          published.push(message);
        },
      });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(published.filter((m) => m.type === "runner.harness-installation")).toEqual([]);
      secondBg.resolve(undefined);
    } finally {
      secondBg.resolve(undefined);
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("prevents a superseded slow foreground Claude probe from launching a background refresh under a newer failed generation (M4)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-m4-fg-race-")));
    const privateStateDirectory = join(root, "private");
    await mkdir(privateStateDirectory, { recursive: true });
    const registry = new HarnessRegistry();
    registry.registerDriver(createStubClaudeDriver());
    const runtime = createTestRuntime(root, privateStateDirectory, registry);
    const slowFirstStarted = Promise.withResolvers<void>();
    const releaseSlowFirst = Promise.withResolvers<string | undefined>();
    try {
      const installSpy = vi.spyOn(registry, "driverInstallation").mockResolvedValue({
        descriptor: {
          latestVersion: "2.1.400",
          scope: "all",
          update: "available",
          version: "2.1.300",
        },
      });
      vi.spyOn(registry, "driverLocalVersion")
        .mockImplementationOnce(() => {
          slowFirstStarted.resolve();
          return releaseSlowFirst.promise;
        })
        .mockResolvedValueOnce(undefined)
        .mockResolvedValueOnce(undefined);

      // Call #1 starts slow foreground probe under generation 1.
      const firstCall = runtime.harnessDrivers();
      await slowFirstStarted.promise;

      // Call #2 supersedes generation -> 2, fails local version check, clears facts.
      const second = await runtime.harnessDrivers();
      expect(second.find((d) => d.driverKind === "claude")?.installation).toBeUndefined();

      // Now slow Call #1 resolves with stale version 2.1.300: must NOT launch background refresh under gen 2.
      releaseSlowFirst.resolve("2.1.300");
      await firstCall;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(installSpy).not.toHaveBeenCalled();
      const third = await runtime.harnessDrivers();
      expect(third.find((d) => d.driverKind === "claude")?.installation).toBeUndefined();
    } finally {
      releaseSlowFirst.resolve(undefined);
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("resets obsolete update metadata when an external Claude upgrade changes the local version (M4)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-runtime-m4-meta-")));
    const privateStateDirectory = join(root, "private");
    await mkdir(privateStateDirectory, { recursive: true });
    const registry = new HarnessRegistry();
    registry.registerDriver(createStubClaudeDriver());
    const runtime = createTestRuntime(root, privateStateDirectory, registry);
    try {
      vi.spyOn(registry, "driverInstallation")
        .mockResolvedValueOnce({
          descriptor: {
            detail: "Update available",
            latestVersion: "2.1.400",
            manualCommand: "npm install -g @anthropic-ai/claude-code@latest",
            scope: "all",
            update: "available",
            version: "2.1.300",
          },
        })
        // Simulate a failed/unavailable background lookup after the external upgrade.
        .mockResolvedValueOnce(undefined);
      vi.spyOn(registry, "driverLocalVersion")
        .mockResolvedValueOnce("2.1.300")
        .mockResolvedValueOnce("2.1.400")
        .mockResolvedValueOnce("2.1.400");

      // Seed 2.1.300 and let its background check populate update metadata (`update: "available"`).
      await runtime.harnessDrivers();
      await new Promise<void>((resolve) => setImmediate(resolve));

      // External upgrade to 2.1.400 must immediately reset obsolete update metadata.
      const upgraded = await runtime.harnessDrivers();
      const upgradedInstallation = upgraded.find((d) => d.driverKind === "claude")?.installation;
      expect(upgradedInstallation).toEqual({
        latestVersion: null,
        scope: "all",
        update: "unknown",
        version: "2.1.400",
      });

      // Even after the failed background lookup settles, obsolete metadata never reappears.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const settled = await runtime.harnessDrivers();
      expect(settled.find((d) => d.driverKind === "claude")?.installation).toEqual({
        latestVersion: null,
        scope: "all",
        update: "unknown",
        version: "2.1.400",
      });
    } finally {
      await runtime.close();
      await rm(root, { force: true, recursive: true });
    }
  });
});
