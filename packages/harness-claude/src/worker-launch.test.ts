import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  resetSignInRenewalsForTest,
  runningSupervisedProcesses,
  signInRenewalAbandonMs,
  signInRenewalsUnderWay,
  type WorkerEngine,
} from "@opensteer/harness";
import { join } from "node:path";
import type { Options } from "@anthropic-ai/claude-agent-sdk";
import { expect, it, vi, type Mock } from "vitest";
import { claudeWorkerLaunch } from "./claude-driver.js";
import { readClaudeSignIn } from "./worker-sign-in.js";

const engine: WorkerEngine = {
  name: "Claude Code",
  executable: "claude",
  revision: 1,
  version: async () => "9.9.9",
  examine: async () => ({ outcome: "passed" }),
};
const verdicts = (placeable = true) => ({
  placeable: vi.fn(async (_engine: WorkerEngine) => placeable),
  distrust: vi.fn(),
});

/** The SDK's start of Claude, which renews when `effect` says so. */
function fakeStartup(effect: () => Promise<void> = async () => undefined) {
  const started: { options: Options; close: Mock<() => void> }[] = [];
  const startup = vi.fn(async ({ options }: { options: Options }) => {
    const close = vi.fn(() => undefined);
    started.push({ options, close });
    await effect();
    return { close };
  });
  return { startup, started };
}

it("uses only the isolated API key and shares Claude transcripts", async () => {
  const home = await mkdtemp(join(tmpdir(), "worker-claude-"));
  try {
    const providerState = {
      kind: "isolated" as const,
      continuationKey: "test",
      profileDirectory: home,
      providerHomeDirectory: home,
      privateStateRoot: home,
      store: { id: "test", directory: home },
    };
    const context = {
      environment: {
        HOME: home,
        ANTHROPIC_API_KEY: "unrelated",
        CLAUDE_CODE_OAUTH_TOKEN: "ordinary",
        CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "refresh",
      },
      providerState,
      personalContext: true,
      engineVerdicts: verdicts(),
    };
    const confirmed = { engine, sdk: { query: vi.fn() } };
    expect(await claudeWorkerLaunch(context, "claude", confirmed)).toBeUndefined();
    await writeFile(join(home, ".opensteer-anthropic-api-key"), "api-key", { mode: 0o600 });
    expect(await claudeWorkerLaunch(context, "claude", confirmed)).toEqual({
      credentials: { ANTHROPIC_API_KEY: "api-key" },
      executable: "claude",
      homeVariable: "CLAUDE_CONFIG_DIR",
      store: home,
      links: ["projects", "file-history", "tasks", "plans"],
    });
    expect(
      await claudeWorkerLaunch(
        {
          ...context,
          providerState: { ...providerState, kind: "ambient", providerHomeDirectory: undefined },
        },
        "claude",
        confirmed,
      ),
    ).toBeUndefined();
    // Only a subscription depends on the installed Claude having been checked.
    expect(context.engineVerdicts.placeable).not.toHaveBeenCalled();
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("relays a subscription from the computer and has the computer's own Claude renew it", async () => {
  const home = await mkdtemp(join(tmpdir(), "worker-claude-sub-"));
  try {
    const providerState = {
      kind: "ambient" as const,
      continuationKey: "test",
      providerHomeDirectory: undefined,
      privateStateRoot: home,
      store: { id: "test", directory: join(home, ".claude") },
    };
    const engineVerdicts = verdicts();
    const context = {
      environment: { HOME: home },
      providerState,
      personalContext: true,
      engineVerdicts,
    };
    // Renewal finishes only after the relay closed, so nothing is forwarded anywhere.
    const { startup, started } = fakeStartup();
    const renewal = { engine, sdk: { query: vi.fn(), startup } };
    // Signed out, or no sign-in file (as on macOS): the Run stays on the computer.
    expect(await claudeWorkerLaunch(context, "claude", renewal)).toBeUndefined();
    await mkdir(join(home, ".claude"));
    const expiring = (accessToken: string, msLeft: number) =>
      writeFile(
        join(home, ".claude", ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: {
            accessToken,
            refreshToken: "refresh-secret",
            expiresAt: Date.now() + msLeft,
            scopes: ["user:inference"],
          },
        }),
        { mode: 0o600 },
      );
    await expiring("access-secret", 3_600_000);
    const plan = await claudeWorkerLaunch(context, "claude", renewal);
    expect(plan).toMatchObject({
      credentials: {},
      executable: "claude",
      homeVariable: "CLAUDE_CONFIG_DIR",
      store: join(home, ".claude"),
      links: ["projects", "file-history", "tasks", "plans"],
    });
    expect(JSON.stringify(plan)).not.toContain("secret");
    // An engine not seen to run through the relay keeps the Run on the computer.
    engineVerdicts.placeable.mockResolvedValueOnce(false);
    expect(await claudeWorkerLaunch(context, "claude", renewal)).toBeUndefined();
    expect(
      await claudeWorkerLaunch({ ...context, engineVerdicts: undefined }, "claude", renewal),
    ).toBeUndefined();
    // One whose sign-in was refused on a worker is reported as the engine that was checked.
    plan!.signInRefused!();
    expect(engineVerdicts.distrust).toHaveBeenCalledExactlyOnceWith(engine);
    // An engine setting that would bypass the stored sign-in keeps the Run local.
    for (const override of [
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_AUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ])
      expect(
        await claudeWorkerLaunch(
          { ...context, environment: { ...context.environment, [override]: "x" } },
          "claude",
          renewal,
        ),
      ).toBeUndefined();
    const relay = await plan!.relay!();
    try {
      expect(relay.environment.ANTHROPIC_BASE_URL).toBe(relay.url);
      expect(JSON.stringify(relay.environment)).not.toContain("secret");
      // Nearly over, the sign-in is renewed on the computer before a request is sent.
      await expiring("access-secret", 10_000);
      await fetch(relay.url + "/v1/messages", {
        method: "POST",
        headers: { authorization: "Bearer " + relay.environment.CLAUDE_CODE_OAUTH_TOKEN },
        body: "{}",
        signal: AbortSignal.timeout(100),
      }).catch(() => undefined);
      await vi.waitFor(() => expect(started).toHaveLength(1));
      const { options } = started[0]!;
      expect(options).toMatchObject({ cwd: home, persistSession: false, tools: [] });
      expect(options.env).toMatchObject({
        HOME: home,
        // The computer's own Claude never updates itself during a renewal.
        DISABLE_AUTOUPDATER: "1",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        // A renewal is Opensteer's own start, not the person's agent at work.
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
        CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
        ENABLE_CLAUDEAI_MCP_SERVERS: "false",
      });
      expect(JSON.stringify(options)).not.toContain("secret");
      // A second request while it runs joins it rather than starting another.
      await fetch(relay.url + "/v1/messages", {
        method: "POST",
        headers: { authorization: "Bearer " + relay.environment.CLAUDE_CODE_OAUTH_TOKEN },
        body: "{}",
        signal: AbortSignal.timeout(100),
      }).catch(() => undefined);
      expect(started).toHaveLength(1);
    } finally {
      await relay.close();
    }
    // Nobody waits any more and the Run has ended, yet the renewal is never stopped.
    expect(started[0]!.options.abortController!.signal.aborted).toBe(false);
    expect(started[0]!.close).not.toHaveBeenCalled();
    await expiring("access-renewed", 8 * 3_600_000);
    await vi.waitFor(() => expect(started[0]!.close).toHaveBeenCalledOnce());
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("places a Run only once a sign-in close to expiry was renewed on the computer", async () => {
  const home = await mkdtemp(join(tmpdir(), "worker-claude-due-"));
  resetSignInRenewalsForTest();
  try {
    const file = join(home, ".claude", ".credentials.json");
    await mkdir(join(home, ".claude"));
    const write = (accessToken: string, msLeft: number) =>
      writeFile(
        file,
        JSON.stringify({ claudeAiOauth: { accessToken, expiresAt: Date.now() + msLeft } }),
        { mode: 0o600 },
      );
    await write("old", 200_000);
    const context = {
      environment: { HOME: home },
      providerState: {
        kind: "ambient" as const,
        continuationKey: "test",
        providerHomeDirectory: undefined,
        privateStateRoot: home,
        store: { id: "test", directory: join(home, ".claude") },
      },
      personalContext: true,
      engineVerdicts: verdicts(),
    };
    // Signed out by its service, the quickest way a renewal has no effect.
    let effect = () => write("", 0);
    const { startup } = fakeStartup(() => effect());
    const log = vi.fn();
    const launch = () =>
      claudeWorkerLaunch(context, "/opt/claude", {
        engine,
        log,
        sdk: { query: vi.fn(), startup },
      });
    // No renewed sign-in on disk: the Run stays here.
    expect(await launch()).toBeUndefined();
    expect(log).toHaveBeenLastCalledWith("warn", "claude.sign-in-renewal", {
      executable: "/opt/claude",
      version: "9.9.9",
      started: true,
      exitCode: null,
      exitSignal: null,
      elapsedMs: expect.any(Number),
      expiryMoved: false,
    });
    resetSignInRenewalsForTest();
    await write("old", 200_000);
    effect = () => write("new", 8 * 3_600_000);
    expect(await launch()).toMatchObject({ credentials: {} });
    expect(log.mock.lastCall).toMatchObject([
      "info",
      "claude.sign-in-renewal",
      { expiryMoved: true },
    ]);
    expect(startup).toHaveBeenCalledTimes(2);
    // With time left, nothing is started at all.
    expect(await launch()).toMatchObject({ credentials: {} });
    expect(startup).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/"old"|"new"/u);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

/** Every process under `root`, itself included, as a look at the whole computer finds them. */
function processTree(root: number): number[] {
  const rows = execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((row) => row.trim().split(/\s+/u).map(Number) as [number, number]);
  const found = new Set(rows.some(([pid]) => pid === root) ? [root] : []);
  for (let size = -1; size !== found.size;) {
    size = found.size;
    for (const [pid, parent] of rows) if (found.has(parent)) found.add(pid);
  }
  return [...found];
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

it.skipIf(process.platform === "win32")(
  "ends every process of a renewal it gives up on, so that nothing keeps the computer awake",
  async () => {
    const home = await mkdtemp(join(tmpdir(), "worker-claude-hung-"));
    resetSignInRenewalsForTest();
    const marker = join(home, "started");
    const engines = () =>
      runningSupervisedProcesses().filter((running) => running.environment.HUNG_CLAUDE === marker);
    try {
      await mkdir(join(home, ".claude"));
      await writeFile(
        join(home, ".claude", ".credentials.json"),
        JSON.stringify({
          claudeAiOauth: { accessToken: "old", expiresAt: Date.now() + 60_000 },
        }),
        { mode: 0o600 },
      );
      // A Claude that neither its ended input nor a polite end stops, with a process of its own.
      const hung = `trap "" TERM; sleep 1000 & : > "$HUNG_CLAUDE"; while :; do sleep 1; done`;
      const close = vi.fn();
      const startup = vi.fn(async ({ options }: { options: Options }) => {
        options.spawnClaudeCodeProcess!({
          command: "/bin/sh",
          args: ["-c", hung],
          cwd: home,
          env: { ...options.env, HUNG_CLAUDE: marker },
          signal: options.abortController!.signal,
        });
        return { close };
      });
      const log = vi.fn();
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const launch = claudeWorkerLaunch(
        {
          environment: { HOME: home },
          providerState: {
            kind: "ambient" as const,
            continuationKey: "test",
            providerHomeDirectory: undefined,
            privateStateRoot: home,
            store: { id: "test", directory: join(home, ".claude") },
          },
          personalContext: true,
          engineVerdicts: verdicts(),
        },
        "claude",
        { engine, log, sdk: { query: vi.fn(), startup } },
      );
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await launch).toBeUndefined();
      expect(engines()).toHaveLength(1);
      const processes = processTree(engines()[0]!.pid);
      // At least the supervisor, Claude and Claude's own.
      expect(processes.length).toBeGreaterThanOrEqual(3);
      await vi.advanceTimersByTimeAsync(signInRenewalAbandonMs - 60_000);
      await vi.waitFor(() => expect(close).toHaveBeenCalled());
      expect(processes.filter(alive)).toEqual(processes);
      expect(signInRenewalsUnderWay()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(1_000);
        expect(processes.filter(alive)).toEqual([]);
      }, 4_000);
      await vi.waitFor(() => expect(engines()).toEqual([]));
      await vi.waitFor(() => expect(signInRenewalsUnderWay()).toEqual([]));
      expect(log).toHaveBeenCalledExactlyOnceWith(
        "warn",
        "claude.sign-in-renewal",
        expect.objectContaining({ abandoned: true, expiryMoved: false }),
      );
    } finally {
      vi.useRealTimers();
      for (const running of engines()) running.control("force");
      await rm(home, { recursive: true, force: true, maxRetries: 3 });
    }
  },
);

it("reads a sign-in the engine is rewriting again before calling it unreadable, and a missing one as signed out", async () => {
  const home = await mkdtemp(join(tmpdir(), "worker-claude-read-"));
  try {
    const file = join(home, ".credentials.json");
    const pauses: number[] = [];
    expect(await readClaudeSignIn(file, async (ms) => void pauses.push(ms))).toEqual({
      state: "signed-out",
    });
    expect(pauses).toEqual([]);
    const whole = JSON.stringify({
      claudeAiOauth: { accessToken: "access", expiresAt: 1, scopes: ["user:inference"] },
    });
    await writeFile(file, whole.slice(0, 20), { mode: 0o600 });
    // Finished while the reader paused: read whole on the next attempt.
    expect(
      await readClaudeSignIn(file, async (ms) => {
        pauses.push(ms);
        await writeFile(file, whole, { mode: 0o600 });
      }),
    ).toEqual({ state: "signed-in", credential: { accessToken: "access", expiresAt: 1 } });
    expect(pauses).toEqual([50]);
    pauses.length = 0;
    await writeFile(file, whole.slice(0, 20), { mode: 0o600 });
    expect(await readClaudeSignIn(file, async (ms) => void pauses.push(ms))).toEqual({
      state: "unreadable",
    });
    expect(pauses).toEqual([50, 150, 400]);
    await writeFile(file, JSON.stringify({ claudeAiOauth: {} }), { mode: 0o600 });
    expect(await readClaudeSignIn(file)).toEqual({ state: "signed-out" });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
