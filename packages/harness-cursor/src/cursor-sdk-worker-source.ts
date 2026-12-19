import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeErrorCode } from "@opensteer/shared/nodeError";

/**
 * Self-contained ESM Node worker executing `@cursor/sdk` and `@cursor/sdk/sqlite`
 * in an isolated child process over NDJSON stdio IPC.
 *
 * Isolating `@cursor/sdk` mirrors T3 Code's `CursorAgentSdkWorker`:
 * - Protects the Runner from Cursor shell-spawn (`dump_zsh_state`/`dump_bash_state`),
 *   closed-stream (`WriteIterableClosedError`), and stall-abort unhandled rejections.
 * - Redirects all SDK `stdout` / `console.log` writes to `stderr` so `stdout` carries
 *   strict NDJSON frames only.
 * - Shares a ref-counted `SqliteLocalAgentStore` per workspace (`persistRunEvents: false`)
 *   and prewarms sandbox support once before `sandboxOptions.enabled === false` opens.
 * - Reads `~/.cursor/cli-config.json` (`network.useHttp1ForAgent`) and configures the SDK.
 */
export const CURSOR_SDK_WORKER_SOURCE = `#!/usr/bin/env node
import { AsyncLocalStorage } from "node:async_hooks";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

// Scrub Electron/AppImage launcher variables before loading any SDK modules.
delete process.env.ELECTRON_RUN_AS_NODE;

// Reserve real stdout exclusively for NDJSON protocol frames.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
const rawStderrWrite = process.stderr.write.bind(process.stderr);
process.stdout.on("error", () => {});
process.stderr.on("error", () => {});
process.stdout.write = rawStderrWrite;
console.log = console.info = console.debug = console.warn = console.error;

const SHELL_SPAWN_MARKERS = [
  "dump_zsh_state",
  "dump_bash_state",
  "__CURSOR_SANDBOX_ENV_RESTORE",
];

function isCursorShellSpawnFailure(error) {
  if (typeof error !== "object" || error === null) return false;
  const syscall = Reflect.get(error, "syscall");
  const code = Reflect.get(error, "code");
  const spawnargs = Reflect.get(error, "spawnargs");
  if (typeof syscall !== "string" || !syscall.startsWith("spawn") || typeof code !== "string" || !Array.isArray(spawnargs)) {
    return false;
  }
  return spawnargs.some((arg) => typeof arg === "string" && SHELL_SPAWN_MARKERS.some((marker) => arg.includes(marker)));
}

function isCursorClosedStreamWrite(error) {
  if (!(error instanceof Error)) return false;
  if (error.name === "WriteIterableClosedError") return true;
  return (
    error.name === "ConnectError" &&
    error.cause instanceof Error &&
    Reflect.get(error.cause, "code") === "ERR_STREAM_WRITE_AFTER_END"
  );
}

function isCursorStallAbort(error) {
  return (
    error instanceof Error &&
    error.name === "AbortError" &&
    typeof error.stack === "string" &&
    /^\\s+at (?:\\S+\\.)?onStall\\b/m.test(error.stack)
  );
}

process.on("unhandledRejection", (reason) => {
  if (isCursorShellSpawnFailure(reason)) {
    console.error("Cursor shell spawn failed. Worker will keep running.", reason);
    return;
  }
  if (isCursorClosedStreamWrite(reason)) {
    console.error("Cursor SDK wrote to a closed stream. Worker will keep running.");
    return;
  }
  if (isCursorStallAbort(reason)) {
    console.error("Cursor SDK aborted a stalled request. Worker will keep running.");
    return;
  }
  console.error("Unhandled rejection in Cursor SDK worker:", reason);
  process.exit(1);
});

const require = createRequire(import.meta.url);
let cachedSdk;
let cachedSqlite;
let configuredHttp1 = false;
let cliUseHttp1 = false;

async function readCliUseHttp1ForAgent() {
  const configDir = process.env.CURSOR_CONFIG_DIR?.trim()
    ? process.env.CURSOR_CONFIG_DIR.trim()
    : process.env.XDG_CONFIG_HOME?.trim()
      ? join(process.env.XDG_CONFIG_HOME.trim(), "cursor")
      : join(homedir(), ".cursor");
  const configPath = join(configDir, "cli-config.json");
  try {
    const raw = await readFile(configPath, "utf8");
    const parsed = JSON.parse(raw);
    return parsed?.network?.useHttp1ForAgent === true;
  } catch {
    return false;
  }
}

function loadSdk() {
  if (cachedSdk === undefined) {
    const sdkPath = process.env.OPENSTEER_CURSOR_SDK_PATH || "@cursor/sdk";
    cachedSdk = require(sdkPath);
  }
  if (cliUseHttp1 && !configuredHttp1 && cachedSdk?.Cursor?.configure) {
    cachedSdk.Cursor.configure({ local: { useHttp1ForAgent: true } });
    configuredHttp1 = true;
  }
  return cachedSdk;
}

function loadSqlite() {
  if (cachedSqlite === undefined) {
    const sqlitePath = process.env.OPENSTEER_CURSOR_SQLITE_PATH || "@cursor/sdk/sqlite";
    cachedSqlite = require(sqlitePath);
  }
  return cachedSqlite;
}

function sdkErrorKind(error) {
  if (typeof error !== "object" || error === null) return undefined;
  if (cachedSdk) {
    if (cachedSdk.AuthenticationError && error instanceof cachedSdk.AuthenticationError) return "AuthenticationError";
    if (cachedSdk.ConfigurationError && error instanceof cachedSdk.ConfigurationError) return "ConfigurationError";
    if (cachedSdk.CursorSdkError && error instanceof cachedSdk.CursorSdkError) return "CursorSdkError";
  }
  const name = Reflect.get(error, "name");
  if (name === "AuthenticationError" || name === "ConfigurationError" || name === "CursorSdkError") {
    return name;
  }
  return undefined;
}

function safeGet(obj, key) {
  try {
    return Reflect.get(obj, key);
  } catch {
    return undefined;
  }
}

function safeString(value) {
  if (typeof value === "string") return value;
  try {
    return String(value);
  } catch {
    return "[Unserializable error]";
  }
}

function serializeBlockedServers(servers) {
  if (!Array.isArray(servers)) return undefined;
  const names = servers.flatMap((entry) => {
    if (typeof entry === "string" && entry.length > 0) return [entry];
    if (typeof entry === "object" && entry !== null) {
      const name = safeGet(entry, "name");
      return typeof name === "string" && name.length > 0 ? [name] : [];
    }
    return [];
  });
  return names.length === 0 ? undefined : names;
}

function serializeError(error, depth = 0, seen = new Set()) {
  if (typeof error === "object" && error !== null) {
    if (seen.has(error)) return { name: "Error", message: "[Circular error cause]" };
    seen.add(error);
    const name = safeGet(error, "name");
    const message = safeGet(error, "message");
    const stack = safeGet(error, "stack");
    const code = safeGet(error, "code");
    const status = safeGet(error, "status");
    const servers = serializeBlockedServers(safeGet(error, "servers"));
    const cause = depth < 8 ? safeGet(error, "cause") : undefined;
    let kind;
    try {
      kind = sdkErrorKind(error);
    } catch {
      kind = undefined;
    }
    return {
      name: typeof name === "string" && name.length > 0 ? name : "Error",
      message: typeof message === "string" ? message : safeString(error),
      ...(typeof stack === "string" ? { stack } : {}),
      ...(typeof code === "string" ? { code } : {}),
      ...(typeof status === "number" ? { status } : {}),
      ...(kind !== undefined ? { sdkErrorKind: kind } : {}),
      ...(servers !== undefined ? { servers } : {}),
      ...(cause !== undefined ? { cause: serializeError(cause, depth + 1, seen) } : {}),
    };
  }
  return { name: "Error", message: safeString(error) };
}

function serializeRunResult(result) {
  if (!result || typeof result !== "object") return result;
  return {
    status: result.status,
    ...(result.result !== undefined ? { result: result.result } : {}),
    ...(result.model !== undefined ? { model: result.model } : {}),
    ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
    ...(result.error !== undefined ? { error: serializeError(result.error) } : {}),
  };
}

function jsonReplacer(_key, value) {
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) {
    return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString("base64");
  }
  return value;
}

function writeFrame(frame) {
  try {
    rawStdoutWrite(JSON.stringify(frame, jsonReplacer) + "\\n");
  } catch (error) {
    console.error("Failed to write Cursor worker frame:", error);
  }
}

function isCancellationError(error) {
  const seen = new Set();
  let cur = error;
  while (typeof cur === "object" && cur !== null && !seen.has(cur)) {
    if (Reflect.get(cur, "name") === "AbortError") return true;
    seen.add(cur);
    cur = Reflect.get(cur, "cause");
  }
  return false;
}

function isActiveRunConflict(error) {
  return error instanceof Error && /already has active run/i.test(error.message);
}

function isSandboxUnsupported(error) {
  const seen = new Set();
  let cur = error;
  while (typeof cur === "object" && cur !== null && !seen.has(cur)) {
    seen.add(cur);
    if (cur instanceof Error && cur.message.includes("sandboxing is not supported")) return true;
    cur = Reflect.get(cur, "cause");
  }
  return false;
}

function isDisposableStore(store) {
  return (
    typeof store === "object" &&
    store !== null &&
    "agents" in store &&
    "runs" in store &&
    "checkpoints" in store &&
    "runEvents" in store &&
    "dispose" in store &&
    typeof store.dispose === "function"
  );
}

// Startup phase & background shell hooks matching @cursor/sdk global symbols.
const startupPhaseSymbol = Symbol.for("@cursor/sdk.startupPhase");
const startupPhaseStorage = new AsyncLocalStorage();
function withStartupPhases(listener, fn) {
  globalThis[startupPhaseSymbol] ??= (phase) => {
    if (typeof phase === "string") startupPhaseStorage.getStore()?.(phase);
  };
  return startupPhaseStorage.run(listener, fn);
}

const backgroundShellSymbol = Symbol.for("@cursor/sdk.backgroundShell");
const backgroundShellListeners = new Map();
function registerBackgroundShellListener(agentId, listener) {
  globalThis[backgroundShellSymbol] ??= ({ conversationId, command, shell }) => {
    const handler = typeof conversationId === "string" ? backgroundShellListeners.get(conversationId) : undefined;
    if (!handler) return false;
    const base = {
      id: String(shell.id),
      pid: typeof shell.pid === "number" ? shell.pid : undefined,
      command: typeof command === "string" ? command : "",
    };
    handler({ ...base, type: "started", stop: () => shell.abort() });
    shell.onComplete((outcome) => {
      handler({
        ...base,
        type: "ended",
        stopped: outcome?.aborted === true,
        exitCode: typeof outcome?.code === "number" ? outcome.code : undefined,
        outputPath: typeof outcome?.outputPath === "string" ? outcome.outputPath : undefined,
      });
    });
    return true;
  };
  backgroundShellListeners.set(agentId, listener);
}

// Ref-counted SQLite local agent store per workspaceRef.
const workspaceStores = new Map();
let storeLock = Promise.resolve();
function withStoreLock(fn) {
  const next = storeLock.then(fn, fn);
  storeLock = next.then(() => undefined, () => undefined);
  return next;
}

function acquireWorkspaceStore(workspaceRef) {
  return withStoreLock(async () => {
    const existing = workspaceStores.get(workspaceRef);
    if (existing) {
      existing.users += 1;
      return existing;
    }
    const sqlite = loadSqlite();
    const raw = await sqlite.SqliteLocalAgentStore.open({ workspaceRef });
    if (!isDisposableStore(raw)) return undefined;
    const entry = {
      store: Object.assign(raw, { persistRunEvents: false }),
      users: 1,
    };
    workspaceStores.set(workspaceRef, entry);
    return entry;
  });
}

function releaseWorkspaceStore(workspaceRef, entry) {
  return withStoreLock(async () => {
    entry.users -= 1;
    if (entry.users > 0) return;
    if (workspaceStores.get(workspaceRef) === entry) workspaceStores.delete(workspaceRef);
    try {
      await entry.store.dispose();
    } catch {
      // Ignore disposal errors on shutdown.
    }
  });
}

let prewarmPromise;
async function primeSandboxSupport(options) {
  if (prewarmPromise) return prewarmPromise;
  prewarmPromise = (async () => {
    try {
      const sdk = loadSdk();
      const cwd = typeof options?.local?.cwd === "string" ? options.local.cwd : undefined;
      const platform = await sdk.createAgentPlatform(cwd === undefined ? {} : { workspaceRef: cwd });
      const dispose = await platform.prewarmLocalWorkspace({
        ...(options?.apiKey === undefined ? {} : { apiKey: options.apiKey }),
        local: {
          ...(cwd === undefined ? {} : { cwd }),
          settingSources: [],
          sandboxOptions: { enabled: true },
        },
      });
      if (typeof dispose === "function") await dispose();
    } catch {
      // Prewarm is best-effort.
    }
  })();
  return prewarmPromise;
}

const sessions = new Map();
const openingSessions = new Set();
const closedWhileOpening = new Set();
const activeSends = new Map();
const startingSends = new Set();
const cancelledWhileStarting = new Set();
const backgroundShellStops = new Map();
const activeTextGenerates = new Map();
let shuttingDown = false;

async function closeOneSession(sessionId) {
  const prefix = sessionId + ":";
  for (const key of backgroundShellStops.keys()) {
    if (key.startsWith(prefix)) backgroundShellStops.delete(key);
  }
  if (openingSessions.has(sessionId)) closedWhileOpening.add(sessionId);
  const session = sessions.get(sessionId);
  sessions.delete(sessionId);
  for (const [sendId, entry] of activeSends.entries()) {
    if (entry.sessionId === sessionId) activeSends.delete(sendId);
  }
  if (!session) return;
  try {
    await Promise.race([
      session.close(),
      new Promise((resolve) => setTimeout(resolve, 3_000)),
    ]);
  } catch {
    // Best-effort close.
  }
}

async function closeAllSessions() {
  const ids = Array.from(new Set([...sessions.keys(), ...openingSessions]));
  await Promise.allSettled(ids.map((id) => closeOneSession(id)));
}

async function handleOpen(req) {
  openingSessions.add(req.id);
  let storeEntry;
  let storeKey;
  let released = false;
  const releaseStore = async () => {
    if (released || !storeEntry || !storeKey) return;
    released = true;
    await releaseWorkspaceStore(storeKey, storeEntry);
  };
  try {
    const sdk = loadSdk();
    const { Agent, createAgentPlatform } = sdk;
    if (req.options?.local?.sandboxOptions?.enabled === false) {
      await primeSandboxSupport(req.options);
    }
    const cwd = typeof req.options?.local?.cwd === "string" ? req.options.local.cwd : undefined;
    const storeCwd = req.storeCwd;
    storeKey = req.operation === "resume" && storeCwd !== undefined ? storeCwd : cwd;
    if (storeKey !== undefined) {
      storeEntry = await acquireWorkspaceStore(storeKey);
    }
    const store = storeEntry?.store;
    const effectiveOptions =
      store === undefined
        ? req.options
        : { ...req.options, local: { ...req.options.local, store } };
    const storePlatform =
      req.operation === "resume" && storeCwd !== undefined && storeCwd !== cwd
        ? await createAgentPlatform({
            workspaceRef: storeCwd,
            ...(store === undefined ? {} : { localStore: store }),
          })
        : undefined;
    const agent =
      req.operation === "create"
        ? await Agent.create(effectiveOptions)
        : storePlatform === undefined
          ? await Agent.resume(req.agentId, effectiveOptions)
          : await storePlatform.resumeAgent(req.agentId, effectiveOptions);

    if (closedWhileOpening.delete(req.id) || shuttingDown) {
      try {
        agent.close();
      } catch {
        // Ignore close error.
      }
      await releaseStore();
      const abortErr = Object.assign(new Error("Cursor session was closed while opening."), { name: "AbortError" });
      writeFrame({ type: "response", id: req.id, ok: false, error: { method: "open", cause: serializeError(abortErr) } });
      return;
    }

    let firstResumedSend = req.operation === "resume";
    let shellListener;
    const localRunQuery = {
      runtime: "local",
      ...(cwd === undefined ? {} : { cwd }),
      ...(store === undefined ? {} : { store }),
    };
    const storeView = async () =>
      storePlatform ??
      (await createAgentPlatform({
        ...(cwd === undefined ? {} : { workspaceRef: cwd }),
        ...(store === undefined ? {} : { localStore: store }),
      }));

    const session = {
      agentId: agent.agentId,
      agent,
      storePlatform,
      localRunQuery,
      storeView,
      consumeFirstResumedSend: () => {
        const value = firstResumedSend;
        firstResumedSend = false;
        return value;
      },
      setShellListener: (listener) => {
        shellListener = listener;
        registerBackgroundShellListener(agent.agentId, listener);
      },
      close: async () => {
        try {
          if (shellListener && backgroundShellListeners.get(agent.agentId) === shellListener) {
            backgroundShellListeners.delete(agent.agentId);
          }
          agent.close();
        } finally {
          await releaseStore();
        }
      },
    };
    sessions.set(req.id, session);
    writeFrame({ type: "response", id: req.id, ok: true, result: { agentId: agent.agentId } });
  } catch (error) {
    closedWhileOpening.delete(req.id);
    await releaseStore();
    writeFrame({
      type: "response",
      id: req.id,
      ok: false,
      error: { method: "agent." + req.operation, cause: serializeError(error) },
    });
  } finally {
    openingSessions.delete(req.id);
  }
}

async function handleSend(req) {
  const session = sessions.get(req.sessionId);
  if (!session) {
    writeFrame({
      type: "response",
      id: req.id,
      ok: false,
      error: { method: "run.start", cause: serializeError(new Error("Cursor SDK session is not open.")) },
    });
    return;
  }
  startingSends.add(req.id);
  const bufferedDeltas = [];
  let runStarted = false;
  let deltaQueue = Promise.resolve();
  let deltaError;

  const emitDelta = (update) => {
    deltaQueue = deltaQueue
      .then(() => {
        if (deltaError !== undefined) return;
        if (!sessions.has(req.sessionId) || cancelledWhileStarting.has(req.id)) return;
        writeFrame({ type: "delta", sendId: req.id, update });
      })
      .catch((error) => {
        deltaError ??= error;
      });
    return deltaQueue;
  };

  if (req.listenBackgroundShells === true) {
    session.setShellListener((event) => {
      const key = req.sessionId + ":" + event.id;
      if (event.type === "started") {
        backgroundShellStops.set(key, event.stop);
        writeFrame({
          type: "backgroundShell",
          sessionId: req.sessionId,
          event: { type: "started", id: event.id, pid: event.pid, command: event.command },
        });
      } else {
        backgroundShellStops.delete(key);
        writeFrame({ type: "backgroundShell", sessionId: req.sessionId, event });
      }
    });
  }

  const startSdkRun = () => {
    if (req.summarize === true) return session.agent.summarize();
    const sendOptions = {
      ...(req.options ?? {}),
      onDelta: async ({ update }) => {
        if (runStarted) await emitDelta(update);
        else bufferedDeltas.push(update);
      },
    };
    if (req.resume === true) {
      if (typeof session.agent.resumeTurn !== "function") {
        throw new Error("This Cursor SDK agent cannot resume.");
      }
      return session.agent.resumeTurn(sendOptions);
    }
    return session.agent.send(req.message, sendOptions);
  };

  const invokeStart = () =>
    withStartupPhases((phase) => {
      if (startingSends.has(req.id)) {
        writeFrame({ type: "startupPhase", sendId: req.id, phase });
      }
    }, startSdkRun);

  let run;
  try {
    const canCancelStaleActiveRun = req.resume !== true && session.consumeFirstResumedSend();
    try {
      run = await invokeStart();
    } catch (error) {
      if (!canCancelStaleActiveRun || !isActiveRunConflict(error)) throw error;
      const sdk = loadSdk();
      let runningRun;
      let cursor;
      do {
        const page = session.storePlatform
          ? await session.storePlatform.listRuns(session.agentId, cursor === undefined ? {} : { cursor })
          : await sdk.Agent.listRuns(session.agentId, {
              ...session.localRunQuery,
              ...(cursor === undefined ? {} : { cursor }),
            });
        const items = Array.isArray(page?.items) ? page.items : [];
        for (const item of items) {
          if (item?.status === "running") runningRun = item;
        }
        cursor = page?.nextCursor;
      } while (cursor !== undefined);
      if (!runningRun) throw error;
      if (session.storePlatform) await session.storePlatform.cancelRun(runningRun.id);
      else await sdk.Agent.cancelRun(runningRun.id, session.localRunQuery);
      run = await invokeStart();
    }
  } catch (error) {
    startingSends.delete(req.id);
    cancelledWhileStarting.delete(req.id);
    writeFrame({
      type: "response",
      id: req.id,
      ok: false,
      error: { method: req.resume === true ? "run.resume" : "run.start", cause: serializeError(error) },
    });
    return;
  }

  startingSends.delete(req.id);
  if (!sessions.has(req.sessionId) || cancelledWhileStarting.delete(req.id)) {
    try {
      await Promise.race([run.cancel(), new Promise((resolve) => setTimeout(resolve, 3_000))]);
    } catch {
      // Ignore cancel error.
    }
    const abortErr = Object.assign(new Error("Cursor run was cancelled while starting."), { name: "AbortError" });
    writeFrame({
      type: "response",
      id: req.id,
      ok: false,
      error: { method: req.resume === true ? "run.resume" : "run.start", cause: serializeError(abortErr) },
    });
    return;
  }

  activeSends.set(req.id, { sessionId: req.sessionId, run });
  writeFrame({ type: "response", id: req.id, ok: true, result: { runId: run.id, agentId: run.agentId } });
  runStarted = true;
  for (const update of bufferedDeltas) await emitDelta(update);

  void (async () => {
    try {
      const result = await run.wait();
      await deltaQueue;
      if (deltaError !== undefined) throw deltaError;
      activeSends.delete(req.id);
      writeFrame({ type: "runDone", sendId: req.id, ok: true, result: serializeRunResult(result) });
    } catch (error) {
      activeSends.delete(req.id);
      writeFrame({
        type: "runDone",
        sendId: req.id,
        ok: false,
        error: { method: "run.wait", cause: serializeError(error) },
      });
    }
  })();
}

async function handleTextGenerate(req) {
  const controller = new AbortController();
  activeTextGenerates.set(req.id, controller);
  let store;
  try {
    const sdk = loadSdk();
    const sqlite = loadSqlite();
    store = Object.assign(
      await sqlite.SqliteLocalAgentStore.open({ workspaceRef: req.cwd, stateRoot: req.stateRoot }),
      { persistRunEvents: false },
    );
    const runWithSandbox = async (sandboxEnabled) => {
      if (controller.signal.aborted) {
        throw Object.assign(new Error("Cursor text generation cancelled."), { name: "AbortError" });
      }
      const agent = await sdk.Agent.create({
        ...(req.apiKey === undefined ? {} : { apiKey: req.apiKey }),
        mode: "agent",
        tools: [],
        ...(req.model === undefined ? {} : { model: req.model }),
        local: {
          cwd: req.cwd,
          store,
          autoReview: false,
          sandboxOptions: { enabled: sandboxEnabled },
          settingSources: [],
          enableAgentRetries: true,
        },
      });
      try {
        if (controller.signal.aborted) {
          throw Object.assign(new Error("Cursor text generation cancelled."), { name: "AbortError" });
        }
        const run = await agent.send(req.prompt);
        const onAbort = () => {
          void run.cancel().catch(() => {});
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        try {
          if (controller.signal.aborted) await run.cancel().catch(() => {});
          return await run.wait();
        } finally {
          controller.signal.removeEventListener("abort", onAbort);
        }
      } finally {
        try {
          if (typeof agent[Symbol.asyncDispose] === "function") {
            await Promise.race([agent[Symbol.asyncDispose](), new Promise((resolve) => setTimeout(resolve, 5_000))]);
          } else {
            agent.close();
          }
        } catch {
          // Ignore dispose error.
        }
      }
    };

    let result;
    try {
      result = await runWithSandbox(true);
    } catch (error) {
      if (!isSandboxUnsupported(error) || controller.signal.aborted) throw error;
      result = await runWithSandbox(false);
    }
    writeFrame({ type: "response", id: req.id, ok: true, result: serializeRunResult(result) });
  } catch (error) {
    writeFrame({
      type: "response",
      id: req.id,
      ok: false,
      error: { method: "textGenerate", cause: serializeError(error) },
    });
  } finally {
    activeTextGenerates.delete(req.id);
    if (store && typeof store.dispose === "function") {
      await store.dispose().catch(() => {});
    }
  }
}

async function handleRequest(req) {
  if (shuttingDown && req.type !== "close") {
    writeFrame({
      type: "response",
      id: req.id,
      ok: false,
      error: { method: req.type, cause: serializeError(new Error("Cursor SDK worker is shutting down.")) },
    });
    return;
  }
  switch (req.type) {
    case "open":
      await handleOpen(req);
      return;
    case "send":
      await handleSend(req);
      return;
    case "steer": {
      const entry = activeSends.get(req.sendId);
      if (!entry || typeof entry.run.steer !== "function") {
        writeFrame({ type: "response", id: req.id, ok: true, result: "revert_to_followup" });
        return;
      }
      try {
        const outcome = await entry.run.steer(req.text);
        const safeOutcome =
          typeof outcome === "object" && outcome !== null && outcome.outcome === "queued"
            ? { outcome: "queued" }
            : outcome;
        writeFrame({ type: "response", id: req.id, ok: true, result: safeOutcome });
      } catch (error) {
        writeFrame({
          type: "response",
          id: req.id,
          ok: false,
          error: { method: "run.steer", cause: serializeError(error) },
        });
      }
      return;
    }
    case "cancel": {
      const entry = activeSends.get(req.sendId);
      if (!entry) {
        if (startingSends.has(req.sendId)) cancelledWhileStarting.add(req.sendId);
        writeFrame({ type: "response", id: req.id, ok: true, result: null });
        return;
      }
      try {
        await entry.run.cancel();
      } catch (error) {
        if (!isCancellationError(error)) {
          writeFrame({
            type: "response",
            id: req.id,
            ok: false,
            error: { method: "run.cancel", cause: serializeError(error) },
          });
          return;
        }
      }
      writeFrame({ type: "response", id: req.id, ok: true, result: null });
      return;
    }
    case "stopBackgroundShell": {
      const key = req.sessionId + ":" + req.shellId;
      const stop = backgroundShellStops.get(key);
      backgroundShellStops.delete(key);
      try {
        stop?.();
      } catch {
        // Ignore stop error.
      }
      writeFrame({ type: "response", id: req.id, ok: true, result: null });
      return;
    }
    case "listMessages": {
      const session = sessions.get(req.sessionId);
      if (!session) {
        writeFrame({
          type: "response",
          id: req.id,
          ok: false,
          error: { method: "agent.messages.list", cause: serializeError(new Error("Cursor SDK session is not open.")) },
        });
        return;
      }
      try {
        const sdk = loadSdk();
        const messages = session.storePlatform
          ? await session.storePlatform.getAgentMessages(session.agentId)
          : await sdk.Agent.messages.list(session.agentId, session.localRunQuery);
        writeFrame({ type: "response", id: req.id, ok: true, result: messages });
      } catch (error) {
        writeFrame({
          type: "response",
          id: req.id,
          ok: false,
          error: { method: "agent.messages.list", cause: serializeError(error) },
        });
      }
      return;
    }
    case "readContextUsage": {
      const session = sessions.get(req.sessionId);
      if (!session) {
        writeFrame({ type: "response", id: req.id, ok: true, result: null });
        return;
      }
      try {
        const view = await session.storeView();
        const latest = await view.checkpointStore?.loadLatest?.(session.agentId);
        const tokenDetails = latest?.tokenDetails;
        if (
          tokenDetails &&
          typeof tokenDetails.usedTokens === "number" &&
          typeof tokenDetails.maxTokens === "number" &&
          tokenDetails.maxTokens > 0
        ) {
          writeFrame({
            type: "response",
            id: req.id,
            ok: true,
            result: { usedTokens: tokenDetails.usedTokens, maxTokens: tokenDetails.maxTokens },
          });
        } else {
          writeFrame({ type: "response", id: req.id, ok: true, result: null });
        }
      } catch {
        writeFrame({ type: "response", id: req.id, ok: true, result: null });
      }
      return;
    }
    case "runCheckpointed": {
      const session = sessions.get(req.sessionId);
      if (!session) {
        writeFrame({ type: "response", id: req.id, ok: true, result: false });
        return;
      }
      try {
        const { store } = await session.storeView();
        let target;
        if (req.runId !== undefined) {
          target = await store.getRun(session.agentId, req.runId);
        } else {
          let cursor;
          do {
            const page = await store.listRuns(session.agentId, cursor === undefined ? {} : { cursor });
            for (const item of page.items) {
              if (!target || item.turnNumber >= target.turnNumber) target = item;
            }
            cursor = page.nextCursor;
          } while (cursor !== undefined);
        }
        const latestBlob = target?.latestCheckpointRef?.blobId;
        const checkpointed = latestBlob !== undefined && latestBlob !== target?.startCheckpointRef?.blobId;
        writeFrame({ type: "response", id: req.id, ok: true, result: checkpointed });
      } catch {
        writeFrame({ type: "response", id: req.id, ok: true, result: false });
      }
      return;
    }
    case "rewindAfterRun": {
      const session = sessions.get(req.sessionId);
      if (!session) {
        writeFrame({
          type: "response",
          id: req.id,
          ok: false,
          error: { method: "agent.rewind", cause: serializeError(new Error("Cursor SDK session is not open.")) },
        });
        return;
      }
      try {
        const { store, checkpointStore } = await session.storeView();
        const runs = [];
        let cursor;
        do {
          const page = await store.listRuns(session.agentId, cursor === undefined ? {} : { cursor });
          runs.push(...page.items);
          cursor = page.nextCursor;
        } while (cursor !== undefined);
        const anchor = runs.find((item) => item.runId === req.runId);
        if (!anchor) throw new Error("Cursor agent " + session.agentId + " has no run " + req.runId + ".");
        const nextRun = runs
          .filter((item) => item.turnNumber > anchor.turnNumber)
          .sort((a, b) => a.turnNumber - b.turnNumber)[0];
        if (nextRun !== undefined) {
          const blobId = nextRun.startCheckpointRef?.blobId;
          if (!blobId) throw new Error("Cursor run " + nextRun.runId + " has no starting checkpoint.");
          const blobStore = await checkpointStore.getBlobStore(session.agentId);
          const getBlob = blobStore && typeof blobStore.getBlob === "function" ? blobStore.getBlob : undefined;
          if (!getBlob) throw new Error("Cursor's checkpoint store cannot read blobs.");
          const bytes = await getBlob.call(blobStore, undefined, Buffer.from(blobId, "hex"));
          if (!(bytes instanceof Uint8Array)) throw new Error("Cursor checkpoint " + blobId + " is missing.");
          await checkpointStore.saveCheckpoint(session.agentId, { toBinary: () => bytes });
        }
        writeFrame({ type: "response", id: req.id, ok: true, result: null });
      } catch (error) {
        writeFrame({
          type: "response",
          id: req.id,
          ok: false,
          error: { method: "agent.rewind", cause: serializeError(error) },
        });
      }
      return;
    }
    case "textGenerate":
      await handleTextGenerate(req);
      return;
    case "cancelTextGenerate": {
      const controller = activeTextGenerates.get(req.textGenerateId);
      controller?.abort();
      writeFrame({ type: "response", id: req.id, ok: true, result: null });
      return;
    }
    case "closeSession":
      await closeOneSession(req.sessionId);
      writeFrame({ type: "response", id: req.id, ok: true, result: null });
      return;
    case "close":
      shuttingDown = true;
      for (const controller of activeTextGenerates.values()) controller.abort();
      await closeAllSessions();
      writeFrame({ type: "response", id: req.id, ok: true, result: null });
      process.exit(0);
    default:
      writeFrame({
        type: "response",
        id: req.id,
        ok: false,
        error: { method: String(req.type), cause: serializeError(new Error("Unknown Cursor worker request type.")) },
      });
  }
}

async function main() {
  cliUseHttp1 = await readCliUseHttp1ForAgent();

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const controller of activeTextGenerates.values()) controller.abort();
    await closeAllSessions();
    if (configuredHttp1 && cachedSdk?.Cursor?.configure) {
      try {
        cachedSdk.Cursor.configure({ local: { useHttp1ForAgent: null } });
      } catch {
        // Ignore cleanup failure.
      }
    }
    process.exit(0);
  };

  process.on("SIGTERM", () => void shutdown());
  process.on("SIGINT", () => void shutdown());

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on("line", (line) => {
    if (line.trim().length === 0) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      console.error("Invalid Cursor SDK worker frame:", error);
      return;
    }
    void handleRequest(parsed).catch((error) => {
      if (parsed && typeof parsed.id === "string") {
        writeFrame({
          type: "response",
          id: parsed.id,
          ok: false,
          error: { method: String(parsed.type ?? "unknown"), cause: serializeError(error) },
        });
      }
    });
  });
  rl.on("close", () => {
    void shutdown();
  });
}

void main();
`;

const workerHash = createHash("sha256").update(CURSOR_SDK_WORKER_SOURCE).digest("hex").slice(0, 12);
const workerScriptFilename = `opensteer-cursor-sdk-worker-${workerHash}.mjs`;
const cachedWorkerPaths = new Map<string, string>();

async function writeWorkerScriptToDirectory(directory: string): Promise<string> {
  const cached = cachedWorkerPaths.get(directory);
  if (cached) {
    const exists = await stat(cached)
      .then((info) => info.isFile())
      .catch(() => false);
    if (exists) return cached;
    cachedWorkerPaths.delete(directory);
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, workerScriptFilename);
  const exists = await stat(target)
    .then((info) => info.isFile())
    .catch(() => false);
  if (!exists) {
    const temp = join(directory, `.${workerScriptFilename}.${process.pid}.${randomUUID()}`);
    try {
      await writeFile(temp, CURSOR_SDK_WORKER_SOURCE, { encoding: "utf8", mode: 0o700 });
      await rename(temp, target);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      if (nodeErrorCode(error) !== "EEXIST") throw error;
    }
  }
  cachedWorkerPaths.set(directory, target);
  return target;
}

/**
 * Materializes the self-contained Cursor SDK Node worker script atomically
 * under `directory` (falling back to `os.tmpdir()` if unwritable) so it runs
 * identically from source, vitest, bundled Runner, and packaged Electron.
 */
export async function ensureCursorSdkWorkerScript(directory?: string): Promise<string> {
  if (directory) {
    try {
      return await writeWorkerScriptToDirectory(directory);
    } catch {
      // Fall back to os.tmpdir().
    }
  }
  return writeWorkerScriptToDirectory(join(tmpdir(), "opensteer-cursor-sdk-worker"));
}
