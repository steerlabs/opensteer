import { createId } from "@opensteer/core";
import {
  RunnerCommandSchema,
  RunnerConnectionFenceSchema,
  type RunnerOperationalReport,
} from "@opensteer/protocol";
import { FileRunnerIdentityStore } from "@opensteer/runner-client";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ReconnectingHostConnection } from "./host/host-connection.js";
import { runRunnerDaemon } from "./main.js";
import { BackgroundWork } from "./runtime/background-work.js";
import { holdDesktopRunnerIdle, type DesktopRunnerReady } from "./runtime/desktop-control.js";
import { ExecutionContainment } from "./runtime/execution-containment.js";
import { RunnerRuntime } from "./runtime/runtime.js";

const directories: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

it("enforces desktop background-update holds for background work, ignores watches, and honors hold levels", async () => {
  const directory = await temporaryDirectory();
  let ready: DesktopRunnerReady | undefined;

  // Whether earlier starts ended is not the question here.
  vi.spyOn(ExecutionContainment.prototype, "reapEarlierBoots").mockResolvedValue("proven");
  const backgroundCanRestart = vi
    .spyOn(BackgroundWork.prototype, "canRestart")
    .mockReturnValue(false);
  const backgroundHoldsComputer = vi
    .spyOn(BackgroundWork.prototype, "holdsComputer")
    .mockReturnValue(false);
  const watches = vi.spyOn(RunnerRuntime.prototype, "activeWatchActivationIds").mockReturnValue([]);

  vi.spyOn(ReconnectingHostConnection.prototype, "run").mockImplementationOnce(async () => {
    if (!ready) throw new Error("Expected desktop Runner control endpoint to start first.");

    // A quiet server holds ordinary updates, but lets a post-wait "quiet" hold proceed.
    const heldWhileServerRuns = await holdDesktopRunnerIdle(ready);
    try {
      expect(heldWhileServerRuns).toBeNull();
    } finally {
      await heldWhileServerRuns?.release();
    }

    const heldForServerAfterWait = await holdDesktopRunnerIdle(ready, "quiet");
    try {
      expect(heldForServerAfterWait).not.toBeNull();
    } finally {
      await heldForServerAfterWait?.release();
    }

    // An active background job holds both ordinary and "quiet" holds, while "any" proceeds.
    backgroundHoldsComputer.mockReturnValue(true);
    const heldWhileJobRuns = await holdDesktopRunnerIdle(ready, "quiet");
    try {
      expect(heldWhileJobRuns).toBeNull();
    } finally {
      await heldWhileJobRuns?.release();
    }

    const heldWhenUrgentOrPastGrace = await holdDesktopRunnerIdle(ready, "any");
    try {
      expect(heldWhenUrgentOrPastGrace).not.toBeNull();
    } finally {
      await heldWhenUrgentOrPastGrace?.release();
    }

    // Watching automations restart on their own and never hold a desktop background update.
    backgroundHoldsComputer.mockReturnValue(false);
    backgroundCanRestart.mockReturnValue(true);
    watches.mockReturnValue([createId("triggerWatchActivation")]);
    const heldWhileWatchActive = await holdDesktopRunnerIdle(ready);
    try {
      expect(heldWhileWatchActive).not.toBeNull();
    } finally {
      await heldWhileWatchActive?.release();
    }
  });

  await runRunnerDaemon(
    {
      OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
      OPENSTEER_HOST_URL: "http://127.0.0.1:4400",
      OPENSTEER_LOCAL_WORKSPACE_REGISTRY_PATH: join(directory, "registry.json"),
      OPENSTEER_LOCAL_WORKSPACE_ROOT: join(directory, "workspaces"),
      OPENSTEER_NODE_EXECUTABLE: process.execPath,
      OPENSTEER_RUNNER_DATA_DIR: directory,
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
      OPENSTEER_RUNNER_KIND: "local",
      OPENSTEER_RUNNER_MODULES: "agents",
      OPENSTEER_RUNNER_NAME: "Cupboard Mac mini",
    },
    undefined,
    {
      onStarted: (control) => {
        ready = control;
      },
    },
  );
});

it("holds every background update while the Home has yet to hear that something ended", async () => {
  const directory = await temporaryDirectory();
  let ready: DesktopRunnerReady | undefined;
  vi.spyOn(ExecutionContainment.prototype, "reapEarlierBoots").mockResolvedValue("proven");
  vi.spyOn(ExecutionContainment.prototype, "terminate").mockResolvedValue("proven");
  const idle = vi.spyOn(RunnerRuntime.prototype, "idleForUpdate");
  const background = vi.spyOn(BackgroundWork.prototype, "holdsComputer");
  const checked = vi.fn();

  vi.spyOn(ReconnectingHostConnection.prototype, "run").mockImplementationOnce(async () => {
    if (!ready) throw new Error("Expected desktop Runner control endpoint to start first.");
    const holds = async (level: Parameters<typeof holdDesktopRunnerIdle>[1]) => {
      const held = await holdDesktopRunnerIdle(ready!, level);
      await held?.release();
      return held !== null;
    };
    expect(await holds("quiet")).toBe(true);
    const runtime = idle.mock.contexts[0] as RunnerRuntime;
    const { environmentId } = await new FileRunnerIdentityStore({
      dataDirectory: directory,
    }).loadOrCreate();

    // A script ends while this computer is away from its Home.
    const anchorThreadId = createId("thread");
    const occurrenceId = createId("triggerOccurrence");
    const revisionId = createId("triggerRevision");
    const triggerId = createId("trigger");
    await runtime.handleCommand(
      RunnerCommandSchema.parse({
        type: "trigger.execute",
        commandId: createId("command"),
        correlationId: "update-hold-test",
        environmentId,
        workspace: {
          kind: "agent-home",
          folder: { computerId: createId("runner"), path: join(directory, "workspaces") },
        },
        context: {
          anchorThreadId,
          browserCdp: null,
          event: {
            id: occurrenceId,
            payload: {},
            receivedAt: new Date().toISOString(),
            source: { kind: "manual" },
            trigger: { anchorThreadId, id: triggerId, revisionId },
          },
          executionGeneration: 1,
          mcp: { token: "update-hold-token" },
          occurrenceId,
          revisionId,
          script: { interpreter: null, text: "process.exit(0)" },
          triggerId,
        },
      }),
      { send: async () => undefined },
    );
    await vi.waitFor(() => expect(runtime.idleForUpdate()).toBe(true), { timeout: 20_000 });

    expect(await holds("none")).toBe(false);
    expect(await holds("quiet")).toBe(false);
    expect(await holds("any")).toBe(false);
    // A Home that refuses this version will never hear of it.
    expect(await holds("refused")).toBe(true);

    runtime.acknowledge([], [{ occurrenceId, executionGeneration: 1 }]);
    expect(await holds("quiet")).toBe(true);

    // So does a job an agent left running, whose end is then told on the next connection.
    runtime.setHostBackgroundWork(true);
    const work = background.mock.contexts[0] as BackgroundWork;
    const publish = work.bind(
      "scope",
      { threadId: createId("thread"), runId: createId("run") },
      String,
    );
    publish({ type: "running", id: "job", kind: "command", label: "cargo build" });
    publish({ type: "ended", id: "job", outcome: "completed", wake: "build finished" });
    expect(await holds("quiet")).toBe(false);
    expect(await holds("any")).toBe(false);
    expect(await holds("refused")).toBe(true);

    const told: RunnerOperationalReport[] = [];
    const fence = RunnerConnectionFenceSchema.parse({
      bootId: `rbt_${randomUUID()}`,
      connectionGeneration: 1,
      connectionId: `rcn_${randomUUID()}`,
      connectionLeaseId: `rls_${randomUUID()}`,
      runnerId: createId("runner"),
    });
    await runtime.attach(
      { ...fence, type: "host.executions.attached", leaseMs: 60_000, results: [] },
      { send: async (message) => void told.push(message) },
    );
    const report = told.find((message) => message.type === "runner.background-report");
    expect(report).toMatchObject({ text: "build finished", wakes: true });
    // Sent is not heard yet.
    expect(await holds("quiet")).toBe(false);
    runtime.acknowledgeBackgroundReport(report!.reportId);
    expect(await holds("quiet")).toBe(true);
    checked();
  });

  await runRunnerDaemon(
    {
      OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
      OPENSTEER_HOST_URL: "http://127.0.0.1:4400",
      OPENSTEER_LOCAL_WORKSPACE_REGISTRY_PATH: join(directory, "registry.json"),
      OPENSTEER_LOCAL_WORKSPACE_ROOT: join(directory, "workspaces"),
      OPENSTEER_NODE_EXECUTABLE: process.execPath,
      OPENSTEER_RUNNER_DATA_DIR: directory,
      OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
      OPENSTEER_RUNNER_KIND: "local",
      OPENSTEER_RUNNER_MODULES: "agents",
      OPENSTEER_RUNNER_NAME: "Cupboard Mac mini",
    },
    undefined,
    {
      onStarted: (control) => {
        ready = control;
      },
    },
  );
  expect(checked).toHaveBeenCalledOnce();
});

it.runIf(process.platform === "linux")(
  "leaves what tasks left running on a Cloud Computer to its own look at what really works",
  async () => {
    const directory = await temporaryDirectory();
    let ready: DesktopRunnerReady | undefined;
    vi.spyOn(ExecutionContainment.prototype, "reapEarlierBoots").mockResolvedValue("proven");
    vi.spyOn(ExecutionContainment.prototype, "terminate").mockResolvedValue("proven");
    vi.spyOn(BackgroundWork.prototype, "canRestart").mockReturnValue(false);
    vi.spyOn(BackgroundWork.prototype, "holdsComputer").mockReturnValue(true);
    vi.spyOn(RunnerRuntime.prototype, "runsQuietMs").mockReturnValue(30_000);
    const runs = vi.spyOn(RunnerRuntime.prototype, "executionLeaseRunIds").mockReturnValue([]);
    const checked = vi.fn();
    vi.spyOn(ReconnectingHostConnection.prototype, "run").mockImplementationOnce(async () => {
      const left = await holdDesktopRunnerIdle(ready!);
      expect(left).not.toBeNull();
      await left?.release();
      // A task at work holds it as ever.
      runs.mockReturnValue([createId("run")]);
      expect(await holdDesktopRunnerIdle(ready!)).toBeNull();
      checked();
    });
    await runRunnerDaemon(
      {
        OPENSTEER_COMPUTER_USE_BRIDGE_URL: undefined,
        OPENSTEER_HOST_URL: "http://127.0.0.1:4400",
        OPENSTEER_LOCAL_WORKSPACE_REGISTRY_PATH: join(directory, "registry.json"),
        OPENSTEER_LOCAL_WORKSPACE_ROOT: join(directory, "workspaces"),
        OPENSTEER_NODE_EXECUTABLE: process.execPath,
        OPENSTEER_RUNNER_DATA_DIR: directory,
        OPENSTEER_RUNNER_ENROLLMENT_TOKEN: "s".repeat(32),
        OPENSTEER_RUNNER_KIND: "local",
        OPENSTEER_RUNNER_MODULES: "agents",
        OPENSTEER_RUNNER_NAME: "Cloud Computer",
        OPENSTEER_RUNNER_WORKSPACE_MODE: "pcc",
      },
      undefined,
      {
        onStarted: (control) => {
          ready = control;
        },
      },
    );
    expect(checked).toHaveBeenCalledOnce();
  },
);

it("distinguishes a port-listening server from an active background job", () => {
  const tracker = new BackgroundWork(() => undefined);
  const binding = { threadId: createId("thread"), runId: createId("run") };
  try {
    const publish = tracker.bind("scope", binding, String);
    tracker.listen("scope", 8080, async () => 8080);
    expect(tracker.canRestart()).toBe(false);
    expect(tracker.holdsComputer(true)).toBe(true);
    expect(tracker.holdsComputer(false)).toBe(false);

    publish({ type: "running", id: "job", kind: "command", label: "cargo build" });
    expect(tracker.holdsComputer(false)).toBe(true);

    publish({ type: "ended", id: "job", outcome: "completed", wake: "build finished" });
    expect(tracker.holdsComputer(false)).toBe(false);
  } finally {
    tracker.close();
  }
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-desktop-update-hold-"));
  directories.push(directory);
  return directory;
}
