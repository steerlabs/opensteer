import {
  createTask,
  send,
  startRunner,
  type StartedRunner,
} from "./recording-runner.test-support.js";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  createId,
  ModelIdSchema,
  ModelProviderIdSchema,
  type RunId,
  type ThreadId,
} from "@opensteer/core";
import { cloneTestDatabase } from "@opensteer/database/test-support/database";
import { type RunnerAgentInstructionsReport, type RunnerCommand } from "@opensteer/protocol";
import { expect, it, vi } from "vitest";
import { parse } from "yaml";
import { z } from "zod";
import {
  configurePersonalRemoteAccess,
  enrollmentToken,
  startMachineAccessWireHost,
  type MachineAccessWireHost,
} from "../runtime/machine-access-protocol.test-support.js";

const executeFile = promisify(execFile);

/**
 * A task on a computer that is not the Home computer, end to end: a real Host on PostgreSQL, the
 * Home's own Runner (with its shell module) and a second computer's Runner, both the production
 * Runner runtime over the production Host connection. Only the engine is a fake, which records what
 * it was started with and executes a real `ssh` command over the Run's Opensteer SSH tunnel.
 *
 * It proves: a task the person creates on the second computer has its Runs dispatched there and
 * started; each start command carries `workspace.kind = "away"` with the exact text of the Home's
 * AGENTS.md, read live from the Home's Runner over the file channel (a change between two Runs is
 * seen by the second); the engine works in that computer's account home with those instructions
 * and nothing of the person's is written there; the away Run's machine list names the Home
 * computer with `home: true` and its Agent home path, the rendered notice tells the agent where
 * Agent home lives, and a real `ssh main-computer cat <agentHome>/AGENTS.md` from inside the away
 * Run reads the file back over Opensteer SSH; the Run's events are committed to PostgreSQL and
 * the task reads like any other.
 */
it("runs a task on another computer in its own home with the Home's AGENTS.md read live and reachable over SSH", async () => {
  const database = await cloneTestDatabase("host");
  const root = await realpath(await mkdtemp(join(tmpdir(), "away-workspace-")));
  const runners: StartedRunner[] = [];
  let host: MachineAccessWireHost | undefined;
  try {
    // Use the shipped Runner environment. A developer's login shell can hide
    // a missing SHELL when the service starts in a container without one.
    const recipe = parse(await readFile("deploy/home/compose.yaml", "utf8"));
    vi.stubEnv("SHELL", z.string().startsWith("/").parse(recipe.services.runner.environment.SHELL));
    host = await startMachineAccessWireHost(database.url, { manualRunner: true });
    const agentHomePath = host.agentHome.path;

    // The Home's own Runner: it holds Agent home, answers the Host's reads of it, and serves SSH.
    const home = await startRunner(host, {
      dataDirectory: join(root, "home-runner"),
      environmentId: host.config.personal!.environmentId,
      kind: "main",
      name: "Home computer",
      runnerId: host.hostingComputerId,
      shell: true,
      token: host.hostingRunnerEnrollmentToken,
    });
    runners.push(home);
    await vi.waitFor(
      async () => {
        const reported = await host!.store.database
          .selectFrom("personalSettings")
          .select("agentHomeComputerId")
          .executeTakeFirst();
        if (reported?.agentHomeComputerId !== host!.hostingComputerId)
          throw new Error("Agent home not settled");
        await readdir(agentHomePath);
      },
      { timeout: 15_000 },
    );

    // A second computer the person connects: it runs tasks.
    await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "private",
      routeOrigin: "https://personal.away-workspace.test",
    });
    const laptopDataDirectory = join(root, "laptop-runner");
    const awayWorkspace = join(laptopDataDirectory, "workspace");
    const laptopEnvironmentId = createId("environment");
    const laptopRunnerId = createId("runner");
    const sshReads: string[] = [];
    const laptop = await startRunner(host, {
      dataDirectory: laptopDataDirectory,
      environmentId: laptopEnvironmentId,
      kind: "local",
      machineAccess: true,
      name: "Laptop",
      onExecute: async (context) => {
        if (process.platform === "win32") return;
        const { stdout } = await executeFile(
          "/bin/sh",
          // The Home's alias is its device's name, which its enrollment gives: "Main computer".
          ["-c", 'ssh main-computer cat "$1"', "_", join(agentHomePath, "AGENTS.md")],
          {
            encoding: "utf8",
            env: { ...context.environment },
            timeout: 15_000,
          },
        ).catch((error: unknown) => {
          // Say what the Run was told it can reach, so a failed step names its cause.
          throw new Error(
            `ssh to the Home failed: ${String(error)}\nNotice: ${context.machineAccessNotice}`,
          );
        });
        sshReads.push(stdout);
      },
      runnerId: laptopRunnerId,
      token: await enrollmentToken(host, {
        allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
        idempotencyKey: "away-laptop",
        name: "Laptop",
      }),
    });
    runners.push(laptop);
    // Wait until the laptop's engine is ready and the Home's shell module is online and reachable.
    const harnessInstanceId = await vi.waitFor(
      async () => {
        const harness = (
          await host!.store.listHarnessInstances({ environmentIds: [laptopEnvironmentId] })
        ).find((row) => row.driverKind === "native");
        const catalog = harness
          ? await host!.store.getHarnessCatalog(laptopEnvironmentId, harness.id)
          : null;
        if (!harness || catalog?.status !== "ready") throw new Error("Laptop engine not ready");
        const reachable = await host!.store.listReachableMachines(host!.ownerId, laptopRunnerId);
        if (!reachable.some((machine) => machine.runnerId === host!.hostingComputerId))
          throw new Error("Home not yet reachable over SSH");
        const machines = await host!.api["machines.list"]({});
        const homeMachine = machines.ok
          ? machines.data.machines.find((m) => m.selfRunnerId === host!.hostingComputerId)
          : undefined;
        if (homeMachine?.modules.shell?.readiness !== "ready")
          throw new Error("Home shell module not ready");
        return harness.id;
      },
      { timeout: 25_000 },
    );

    // The person creates the task on the laptop, through the same door as their app.
    const created = await host.api["commands.dispatch"]({
      environmentId: laptopEnvironmentId,
      harnessInstanceId,
      idempotencyKey: "away-task",
      modelSelection: {
        modelId: ModelIdSchema.parse("test-model"),
        options: {},
        providerId: ModelProviderIdSchema.parse("native"),
      },
      title: "Away task",
      type: "thread.create",
    });
    if (!created.ok || created.data.type !== "thread.create")
      throw new Error(`Task creation failed: ${JSON.stringify(created)}`);
    const threadId = created.data.thread.id;

    await writeFile(join(agentHomePath, "AGENTS.md"), "# Home rules\nVersion one ✓\n");
    const first = await turn(host, laptop, threadId, "First message");
    await writeFile(join(agentHomePath, "AGENTS.md"), "# Home rules\nVersion two\n");
    const second = await turn(host, laptop, threadId, "Second message");

    for (const [run, text] of [
      [first, "# Home rules\nVersion one ✓\n"],
      [second, "# Home rules\nVersion two\n"],
    ] as const) {
      // Dispatched to the laptop, which started it.
      expect(run.command.environmentId).toBe(laptopEnvironmentId);
      // The start command carries the Home's AGENTS.md exactly, read when the Run was dispatched.
      expect(run.command.workspace).toEqual({ kind: "away", instructions: text });
      // The away Run's machine list marks the Home computer with `home: true` and its Agent home path.
      expect(run.command.context.machineAccess.callerIsHome).toBe(false);
      expect(run.command.context.machineAccess.machines).toContainEqual(
        expect.objectContaining({
          agentHomePath,
          alias: "main-computer",
          home: true,
          runnerId: host.hostingComputerId,
          status: "online",
        }),
      );
      expect(run.context.machineAccessNotice).toContain(
        `This Run works in a working folder on this computer. The Agent home (AGENTS.md, memory/, skills/, the person's files, published apps) is ${agentHomePath} on main-computer: read and write it there over ssh.`,
      );
      // The engine works in the laptop's away workspace with those instructions, as on the Home.
      expect(run.context.workspacePath).toBe(awayWorkspace);
      expect(run.context.writableRoots).toEqual([awayWorkspace]);
      expect(run.context.instructions).toBe(
        `Instructions from AGENTS.md in Agent home on the Home computer:\n${text}`,
      );
      expect(run.context.personalContext).toBe(true);
    }
    if (process.platform !== "win32") {
      // Real SSH from inside each away Run returned the live AGENTS.md from the Home's Agent home.
      expect(sshReads).toEqual(["# Home rules\nVersion one ✓\n", "# Home rules\nVersion two\n"]);
    }
    // The Home's Runner was never sent the laptop's Runs.
    expect(home.commands.filter((command) => command.type === "run.execute")).toEqual([]);
    // Nothing of the person's was written to the laptop's workspace.
    expect(await readdir(awayWorkspace)).toEqual([]);

    // Its events are the Home's, in PostgreSQL, and the task reads like any other.
    const runs = await host.store.database
      .selectFrom("runs")
      .select(["id", "status", "environmentId"])
      .where("threadId", "=", threadId)
      .orderBy("createdAt", "asc")
      .execute();
    expect(runs.map(({ status, environmentId }) => ({ status, environmentId }))).toEqual([
      { status: "completed", environmentId: laptopEnvironmentId },
      { status: "completed", environmentId: laptopEnvironmentId },
    ]);
    const messages = await host.api["thread.messages.list"]({ threadId, limit: 100 });
    if (!messages.ok) throw new Error(messages.error.message);
    expect(
      messages.data.messages
        .filter((message) => message.kind === "assistant")
        .flatMap((message) => message.content)
        .map((part) => ("text" in part ? part.text : null)),
    ).toEqual(["Done on the laptop: First message", "Done on the laptop: Second message"]);

    // A relative task folder is rejected on an away computer (Agent home lives only on Home).
    const relativeOnAway = await host.api["commands.dispatch"]({
      environmentId: laptopEnvironmentId,
      folder: "taxes-2026",
      harnessInstanceId,
      idempotencyKey: "away-relative-folder",
      modelSelection: {
        modelId: ModelIdSchema.parse("test-model"),
        options: {},
        providerId: ModelProviderIdSchema.parse("native"),
      },
      title: "Relative folder on away",
      type: "thread.create",
    });
    expect(relativeOnAway).toMatchObject({
      ok: false,
      error: {
        code: "bad_request",
        message: "A folder given by a relative path works only on the main computer",
      },
    });

    // An absolute task folder on an away computer works in that folder and stacks Home + folder AGENTS.md.
    const remoteRepo = join(root, "laptop-repo");
    await mkdir(remoteRepo);
    await writeFile(join(remoteRepo, "AGENTS.md"), "# Laptop repo rules\n");
    const absoluteOnAway = await host.api["commands.dispatch"]({
      accessMode: "full-access",
      environmentId: laptopEnvironmentId,
      folder: remoteRepo,
      harnessInstanceId,
      idempotencyKey: "away-absolute-folder",
      modelSelection: {
        modelId: ModelIdSchema.parse("test-model"),
        options: {},
        providerId: ModelProviderIdSchema.parse("native"),
      },
      title: "Absolute folder on away",
      type: "thread.create",
    });
    if (!absoluteOnAway.ok || absoluteOnAway.data.type !== "thread.create")
      throw new Error(`Away absolute-folder task failed: ${JSON.stringify(absoluteOnAway)}`);
    const folderTurn = await turn(
      host,
      laptop,
      absoluteOnAway.data.thread.id,
      "Inspect laptop repo",
    );
    expect(folderTurn.command.folder).toBe(remoteRepo);
    expect(folderTurn.context.workspacePath).toBe(remoteRepo);
    expect(folderTurn.context.writableRoots).toEqual([remoteRepo, awayWorkspace]);
    expect(folderTurn.context.instructions).toContain("# Home rules\nVersion two");
    expect(folderTurn.context.instructions).toContain("# Laptop repo rules");
  } finally {
    vi.unstubAllEnvs();
    for (const runner of runners.reverse()) await runner.stop();
    await host?.close().catch(() => undefined);
    await database.drop();
    await rm(root, { force: true, recursive: true });
  }
}, 90_000);

/**
 * One read of AGENTS.md, one set of rules: the Home's Runner reads it for a Run on the laptop with
 * the read a Run on the Home makes. A symlink inside Agent home gives both the same text; a file a
 * Run on the Home refuses fails the laptop's Run with the same cause. While the Home Runner
 * is offline, the laptop starts with the last reported file or fails with its reported error.
 */
it("reads AGENTS.md live and falls back to the last report while the Home is offline", async () => {
  const database = await cloneTestDatabase("host");
  const root = await realpath(await mkdtemp(join(tmpdir(), "away-instructions-")));
  const runners: StartedRunner[] = [];
  let host: MachineAccessWireHost | undefined;
  try {
    host = await startMachineAccessWireHost(database.url, { manualRunner: true });
    const agentHomePath = host.agentHome.path;
    const homeRunner = {
      dataDirectory: join(root, "home-runner"),
      environmentId: host.config.personal!.environmentId,
      kind: "main",
      name: "Home computer",
      runnerId: host.hostingComputerId,
      token: host.hostingRunnerEnrollmentToken,
    } as const;
    let home = await startRunner(host, homeRunner);
    runners.push(home);
    await vi.waitFor(
      async () => {
        const reported = await host!.store.database
          .selectFrom("personalSettings")
          .select("agentHomeComputerId")
          .executeTakeFirst();
        if (reported?.agentHomeComputerId !== host!.hostingComputerId)
          throw new Error("Agent home not settled");
        await readdir(agentHomePath);
      },
      { timeout: 15_000 },
    );
    await configurePersonalRemoteAccess(host, {
      schemaVersion: 1,
      mode: "private",
      routeOrigin: "https://personal.away-instructions.test",
    });
    const laptopEnvironmentId = createId("environment");
    const laptop = await startRunner(host, {
      dataDirectory: join(root, "laptop-runner"),
      environmentId: laptopEnvironmentId,
      kind: "local",
      name: "Laptop",
      runnerId: createId("runner"),
      token: await enrollmentToken(host, {
        allowedModules: ["agents", "browser", "integrations", "messaging", "shell"],
        idempotencyKey: "away-instructions-laptop",
        name: "Laptop",
      }),
    });
    runners.push(laptop);
    const awayTask = await createTask(host, laptopEnvironmentId, "Away task");
    const homeTask = await createTask(host, homeRunner.environmentId, "Home task");

    // A migrated home's AGENTS.md, a symlink inside Agent home: the same text on both computers.
    const agentsFile = join(agentHomePath, "AGENTS.md");
    await mkdir(join(agentHomePath, "Workspaces", "main"), { recursive: true });
    await writeFile(join(agentHomePath, "Workspaces", "main", "AGENTS.md"), "# Migrated rules\n");
    await rm(agentsFile, { force: true });
    await symlink("Workspaces/main/AGENTS.md", agentsFile);
    const body = (instructions: string | undefined) =>
      instructions?.split("\n").slice(1).join("\n");
    const away = await turn(host, laptop, awayTask, "Linked");
    const atHome = await turn(host, home, homeTask, "Linked at home");
    expect(away.command.workspace).toEqual({ kind: "away", instructions: "# Migrated rules\n" });
    expect(body(away.context.instructions)).toBe("# Migrated rules\n");
    expect(body(atHome.context.instructions)).toBe(body(away.context.instructions));

    // A file a Run on the Home refuses also fails the laptop's Run before it starts.
    const outside = join(root, "outside.md");
    await writeFile(outside, "outside Agent home");
    for (const [name, prepare] of [
      ["a symlink leaving Agent home", () => symlink(outside, agentsFile)],
      ["a directory", () => mkdir(agentsFile)],
      ["not UTF-8", () => writeFile(agentsFile, Buffer.from([0xff, 0xfe]))],
      ["too large", () => writeFile(agentsFile, "x".repeat(100 * 1024 + 1))],
    ] as const) {
      await rm(agentsFile, { force: true, recursive: true });
      await prepare();
      const started = laptop.contexts.length;
      const awayFailure = await failedTurn(host, awayTask, name);
      const homeFailure = await failedTurn(host, homeTask, `${name} at home`);
      expect(awayFailure.message, name).toBeTruthy();
      expect(awayFailure.message, name).toBe(
        homeFailure.message?.replace(/^Preparing workspace: /u, ""),
      );
      // Failed before anything started on the laptop, and once: its command is not pending.
      expect(laptop.contexts).toHaveLength(started);
      expect(awayFailure.commandStatus, name).not.toBe("pending");
    }
    const activeHost = host;
    const waitForSnapshot = (snapshot: RunnerAgentInstructionsReport["result"]) =>
      vi.waitFor(
        async () => {
          expect(
            await activeHost.store.getAgentHomeInstructions(
              activeHost.ownerId,
              activeHost.hostingComputerId,
            ),
          ).toEqual(snapshot);
        },
        { timeout: 10_000 },
      );
    const stopHome = async () => {
      await home.stop();
      runners.splice(runners.indexOf(home), 1);
      await vi.waitFor(
        async () => {
          const machines = await activeHost.api["machines.list"]({});
          expect(
            machines.ok &&
              machines.data.machines.find(
                (machine) => machine.selfRunnerId === activeHost.hostingComputerId,
              )?.status,
          ).toBe("offline");
        },
        { timeout: 10_000 },
      );
    };
    const restartHome = async () => {
      home = await startRunner(activeHost, homeRunner);
      runners.push(home);
    };

    await waitForSnapshot({
      status: "unusable",
      message: "Agent home instructions file is too large",
    });
    await stopHome();
    await writeFile(agentsFile, "# Home rules\n");
    const failure = await failedTurn(host, awayTask, "Offline with an unusable snapshot");
    expect(failure.message).toBe("Agent home instructions file is too large");
    expect(failure.commandStatus).not.toBe("pending");

    await restartHome();
    await waitForSnapshot({ status: "present", text: "# Home rules\n" });
    await stopHome();
    await writeFile(agentsFile, "# Changed while offline\n");
    const offline = await turn(host, laptop, awayTask, "While the Home is offline");
    expect(offline.command.workspace).toEqual({ kind: "away", instructions: "# Home rules\n" });
    expect(body(offline.context.instructions)).toBe("# Home rules\n");

    await restartHome();
    await waitForSnapshot({ status: "present", text: "# Changed while offline\n" });
    const online = await turn(host, laptop, awayTask, "After the Home reconnects");
    expect(body(online.context.instructions)).toBe("# Changed while offline\n");
  } finally {
    for (const runner of runners.reverse()) await runner.stop();
    await host?.close().catch(() => undefined);
    await database.drop();
    await rm(root, { force: true, recursive: true });
  }
}, 150_000);

/** Sends one message and waits for its Run to complete; returns what the laptop was sent. */
async function turn(
  host: MachineAccessWireHost,
  laptop: StartedRunner,
  threadId: ThreadId,
  text: string,
) {
  const started = laptop.contexts.length;
  const sent = await host.api["commands.dispatch"]({
    content: [{ text, type: "text" }],
    delivery: "queue",
    idempotencyKey: randomUUID(),
    threadId,
    type: "thread.sendMessage",
  });
  if (!sent.ok || sent.data.type !== "thread.sendMessage")
    throw new Error(`Send failed: ${JSON.stringify(sent)}`);
  const runId = sent.data.run?.id;
  if (!runId) throw new Error("No Run was queued");
  await vi.waitFor(
    async () => {
      const run = await host.store.database
        .selectFrom("runs")
        .select(["status", "failure"])
        .where("id", "=", runId)
        .executeTakeFirstOrThrow();
      if (run.status === "failed") throw new Error(`Run failed: ${JSON.stringify(run.failure)}`);
      if (run.status !== "completed") throw new Error(`Run is ${run.status}`);
    },
    { interval: 50, timeout: 20_000 },
  );
  const command = laptop.commands.findLast(
    (candidate): candidate is Extract<RunnerCommand, { type: "run.execute" }> =>
      candidate.type === "run.execute" && candidate.context.runId === runId,
  );
  if (!command) throw new Error("The laptop was never sent this Run");
  expect(laptop.contexts).toHaveLength(started + 1);
  return { command, context: laptop.contexts.at(-1)! };
}

function runRow(host: MachineAccessWireHost, runId: RunId) {
  return host.store.database
    .selectFrom("runs")
    .select(["status", "failure"])
    .where("id", "=", runId)
    .executeTakeFirstOrThrow();
}

/** Sends one message and waits for its Run to fail; returns its failure and its command's state. */
async function failedTurn(host: MachineAccessWireHost, threadId: ThreadId, text: string) {
  const runId = await send(host, threadId, text);
  const message = await vi.waitFor(
    async () => {
      const run = await runRow(host, runId);
      if (run.status !== "failed") throw new Error(`Run is ${run.status}`);
      return run.failure?.message;
    },
    { interval: 50, timeout: 20_000 },
  );
  const command = await host.store.database
    .selectFrom("commands")
    .select("status")
    .where("runId", "=", runId)
    .executeTakeFirst();
  return { message, commandStatus: command?.status };
}
