import { createId, ModelSelectionSchema } from "@opensteer/core";
import { ClaudeHarnessDriver, claudeAgentSdk } from "@opensteer/harness-claude";
import { fileURLToPath } from "node:url";
import { CodexStdioClient } from "@opensteer/harness-codex/test-support";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi, type TestContext } from "vitest";
import { collectStreamText, spawnSupervised, type HarnessProcessLaunch } from "@opensteer/harness";
import { PccClient } from "./pcc-client.js";
import { pinnedSsh } from "./ssh-launch.js";
import { WorkerPlacement, type PlacedRun } from "./worker-placement.js";

// Execute the actual remote bootstrap, substituting only the privileged
// cgroup operations. Log argv, never stdin, just as ps would.
const fakeSsh = `#!/usr/bin/python3
import json, os, sys, shutil
from pathlib import Path
root = Path(__file__).parent
args = sys.argv[1:]
command = args[-1]
with (root / "calls").open("a") as f:
    print(json.dumps(args), file=f)
pin = next(x.split("=",1)[1] for x in args if x.startswith("UserKnownHostsFile="))
alias = next(x.split("=",1)[1] for x in args if x.startswith("HostKeyAlias="))
assert Path(pin).read_text() == alias + " ssh-ed25519 AAAA\\n"
if "-M" in args:
    print("ready", flush=True)
    for request in sys.stdin:
        clean = not (root / "owner-process").exists() and not any((root / "opensteer").glob("*"))
        print(json.dumps(clean if request.strip() == "idle" else [8000000*1024, {}]), flush=True)
elif "group.rmdir()" in command:
    assert "-S" in args and "ProxyCommand=false" in args
    if (root / "refuse-channel").exists():
        (root / "refuse-channel").unlink()
        print("Master refused session request", file=sys.stderr)
        sys.exit(255)
    token = command.split("/sys/fs/cgroup/opensteer-")[1].split('"')[0]
    if (root / "unproven").exists():
        (root / "unproven").unlink()
        sys.exit(1)
    print("empty 1 900000000" if (root / "oom").exists() else "empty 0 900000000")
    if not (root / "files-busy").exists():
        shutil.rmtree(root / "opensteer" / token, ignore_errors=True)
elif (root / "refused").exists():
    sys.exit(255)
else:
    if (root / "drop-once").exists():
        (root / "drop-once").unlink()
        sys.exit(255)
    assert "ExitOnForwardFailure=yes" in args
    assert "StrictHostKeyChecking=yes" in args
    assert args.count("-R") == 2
    assert "cgroup.procs" in command
    script = command[command.index("exec /usr/bin/python3"):].replace("available = 0", "available = 8192 * 1024 * 1024")
    if (root / "drop-after-ready").exists():
        script = script.replace("launch = frame()", 'import time\\nwhile not (base / "disconnect").exists(): time.sleep(0.01)\\nsys.exit(255)')
    os.execve("/bin/sh", ["sh","-c",script], {"PCC_PRIVATE_DIR":str(root), "HOME":str(root)})
`;

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pcc-")));
  const socket = join(root, "api.sock");
  const executable = join(root, "ssh");
  await writeFile(executable, fakeSsh, { mode: 0o700 });
  const state = { refuse: false, lost: false, engine: "/bin/sh", store: join(root, "shared") };
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const server = createServer((req, res) => {
    let json = "";
    req.on("data", (chunk) => {
      json += chunk;
    });
    req.on("end", () => {
      const body = JSON.parse(json);
      const method = req.url!.slice(4);
      calls.push({ method, body });
      expect(req.method).toBe("POST");
      expect(Number(req.headers["content-length"])).toBe(Buffer.byteLength(json));
      expect(req.headers["content-type"]).toBe("application/json");
      const reply = (value: object) => res.end(JSON.stringify(value));
      if (method === "list")
        reply({
          workers: calls
            .filter(
              (call) =>
                call.method === "create" &&
                JSON.stringify(call.body.labels) === JSON.stringify(body.labels),
            )
            .map((call) => ({ id: call.body.id })),
        });
      else if (method === "status")
        reply({
          limit: 2,
          active: 0,
          ready: 1,
          now: new Date().toISOString(),
          expiresAt: null,
          worker: { memoryMiB: 4096 },
          layout: {
            readWrite: [root],
            readOnly: ["/bin", "/usr", process.execPath],
            private: [join(root, "private")],
          },
          available: true,
          limits: { defaultLeaseSeconds: 300, maxWaitSeconds: 15, maxAgeSeconds: 7200 },
        });
      else if (method === "release") reply({ state: "released", accessClosed: true });
      else if (method === "create" && state.refuse) {
        res.statusCode = 409;
        reply({ error: { reason: "worker-limit" } });
      } else
        reply({
          id: body.id,
          version: "version",
          maxUntil: new Date(Date.now() + 7_200_000).toISOString(),
          leaseUntil: new Date(Date.now() + 300000).toISOString(),
          ...(state.lost
            ? { state: "ended", endReason: "lost-contact" }
            : method === "create"
              ? { state: "starting" }
              : {
                  state: "running",
                  ssh: {
                    identityFile: "/key",
                    user: "owner",
                    port: 22,
                    address: "10.0.0.1",
                    hostKey: "ssh-ed25519 AAAA",
                  },
                }),
        });
    });
  });
  server.listen(socket);
  await once(server, "listening", { signal: t.signal });
  const log = vi.fn();
  let available = 0;
  const pool = new WorkerPlacement(
    new PccClient("test", socket),
    () => available,
    (id, ssh) => pinnedSsh(id, ssh, executable),
    join(root, "records"),
    { log },
  );
  pool.memory.reserveLocal(createId("run"), "other");
  const active = new Set<PlacedRun>();
  t.onTestFinished(async () => {
    for (const run of active) await run.finish(false);
    await pool.shutdown();
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  await pool.sweep(() => {
    throw new Error("Unexpected record");
  });
  await vi.waitFor(() => expect(pool.enabled()).toBe(true));
  const place = async (
    port: number,
    options: Partial<Parameters<WorkerPlacement["place"]>[0]> = {},
  ) => {
    const worker = await pool.place({
      threadId: createId("thread"),
      runId: createId("run"),
      bindingGeneration: 1,
      engine: "test",
      warm: false,
      voice: false,
      signal: t.signal,
      progress: (state) => {
        if (state === "waiting") available = 8 * 1024 ** 3;
      },
      cwd: root,
      context: {
        environment: {},
        personalContext: true,
        providerState: {
          kind: "ambient",
          providerHomeDirectory: undefined,
          privateStateRoot: root,
          continuationKey: "id",
          store: { id: "id", directory: root },
        },
      },
      adapter: {
        workerLaunch: async () => ({
          credentials: { CODEX_API_KEY: "test-secret" },
          homeVariable: "CODEX_HOME",
          directories: { CODEX_SQLITE_HOME: "sqlite" },
          executable: state.engine,
          store: state.store,
          links: ["sessions"],
          files: { "config.toml": "test" },
        }),
      },
      urls: Promise.resolve([
        `ws://127.0.0.1:${port}/browser-secret`,
        `http://127.0.0.1:${port + 1}/agent-secret`,
      ]),
      contain: (launch) => ({
        ...launch,
        environment: { ...launch.environment, OPENSTEER_EXECUTION_SCOPE: "test" },
      }),
      ...options,
    });
    if (worker) active.add(worker);
    return worker;
  };
  function start(worker: PlacedRun | undefined, command: string, signal?: AbortSignal) {
    const launch: HarnessProcessLaunch = {
      cwd: root,
      executable: "/bin/sh",
      args: ["-c", command],
      environment: { PATH: "/bin:/usr/bin", ...worker?.command.credentials },
    };
    const wrapped = worker ? worker.wrap(launch) : launch;
    return wrapped.start?.(signal) ?? spawnSupervised(wrapped);
  }
  async function finish(worker: PlacedRun, failed = false) {
    active.delete(worker);
    return worker.finish(failed);
  }
  return { pool, place, start, finish, state, calls, root, socket, log };
}

it("runs two supervised protocols on one worker and stops one without interrupting the other", async (t) => {
  const f = await fixture(t);
  const first = await f.place(13000);
  const second = await f.place(14000);
  expect(first && second).toBeDefined();
  const stop = new AbortController();
  const script =
    'test "$CODEX_API_KEY" = test-secret || exit 7; test -L "$CODEX_HOME/sessions" || exit 8; echo "$CODEX_SQLITE_HOME"; read msg; echo "$msg" > "$CODEX_HOME/sessions/result"; echo done';
  const a = f.start(first, script, stop.signal);
  const b = f.start(second, script);
  const [dirA, dirB] = await Promise.all(
    [a, b].map(async (p) =>
      String((await once(p.child.stdout, "data", { signal: t.signal }))[0]).trim(),
    ),
  );
  expect(dirA).not.toBe(dirB);
  expect(dirB).toContain("/opensteer/");
  expect(dirB).toMatch(/\/sqlite$/u);
  stop.abort();
  await f.finish(first!);
  expect(f.calls.map((c) => c.method)).toEqual(["list", "status", "create", "status", "wait"]);
  expect(f.calls[0]!.body).toEqual({ labels: { app: "opensteer-runner", runner: "test" } });
  expect(f.calls[2]!.body).toMatchObject({
    labels: { app: "opensteer-runner", runner: "test" },
    leaseSeconds: 300,
  });
  b.child.stdin.end("message\n");
  expect((await b.exited).code).toBe(0);
  await f.finish(second!);
  expect(f.calls.filter((c) => c.method === "release")).toHaveLength(0);
  await f.pool.shutdown();
  expect(await readFile(join(f.root, "shared/sessions/result"), "utf8")).toBe("message\n");
  expect(f.calls.filter((c) => c.method === "release")).toHaveLength(1);
  const calls = await readFile(join(f.root, "calls"), "utf8");
  expect(calls).not.toMatch(/test-secret|browser-secret|agent-secret/u);
  for (const port of [13000, 13001, 14000, 14001])
    expect(calls).toContain(`127.0.0.1:${port}:127.0.0.1:${port}`);
  expect(calls).not.toContain("cat /proc/meminfo");
  expect(calls.match(/"-M"/gu)).toHaveLength(1);
  expect(calls.match(/group\.rmdir/gu)).toHaveLength(2);
});

it("retries an accepted then dropped SSH connection exactly once before launch", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "drop-once"), "");
  const run = await f.place(16010);
  expect(run).toBeDefined();
  expect((await f.start(run, "echo once >> launched").exited).code).toBe(0);
  await f.finish(run!);
  expect(
    (await readFile(join(f.root, "calls"), "utf8")).match(/"127\.0\.0\.1:16010:/gu),
  ).toHaveLength(2);
  expect(await readFile(join(f.root, "launched"), "utf8")).toBe("once\n");
});

it("falls back once when retirement reaches a prepared sibling before launch", async (t) => {
  const f = await fixture(t);
  const retired = vi.fn();
  const a = await f.place(16020);
  const b = await f.place(16030, { onRetired: retired });
  await writeFile(join(f.root, "unproven"), "");
  await f.start(a, "exit 0").exited;
  await f.finish(a!);
  expect(retired).not.toHaveBeenCalled();
  const process = f.start(b, 'test -z "$PCC_PRIVATE_DIR" && echo local');
  expect(await collectStreamText(process.stdout)).toBe("local\n");
  expect(await f.finish(b!)).toMatchObject({ local: true });
  expect(f.calls.filter((call) => call.method === "release")).toHaveLength(1);
});

it("reports a lost worker once without replaying the engine", async (t) => {
  const f = await fixture(t);
  const worker = await f.place(15000);
  expect(worker).toBeDefined();
  const p = f.start(worker, "read msg; exit 255");
  f.state.lost = true;
  p.child.stdin.end("disconnect\n");
  expect((await p.exited).code).toBe(255);
  expect(() => f.start(worker, "echo replayed")).toThrow("no longer available");
  expect(await f.finish(worker!, true)).toMatchObject({ reason: "lost-contact" });
  expect(f.calls.map((c) => c.method)).toEqual([
    "list",
    "status",
    "create",
    "status",
    "wait",
    "get",
    "release",
  ]);
});

it.for(["create", "ssh", "missing executable", "private store"])(
  "runs locally on refused %s",
  async (stage, t) => {
    const f = await fixture(t);
    if (stage === "create") f.state.refuse = true;
    else if (stage === "missing executable") f.state.engine = join(f.root, "not-installed");
    else if (stage === "private store") f.state.store = tmpdir();
    else await writeFile(join(f.root, "refused"), "");
    const worker = await f.place(16000);
    expect(worker).toBeUndefined();
    const p = f.start(worker, 'echo "local"');
    expect(await collectStreamText(p.stdout)).toBe("local\n");
    expect((await p.exited).code).toBe(0);
  },
);

it("initializes the Codex stdio client through the already-open supervised worker connection", async (t) => {
  const f = await fixture(t);
  f.state.engine = process.execPath;
  const steps: string[] = [];
  const worker = await f.place(17000, { mark: (step) => steps.push(step) });
  expect(worker).toBeDefined();
  const client = await CodexStdioClient.start({
    cwd: f.root,
    environment: { PATH: "/usr/bin:/bin", ...worker!.command.credentials },
    launch: {
      executable: process.execPath,
      arguments: [
        fileURLToPath(
          new URL(
            "../../../../packages/harness-codex/src/test-fixtures/fake-codex-app-server.mjs",
            import.meta.url,
          ),
        ),
      ],
    },
    signal: t.signal,
    wrapProcessLaunch: worker!.wrap,
    onFailure: () => undefined,
    onMethodMessage: () => undefined,
  });
  try {
    expect(
      await client.request("initialize", {
        capabilities: { experimentalApi: true, requestAttestation: false },
        clientInfo: { name: "opensteer_test", title: "Test", version: "0.0.0" },
      }),
    ).toHaveProperty("userAgent");
    expect(steps.slice(0, 3)).toEqual(["workerLaunchEnd", "reserveEnd", "sshSpawn"]);
    expect(steps.slice(3, 5).sort()).toEqual(["bootstrapReady", "markerSynced"]);
    expect(steps[5]).toBe("execveSent");
  } finally {
    await client.close(0);
    await f.finish(worker!, false);
  }
});

it("keeps a sibling running when private file removal fails", async (t) => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.place(18000), f.place(19000, { progress: () => {} })]);
  expect(a && b).toBeDefined();
  await writeFile(join(f.root, "files-busy"), "");
  const first = f.start(a, 'echo "$CODEX_HOME"');
  const second = f.start(b, 'read msg; echo "$msg"');
  const home = (await collectStreamText(first.stdout)).trim();
  await f.finish(a!);
  expect(await readFile(join(home, "config.toml"), "utf8")).toBe("test");
  expect(f.calls.filter((c) => c.method === "release")).toHaveLength(0);
  second.child.stdin.end("alive\n");
  expect(await collectStreamText(second.stdout)).toBe("alive\n");
  await f.finish(b!);
  expect(f.calls.filter((c) => c.method === "release")).toHaveLength(1);
});

it("releases an otherwise reusable worker with an unexpected owner process", async (t) => {
  const f = await fixture(t);
  const run = await f.place(14010);
  await writeFile(join(f.root, "owner-process"), "");
  expect((await f.start(run, "exit 0").exited).code).toBe(0);
  await f.finish(run!);
  expect(f.calls.filter((c) => c.method === "release")).toHaveLength(1);
});

it("retries a refused cleanup channel on the same master without retiring the worker", async (t) => {
  const f = await fixture(t);
  const a = await f.place(19010);
  await writeFile(join(f.root, "refuse-channel"), "");
  expect((await f.start(a, "exit 0").exited).code).toBe(0);
  await f.finish(a!);
  expect(f.calls.some((c) => c.method === "release")).toBe(false);
  const calls = await readFile(join(f.root, "calls"), "utf8");
  expect(calls.match(/group\.rmdir/gu)).toHaveLength(2);
  expect(calls.match(/"-M"/gu)).toHaveLength(1);
});

it("carries the remote group's memory kill count through cleanup", async (t) => {
  const f = await fixture(t);
  const run = await f.place(20000);
  await writeFile(join(f.root, "oom"), "");
  expect((await f.start(run, "exit 137").exited).code).toBe(137);
  expect(await f.finish(run!, true)).toMatchObject({ oom: true, peakBytes: 900000000 });
});

it.for([
  "cwd",
  "private exception",
  "read-only store",
  "symlink",
  "node",
  "harness",
  "skill",
  "instructions",
  "plugin",
  "MCP",
  "script",
])("falls back before exec on an inaccessible %s", async (stage, t) => {
  const f = await fixture(t);
  const missing = join(f.root, "missing");
  const local = join(f.root, "private");
  await mkdir(local);
  await symlink(local, join(f.root, "alias"));
  const checks = {
    writable: [f.root],
    directories: [stage === "skill" ? missing : f.root],
    files: [] as string[],
    instructions: stage === "instructions" ? local : join(f.root, "instructions"),
    executables: [
      stage === "node" ? missing : process.execPath,
      stage === "harness" ? missing : "/bin/sh",
    ],
  };
  const store =
    stage === "read-only store"
      ? "/usr"
      : stage === "symlink"
        ? join(f.root, "alias")
        : stage === "private exception"
          ? local
          : f.state.store;
  const run = await f.place(21000, {
    cwd: stage === "cwd" ? tmpdir() : f.root,
    checks,
    adapter: {
      workerLaunch: async () => ({
        executable: "/bin/sh",
        store,
        links: ["sessions"],
        credentials: {},
        homeVariable: "TEST",
        ...(stage === "plugin" ? { requiredFiles: [missing], requiredDirectories: [f.root] } : {}),
        ...(stage === "MCP" ? { mcpConfig: join(local, "mcp.json") } : {}),
        ...(stage === "script" ? { script: missing } : {}),
      }),
    },
  });
  expect(run).toBeUndefined();
  if (
    ["cwd", "private exception", "read-only store", "symlink", "instructions", "MCP"].includes(
      stage,
    )
  )
    expect(f.calls.some((call) => call.method === "create")).toBe(false);
});

it("launches the Claude SDK's resolved script with Runner Node, plugin and private MCP file over SSH", async (t) => {
  const f = await fixture(t);
  const root = f.root;
  const script = join(root, "cli.js");
  await writeFile(join(root, ".opensteer-anthropic-api-key"), "worker-only", { mode: 0o600 });
  await writeFile(join(root, "SKILL.md"), "---\nname: projects\ndescription: Test\n---\n");
  // Exit after recording what the real SDK handed to the process. No model call.
  await writeFile(
    script,
    `
const fs=require("node:fs");
const arg=name=>process.argv[process.argv.indexOf(name)+1];
const mcp=arg("--mcp-config");
fs.writeFileSync("seen",JSON.stringify({
  script:process.argv[1],node:process.execPath,
  key:process.env.ANTHROPIC_API_KEY==="worker-only",
  home:process.env.CLAUDE_CONFIG_DIR,config:mcp,
  authorized:fs.readFileSync(mcp,"utf8").includes("agent-secret"),
  plugin:process.argv.some(v=>v.includes("claude-plugin")),
}));
process.exit(1);
`,
  );
  const driver = new ClaudeHarnessDriver({
    executable: "claude",
    nodeExecutable: process.execPath,
    sdk: claudeAgentSdk,
    inspectExecutable: async (name, env) => {
      expect(name).toBe("claude");
      expect(env.PATH).toBe(root);
      return { status: "available", executable: script, version: "2.1.295" };
    },
  });
  const instanceId = createId("harnessInstance");
  const adapter = await driver.create({ instanceId, config: {}, sourceId: "anthropic" });
  const context = {
    environment: { HOME: root, PATH: root },
    personalContext: true,
    threadStateDirectory: root,
    skills: {
      skills: [{ fullName: "test:projects", localName: "projects", plugin: "test", path: root }],
    },
    providerState: {
      kind: "isolated" as const,
      continuationKey: "test",
      privateStateRoot: root,
      providerHomeDirectory: root,
      store: { id: "test", directory: root },
    },
  };
  const worker = await f.place(22000, { adapter, context });
  expect(worker).toBeDefined();
  const session = await adapter.startSession({
    ...context,
    worker: worker!.command,
    environment: { ...context.environment, ...worker!.command.credentials },
    workspacePath: root,
    writableRoots: [root],
    wrapProcessLaunch: worker!.wrap,
    signal: t.signal,
    personLineage: true,
    accessMode: "full-access",
    machineAccessNotice: "",
    instructions: undefined,
    platformGuide: "",
    harnessInstanceId: instanceId,
    environmentId: createId("environment"),
    threadId: createId("thread"),
    agentTools: {
      skills: [],
      tools: [],
      toolsRevision: "test",
      instructions: "",
      url: "http://127.0.0.1:22001",
      token: "agent-secret",
    },
    commandEnvironment: {},
    history: [],
    historyWindow: { byteCount: 2, hasEarlier: false, itemCount: 0 },
    modelSelection: ModelSelectionSchema.parse({
      modelId: "sonnet",
      providerId: "anthropic",
      options: {},
    }),
  });
  try {
    const now = new Date().toISOString();
    await session.execute({
      context: {
        assignment: null,
        startedAt: now,
        threadState: { previousAssignment: null, previousRun: null },
      },
      environment: {},
      inputs: [
        {
          author: { displayName: "User", kind: "human", principalId: "test" },
          content: [{ text: "hello", type: "text" }],
          kind: "input",
          messageId: createId("message"),
          createdAt: now,
        },
      ],
      reports: { messages: [], omittedCount: 0, throughSequence: null },
      requestedBy: createId("user"),
      runId: createId("run"),
      signal: t.signal,
    });
    for await (const event of session.events) if (event.type === "run.failed") break;
    expect(JSON.parse(await readFile(join(root, "seen"), "utf8"))).toMatchObject({
      node: process.execPath,
      script,
      key: true,
      authorized: true,
      plugin: true,
      config: worker!.command.mcpConfig,
      home: expect.stringContaining("/opensteer/"),
    });
    expect(await readFile(join(root, "calls"), "utf8")).not.toMatch(/agent-secret|worker-only/u);
  } finally {
    await session.stop();
    await adapter.close();
    await f.finish(worker!, true);
  }
});

it("cleans up both running engines on shutdown before releasing their worker once", async (t) => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.place(26000), f.place(27000, { progress: () => {} })]);
  const processes = [a, b].map((worker) => f.start(worker, "echo ready; read msg"));
  await Promise.all(processes.map((p) => once(p.child.stdout, "data", { signal: t.signal })));
  await Promise.all([f.pool.shutdown(), f.pool.shutdown()]);
  const ends = await Promise.all([f.finish(a!), f.finish(b!)]);
  for (const end of ends) expect(end.unproven).toBeUndefined();
  await Promise.all(processes.map((p) => p.exited));
  expect(f.calls.filter((c) => c.method === "release")).toHaveLength(1);
  expect(await readdir(join(f.root, "records"))).toEqual([]);
  expect((await readFile(join(f.root, "calls"), "utf8")).match(/group\.rmdir/gu)).toHaveLength(2);
});

it("starts once under local supervision if SSH disconnects after ready but before the launch write", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "drop-after-ready"), "");
  const worker = await f.place(29000);
  expect(worker).toBeDefined();
  await writeFile(join(f.root, "disconnect"), "");
  await vi.waitFor(
    async () => expect(await readFile(join(f.root, "calls"), "utf8")).toContain("group.rmdir"),
    { timeout: 4000 },
  );
  const process = f.start(
    worker,
    `
    test -z "$PCC_PRIVATE_DIR" || exit 1
    test "$OPENSTEER_EXECUTION_SCOPE" = test || exit 2
    test -L "$CODEX_HOME/sessions" || exit 3
    test -d "$CODEX_SQLITE_HOME" || exit 4
    test "$(cat "$CODEX_HOME/config.toml")" = test || exit 5
    echo once >> "$CODEX_HOME/sessions/local"
    echo "$CODEX_HOME"
    read msg
  `,
  );
  const home = String((await once(process.child.stdout, "data", { signal: t.signal }))[0]).trim();
  await vi.waitFor(() => expect(f.calls.filter((c) => c.method === "release")).toHaveLength(1));
  await vi.waitFor(async () => expect(await readdir(join(f.root, "records"))).toHaveLength(0));
  expect(() => f.start(worker, "echo replay")).toThrow("no longer available");
  process.child.stdin.end("done\n");
  expect((await process.exited).code).toBe(0);
  expect(await f.finish(worker!, true)).toEqual({ local: true, oom: false });
  expect(f.log.mock.calls.filter(([event]) => event === "run.placement")).toEqual([
    ["run.placement", expect.objectContaining({ outcome: "fallback", reason: "ssh-before-write" })],
  ]);
  expect(await readFile(join(f.root, "shared/sessions/local"), "utf8")).toBe("once\n");
  await vi.waitFor(async () => expect(readdir(home)).rejects.toMatchObject({ code: "ENOENT" }));
});

it("leaves another Runner's idle worker available during an overlapping update", async (t) => {
  const f = await fixture(t);
  const first = await f.place(30000);
  expect((await f.start(first, "exit 0").exited).code).toBe(0);
  await f.finish(first!);
  const other = new WorkerPlacement(new PccClient("second", f.socket));
  await other.sweep(vi.fn());
  await other.shutdown();
  expect(f.calls.filter((c) => c.method === "list").map((c) => c.body.labels)).toEqual([
    { app: "opensteer-runner", runner: "test" },
    { app: "opensteer-runner", runner: "second" },
  ]);
  expect(f.calls.some((c) => c.method === "release")).toBe(false);
  const next = await f.place(31000);
  expect((await f.start(next, "exit 0").exited).code).toBe(0);
  await f.finish(next!);
  expect(f.calls.filter((c) => c.method === "create")).toHaveLength(1);
  await f.pool.shutdown();
  expect(
    f.log.mock.calls.filter(([event]) => event === "run.placement").map(([, fields]) => fields),
  ).toMatchObject([
    { outcome: "placed", reason: "new", elapsedMs: expect.any(Number) },
    { outcome: "placed", reason: "idle", elapsedMs: expect.any(Number) },
  ]);
  expect(
    f.log.mock.calls
      .filter(([event]) => event === "worker.lifecycle")
      .map(([, fields]) => fields.event),
  ).toEqual(["creating", "attached", "idle", "idle", "retiring", "closed"]);
  expect(JSON.stringify(f.log.mock.calls)).not.toMatch(/test-secret|browser-secret|agent-secret/u);
});

it("forces TMP, TEMP, TMPDIR and XDG_CACHE_HOME into worker-local storage and defaults UV_LINK_MODE", async (t) => {
  const f = await fixture(t);
  const first = await f.place(32000);
  expect(first).toBeDefined();
  const inheritedLaunch: HarnessProcessLaunch = {
    cwd: f.root,
    executable: "/bin/sh",
    args: [
      "-c",
      `
      test "$TMPDIR" != /var/tmp/host && test "$XDG_CACHE_HOME" != /var/tmp/host-cache || exit 1
      test "$TMP" = "$TMPDIR" && test "$TEMP" = "$TMPDIR" || exit 2
      test "$UV_LINK_MODE" = copy || exit 3
      test -z "$NPM_CONFIG_CACHE$YARN_CACHE_FOLDER$PIP_CACHE_DIR$UV_CACHE_DIR$GOCACHE" || exit 4
      `,
    ],
    environment: {
      PATH: "/bin:/usr/bin",
      TMP: "/var/tmp/host",
      TEMP: "/var/tmp/host",
      TMPDIR: "/var/tmp/host",
      XDG_CACHE_HOME: "/var/tmp/host-cache",
      ...first!.command.credentials,
    },
  };
  const proc = first!.wrap(inheritedLaunch).start?.();
  expect((await proc!.exited).code).toBe(0);
  await f.finish(first!);

  const second = await f.place(32010);
  expect(second).toBeDefined();
  const overrideLaunch: HarnessProcessLaunch = {
    cwd: f.root,
    executable: "/bin/sh",
    args: ["-c", 'test "$UV_LINK_MODE" = hardlink'],
    environment: {
      PATH: "/bin:/usr/bin",
      UV_LINK_MODE: "hardlink",
      ...second!.command.credentials,
    },
  };
  const custom = second!.wrap(overrideLaunch).start?.();
  expect((await custom!.exited).code).toBe(0);
  await f.finish(second!);
  // Worker remained clean and reusable across both runs.
  expect(f.calls.filter((c) => c.method === "create")).toHaveLength(1);
});
