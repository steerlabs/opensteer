/**
 * The Home's side of the plugin host against a real workerd: the supervisor starts the worker
 * from a directory laid out as the Host's build lays it out, and the client, capability server
 * and build files drive real plugins through it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { CallContext, Compile } from "@opensteer/plugin-host/protocol";
import { buildHost } from "../../../../../packages/plugin-host/scripts/build.mjs";
import { HostBuildFiles } from "./host-builds.js";
import { issueInvocation, memoryCapabilities } from "./host-capabilities.test-support.js";
import { PluginHostClient, type HostCall } from "./host-client.js";
import { PluginHostError } from "./host-error.js";
import { HostGrants } from "./host-grants.js";
import { PluginHostProcess, pluginHostArtifact, type PluginHostState } from "./host-process.js";

/** How long one health probe waits here: four missed probes, 12 s, replace a stalled workerd,
 * well inside one test's time. */
const probeMs = 3_000;

const fixtures = resolve(import.meta.dirname, "../../../../../packages/plugin-host/test/fixtures");

async function fixture(name: string): Promise<Compile["files"]> {
  const root = join(fixtures, name);
  const files: Record<string, string> = {};
  for (const path of await readdir(root, { recursive: true }))
    if (/\.(?:ts|sql)$/u.test(path))
      files[path.replaceAll("\\", "/")] = await readFile(join(root, path), "utf8");
  return files;
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

let root: string;
let artifact: string;
let host: PluginHostProcess;
let client: PluginHostClient;
let files: HostBuildFiles;
const grants = new HostGrants();
const memory = memoryCapabilities();
const states: PluginHostState[] = [];
const builds = new Map<string, string>();

function supervisor(dataDirectory: string, directoryWaitMs?: number) {
  return new PluginHostProcess({
    dataDirectory,
    artifact,
    credentialKey: new Uint8Array(32).fill(9),
    invocations: grants,
    handlers: memory.handlers,
    // Each test decides when the host is idle; nothing else is in flight between them.
    idleMs: 0,
    probeMs,
    ...(directoryWaitMs === undefined ? {} : { directoryWaitMs }),
    onState: (state) => states.push(state),
  });
}

/** One plugin request, under an invocation issued for it and released after. */
async function request<T>(
  plugin: string,
  caller: string | null,
  links: string[],
  use: (call: HostCall) => Promise<T>,
): Promise<T> {
  const build = builds.get(plugin)!;
  const { invocation, release } = issueInvocation(grants, { caller, plugin, build, links });
  const context: CallContext = {
    invocation: invocation.id,
    via: "test",
    reference: null,
    kind: "request",
    name: plugin,
  };
  try {
    return await use({ build, caller, context });
  } finally {
    release();
  }
}

const text = (plugin: string, path: string, init: { method?: string; body?: string } = {}) =>
  request(plugin, "u1", [], async (call) => {
    const response = await client.serve(plugin, call, {
      path,
      method: init.method ?? "GET",
      ...(init.body === undefined
        ? {}
        : { body: init.body, headers: { "content-type": "application/json" } }),
    });
    return { status: response.status, body: await response.text() };
  });

const labels = async () => JSON.parse((await text("stateless", "/items")).body) as string[];

async function install(plugin: string) {
  const build = builds.get(plugin)!;
  const { invocation, release } = issueInvocation(grants, {
    caller: null,
    plugin,
    build,
    links: [],
  });
  try {
    const prepared = await client.prepare(plugin, build, invocation.id);
    await client.activate(plugin, build);
    return { prepared, invocation };
  } finally {
    release();
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "plugin-host-home-"));
  // The Host's build puts the worker in dist/plugin-host, beside its own modules.
  await buildHost(join(root, "dist", "plugin-host"));
  artifact = pluginHostArtifact(pathToFileURL(join(root, "dist", "main.js")).href);
  host = supervisor(join(root, "data"));
  client = new PluginHostClient(host);
  files = new HostBuildFiles(host.directory);
});
afterAll(async () => {
  await host?.close();
  if (root) await rm(root, { recursive: true, force: true });
});

for (const plugin of ["stateless", "multi"])
  beforeAll(async () => {
    const compiled = await client.compile({
      files: await fixture(plugin),
      packageJson: { name: plugin, dependencies: { apps: "^2.0.0" } },
    });
    if (!compiled.ok) throw new Error(compiled.error);
    await files.putBuild(compiled.digest, compiled.bundle);
    builds.set(plugin, compiled.digest);
  });

beforeAll(async () => {
  await install("multi");
});

describe("the plugin host under the Home's supervisor", () => {
  it("started lazily from the Host's layout, and stores compiled builds the worker loads", async () => {
    expect(artifact).toBe(join(root, "dist", "plugin-host/"));
    expect(states.slice(0, 2).map((s) => s.status)).toEqual(["starting", "ready"]);
    expect(await client.health()).toEqual({ ok: true, workerdVersion: "1.20260918.1" });
    const digest = builds.get("stateless")!;
    expect(await files.readBuild(digest)).toEqual(expect.stringContaining('"modules"'));
    expect(host.state()).toMatchObject({ status: "ready", pid: expect.any(Number) });
  });

  it("prepares and activates a build, with the plugin's report stamped by the issued invocation", async () => {
    const { prepared, invocation } = await install("stateless");
    expect(prepared.migrated.applied).toEqual([[1, "init"]]);
    expect(prepared.description.mcp).toBeNull();
    expect(memory.calls).toContainEqual({
      path: "/report",
      invocation,
      input: expect.objectContaining({
        plugin: "stateless",
        build: builds.get("stateless"),
        invocation: invocation.id,
        source: "migrate",
      }),
    });
    const created = await text("stateless", "/items", {
      method: "POST",
      body: JSON.stringify({ label: "kept", bytes: null, amount: null }),
    });
    expect(created.status).toBe(200);
    expect(await labels()).toEqual(["kept"]);
  });

  it("calls a tool over MCP whose capability call arrives with the invocation, and refuses it once released", async () => {
    for (const id of ["acc_mine", "acc_theirs"])
      memory.grants.set(id, {
        accountId: id,
        generation: 1,
        label: id,
        method: "key",
        provider: "Bank",
        fields: { api_key: `key-${id}` },
        primary: "api_key",
        hosts: ["api.bank.example"],
      });
    const build = builds.get("multi")!;
    const { invocation, release } = issueInvocation(grants, {
      caller: "u1",
      plugin: "multi",
      build,
      links: ["acc_mine"],
    });
    const call: HostCall = {
      build,
      caller: "u1",
      context: {
        invocation: invocation.id,
        via: "test",
        reference: null,
        kind: "tool",
        name: "my_accounts",
      },
    };
    const tool = () =>
      client.mcp("multi", call, {
        id: 1,
        method: "tools/call",
        params: {
          name: "my_accounts",
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "home", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }) as Promise<{ result: { isError?: boolean; structuredContent?: unknown } }>;
    const answered = await tool();
    expect(answered.result.structuredContent).toEqual([{ id: "acc_mine", label: "acc_mine" }]);
    const listed = memory.calls.filter((c) => c.path === "/capabilities/accounts/list");
    expect(listed).toEqual([
      expect.objectContaining({
        invocation,
        input: expect.objectContaining({ plugin: "multi", build, invocation: invocation.id }),
      }),
    ]);

    release();
    const refused = await tool();
    expect(refused.result.isError).toBe(true);
    // The handler never heard of the released invocation's call.
    expect(memory.calls.filter((c) => c.path === "/capabilities/accounts/list")).toHaveLength(1);
    expect(
      memory.calls.filter((c) => c.invocation === invocation && c.path === "/report"),
    ).toHaveLength(1);
  });

  it("carries a caller's cancellation to the plugin's own request", async () => {
    const count = async () => {
      const result = await client.query("stateless", {
        sql: "SELECT count(*) FROM items WHERE label = 'hang-interrupted'",
        maxRows: 1,
        maxBytes: 1_000,
        maxCellChars: 100,
      });
      if (!result.ok) throw new Error(result.error.message);
      return Number(result.value.rows[0]![0]);
    };
    const before = await count();
    const started = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const notify = memory.handlers["/capabilities/pages/changed"];
    const report = memory.handlers["/report"];
    memory.handlers["/capabilities/pages/changed"] = (...args) => {
      started.resolve();
      return notify(...args);
    };
    memory.handlers["/report"] = (...args) => {
      finished.resolve();
      return report(...args);
    };
    try {
      await request("stateless", "u1", [], async (call) => {
        const controller = new AbortController();
        const answer = client.serve(
          "stateless",
          call,
          { path: "/hang", method: "POST" },
          { signal: controller.signal },
        );
        await started.promise;
        const reason = new DOMException("Caller timed out", "TimeoutError");
        controller.abort(reason);
        await expect(answer).rejects.toBe(reason);
        await finished.promise;
      });
      expect(await count()).toBe(before + 1);
    } finally {
      memory.handlers["/capabilities/pages/changed"] = notify;
      memory.handlers["/report"] = report;
    }
  });

  it("stops when idle and starts again on demand with the plugin's data intact", async () => {
    const generation = host.state().generation;
    expect(await host.stopIfIdle()).toBe(true);
    expect(host.state()).toEqual({ status: "idle", generation });
    expect(await labels()).toEqual(["kept", "hang-interrupted"]);
    expect(host.state()).toMatchObject({ status: "ready", generation: generation + 1 });
  });

  it("after a removal that may leave plugin code running, stops workerd once nothing is in flight, and starts it clean", async () => {
    builds.set("removed", builds.get("stateless")!);
    await install("removed");
    expect(await text("removed", "/items")).toMatchObject({ status: 200 });
    const generation = host.state().generation;
    const pid = host.state().pid!;
    // A busy host is not interrupted to stop it.
    const busy = await host.lease();
    await client.remove("removed");
    expect(host.state()).toMatchObject({ status: "ready", generation });
    busy.release();
    expect(await labels()).toEqual(["kept", "hang-interrupted"]);
    expect(states.slice(-3)).toEqual([
      { status: "idle", generation },
      { status: "starting", generation: generation + 1 },
      expect.objectContaining({ status: "ready", generation: generation + 1 }),
    ]);
    expect(alive(pid)).toBe(false);
    // Starting set no mark: the new host stays up with nothing in flight.
    expect(host.state()).toMatchObject({ status: "ready", generation: generation + 1 });
  });

  it("keeps the host for a plugin whose own answer breaks on every call", async () => {
    const { generation, pid } = host.state();
    const report = memory.handlers["/report"];
    try {
      for (let call = 0; call < 3; call++) {
        // Its invocation ends with its report, not at a deadline that would leave code running.
        const reported = Promise.withResolvers<void>();
        memory.handlers["/report"] = (...args) => {
          reported.resolve();
          return report(...args);
        };
        await request("stateless", "u1", [], async (call) => {
          const response = await client.serve("stateless", call, {
            path: "/broken",
            method: "GET",
          });
          await expect(response.text()).rejects.toMatchObject({
            kind: "interrupted",
            message: expect.stringContaining("The plugin's answer was cut short."),
          });
          // Its grant is held until then, so the Home accepts the report.
          await reported.promise;
        });
      }
    } finally {
      memory.handlers["/report"] = report;
    }
    // Each cut starts a health probe, which the next request waits for: the same host answers.
    expect(await labels()).toContain("kept");
    expect(host.state()).toMatchObject({ status: "ready", generation, pid });
  });

  it("learns from the health probe of code a call cut at its deadline left running, and stops when quiet", async () => {
    const { generation } = host.state();
    const answer = request("stateless", "u1", [], async (call) =>
      (
        await client.serve(
          "stateless",
          call,
          { path: "/stream?hold", method: "GET" },
          { timeoutMs: 1_000 },
        )
      ).text(),
    );
    await expect(answer).rejects.toMatchObject({
      kind: "interrupted",
      message: expect.stringContaining("The plugin's answer was cut short."),
    });
    // The cut answer could not say it; the probe it started reads it from the health answer.
    expect(await labels()).toContain("streamed-1");
    expect(states.slice(-3)).toEqual([
      { status: "idle", generation },
      { status: "starting", generation: generation + 1 },
      expect.objectContaining({ status: "ready", generation: generation + 1 }),
    ]);
  });

  it("reports a call in flight as interrupted when the host is killed, and the next call works", async () => {
    const pid = host.state().pid!;
    // The stream's first chunk proves the call is inside the plugin; the rest comes later.
    const body = await request("stateless", "u1", [], async (call) =>
      (
        await client.serve("stateless", call, { path: "/stream?hold", method: "GET" })
      ).body!.getReader(),
    );
    expect(new TextDecoder().decode((await body.read()).value)).toMatch(/^chunk 1/u);
    // Not SIGTERM, on which workerd finishes the requests it holds first.
    process.kill(pid, "SIGINT");
    const error = await (async () => {
      for (;;) if ((await body.read()).done) return undefined;
    })().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(PluginHostError);
    expect((error as PluginHostError).kind).toBe("interrupted");
    // The chunk the plugin wrote before the host ended stays; the next call reads it.
    expect(await labels()).toEqual(expect.arrayContaining(["kept", "streamed-1"]));
    expect(host.state().pid).not.toBe(pid);
    expect(alive(pid)).toBe(false);
  });

  it("a synchronous loop stalls health and another plugin until the supervisor replaces workerd", async () => {
    const pid = host.state().pid!;
    const started = Promise.withResolvers<void>();
    const notify = memory.handlers["/capabilities/pages/changed"];
    memory.handlers["/capabilities/pages/changed"] = (...args) => {
      started.resolve();
      return notify(...args);
    };
    try {
      const spin = text("stateless", "/spin", { method: "POST" }).catch((error: unknown) => error);
      await started.promise;
      const other = text("multi", "/").catch((error: unknown) => error);
      await expect(client.health()).rejects.toMatchObject({ kind: "interrupted" });
      expect(await spin).toMatchObject({ kind: "interrupted" });
      expect(await other).toMatchObject({ kind: "interrupted" });
      expect(await labels()).toContain("kept");
      expect(host.state().pid).not.toBe(pid);
      expect(alive(pid)).toBe(false);
    } finally {
      memory.handlers["/capabilities/pages/changed"] = notify;
      if (host.state().pid === pid) process.kill(pid, "SIGINT");
    }
  });

  it("refuses to start a second host on the same data directory", async () => {
    const second = supervisor(join(root, "data"), 200);
    try {
      await expect(second.lease()).rejects.toMatchObject({
        kind: "not-started",
        message: expect.stringMatching(/Another Home/u),
      });
    } finally {
      await second.close();
    }
    // The first Home's host is untouched.
    expect(await labels()).toEqual(expect.arrayContaining(["kept", "streamed-1"]));
  });
});

describe("a Home that crashed with its host running", () => {
  const data = () => join(root, "crashed");
  let home: ChildProcess;
  let orphan: number;

  beforeAll(async () => {
    home = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        join(import.meta.dirname, "host-process.crash.test-support.ts"),
        data(),
        artifact,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const [line] = (await once(createInterface({ input: home.stdout! }), "line")) as [string];
    orphan = (JSON.parse(line) as { pid: number }).pid;
    const exited = once(home, "exit");
    home.kill("SIGKILL");
    await exited;
  });
  afterAll(() => {
    if (orphan && alive(orphan)) process.kill(-orphan, "SIGKILL");
  });

  it("reaps workerd before another Home starts, even after SIGKILL", async () => {
    // Only the dead Home held the supervisor's exit channel.
    await vi.waitFor(() => expect(alive(orphan)).toBe(false), { timeout: 10000 });
    const next = supervisor(data());
    try {
      const lease = await next.lease();
      lease.release();
      expect(alive(orphan)).toBe(false);
      expect(next.state()).toMatchObject({ status: "ready" });
      expect(next.state().pid).not.toBe(orphan);
    } finally {
      await next.close();
    }
  });
});
