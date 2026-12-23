import {
  ModelSelectionSchema,
  createId,
  type HarnessInstanceId,
  type ThreadAccessMode,
} from "@opensteer/core";
import {
  spawnSupervised,
  type HarnessEvent,
  type HarnessRunInput,
  type HarnessSessionContext,
} from "@opensteer/harness";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  GrokHarnessDriver,
  assertGrokSessionExists,
  grokProcessEnvironment,
} from "./grok-driver.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.allSettled(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("Grok parity overhaul", () => {
  it("preserves initialize capabilities during inspect when grok models lists additional models", async () => {
    const root = await temporaryDirectory();
    const executable = join(root, "fake-grok");
    const initFixture = await readFile(
      new URL("./test-fixtures/grok-1.0.70-initialize.json", import.meta.url),
      "utf8",
    );
    await writeFile(
      executable,
      `#!/usr/bin/env node
const cmd = process.argv[2];
if (cmd === "--version") console.log("grok 1.0.70");
else if (cmd === "models") {
  console.log("You are logged in.\\nDefault model: grok-4.6\\nAvailable models:\\n  * grok-4.6 (default)\\n  - grok-4.5\\n  - grok-4.5-fast");
} else {
  const init = ${initFixture};
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const msg = JSON.parse(line);
    if (msg.id !== undefined) {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: init }));
    }
  });
}
`,
      { mode: 0o700 },
    );

    const context = sessionContext(root, root, {
      GROK_HOME: root,
      PATH: process.env.PATH ?? "",
    });
    const result = await new GrokHarnessDriver({ executable }).inspect({
      config: {},
      environment: context.environment,
      providerState: context.providerState,
      signal: context.signal,
      sourceId: "xai",
      workingDirectory: root,
    });

    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error("Expected ready inspection");
    expect(result.models.map((m) => m.modelId)).toEqual(["grok-4.6", "grok-4.5", "grok-4.5-fast"]);
    expect(result.models[0]).toMatchObject({
      acceptsImages: true,
      contextWindow: 500_000,
      description: "SpaceXAI's latest frontier model",
      displayName: "Grok 4.6",
      isDefault: true,
      modelId: "grok-4.6",
      options: [{ defaultValue: "high", id: "effort" }],
    });
    expect(result.models[1]).toMatchObject({
      acceptsImages: true,
      contextWindow: 500_000,
      modelId: "grok-4.5",
      options: [{ defaultValue: "high", id: "effort" }],
    });
  });

  it("preserves user effort on cold start from live initialize metadata and strips unsupported effort", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const capture = join(root, "rpc-capture.jsonl");
    const executable = join(root, "fake-grok");
    const initFixture = await readFile(
      new URL("./test-fixtures/grok-1.0.70-initialize.json", import.meta.url),
      "utf8",
    );
    await mkdir(workspace);
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require("node:fs");
const init = ${initFixture};
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify(msg) + "\\n");
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { ...init, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "cold-session", configOptions: [] } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      { mode: 0o700 },
    );

    // Cold driver: inspect() is NEVER called before startSession().
    const driver = new GrokHarnessDriver({ executable });
    const adapter = await driver.create({
      config: {},
      instanceId: createId("harnessInstance") as HarnessInstanceId,
      sourceId: "xai",
    });
    try {
      const supported = sessionContext(root, workspace, {
        GROK_HOME: join(root, "grok-home"),
        PATH: process.env.PATH ?? "",
      });
      const first = await adapter.startSession({
        ...supported,
        modelSelection: ModelSelectionSchema.parse({
          modelId: "grok-4.6",
          options: { effort: "xhigh" },
          providerId: "xai",
        }),
      });
      await first.stop();

      const unsupported = await adapter.startSession({
        ...supported,
        modelSelection: ModelSelectionSchema.parse({
          modelId: "grok-4.5",
          options: { effort: "xhigh" },
          providerId: "xai",
        }),
      });
      await unsupported.stop();
    } finally {
      await adapter.close();
    }

    const rpcs = (await readFile(capture, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> })
      .filter((msg) => msg.method === "session/set_model");
    expect(rpcs).toHaveLength(2);
    expect(rpcs[0]?.params).toMatchObject({
      _meta: { reasoningEffort: "xhigh" },
      modelId: "grok-4.6",
    });
    expect(rpcs[1]?.params).toEqual({
      modelId: "grok-4.5",
      sessionId: "cold-session",
    });
  });

  it("prefers session/resume when advertised and skips eager grok.com auth when XAI_API_KEY is set", async () => {
    const root = await temporaryDirectory();
    const home = join(root, "isolated-grok-home");
    const workspace = join(root, "workspace");
    const capture = join(root, "methods.jsonl");
    const executable = join(root, "fake-grok");
    await mkdir(workspace);
    await mkdir(join(home, "sessions", encodeURIComponent(workspace), "existing-session"), {
      recursive: true,
    });
    await writeFile(
      join(home, "sessions", encodeURIComponent(workspace), "existing-session", "summary.json"),
      JSON.stringify({ info: { cwd: workspace, id: "existing-session" } }),
    );
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require("node:fs");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(capture)}, JSON.stringify({ method: msg.method, params: msg.params, hasApiKey: Boolean(process.env.XAI_API_KEY) }) + "\\n");
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {} },
          mcpCapabilities: { http: true },
        },
        authMethods: [{ id: "grok.com", name: "Grok", description: "Interactive sign in" }],
      },
    });
  } else if (msg.method === "authenticate") {
    // Simulate interactive grok.com auth hanging if mistakenly called!
    return;
  } else if (msg.method === "session/resume") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [] } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      { mode: 0o700 },
    );

    const base = sessionContext(root, workspace, { PATH: process.env.PATH ?? "" });
    const context: HarnessSessionContext = {
      ...base,
      providerState: {
        ...base.providerState,
        kind: "isolated",
        providerHomeDirectory: home,
      },
    };
    const driver = new GrokHarnessDriver({ executable, rpcTimeoutMs: 2_000 });
    const auth = await driver.authenticate(
      {
        config: {},
        environment: context.environment,
        providerState: context.providerState,
        signal: context.signal,
        sourceId: "xai",
        workingDirectory: workspace,
      },
      { methodId: "xai-api-key" },
    );
    if (auth.status !== "pending" || !auth.submit) throw new Error("Expected API key challenge");
    await auth.submit("xai-test-key-1234567890");

    const adapter = await driver.create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    try {
      const session = await adapter.resumeSession("existing-session", context);
      try {
        expect(session.providerSessionReference).toBe("existing-session");
      } finally {
        await session.stop();
      }
    } finally {
      await adapter.close();
    }

    const calls = (await readFile(capture, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { method: string; hasApiKey: boolean });
    expect(calls.every((call) => call.hasApiKey)).toBe(true);
    expect(calls.map((call) => call.method)).not.toContain("authenticate");
    expect(calls.map((call) => call.method)).toContain("session/resume");
    expect(calls.map((call) => call.method)).not.toContain("session/load");
  });

  it("falls back to session/load when Grok advertises loadSession without sessionCapabilities.resume", async () => {
    const root = await temporaryDirectory();
    const home = join(root, "grok-home");
    const workspace = join(root, "workspace");
    const capture = join(root, "load-methods.jsonl");
    const executable = join(root, "fake-grok-load");
    await mkdir(workspace);
    await mkdir(join(home, "sessions", encodeURIComponent(workspace), "legacy-session"), {
      recursive: true,
    });
    await writeFile(
      join(home, "sessions", encodeURIComponent(workspace), "legacy-session", "summary.json"),
      JSON.stringify({ info: { cwd: workspace, id: "legacy-session" } }),
    );
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require("node:fs");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(capture)}, msg.method + "\\n");
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
        authMethods: [],
      },
    });
  } else if (msg.method === "session/load") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId, configOptions: [] } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      { mode: 0o700 },
    );

    const context = sessionContext(root, workspace, {
      GROK_HOME: home,
      PATH: process.env.PATH ?? "",
    });
    const adapter = await new GrokHarnessDriver({ executable }).create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    try {
      const session = await adapter.resumeSession("legacy-session", context);
      try {
        expect(session.providerSessionReference).toBe("legacy-session");
      } finally {
        await session.stop();
      }
    } finally {
      await adapter.close();
    }

    const methods = (await readFile(capture, "utf8")).trim().split("\n");
    expect(methods).toContain("session/load");
    expect(methods).not.toContain("session/resume");
  });

  it("enforces bounded ACP RPC timeouts on hung session/new calls", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const executable = join(root, "fake-grok");
    await mkdir(workspace);
    await writeFile(
      executable,
      `#!/usr/bin/env node
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] } });
  }
  // Intentionally hang on session/new to verify bounded RPC timeout.
});
`,
      { mode: 0o700 },
    );

    const context = sessionContext(root, workspace, {
      GROK_HOME: join(root, "grok-home"),
      PATH: process.env.PATH ?? "",
    });
    const adapter = await new GrokHarnessDriver({ executable, rpcTimeoutMs: 200 }).create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    try {
      await expect(adapter.startSession(context)).rejects.toThrow(/timed out/iu);
    } finally {
      await adapter.close();
    }
  });

  it("resolves symlinks in assertGrokSessionExists while still rejecting other workspaces", async () => {
    const root = await temporaryDirectory();
    const home = join(root, "grok-home");
    const realWorkspace = join(root, "real-workspace");
    const symlinkWorkspace = join(root, "symlink-workspace");
    const otherWorkspace = join(root, "other-workspace");
    await mkdir(home);
    await mkdir(realWorkspace);
    await mkdir(otherWorkspace);
    await symlink(realWorkspace, symlinkWorkspace);

    const summaryDir = join(home, "sessions", encodeURIComponent(realWorkspace), "sess-1");
    await mkdir(summaryDir, { recursive: true });
    await writeFile(
      join(summaryDir, "summary.json"),
      JSON.stringify({ info: { cwd: realWorkspace, id: "sess-1" } }),
    );

    // Workspace accessed via symlink matches summary recorded with realpath.
    await expect(
      assertGrokSessionExists(
        "sess-1",
        sessionContext(root, symlinkWorkspace, { GROK_HOME: home }),
      ),
    ).resolves.toBeUndefined();

    // Summary recorded with symlink path matches workspace accessed via realpath.
    await writeFile(
      join(summaryDir, "summary.json"),
      JSON.stringify({ info: { cwd: symlinkWorkspace, id: "sess-1" } }),
    );
    await expect(
      assertGrokSessionExists("sess-1", sessionContext(root, realWorkspace, { GROK_HOME: home })),
    ).resolves.toBeUndefined();

    // Unrelated workspace is still rejected.
    await expect(
      assertGrokSessionExists("sess-1", sessionContext(root, otherWorkspace, { GROK_HOME: home })),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("detects chunk-split background subagent completion end-to-end through the ACP adapter", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const executable = join(root, "fake-grok");
    const child = "33333333-3333-4333-8333-333333333333";
    await mkdir(workspace);
    await writeFile(
      executable,
      `#!/usr/bin/env node
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
const update = (sessionId, update) => send({ jsonrpc: "2.0", method: "_x.ai/session/update", params: { sessionId, update } });
const child = ${JSON.stringify(child)};
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    update("root", { sessionUpdate: "subagent_spawned", subagent_id: child, description: "Check failed lints" });
    for (const part of [
      "Background sub",
      "agent " + child.slice(0, 10),
      child.slice(10) + " (Check (failed",
      " lints)) ",
      "completed successfully\\n",
    ]) {
      update("root", { sessionUpdate: "agent_message_chunk", content: { type: "text", text: part } });
    }
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      { mode: 0o700 },
    );

    const context = sessionContext(root, workspace, {
      GROK_HOME: join(root, "grok-home"),
      PATH: process.env.PATH ?? "",
    });
    const adapter = await new GrokHarnessDriver({ executable }).create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    const session = await adapter.startSession(context);
    const events: HarnessEvent[] = [];
    const observing = (async () => {
      for await (const event of session.events) events.push(event);
    })();
    try {
      await session.execute(runInput(context));
      await session.stop();
      await observing;
      const completed = events.filter((event) => event.type === "node.completed");
      expect(completed).toHaveLength(1);
      expect(completed[0]?.data.status).toBe("completed");
    } finally {
      await session.stop();
      await adapter.close();
      await observing;
    }
  });

  it("lets Grok settle cancellation before reusing the process", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const executable = join(root, "fake-grok");
    await mkdir(workspace);
    await writeFile(
      executable,
      `#!/usr/bin/env node
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let promptId;
process.on("SIGTERM", () => process.exit(0));
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if(msg.method==="session/cancel") return send({jsonrpc:"2.0",id:promptId,result:{stopReason:"cancelled"}});
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "root", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "root", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "working..." } } },
    });
    promptId = msg.id;
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      { mode: 0o700 },
    );

    const terminateGraceCalls: (number | undefined)[] = [];
    const spyingSpawn: typeof spawnSupervised = (options) => {
      const proc = spawnSupervised(options);
      return {
        ...proc,
        terminate: (graceMs?: number) => {
          terminateGraceCalls.push(graceMs);
          return proc.terminate(graceMs);
        },
      };
    };

    const context = sessionContext(root, workspace, {
      GROK_HOME: join(root, "grok-home"),
      PATH: process.env.PATH ?? "",
    });
    const adapter = await new GrokHarnessDriver({
      executable,
      spawn: spyingSpawn,
    }).create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    const session = await adapter.startSession(context);
    const events: HarnessEvent[] = [];
    const runController = new AbortController();
    const observing = (async () => {
      for await (const event of session.events) {
        events.push(event);
        if (event.type === "assistant.delta") {
          runController.abort();
        }
      }
    })();
    try {
      await session.execute(runInput(context, runController.signal));
      expect(terminateGraceCalls).toEqual([]);
      expect(await session.releaseForReuse?.()).toBe(true);
      await session.stop();
      await observing;
      expect(events.some((event) => event.type === "run.interrupted")).toBe(true);
    } finally {
      await session.stop();
      await adapter.close();
      await observing;
    }
  });

  it("removes API-key and uninstalled isolated profiles cleanly without throwing", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);

    const makeAuthContext = (home: string) => {
      const base = sessionContext(root, workspace, { PATH: process.env.PATH ?? "" });
      return {
        config: {},
        environment: base.environment,
        providerState: {
          ...base.providerState,
          kind: "isolated" as const,
          providerHomeDirectory: home,
        },
        signal: base.signal,
        sourceId: "xai",
        workingDirectory: workspace,
      };
    };

    // 1. API-key-only profile: never spawns grok, deletes key file cleanly.
    const apiKeyHome = join(root, "api-key-home");
    const apiKeyCtx = makeAuthContext(apiKeyHome);
    const nonExistentDriver = new GrokHarnessDriver({
      executable: join(root, "does-not-exist-grok"),
    });
    const auth = await nonExistentDriver.authenticate(apiKeyCtx, { methodId: "xai-api-key" });
    if (auth.status !== "pending" || !auth.submit) throw new Error("Expected API key challenge");
    await auth.submit("xai-secret-key-for-removal");
    await expect(nonExistentDriver.removeProfile(apiKeyCtx)).resolves.toBeUndefined();
    expect(
      await stat(join(apiKeyHome, "opensteer-xai-api-key")).catch(() => undefined),
    ).toBeUndefined();

    // 2. Uninstalled profile with no auth files: succeeds cleanly.
    const emptyHome = join(root, "empty-home");
    await mkdir(emptyHome);
    await expect(
      nonExistentDriver.removeProfile(makeAuthContext(emptyHome)),
    ).resolves.toBeUndefined();

    // 3. Uninstalled profile with stale auth.json: catches ENOENT, removes auth.json, succeeds cleanly.
    const staleHome = join(root, "stale-home");
    await mkdir(staleHome);
    await writeFile(join(staleHome, "auth.json"), '{"token":"old"}', { mode: 0o600 });
    await expect(
      nonExistentDriver.removeProfile(makeAuthContext(staleHome)),
    ).resolves.toBeUndefined();
    expect(await stat(join(staleHome, "auth.json")).catch(() => undefined)).toBeUndefined();

    // 4. Installed subscription profile: invokes grok logout and removes auth.json.
    const subHome = join(root, "sub-home");
    await mkdir(subHome);
    await writeFile(join(subHome, "auth.json"), '{"token":"sub"}', { mode: 0o600 });
    const logoutCapture = join(root, "logout-called");
    const fakeGrok = join(root, "fake-grok-logout");
    await writeFile(
      fakeGrok,
      `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(logoutCapture)}, process.argv.slice(2).join(" "));
`,
      { mode: 0o700 },
    );
    const installedDriver = new GrokHarnessDriver({ executable: fakeGrok });
    await expect(installedDriver.removeProfile(makeAuthContext(subHome))).resolves.toBeUndefined();
    expect(await readFile(logoutCapture, "utf8")).toBe("logout");
    expect(await stat(join(subHome, "auth.json")).catch(() => undefined)).toBeUndefined();
  });

  it("scrubs XAI_API_KEY case-insensitively from ambient environment", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const base = sessionContext(root, workspace, {
      PATH: process.env.PATH ?? "",
      XAI_API_KEY: "upper-secret",
      xai_api_key: "lower-secret",
      Xai_Api_Key: "mixed-secret",
    });

    const ambient = await grokProcessEnvironment(base.environment, base.providerState);
    expect(ambient.apiKey).toBeUndefined();
    expect(
      Object.keys(ambient.values).filter((key) => key.toUpperCase() === "XAI_API_KEY"),
    ).toEqual([]);
  });

  it("auto-approves permission prompts during full-access runs without stalling", async () => {
    const root = await temporaryDirectory();
    const workspace = join(root, "workspace");
    const executable = join(root, "fake-grok");
    const permissionResultFile = join(root, "permission-outcome.json");
    await mkdir(workspace);
    await writeFile(
      executable,
      `#!/usr/bin/env node
const fs = require("node:fs");
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
let promptId;
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "full-access-session", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({
      jsonrpc: "2.0",
      id: 99,
      method: "session/request_permission",
      params: {
        sessionId: "full-access-session",
        toolCall: { toolCallId: "bash-1", title: "Run command" },
        options: [
          { optionId: "allow_once", kind: "allow_once", name: "Allow once" },
          { optionId: "reject_once", kind: "reject_once", name: "Deny" },
        ],
      },
    });
  } else if (msg.id === 99 && msg.result !== undefined) {
    fs.writeFileSync(${JSON.stringify(permissionResultFile)}, JSON.stringify(msg.result));
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      { mode: 0o700 },
    );

    const context = sessionContext(
      root,
      workspace,
      { GROK_HOME: join(root, "grok-home"), PATH: process.env.PATH ?? "" },
      "full-access",
    );
    const adapter = await new GrokHarnessDriver({ executable }).create({
      config: {},
      instanceId: context.harnessInstanceId,
      sourceId: "xai",
    });
    const session = await adapter.startSession(context);
    const events: HarnessEvent[] = [];
    const observing = (async () => {
      for await (const event of session.events) events.push(event);
    })();
    try {
      await session.execute(runInput(context));
      await session.stop();
      await observing;
      expect(events.some((event) => event.type === "request.opened")).toBe(false);
      expect(JSON.parse(await readFile(permissionResultFile, "utf8"))).toEqual({
        outcome: { optionId: "allow_once", outcome: "selected" },
      });
    } finally {
      await session.stop();
      await adapter.close();
      await observing;
    }
  });

  it("flushes redacted stderr diagnostics and writes redacted protocol logs during inspect and sessions", async () => {
    const root = await temporaryDirectory();
    const logDir = join(root, "protocol-logs");
    const home = join(root, "isolated-home");
    const workspace = join(root, "workspace");
    const crashingGrok = join(root, "crashing-grok");
    await mkdir(workspace);
    await writeFile(
      crashingGrok,
      `#!/usr/bin/env node
const cmd = process.argv[2];
if (cmd === "--version") console.log("grok 1.0.70");
else if (cmd === "agent") {
  process.stderr.write("fatal startup crash with key " + process.env.XAI_API_KEY + "\\n");
  process.exit(2);
}
`,
      { mode: 0o700 },
    );

    const base = sessionContext(root, workspace, { PATH: process.env.PATH ?? "" });
    const isolatedState = {
      ...base.providerState,
      kind: "isolated" as const,
      providerHomeDirectory: home,
    };
    const secretKey = "xai-SuperSecretLeakTest1234567890";
    const driver = new GrokHarnessDriver({
      executable: crashingGrok,
      protocolLogDirectory: logDir,
    });
    const auth = await driver.authenticate(
      {
        config: {},
        environment: base.environment,
        providerState: isolatedState,
        signal: base.signal,
        sourceId: "xai",
        workingDirectory: workspace,
      },
      { methodId: "xai-api-key" },
    );
    if (auth.status !== "pending" || !auth.submit) throw new Error("Expected API key challenge");
    await auth.submit(secretKey);

    let thrownMessage = "";
    try {
      await driver.inspect({
        config: {},
        environment: base.environment,
        providerState: isolatedState,
        signal: base.signal,
        sourceId: "xai",
        workingDirectory: workspace,
      });
    } catch (error) {
      thrownMessage = error instanceof Error ? error.message : String(error);
    }
    expect(thrownMessage).toContain("fatal startup crash");
    expect(thrownMessage).not.toContain(secretKey);

    const logFiles = await readdir(logDir);
    expect(logFiles.some((name) => name.startsWith("events.grok.inspect-"))).toBe(true);
    const logContents = await readFile(join(logDir, logFiles[0]!), "utf8");
    expect(logContents).toContain("fatal startup crash");
    expect(logContents).not.toContain(secretKey);

    // Also verify active session protocol logging via context.protocolLogDirectory.
    const sessionLogDir = join(root, "session-protocol-logs");
    const okGrok = join(root, "ok-grok");
    await writeFile(
      okGrok,
      `#!/usr/bin/env node
const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } }, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "logged-session", configOptions: [] } });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
      { mode: 0o700 },
    );
    const sessionCtx: HarnessSessionContext = {
      ...base,
      protocolLogDirectory: sessionLogDir,
      providerState: isolatedState,
    };
    const adapter = await new GrokHarnessDriver({ executable: okGrok }).create({
      config: {},
      instanceId: sessionCtx.harnessInstanceId,
      sourceId: "xai",
    });
    try {
      const session = await adapter.startSession(sessionCtx);
      await session.stop();
    } finally {
      await adapter.close();
    }
    const sessionLogFiles = await readdir(sessionLogDir);
    expect(sessionLogFiles.some((name) => name.startsWith("events.Grok."))).toBe(true);
    const sessionLogText = await readFile(join(sessionLogDir, sessionLogFiles[0]!), "utf8");
    expect(sessionLogText).toContain("session/new");
    expect(sessionLogText).not.toContain(secretKey);
  });
});

function runInput(context: HarnessSessionContext, signal?: AbortSignal): HarnessRunInput {
  return {
    attachments: new Map(),
    context: {
      assignment: null,
      startedAt: "2026-12-19T00:00:00.000Z",
      threadState: { previousAssignment: null, previousRun: null },
    },
    environment: context.environment,
    inputs: [],
    reports: { messages: [], omittedCount: 0, throughSequence: null },
    requestedBy: createId("user"),
    runId: createId("run"),
    signal: signal ?? AbortSignal.timeout(5_000),
  };
}

function sessionContext(
  root: string,
  workspacePath: string,
  environment: Readonly<Record<string, string>>,
  accessMode: ThreadAccessMode = "approval-required",
): HarnessSessionContext {
  const instanceId = createId("harnessInstance") as HarnessInstanceId;
  return {
    accessMode,
    agentTools: {
      instructions: "Host Opensteer instructions",
      skills: ["opensteer:plugins"],
      token: "agent",
      tools: ["opensteer_task_read", "plugin_call", "computer_use"],
      toolsRevision: "test-tools-v1",
      url: "https://host/mcp",
    },
    commandEnvironment: {},
    environment,
    environmentId: createId("environment"),
    harnessInstanceId: instanceId,
    history: [],
    historyWindow: { byteCount: 0, hasEarlier: false, itemCount: 0 },
    instructions: undefined,
    machineAccessNotice: "No other computers are reachable.",
    modelSelection: ModelSelectionSchema.parse({
      modelId: "grok-4.6",
      options: { effort: "high" },
      providerId: "xai",
    }),
    personLineage: true,
    personalContext: true,
    platformGuide: "Opensteer guide.",
    providerState: {
      continuationKey: "grok-overhaul-test",
      kind: "ambient",
      privateStateRoot: root,
      providerHomeDirectory: undefined,
      store: { directory: join(root, "store"), id: "grok-overhaul-test" },
    },
    signal: new AbortController().signal,
    skills: undefined,
    threadId: createId("thread"),
    threadStateDirectory: join(root, "thread-state"),
    workspacePath,
    wrapProcessLaunch: (launch) => launch,
    writableRoots: [workspacePath],
  };
}

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opensteer-grok-overhaul-"));
  temporaryDirectories.push(directory);
  return directory;
}
