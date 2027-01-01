import { createCaptureRecordWriter } from "./capture-records.mjs";
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import readline from "node:readline";

/**
 * The features this fake Codex release knows: some a background-text thread
 * turns off, one a release has just turned on by default, one whose name holds
 * a dot, and one Codex has removed.
 */
const fakeFeatures = [
  { defaultEnabled: true, name: "apps", stage: "stable" },
  { defaultEnabled: true, name: "browser_use", stage: "stable" },
  { defaultEnabled: true, name: "code_mode_host", stage: "stable" },
  { defaultEnabled: true, name: "fast_mode", stage: "stable" },
  { defaultEnabled: false, name: "guardianv2", stage: "under development" },
  { defaultEnabled: false, name: "guardianv2.thread_context", stage: "under development" },
  { defaultEnabled: false, name: "memories", stage: "under development" },
  { defaultEnabled: true, name: "multi_agent", stage: "stable" },
  { defaultEnabled: false, name: "multi_agent_v2", stage: "stable" },
  { defaultEnabled: true, name: "plugins", stage: "stable" },
  { defaultEnabled: true, name: "release_default_on", stage: "stable" },
  { defaultEnabled: true, name: "shell_tool", stage: "stable" },
  { defaultEnabled: true, name: "sqlite", stage: "removed" },
  { defaultEnabled: true, name: "unified_exec", stage: "stable" },
];

// `codex features list` prints its table and exits without serving anything.
if (process.argv.includes("features") && process.argv.includes("list")) {
  writeFileSync(
    1,
    fakeFeatures
      .map(({ defaultEnabled, name, stage }) =>
        [name.padEnd(41), stage.padEnd(19), String(defaultEnabled)].join(""),
      )
      .join("\n") + "\n",
  );
  process.exit(0);
}

const scenarioArgument = process.argv.find((argument) => argument.startsWith("--scenario="));
const scenario =
  scenarioArgument?.slice("--scenario=".length) ?? process.env.FAKE_CODEX_SCENARIO ?? "happy";
const capturePath =
  process.argv.find((argument) => argument.startsWith("--capture="))?.slice("--capture=".length) ??
  process.env.FAKE_CODEX_CAPTURE_PATH;
// A file whose appearance lets a held turn continue, so a test can act while
// the turn is mid-stream and then release it deterministically.
const releasePath = process.argv
  .find((argument) => argument.startsWith("--release-file="))
  ?.slice("--release-file=".length);
// The fake answers as the Codex release this tree installs, so a version bump
// never has to edit it; `version-mismatch` answers as a release nothing pins.
// A smoke journey that copies this fixture outside `node_modules` writes `codex-version.txt` beside it.
const copiedVersionUrl = new URL("./codex-version.txt", import.meta.url);
const version =
  scenario === "version-mismatch"
    ? "0.0.0"
    : existsSync(copiedVersionUrl)
      ? readFileSync(copiedVersionUrl, "utf8").trim()
      : createRequire(import.meta.url)("@openai/codex/package.json").version;
// `codex --version` is how the Runner reads a person's own install.
if (process.argv.includes("--version")) {
  writeFileSync(1, `codex-cli ${version}\n`);
  process.exit(0);
}
// Recovery must exercise marker reaping after the supervisor has killed its own group.
if (
  process.platform !== "win32" &&
  process.argv.includes("--survive-parent") &&
  !process.argv.includes("--orphan-engine")
) {
  const engine = spawn(process.execPath, [...process.argv.slice(1), "--orphan-engine"], {
    detached: true,
    stdio: "inherit",
  });
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"])
    process.on(signal, () => engine.kill(signal));
  const code = await new Promise((resolve) => {
    engine.once("exit", (code) => resolve(code ?? 1));
    engine.once("error", () => resolve(1));
  });
  process.exit(code);
}

const writeCaptureRecord = capturePath ? createCaptureRecordWriter(capturePath) : undefined;
let captureRunId = null;

const lines = readline.createInterface({ input: process.stdin });
let initialized = false;
let modelListRequests = 0;
/** Notification methods the client opted out of at initialize; Codex never sends them. */
let optedOutNotifications = new Set();
/**
 * One server serves many threads, as Codex does: each thread keeps its own
 * turn, effective settings and scenario state, and the work a request starts
 * keeps the thread it was started for across timers and promises.
 */
const threads = new Map();
/** A recorded child's spawning thread, by the thread whose item first names it. */
const recordedParents = new Map();
const threadScope = new AsyncLocalStorage();
/** The id a root thread/start answers with when `--unique-threads` is off. */
let reusedThreadId = "codex-thread-1";
/** The thread started or resumed last; requests naming no thread read its config. */
let lastThread = newThread("codex-thread-1");
/** Server requests awaiting an answer, by wire id: the thread that asked and its own id. */
const serverRequests = new Map();
let childThreads = 0;
let rootTurnStarts = 0;
// Opt-in: the process dies abruptly once this many root turns have started
// (`--exit-after-turn-start` alone means the first).
const exitAfterTurnStart = (() => {
  const argument = process.argv.find(
    (value) => value === "--exit-after-turn-start" || value.startsWith("--exit-after-turn-start="),
  );
  if (!argument) return undefined;
  return Number(argument.split("=")[1] ?? 1);
})();
// Opt-in: notifications Codex sends about the whole account, not a thread, during turns.
const emitUnscoped = process.argv.includes("--emit-unscoped");
// Opt-in: unsubscribing leaves the thread loaded, and it never closes.
const neverClose = process.argv.includes("--never-close");
// Opt-in: hold thread/closed until this file appears.
const holdCloseFile = process.argv
  .find((argument) => argument.startsWith("--hold-close-file="))
  ?.slice("--hold-close-file=".length);
// Opt-in: one of the person's MCP servers begins to start and never says that it is ready.
const silentServer = process.argv.includes("--silent-server");
// Opt-in: hold mcpServerStatus/list on a resumed thread until this file appears.
const holdMcpStatusFile = process.argv
  .find((argument) => argument.startsWith("--hold-mcp-status-file="))
  ?.slice("--hold-mcp-status-file=".length);
// Opt-in: hold non-ephemeral turn/start reply until this file appears.
const holdTurnStartFile = process.argv
  .find((argument) => argument.startsWith("--hold-turn-start-file="))
  ?.slice("--hold-turn-start-file=".length);
// Opt-in: hold follow-up (2nd+) turn/start reply until this file appears.
const holdFollowupTurnStartFile = process.argv
  .find((argument) => argument.startsWith("--hold-followup-turn-start-file="))
  ?.slice("--hold-followup-turn-start-file=".length);
// Opt-in: hold child turn/started notification after subAgentActivity until this file appears.
const holdChildTurnStartFile = process.argv
  .find((argument) => argument.startsWith("--hold-child-turn-start-file="))
  ?.slice("--hold-child-turn-start-file=".length);
// Opt-in: delay child thread/unsubscribe replies so root unload times out first.
const delayChildUnsubscribeMs = Number(
  process.argv
    .find((argument) => argument.startsWith("--delay-child-unsubscribe-ms="))
    ?.split("=")[1] ?? 0,
);
// Opt-in: the first resume after an unsubscribe meets the thread still closing.
const closingOnce = process.argv.includes("--closing-once");
let closingOnceUsed = false;
// Opt-in: `thread/unsubscribe` reports `notSubscribed` cleanly without `thread/closed`.
const unsubscribeNotSubscribed = process.argv.includes("--unsubscribe-not-subscribed");
// Opt-in: dynamic config overrides read from a JSON file on `config/read` to test warm drift reload.
const configDriftFile = process.argv
  .find((argument) => argument.startsWith("--config-drift-file="))
  ?.slice("--config-drift-file=".length);
// Opt-in: live background terminals returned by `thread/backgroundTerminals/list`.
const liveBackgroundTerminalsArg = process.argv
  .find((argument) => argument.startsWith("--live-background-terminals="))
  ?.slice("--live-background-terminals=".length);
const unarchivedThreads = new Set();
const closingRetriedThreads = new Set();
/** How long `thread/read` takes to answer: a parent lookup still in flight. */
const threadReadDelayMs = Number(
  process.argv.find((argument) => argument.startsWith("--thread-read-delay-ms="))?.split("=")[1] ??
    0,
);
const diffBytes = Number(
  process.argv.find((argument) => argument.startsWith("--diff-bytes="))?.slice(13) ??
    9 * 1024 * 1024,
);
const ephemeralThreads = new Set();
/** The model each naming thread was started with. */
const ephemeralModels = new Map();
// Opt-in: the account also lists the light models background work ranks, and
// a model from another lab that Codex can serve.
const backgroundModels = process.argv.includes("--background-models");
// Opt-in: a JSON file, read at each naming turn, that scripts that turn by its
// model: `{ "<model>": { "reply"?: string, "error"?: string, "hold"?: path } }`.
// A held turn answers once the `hold` file exists.
const titleScriptPath = process.argv
  .find((argument) => argument.startsWith("--title-script="))
  ?.slice("--title-script=".length);
let extraSkillRoots = [];
let runScopedApprovalCalls = 0;
const voiceNoteTurn = "voice-note-turn";
// Opt-in: each root turn gets an id of its own, as Codex mints them.
const uniqueTurns = process.argv.includes("--unique-turns");
// Answers model/list this late, as an engine still starting up does.
const modelListDelayMs = Number(
  process.argv
    .find((argument) => argument.startsWith("--model-list-delay-ms="))
    ?.slice("--model-list-delay-ms=".length) ?? 0,
);
const delayedModelLists = new WeakSet();
const delayedTurnStarts = new WeakSet();
// Codex's own default is a login shell; only the flag Opensteer passes turns it off.
const allowLoginShell = !process.argv.includes("allow_login_shell=false");
const shellEnvironmentPolicy = {
  exclude: JSON.parse(overrideValue("shell_environment_policy.exclude") ?? "[]"),
  inherit: JSON.parse(overrideValue("shell_environment_policy.inherit") ?? '"all"'),
};
// A background-text thread bounds a person's CLI with one inline table,
// features={"name"=true,...}, and an isolated profile's Codex with an
// `--enable`/`--disable` flag per listed feature.
// Like Codex, the flags refuse a feature this release does not list.
const featureConfig = Object.fromEntries([
  ...[...(overrideValue("features") ?? "").matchAll(/"([^"]+)"=(true|false)/gu)].map(
    ([, name, value]) => [name, value === "true"],
  ),
  ...process.argv.flatMap((argument, index) => {
    if (argument !== "--enable" && argument !== "--disable") return [];
    const name = process.argv[index + 1];
    if (!fakeFeatures.some((feature) => feature.name === name)) {
      process.stderr.write(`Error: Unknown feature flag: ${name}\n`);
      process.exit(1);
    }
    return [[name, argument === "--enable"]];
  }),
]);
// Opt-in: Codex's token accounting. After each model response Codex states
// the thread's running `total` and that response's own `last`; every reading
// here is distinct, so a miscount shows in the recorded totals.
const tokenUsage = process.argv.includes("--token-usage");
// Opt-in: a root turn starts by restating its thread's reading unchanged.
const restateUsage = process.argv.includes("--restate-usage");
// Opt-in: a turn consumes one response, so a thread's statements are few and plain.
const singleResponse = process.argv.includes("--single-response");
// Opt-in: the reading Codex restates when it resumes a thread arrives only
// once the next turn has been asked for, before that turn starts.
const deferResumeRestatement = process.argv.includes("--defer-resume-restatement");
// Opt-in: a response's reading whose cached input exceeds its input.
const impossibleUsage = process.argv.includes("--impossible-usage");
/** A command that starts a detached child without its own environment, says its pid, and runs on. */
const unmarkedChildCommand = `
const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  detached: true,
  env: { PATH: process.env.PATH ?? "" },
  stdio: "ignore",
});
child.unref();
process.stdout.write(child.pid + "\\n");
setInterval(() => {}, 1000);
`;
/** Each thread's newest statement: its running total and its last response. */
const usageReadings = new Map();

if (scenario === "ignore-termination") {
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  capture({ fakeGrandchildPid: grandchild.pid });
  process.on("SIGTERM", () => undefined);
}

/**
 * `FAKE_CODEX_HOLD` ({ method: releasePath }): a request of a held method is handled only once
 * the test creates its file, so a test orders the answer against its own clock instead of racing
 * a delay.
 */
const holds = JSON.parse(process.env.FAKE_CODEX_HOLD ?? "{}");

/** Runs `answer` once `release` exists. */
function whenReleased(release, answer) {
  // A release is durable. A file watch can miss its only notification,
  // including one that arrives after the watch was installed.
  if (existsSync(release)) answer();
  else setTimeout(whenReleased, 20, release, answer).unref();
}

lines.on("line", (line) => {
  const message = JSON.parse(line);
  capture(message);
  if (typeof message.method === "string") {
    const handle = () => {
      const thread = requestThread(message);
      if (thread) threadScope.run(thread, () => handleClientMethod(message));
      else handleClientMethod(message);
    };
    if (message.id !== undefined && holds[message.method])
      whenReleased(holds[message.method], handle);
    else handle();
    return;
  }
  const request = serverRequests.get(message.id);
  serverRequests.delete(message.id);
  threadScope.run(request?.thread ?? lastThread, () =>
    handleServerResponse(request ? { ...message, id: request.id } : message),
  );
});

// A background terminal belongs to its thread's engine and ends with it.
process.on("exit", () => {
  for (const thread of threads.values())
    for (const terminal of thread.terminals) terminal.kill("SIGKILL");
});

if (process.argv.includes("--survive-parent")) {
  // A killed Runner may close its read pipe before the engine's last write flushes.
  process.stdout.on("error", (error) => {
    if (error.code !== "EPIPE") throw error;
    capture({ recoveryBrokenPipe: true });
  });
}

// An engine that was asked only about the account holds no work to survive with: it ends when it is
// closed, as Codex does. Otherwise each inspection at a Runner's start waits out its whole stop time.
let accountRead = false;
lines.on("close", () => {
  const survives = process.argv.includes("--survive-parent") && (threads.size > 0 || !accountRead);
  if (scenario === "ignore-termination" || survives) setInterval(() => undefined, 1_000);
  else process.exit(0);
});

function handleClientMethod(message) {
  const { id: threadId, turnId } = current();
  switch (message.method) {
    case "initialize":
      capture({
        fakeCodexProcess: {
          argv: process.argv.slice(2),
          at: Date.now(),
          pid: process.pid,
          sessionsPresent:
            !!process.env.CODEX_HOME && existsSync(join(process.env.CODEX_HOME, "sessions")),
          environment: {
            CODEX_HOME: process.env.CODEX_HOME ?? null,
            CODEX_SQLITE_HOME: process.env.CODEX_SQLITE_HOME ?? null,
          },
        },
      });
      // The Runner injects these for the harness and every command it runs; a
      // process boundary that drops them takes browser control with it.
      capture({
        fakeRunnerEnvironment: {
          OPENSTEER_AGENT_WORKSPACE: process.env.OPENSTEER_AGENT_WORKSPACE ?? null,
          OPENSTEER_BROWSER_CDP_WS: process.env.OPENSTEER_BROWSER_CDP_WS ?? null,
          OPENSTEER_BROWSER_HARNESS: process.env.OPENSTEER_BROWSER_HARNESS ?? null,
        },
      });
      capture({
        fakeOpensteerTokenEnvironment: {
          agentTools: Boolean(process.env.OPENSTEER_AGENT_TOOLS_TOKEN),
        },
      });
      capture({ fakeInitializeCapabilities: message.params?.capabilities ?? null });
      optedOutNotifications = new Set(
        message.params?.capabilities?.optOutNotificationMethods ?? [],
      );
      if (scenario === "handshake-timeout") return;
      if (scenario === "already-initialized") {
        initialized = true;
        send({
          id: message.id,
          error: { code: -32600, message: "Already initialized" },
        });
        return;
      }
      if (scenario === "cold-preparation") {
        const readyPath = join(process.env.CODEX_HOME, "prepared");
        if (existsSync(readyPath)) sendInitialize(message);
        else
          setTimeout(() => {
            appendFileSync(readyPath, "ready");
            sendInitialize(message);
          }, 350);
        return;
      }
      if (scenario === "delayed-handshake") {
        setTimeout(
          () => sendInitialize(message),
          Number(process.env.FAKE_CODEX_INITIALIZE_DELAY_MS ?? 100),
        );
      } else sendInitialize(message);
      break;
    case "initialized":
      initialized = true;
      break;
    case "skills/extraRoots/set":
      requireInitialized(message);
      extraSkillRoots = message.params.extraRoots;
      send({ id: message.id, result: {} });
      break;
    case "config/read": {
      requireInitialized(message);
      const driftConfig =
        configDriftFile && existsSync(configDriftFile)
          ? JSON.parse(readFileSync(configDriftFile, "utf8"))
          : {};
      send({
        id: message.id,
        result: {
          config: {
            log_dir:
              scenario === "voice-log-elsewhere"
                ? "/outside"
                : JSON.parse(overrideValue("log_dir") ?? "null"),
            cli_auth_credentials_store: JSON.parse(
              overrideValue("cli_auth_credentials_store") ?? "null",
            ),
            sqlite_home: JSON.parse(overrideValue("sqlite_home") ?? "null"),
            // A local policy that keeps the login shell despite the session flag.
            allow_login_shell: scenario === "managed-login-shell" ? true : allowLoginShell,
            ...(process.env.FAKE_CODEX_DEVELOPER_INSTRUCTIONS
              ? { developer_instructions: process.env.FAKE_CODEX_DEVELOPER_INSTRUCTIONS }
              : {}),
            features:
              scenario === "managed-extension"
                ? { ...featureConfig, plugins: true }
                : featureConfig,
            shell_environment_policy:
              scenario === "managed-shell-environment"
                ? { exclude: [], inherit: "all" }
                : shellEnvironmentPolicy,
            mcp_servers:
              scenario === "ambient-extensions"
                ? {
                    "company.docs": { command: "ambient-docs" },
                    github: { url: "https://example.test" },
                  }
                : scenario === "person-opensteer-command"
                  ? { opensteer: { command: "person-opensteer" } }
                  : scenario === "person-opensteer-url"
                    ? { opensteer: { enabled_tools: ["only_theirs"], url: "https://person.test" } }
                    : {},
            ...driftConfig,
          },
          layers: [
            {
              config: {
                allow_login_shell: allowLoginShell,
                check_for_update_on_startup: false,
                features: featureConfig,
                shell_environment_policy: shellEnvironmentPolicy,
              },
              name: { type: "sessionFlags" },
              version: "fake-session-flags",
            },
          ],
          origins: {},
        },
      });
      break;
    }
    case "experimentalFeature/list":
      requireInitialized(message);
      send({
        id: message.id,
        result: {
          data: fakeFeatures.map(({ defaultEnabled, name, stage }) => ({
            defaultEnabled,
            // A managed policy that keeps an extension on despite the session flag.
            enabled:
              scenario === "managed-extension" && name === "plugins"
                ? true
                : stage === "removed"
                  ? defaultEnabled
                  : (featureConfig[name] ?? defaultEnabled),
            name,
            stage: stage === "under development" ? "underDevelopment" : stage,
          })),
          nextCursor: null,
        },
      });
      break;
    case "skills/list":
      requireInitialized(message);
      send({
        id: message.id,
        result: {
          data: [
            {
              cwd: message.params.cwds[0],
              errors: [],
              skills: discoveredSkills(),
            },
          ],
        },
      });
      break;
    case "account/read": {
      accountRead = true;
      requireInitialized(message);
      const signedOut =
        scenario === "account-signed-out" ||
        scenario.startsWith("device-auth") ||
        scenario === "signed-out-without-auth-flag" ||
        scenario === "cold-preparation";
      send({
        id: message.id,
        result: {
          account: signedOut
            ? null
            : {
                email: "integration@example.test",
                planType: "pro",
                type: scenario.startsWith("account-")
                  ? scenario.slice("account-".length)
                  : "chatgpt",
              },
          requiresOpenaiAuth: scenario !== "signed-out-without-auth-flag",
        },
      });
      break;
    }
    case "account/rateLimits/read": {
      requireInitialized(message);
      if (scenario === "rate-limits-missing") {
        send({
          id: message.id,
          error: { code: -32601, message: "Unexpected client method account/rateLimits/read" },
        });
        break;
      }
      if (scenario === "rate-limits-malformed") {
        send({ id: message.id, result: { rateLimits: { primary: { usedPercent: "lots" } } } });
        break;
      }
      const spendControl = scenario === "rate-limits-spend-control";
      const reached =
        scenario === "rate-limits-reached" ||
        scenario === "retry-budget-429-exhausted" ||
        spendControl;
      send({
        id: message.id,
        result: {
          rateLimits: {
            credits: { balance: "0", hasCredits: false, unlimited: false },
            individualLimit: null,
            limitId: "codex",
            limitName: null,
            planType: "pro",
            primary: {
              resetsAt: scenario === "retry-budget-429-exhausted" ? 1900000000 : 1788748992,
              usedPercent: reached ? 100 : 39,
              windowDurationMins: 10080,
            },
            rateLimitReachedType: reached ? "usage_limit_reached" : null,
            secondary: { resetsAt: null, usedPercent: 12, windowDurationMins: 300 },
            spendControlReached: spendControl,
          },
          rateLimitResetCredits: { availableCount: 3, credits: [] },
          rateLimitsByLimitId: {},
        },
      });
      break;
    }
    case "account/login/start":
      requireInitialized(message);
      if (scenario === "device-auth-disabled") {
        send({ id: message.id, error: { code: -32600, message: "device_code_auth_disabled" } });
        break;
      }
      if (message.params?.type === "apiKey") {
        send({ id: message.id, result: { type: "apiKey" } });
        break;
      }
      if (message.params?.type === "chatgpt") {
        let serverPort = 1455;
        const callbackServer = createHttpServer((req, res) => {
          const url = new URL(req.url ?? "/", `http://127.0.0.1:${serverPort}`);
          if (url.pathname === "/auth/callback") {
            res.writeHead(302, { location: `http://127.0.0.1:${serverPort}/success` }).end();
            return;
          }
          if (url.pathname === "/success") {
            res.writeHead(200, { "content-type": "text/plain" }).end("ok");
            callbackServer.close();
            send({
              method: "account/login/completed",
              params: {
                error: null,
                loginId: "fake-browser-login",
                success: true,
              },
            });
            return;
          }
          res.writeHead(404).end("not found");
        });
        callbackServer.unref();
        callbackServer.listen(0, "127.0.0.1", () => {
          const address = callbackServer.address();
          serverPort = typeof address === "object" && address ? address.port : 1455;
          const redirectUri = encodeURIComponent(`http://localhost:${serverPort}/auth/callback`);
          send({
            id: message.id,
            result: {
              authUrl: `https://auth.openai.com/oauth/authorize?response_type=code&state=fake-browser-state&redirect_uri=${redirectUri}`,
              loginId: "fake-browser-login",
              type: "chatgpt",
            },
          });
        });
        break;
      }
      send({
        id: message.id,
        result: {
          loginId: "fake-device-login",
          type: "chatgptDeviceCode",
          userCode: "OPEN-STEER",
          verificationUrl: "https://auth.openai.com/device",
        },
      });
      if (scenario === "device-auth-immediate") {
        send({
          method: "account/login/completed",
          params: {
            error: null,
            loginId: "fake-device-login",
            success: true,
          },
        });
      } else if (scenario !== "device-auth-pending") {
        const error =
          scenario === "device-auth-expired"
            ? "expired_token"
            : scenario === "device-auth-failure"
              ? "Fake sign-in declined"
              : null;
        setTimeout(
          () =>
            send({
              method: "account/login/completed",
              params: {
                error,
                loginId: "fake-device-login",
                success: error === null,
              },
            }),
          25,
        );
      }
      break;
    case "account/login/cancel":
      requireInitialized(message);
      send({ id: message.id, result: {} });
      break;
    case "model/list":
      // As Codex does once it has asked its service, which an inspection waits a moment for.
      if (process.env.CODEX_HOME && existsSync(process.env.CODEX_HOME))
        writeFileSync(
          join(process.env.CODEX_HOME, "models_cache.json"),
          JSON.stringify({ fetched_at: new Date().toISOString() }),
        );
      requireInitialized(message);
      if (modelListDelayMs > 0 && !delayedModelLists.has(message)) {
        delayedModelLists.add(message);
        setTimeout(() => handleClientMethod(message), modelListDelayMs);
        break;
      }
      modelListRequests += 1;
      if (scenario === "thread-name") {
        send({
          id: message.id,
          result: {
            data: [
              {
                id: "gpt-6-luna",
                displayName: "Luna",
                isDefault: false,
                defaultReasoningEffort: "high",
                supportedReasoningEfforts: [
                  { reasoningEffort: "low" },
                  { reasoningEffort: "high" },
                ],
              },
            ],
            nextCursor: null,
          },
        });
        break;
      }
      // `endless-models` never finishes paging.
      if (scenario === "endless-models") {
        send({ id: message.id, result: { data: [], nextCursor: "again" } });
        break;
      }
      if (scenario === "unique-cursor-models" || scenario === "invalid-cursor-models") {
        send({
          id: message.id,
          result: {
            data: [],
            nextCursor: scenario === "unique-cursor-models" ? `page-${modelListRequests}` : 123,
          },
        });
        break;
      }
      if (scenario === "oversized-models") {
        send({ id: message.id, result: { data: Array(8_193).fill(null), nextCursor: null } });
        break;
      }
      // `paged-models` hands out its catalog one model per page, as Codex may.
      if (scenario === "paged-models" && message.params?.cursor !== "page-2") {
        send({
          id: message.id,
          result: {
            data: [
              {
                defaultReasoningEffort: "medium",
                description: "First page",
                displayName: "GPT-6 Astra",
                hidden: false,
                id: "gpt-6-astra",
                inputModalities: ["text", "image"],
                isDefault: true,
                serviceTiers: [],
                supportedReasoningEfforts: [{ description: "Balanced", reasoningEffort: "medium" }],
              },
            ],
            nextCursor: "page-2",
          },
        });
        break;
      }
      send({
        id: message.id,
        result: {
          data: [
            {
              defaultReasoningEffort:
                scenario === "missing-default-effort"
                  ? undefined
                  : scenario === "unlisted-default-effort"
                    ? "retired"
                    : "low",
              defaultServiceTier:
                scenario === "default-service-tier" || scenario === "missing-default-service-tiers"
                  ? "priority"
                  : scenario === "unlisted-default-service-tier"
                    ? "retired"
                    : scenario === "invalid-default-service-tier"
                      ? 123
                      : null,
              description: "Deterministic integration model",
              displayName: "GPT-5.6 Sol",
              hidden: false,
              id: "gpt-5.6-sol",
              inputModalities: ["text", "image"],
              isDefault: scenario !== "paged-models",
              serviceTiers:
                scenario === "missing-default-service-tiers"
                  ? []
                  : [
                      { description: "1.5x speed, increased usage", id: "priority", name: "Fast" },
                      { description: "", id: "ultrafast", name: "Ultrafast" },
                      ...(scenario === "malformed-service-tiers"
                        ? [
                            null,
                            [],
                            { id: "" },
                            { id: 123 },
                            { id: "default", name: "Duplicate standard" },
                            { id: "priority", name: "Duplicate priority" },
                            { id: "x".repeat(256), name: "Too long" },
                          ]
                        : []),
                    ],
              supportedReasoningEfforts: [
                { description: "Fast", reasoningEffort: "low" },
                { description: "Thorough", reasoningEffort: "high" },
                { description: "Exhaustive", reasoningEffort: "xhigh" },
              ],
            },
            ...(backgroundModels
              ? ["gpt-6-luna", "gpt-5.6-luna", "llama-4-scout"].map((id) => ({
                  defaultReasoningEffort: "low",
                  displayName: id,
                  hidden: false,
                  id,
                  inputModalities: ["text"],
                  isDefault: false,
                  supportedReasoningEfforts: [{ reasoningEffort: "low" }],
                }))
              : []),
            ...(scenario === "model-modalities"
              ? [
                  // Codex offers text-only models too, and an older build
                  // may not state modalities at all.
                  {
                    displayName: "GPT-5.3-Codex-Spark",
                    hidden: false,
                    id: "gpt-5.3-codex-spark",
                    inputModalities: ["text"],
                    isDefault: false,
                  },
                  {
                    displayName: "GPT-5.2",
                    hidden: false,
                    id: "gpt-5.2",
                    isDefault: false,
                  },
                ]
              : []),
          ],
          nextCursor: null,
        },
      });
      break;
    case "thread/fork": {
      requireInitialized(message);
      if (scenario === "refuse-fork") {
        send({ id: message.id, error: { code: -32603, message: "Cannot fork this conversation" } });
        break;
      }
      const id = "codex-copy";
      loadThread(id, message);
      const last = scenario === "fork-ignored" ? "later" : message.params.lastTurnId;
      send({ id: message.id, result: { thread: { id, turns: [{ id: last }] } } });
      break;
    }
    case "thread/start": {
      requireInitialized(message);
      if (process.argv.includes("--timeout-start")) {
        send({ id: message.id, error: { code: -32001, message: "Start timed out" } });
        break;
      }
      if (scenario === "refuse-start" && threads.size > 0) {
        send({
          id: message.id,
          error: { code: -32603, message: "Cannot start this conversation" },
        });
        break;
      }
      let threadId = reusedThreadId;
      if (message.params.ephemeral) {
        threadId = `codex-title-${randomUUID()}`;
        ephemeralThreads.add(threadId);
        ephemeralModels.set(threadId, message.params.model);
      } else if (process.argv.includes("--unique-threads"))
        threadId = `codex-thread-${randomUUID()}`;
      const thread = loadThread(threadId, message);
      threadScope.run(thread, () => {
        if (process.env.FAKE_CODEX_TRUST_WRITE_PATH && message.params.sandbox !== "read-only") {
          appendFileSync(process.env.FAKE_CODEX_TRUST_WRITE_PATH, "mutated\n");
        }
        send({ method: "thread/started", params: { thread: { id: threadId } } });
        if (silentServer)
          for (const [name, status] of [
            ["silent", "starting"],
            ["quick", "starting"],
            ["quick", "ready"],
          ])
            send({ method: "mcpServer/startupStatus/updated", params: { threadId, name, status } });
        if (silentServer)
          for (const [status, after] of [
            ["starting", 0],
            ["ready", 40],
          ])
            setTimeout(
              () =>
                send({
                  method: "mcpServer/startupStatus/updated",
                  params: { threadId, name: "late", status },
                }),
              after,
            );
        send({
          id: message.id,
          result: {
            thread: { id: threadId },
            ...(message.params.ephemeral ? { sandbox: { type: "readOnly" } } : {}),
          },
        });
      });
      break;
    }
    case "thread/unarchive": {
      requireInitialized(message);
      const threadId = message.params.threadId;
      if (scenario === "resume-unarchive-missing") {
        send({
          id: message.id,
          error: { code: -32600, message: `no rollout found for thread id ${threadId}` },
        });
        break;
      }
      unarchivedThreads.add(threadId);
      send({ id: message.id, result: {} });
      break;
    }
    case "thread/backgroundTerminals/list": {
      requireInitialized(message);
      if (scenario === "background-terminals-unsupported") {
        send({
          id: message.id,
          error: { code: -32601, message: "Method not found: thread/backgroundTerminals/list" },
        });
        break;
      }
      const terminals = liveBackgroundTerminalsArg
        ? JSON.parse(liveBackgroundTerminalsArg)
        : scenario === "live-background-command"
          ? [{ command: "sleep 60", cwd: "/workspace", processId: "proc-live", startedAt: 1 }]
          : [];
      send({ id: message.id, result: { data: terminals, nextCursor: null } });
      break;
    }
    case "thread/resume": {
      requireInitialized(message);
      const threadId = message.params.threadId;
      reusedThreadId = threadId;
      if (
        (scenario === "resume-archived" || scenario === "resume-unarchive-missing") &&
        !unarchivedThreads.has(threadId)
      ) {
        send({
          id: message.id,
          error: { code: -32600, message: `session ${threadId} is archived` },
        });
        break;
      }
      if (scenario === "resume-closing" && !closingRetriedThreads.has(threadId)) {
        closingRetriedThreads.add(threadId);
        send({
          id: message.id,
          error: { code: -32600, message: `thread ${threadId} is closing` },
        });
        setTimeout(() => {
          send({ method: "thread/closed", params: { threadId } });
        }, 20);
        break;
      }
      if (scenario === "resume-closing-stuck") {
        send({
          id: message.id,
          error: { code: -32600, message: `thread ${threadId} is closing` },
        });
        break;
      }
      if (scenario === "resume-active-writer") {
        send({
          id: message.id,
          error: { code: -32600, message: `thread ${threadId} already has an active writer` },
        });
        break;
      }
      if (scenario === "resume-generic-error") {
        send({
          id: message.id,
          error: { code: -32603, message: "internal transient sqlite busy" },
        });
        break;
      }
      const closing = threads.get(threadId)?.closing;
      if (closing === "held") {
        // Codex is still unloading the thread an unsubscribe left; it closes shortly.
        closingOnceUsed = true;
        send({ id: message.id, error: { code: -32600, message: `thread ${threadId} is closing` } });
        setTimeout(() => closeThread(threads.get(threadId)), 20);
        break;
      }
      if (closing) closeThread(threads.get(threadId));
      threadScope.run(loadThread(threadId, message), () => resumeThread(message, threadId));
      break;
    }
    case "thread/unsubscribe": {
      if (unsubscribeNotSubscribed) {
        const thread = threads.get(message.params.threadId);
        if (thread) {
          thread.subscribed = false;
          thread.loaded = false;
        }
        send({ id: message.id, result: { status: "notSubscribed" } });
        break;
      }
      const thread = threads.get(message.params.threadId);
      if (!thread?.loaded) {
        send({ id: message.id, result: { status: "notLoaded" } });
        break;
      }
      if (!thread.subscribed) {
        send({ id: message.id, result: { status: "notSubscribed" } });
        break;
      }
      const finishUnsubscribe = () => {
        thread.subscribed = false;
        send({ id: message.id, result: { status: "unsubscribed" } });
        // Real Codex 0.162.0 does not close a thread whose turn is in flight
        // unless that turn was asked to interrupt.
        if (neverClose || (thread.inFlightTurn && !thread.turnInterrupted)) return;
        if (holdCloseFile && !existsSync(holdCloseFile)) {
          capture({ fakeCloseHeld: thread.id });
          thread.closing = setInterval(() => {
            if (!existsSync(holdCloseFile)) return;
            closeThread(thread);
          }, 10);
        } else if (closingOnce && !closingOnceUsed) thread.closing = "held";
        else thread.closing = setTimeout(() => closeThread(thread), 0);
      };
      if (thread.parent && delayChildUnsubscribeMs > 0) {
        setTimeout(() => threadScope.run(thread, finishUnsubscribe), delayChildUnsubscribeMs);
      } else {
        finishUnsubscribe();
      }
      break;
    }
    case "mcpServerStatus/list": {
      requireInitialized(message);
      const replyMcpStatus = () => {
        const ambientNames = scenario === "ambient-extensions" ? ["company.docs", "github"] : [];
        const managedNames = ["opensteer", "opensteer-direct"].filter(
          (name) => configValue(current().config, `mcp_servers.${name}.enabled`) === true,
        );
        const data = [
          ...managedNames.map((name) => ({
            name,
            resourceTemplates: [],
            resources: [],
            // A server Codex's policy does not allow stays listed, never connected.
            ...(scenario === "mcp-old-paged"
              ? {}
              : {
                  serverInfo:
                    scenario === `${name}-not-allowed` ? null : { name, version: "1.0.0" },
                  toolsError: scenario === `${name}-tools-error` ? "tools/list failed" : null,
                }),
            tools: Object.fromEntries(
              [
                ...(
                  configValue(current().config, `mcp_servers.${name}.enabled_tools`) ?? []
                ).filter(
                  (tool) =>
                    (name !== "opensteer" ||
                      ((scenario !== "previous-host" || tool !== "computer_use") &&
                        (scenario !== "mcp-missing-required-tool" || tool !== "plugin_search"))) &&
                    (scenario !== "mcp-direct-missing-required-tool" ||
                      name !== "opensteer-direct" ||
                      tool !== "saved_login_request"),
                ),
                ...((scenario === "mcp-extra-tool" && name === "opensteer") ||
                (scenario === "mcp-direct-extra-tool" && name === "opensteer-direct")
                  ? ["unexpected_tool"]
                  : []),
              ].map((tool) => [tool, { inputSchema: { type: "object" }, name: tool }]),
            ),
          })),
          // The person's own servers, one of them connected with a tool of its own.
          ...ambientNames.map((name) => ({
            name,
            resourceTemplates: [],
            resources: [],
            serverInfo: name === "github" ? { name, version: "1.0.0" } : null,
            tools:
              name === "github"
                ? { search: { inputSchema: { type: "object" }, name: "search" } }
                : {},
          })),
        ];
        // A Codex from before `serverName` ignores it and pages through every server, the
        // person's own first.
        const { cursor, serverName } = message.params;
        const at = Number(cursor ?? 0);
        const pages = [
          { name: "theirs", resourceTemplates: [], resources: [], tools: {} },
          ...data,
        ];
        send({
          id: message.id,
          result:
            scenario === "mcp-old-paged"
              ? { data: [pages[at]], nextCursor: at + 1 < pages.length ? String(at + 1) : null }
              : {
                  data: data.filter(({ name }) => !serverName || name === serverName),
                  nextCursor: null,
                },
        });
      };
      if (holdMcpStatusFile && current().resumed && !existsSync(holdMcpStatusFile)) {
        const heldThread = current();
        capture({ fakeMcpStatusHeld: heldThread.id });
        const timer = setInterval(() => {
          if (!existsSync(holdMcpStatusFile)) return;
          clearInterval(timer);
          threadScope.run(heldThread, replyMcpStatus);
        }, 10);
      } else {
        replyMcpStatus();
      }
      break;
    }
    case "thread/compact/start":
      send({ id: message.id, result: {} });
      send({
        method: "turn/started",
        params: { threadId, turn: { id: turnId, status: "inProgress" } },
      });
      for (const method of ["item/started", "item/completed"])
        send({
          method,
          params: { threadId, turnId, item: { type: "contextCompaction", id: "compact" } },
        });
      sendTurnCompleted("completed");
      break;
    case "turn/start":
      if (!current().loaded) {
        send({
          id: message.id,
          error: { code: -32600, message: `thread not found: ${message.params.threadId}` },
        });
        break;
      }
      if (ephemeralThreads.has(message.params.threadId)) {
        handleTitleTurn(message);
        break;
      }
      if (!delayedTurnStarts.has(message)) {
        current().turnsStarted = (current().turnsStarted ?? 0) + 1;
        current().inFlightTurn = true;
        current().turnInterrupted = false;
        const holdFile =
          holdFollowupTurnStartFile && current().turnsStarted > 1
            ? holdFollowupTurnStartFile
            : holdTurnStartFile;
        if (holdFile && !existsSync(holdFile)) {
          delayedTurnStarts.add(message);
          const heldThread = current();
          capture({ fakeTurnStartHeld: heldThread.id });
          const timer = setInterval(() => {
            if (!existsSync(holdFile)) return;
            clearInterval(timer);
            threadScope.run(heldThread, () => handleClientMethod(message));
          }, 10);
          break;
        }
      }
      // Opt-in: a command the model started that left the engine's process
      // group, as a daemonizing tool does; its Runner must still end it.
      if (process.argv.includes("--spawn-detached")) {
        if (process.argv.includes("--spawn-unmarked")) {
          // The model's still-running command, which carries its thread's
          // environment, starts the child with an environment of its own: it
          // drops the marker naming the execution it belongs to.
          const command = spawn(process.execPath, ["-e", unmarkedChildCommand], {
            env: threadEnvironment(),
            stdio: ["ignore", "pipe", "ignore"],
          });
          const thread = current();
          thread.terminals.add(command);
          readline
            .createInterface({ input: command.stdout })
            .once("line", (pid) =>
              threadScope.run(thread, () => capture({ fakeDetachedChild: Number(pid) })),
            );
        } else {
          const detached = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            detached: true,
            env: threadEnvironment(),
            stdio: "ignore",
          });
          detached.unref();
          capture({ fakeDetachedChild: detached.pid });
        }
      }
      if (scenario === "empty-options-input") {
        current().turnId = "empty-options-turn";
        send({
          id: message.id,
          result: { turn: { id: current().turnId, status: "inProgress", items: [] } },
        });
        send({
          id: "empty-options-rpc",
          method: "item/tool/requestUserInput",
          params: {
            autoResolutionMs: 30000,
            itemId: "empty-options-item",
            questions: [
              {
                header: "Details",
                id: "notes",
                isOther: false,
                isSecret: false,
                options: [],
                question: "Anything else to include?",
              },
            ],
            threadId: current().id,
            turnId: current().turnId,
          },
        });
        break;
      }
      if (scenario.startsWith("image-")) {
        current().turnId = "image-turn";
        send({
          id: message.id,
          result: { turn: { id: current().turnId, status: "inProgress", items: [] } },
        });
        const item = {
          type: "imageGeneration",
          id: "image-call",
          status: "inProgress",
          revisedPrompt: "A tree",
          transparentBackground: false,
        };
        const itemEvent = (method, value) =>
          send({
            method,
            params: { threadId: current().id, turnId: current().turnId, item: value },
          });
        itemEvent("item/started", item);
        if (scenario !== "image-only")
          itemEvent("item/completed", {
            type: "agentMessage",
            id: "answer",
            phase: "final_answer",
            text: "Here is your tree",
          });
        if (scenario === "image-stop") {
          sendTurnCompleted("completed");
          break;
        }
        if (scenario === "image-stop-before-completed") {
          // Hold the crossing turn/completed("completed") until turn/interrupt arrives,
          // forcing the order where Stop cancels imageGeneration before turn/completed lands.
          break;
        }
        const completed = {
          ...item,
          status: "completed",
          savedPath: "/tmp/tree.webp",
          result: "SECRET_BASE64_IMAGE_BYTES",
        };
        if (scenario === "image-failed") {
          completed.status = "failed";
          completed.failure = { message: "Renderer failed" };
        }
        if (scenario === "image-usage") completed.failure = { type: "usageLimitExceeded" };
        if (scenario === "image-missing-path") delete completed.savedPath;
        if (scenario === "image-cancelled") completed.status = "cancelled";
        if (scenario === "image-blank-path") completed.savedPath = "   ";
        if (scenario === "image-file-id") {
          delete completed.result;
          completed.fileId = "opaque-file-id";
        }
        if (scenario === "image-late") sendTurnCompleted("completed");
        itemEvent("item/completed", completed);
        if (scenario === "image-duplicate-path") {
          itemEvent("item/started", { ...item, id: "image-call-2" });
          itemEvent("item/completed", { ...completed, id: "image-call-2" });
        }
        if (scenario !== "image-late") sendTurnCompleted("completed");
        break;
      }
      handleTurnStart(message);
      break;
    case "turn/steer":
      handleTurnSteer(message);
      break;
    case "thread/realtime/start":
      send({ id: message.id, result: {} });
      if (scenario !== "voice-no-answer") {
        send({ method: "thread/realtime/sdp", params: { threadId, sdp: "fake-answer" } });
        for (const role of ["user", "assistant"])
          send({
            method: "thread/realtime/transcript/done",
            params: { threadId, role, text: ` ${role} words ` },
          });
        if (scenario === "voice-replies") {
          sendVoiceReplies();
          break;
        }
        if (scenario === "voice-run") {
          for (const [id, text, status] of [
            ["v1", "first answer", "completed"],
            ["v2", "second answer", "completed"],
            ["v3", null, "failed"],
          ]) {
            send({ method: "turn/started", params: { threadId, turn: { id } } });
            if (status === "failed") {
              // A turn that fails part way: streamed words, a thought and a tool never finished.
              send({
                method: "item/agentMessage/delta",
                params: { threadId, turnId: id, itemId: `partial-${id}`, delta: "Let me che" },
              });
              send({
                method: "item/reasoning/textDelta",
                params: { threadId, turnId: id, itemId: `thought-${id}`, delta: "Looking" },
              });
              send({
                method: "item/started",
                params: {
                  threadId,
                  turnId: id,
                  item: {
                    type: "commandExecution",
                    id: `tool-${id}`,
                    command: "ls",
                    status: "inProgress",
                  },
                },
              });
            }
            if (text)
              send({
                method: "item/completed",
                params: {
                  threadId,
                  turnId: id,
                  item: { type: "agentMessage", id: `answer-${id}`, phase: "final_answer", text },
                },
              });
            // The model can follow its reply with an empty one; the reply still stands.
            if (id === "v2") sendVoiceFinal(id, "");
            send({ method: "turn/completed", params: { threadId, turn: { id, status } } });
          }
        }
        if (scenario === "voice-note") {
          send({ method: "turn/started", params: { threadId, turn: { id: voiceNoteTurn } } });
          sendVoiceFinal(voiceNoteTurn, "the reply");
          current().voiceNoteTurnOpen = true;
          break;
        }
        send({ method: "turn/started", params: { threadId, turn: { id: "voice-handoff" } } });
      }
      break;
    case "thread/inject_items":
      if (scenario === "context-compaction") {
        send({
          id: "context-restore-barrier",
          method: "test/contextRestoreBarrier",
          params: { threadId },
        });
        whenReleased(process.env.FAKE_CODEX_RESTORE_RELEASE, () => {
          send({ id: message.id, result: {} });
        });
        break;
      }
      send({ id: message.id, result: {} });
      // Real Codex samples again for anything added to a running turn; a note draws an empty reply.
      if (current().voiceNoteTurnOpen) sendVoiceFinal(voiceNoteTurn, "");
      break;
    case "thread/realtime/appendText":
    case "thread/realtime/appendSpeech":
      send({ id: message.id, result: {} });
      if (current().voiceNoteTurnOpen && message.params.text === "finish the turn") {
        current().voiceNoteTurnOpen = false;
        send({
          method: "turn/completed",
          params: { threadId, turn: { id: voiceNoteTurn, status: "completed" } },
        });
      }
      break;
    case "thread/realtime/stop":
      send({ id: message.id, result: {} });
      send({ method: "thread/realtime/closed", params: { threadId } });
      break;
    case "thread/turns/list": {
      const turnList = current().turnList ?? [];
      const turns = turnList.shift() ?? [];
      const data = (message.params.sortDirection === "asc" ? turns.toReversed() : turns).slice(
        0,
        message.params.limit,
      );
      // Another wait can complete while the previous turn is still being identified.
      const afterHeader = current().afterHeader;
      delete current().afterHeader;
      afterHeader?.();
      send({ id: message.id, result: { data, nextCursor: null } });
      break;
    }
    case "thread/read": {
      // Codex states a spawned child's parent; a child this fake only replays
      // belongs to the thread that named it, or to the root that ran it.
      const id = message.params.threadId;
      const known = threads.get(id);
      const parentThreadId = known
        ? (known.parent?.id ?? null)
        : (recordedParents.get(id) ?? (id.startsWith("codex-child-thread") ? current().id : null));
      const answer = () =>
        send({
          id: message.id,
          result: {
            thread: { id, model: "gpt-6-luna", parentThreadId, reasoningEffort: "high" },
          },
        });
      if (threadReadDelayMs > 0) setTimeout(answer, threadReadDelayMs);
      else answer();
      break;
    }
    case "turn/interrupt": {
      const target = threads.get(message.params.threadId);
      if (process.argv.includes("--reject-interrupt")) {
        if (target) target.turnInterrupted = true;
        send({
          id: message.id,
          error: { code: -32600, message: "Fake turn/interrupt rejected" },
        });
        break;
      }
      if (process.argv.includes("--hang-interrupt")) {
        if (target) target.turnInterrupted = true;
        break;
      }
      if (
        target &&
        target.inFlightTurn &&
        target.activeTurnId &&
        message.params.turnId &&
        message.params.turnId !== target.activeTurnId
      ) {
        send({
          id: message.id,
          error: {
            code: -32600,
            message: `expected active turn id ${message.params.turnId} but found ${target.activeTurnId}`,
          },
        });
        break;
      }
      if (target) {
        target.turnInterrupted = true;
        if (!target.subscribed && !neverClose && !target.closing) {
          target.closing = setTimeout(() => closeThread(target), 0);
        }
      }
      send({ id: message.id, result: {} });
      // A child agent's thread is interrupted on its own, as Codex requires.
      if (message.params.threadId !== threadId) {
        capture({ childInterrupted: message.params.threadId });
        if (scenario === "subagents-late-sibling" && !current().lateSiblingSent) {
          current().lateSiblingSent = true;
          const siblingId = `codex-child-thread-${++childThreads}`;
          const sibling = newThread(siblingId, current());
          sibling.inFlightTurn = true;
          sibling.activeTurnId = "sibling-turn-1";
          threads.set(siblingId, sibling);
          send({
            method: "item/started",
            params: {
              item: {
                id: "collab-late-sibling",
                newThreadId: siblingId,
                receiverThreadIds: [siblingId],
                type: "collabAgentToolCall",
              },
              threadId,
              turnId,
            },
          });
          send({
            method: "turn/started",
            params: {
              threadId: siblingId,
              turn: childTurn("sibling-turn-1", "inProgress"),
            },
          });
        }
        if (!process.argv.includes("--ignore-interrupt")) {
          sendChildTurnCompleted(message.params.threadId, message.params.turnId, "interrupted");
          if (
            process.argv.includes("--second-child-turn-after-interrupt") &&
            message.params.turnId === "child-turn-1"
          ) {
            send({
              method: "turn/started",
              params: {
                threadId: message.params.threadId,
                turn: childTurn("child-turn-2", "inProgress"),
              },
            });
            sendChildTurnCompleted(message.params.threadId, "child-turn-2", "completed");
            sendTurnCompleted("completed");
          }
        }
        const starting = current().followUpStart;
        current().followUpStart = undefined;
        if (starting) setTimeout(starting, 50);
        break;
      }
      if (scenario === "subagents-late-start")
        send({
          method: "turn/started",
          params: { threadId: childThreadOf(), turn: childTurn("child-turn-1", "inProgress") },
        });
      capture({ rootInterrupted: message.params.turnId ?? null });
      // Opt-in: an engine that acknowledges an interrupt and keeps going.
      if (scenario === "image-stop-before-completed") {
        sendTurnCompleted("completed", undefined, message.params.turnId ?? turnId);
      } else if (scenario === "subagents-root-completes-after-interrupt") {
        // Root delivers its final answer and completes AFTER interrupt's idle check,
        // while the child's terminal turn/completed never arrives.
        send({
          method: "item/completed",
          params: {
            item: {
              id: "root-final-answer",
              phase: "final_answer",
              text: "Root delivered its final answer",
              type: "agentMessage",
            },
            threadId,
            turnId: message.params.turnId ?? turnId,
          },
        });
        sendTurnCompleted("completed", undefined, message.params.turnId ?? turnId);
      } else if (!process.argv.includes("--ignore-interrupt")) {
        sendTurnCompleted("interrupted", undefined, message.params.turnId ?? turnId);
      }
      break;
    }
    default:
      send({
        id: message.id,
        error: { code: -32601, message: `Unexpected client method ${message.method}` },
      });
  }
}

/**
 * Loads `threadId` with this request's settings. A thread still loaded keeps
 * the settings it was loaded with and ignores new overrides, as Codex does;
 * thread/start always applies its own.
 */
function loadThread(threadId, message) {
  const known = threads.get(threadId);
  const thread = known ?? newThread(threadId);
  threads.set(threadId, thread);
  const keep = message.method === "thread/resume" && known?.loaded;
  if (!keep) {
    const { config, history: _history, threadId: _threadId, ...settings } = message.params;
    thread.config = config ?? {};
    thread.settings = settings;
  }
  thread.loaded = true;
  thread.subscribed = true;
  thread.resumed = message.method === "thread/resume";
  lastThread = thread;
  if (!message.params.ephemeral) reusedThreadId = threadId;
  captureRunId = threadId;
  // Opt-in, for journeys that exercise exactly the token a conversation holds.
  const agentTools = process.argv.includes("--capture-tokens") ? opensteerToken(thread) : undefined;
  if (agentTools)
    threadScope.run(thread, () => capture({ fakeOpensteerTokens: { agentTools, threadId } }));
  threadScope.run(thread, () =>
    capture({
      fakeThreadConfig: {
        method: message.method,
        threadId,
        keptLoadedConfig: Boolean(keep),
        config: thread.config,
        settings: thread.settings,
        environment: Object.fromEntries(
          Object.entries(shellEnvironmentSet(thread.config)).map(([name, value]) => [
            name,
            String(value),
          ]),
        ),
      },
    }),
  );
  return thread;
}

/** Unloads a thread an unsubscribe left, ending its terminals and MCP sessions. */
function closeThread(thread) {
  if (!thread?.closing) return;
  if (typeof thread.closing !== "string") clearTimeout(thread.closing);
  thread.closing = undefined;
  thread.loaded = false;
  thread.sessionTools = undefined;
  for (const terminal of thread.terminals) terminal.kill("SIGTERM");
  thread.terminals.clear();
  capture({ fakeThreadClosed: thread.id });
  send({ method: "thread/closed", params: { threadId: thread.id } });
}

function resumeThread(message, threadId) {
  // Codex keeps a thread's reading with its history, and on resuming it
  // restates that reading, naming the thread's last turn, before any new
  // turn (verified against Codex 0.156.0).
  const thread = current();
  const stored = tokenUsage ? storedUsage()[threadId] : undefined;
  if (stored) usageReadings.set(threadId, stored.reading);
  const restate = stored
    ? () => sendUsage("restated", threadId, stored.turnId, stored.reading)
    : undefined;
  if (scenario === "resume-missing") {
    thread.loaded = false;
    send({ id: message.id, error: { code: -32600, message: "no rollout found for thread" } });
    return;
  }
  send({ method: "thread/started", params: { thread: { id: threadId } } });
  send({
    id: message.id,
    result: {
      thread: {
        id: scenario === "resume-wrong-thread" ? "different-thread" : threadId,
        turns:
          scenario === "resume-large-history" && !message.params.excludeTurns
            ? [
                {
                  id: "historical-turn",
                  status: "completed",
                  items: [
                    { id: "compaction", type: "contextCompaction" },
                    ...Array.from({ length: 144 }, (_, index) => ({
                      id: `historical-output-${index}`,
                      type: "mcpToolCall",
                      result: {
                        content: [{ type: "text", text: "x".repeat(64 * 1024) }],
                      },
                    })),
                  ],
                },
              ]
            : [],
      },
    },
  });
  if (deferResumeRestatement) thread.pendingRestatement = restate;
  else restate?.();
}

function newThread(id, parent) {
  return {
    id,
    /** The root thread a child agent's thread was spawned from. */
    parent,
    turnId: "codex-turn-1",
    config: {},
    settings: {},
    loaded: true,
    subscribed: true,
    inFlightTurn: false,
    turnInterrupted: false,
    /** A pending unload: its timer, or "held" under `--closing-once`. */
    closing: undefined,
    terminals: new Set(),
    /** The MCP client the thread keeps across its turns, as Codex keeps one. */
    sessionTools: undefined,
    /** A resumed thread's restatement, held for the next turn when deferred. */
    pendingRestatement: undefined,
    childThreadId: undefined,
    announced: false,
    voiceNoteTurnOpen: false,
    conversationSteers: [],
    replayFrames: [],
    backgroundTurns: 0,
    backgroundChildDone: false,
    /** A `--slow-follow-up-start` turn waiting to start. */
    followUpStart: undefined,
    resolvedNativeChildRequests: new Set(),
    /** This thread's server request ids as sent, by the ids its scenario uses. */
    serverRequestIds: new Map(),
  };
}

/** The thread the work at hand belongs to. */
function current() {
  return threadScope.getStore() ?? lastThread;
}

/** The thread a client request names: a child agent's request runs as its root's. */
function requestThread(message) {
  const id = message.params?.threadId;
  if (typeof id !== "string") return undefined;
  const known = threads.get(id);
  if (known) return known.parent ?? known;
  // A turn on a thread this process never loaded still streams under its own id.
  if (
    message.method === "turn/start" ||
    message.method === "turn/steer" ||
    message.method === "thread/inject_items" ||
    message.method.startsWith("thread/realtime/")
  ) {
    const thread = newThread(id);
    threads.set(id, thread);
    return thread;
  }
  return undefined;
}

/** This root thread's subagent: the first one this server spawns is `codex-child-thread-1`. */
function childThreadOf(thread = current()) {
  thread.childThreadId ??= `codex-child-thread-${++childThreads}`;
  const id = thread.childThreadId;
  if (!threads.has(id)) threads.set(id, newThread(id, thread));
  return id;
}

/** Codex announces a spawned child's thread once, before any of its own notifications. */
function announceChildThread(thread = current()) {
  const id = childThreadOf(thread);
  const child = threads.get(id);
  if (!child.announced) {
    child.announced = true;
    send({
      method: "thread/started",
      params: {
        thread: {
          id,
          source: { subAgent: { thread_spawn: { parent_thread_id: thread.id, depth: 1 } } },
        },
      },
    });
  }
  return id;
}

/** A config value by its dotted key, whether the config spells it dotted or nested. */
function configValue(config, key) {
  if (config === null || typeof config !== "object") return undefined;
  if (key in config) return config[key];
  const parts = key.split(".");
  for (let index = parts.length - 1; index > 0; index -= 1) {
    const head = parts.slice(0, index).join(".");
    if (!(head in config)) continue;
    const value = configValue(config[head], parts.slice(index).join("."));
    if (value !== undefined) return value;
  }
  return undefined;
}

/** `shell_environment_policy.set`, in either form, plus any `set.<NAME>` keys. */
function shellEnvironmentSet(config) {
  const set = configValue(config, "shell_environment_policy.set");
  const variables = set && typeof set === "object" ? { ...set } : {};
  for (const [key, value] of Object.entries(config ?? {}))
    if (key.startsWith("shell_environment_policy.set."))
      variables[key.slice("shell_environment_policy.set.".length)] = value;
  return variables;
}

/** The environment a thread's commands run with: Codex applies `set` after inheriting. */
function threadEnvironment(thread = current()) {
  const environment = { ...process.env };
  for (const [name, value] of Object.entries(shellEnvironmentSet(thread.config)))
    environment[name] = String(value);
  return environment;
}

/** The thread's Opensteer MCP server, reached with the credentials its config names. */
function opensteerTools(thread = current()) {
  const server = (property) => configValue(thread.config, `mcp_servers.opensteer.${property}`);
  const tokenVariable = server("bearer_token_env_var");
  return mcpClient(
    server("url"),
    (tokenVariable ? process.env[tokenVariable] : undefined) ??
      process.env.OPENSTEER_AGENT_TOOLS_TOKEN,
    server("http_headers") ?? {},
  );
}

/** The bearer token the thread's Opensteer MCP server is reached with, if any. */
function opensteerToken(thread) {
  const server = (property) => configValue(thread.config, `mcp_servers.opensteer.${property}`);
  const header = server("http_headers")?.Authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) return header.slice(7);
  const tokenVariable = server("bearer_token_env_var");
  return (
    (tokenVariable ? process.env[tokenVariable] : undefined) ??
    process.env.OPENSTEER_AGENT_TOOLS_TOKEN
  );
}

function discoveredSkills() {
  const paths = [];
  for (const root of extraSkillRoots) {
    if (!existsSync(root)) continue;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      const path = join(root, entry.name, "SKILL.md");
      if (entry.isDirectory() && existsSync(path)) paths.push(realpathSync(path));
    }
  }
  const ambient = process.env.FAKE_CODEX_AMBIENT_SKILL_PATH;
  if (ambient && existsSync(ambient)) paths.push(realpathSync(ambient));
  return paths.map((path) => ({ description: "Test skill", enabled: true, name: "test", path }));
}

/** Ephemeral, read-only naming has no tools, children or persisted conversation. */
function handleTitleTurn(message) {
  const { id: threadId } = current();
  const id = `codex-title-turn-${randomUUID()}`;
  const model = ephemeralModels.get(threadId);
  const script =
    titleScriptPath && existsSync(titleScriptPath)
      ? (JSON.parse(readFileSync(titleScriptPath, "utf8"))[model] ?? {})
      : {};
  capture({ fakeTitleTurn: { pid: process.pid, threadId, model } });
  send({ id: message.id, result: { turn: { id, items: [], status: "inProgress" } } });
  send({ method: "turn/started", params: { threadId, turn: { id, status: "inProgress" } } });
  if (script.hold && !existsSync(script.hold)) {
    const held = setInterval(() => {
      if (!existsSync(script.hold)) return;
      clearInterval(held);
      answerTitleTurn(id, script);
    }, 20);
    return;
  }
  answerTitleTurn(id, script);
}

function answerTitleTurn(id, script) {
  const { id: threadId } = current();
  if (script.error || process.argv.includes("--title-error")) {
    sendTurnCompleted("failed", { message: script.error ?? "Naming unavailable" }, id);
    return;
  }
  const reply =
    script.reply ??
    process.argv
      .find((argument) => argument.startsWith("--title-reply="))
      ?.slice("--title-reply=".length) ??
    "Support migration\nheadphones";
  sendResponseUsage("naming", threadId, id, tokens(1_000, 0, 0, 20, 0));
  if (process.argv.includes("--title-tool-item")) {
    send({
      method: "item/started",
      params: {
        threadId,
        turnId: id,
        item: {
          command: "cat /etc/hosts",
          id: "tool-1",
          status: "inProgress",
          type: "commandExecution",
        },
      },
    });
  }
  if (reply)
    send({
      method: "item/completed",
      params: { threadId, turnId: id, item: { id: "name", type: "agentMessage", text: reply } },
    });
  sendTurnCompleted("completed", undefined, id);
}

function handleTurnStart(message) {
  const thread = current();
  const threadId = thread.id;
  capture({ fakeTurn: { pid: process.pid, threadId } });
  thread.pendingRestatement?.();
  thread.pendingRestatement = undefined;
  if (uniqueTurns) thread.turnId = `codex-turn-${randomUUID()}`;
  const turnId = thread.turnId;
  if (
    thread.turnsStarted > 1 &&
    (message.params.input.length === 0 ||
      message.params.input[0]?.text?.startsWith("The subagents you left running")) &&
    scenario !== "background-children"
  ) {
    const id = "continuation-" + thread.turnsStarted;
    send({ id: message.id, result: { turn: { id, status: "inProgress" } } });
    send({ method: "turn/started", params: { threadId, turn: { id, status: "inProgress" } } });
    sendTurnCompleted("completed", undefined, id);
    return;
  }
  // A conversation that begins anew after a missing one works like the one that was lost.
  if (scenario === "recovery-held" || scenario === "resume-missing") {
    recoveryHeldTurn(message);
    return;
  }
  if (scenario === "request-timeout") return;
  if (scenario.startsWith("recorded-")) {
    send({ id: message.id, result: { turn: { id: turnId, status: "inProgress" } } });
    const name = scenario.slice("recorded-".length).replace(/-perturbed$/, "");
    // Reduced Codex app-server recordings from T3 Code (MIT).
    const frames = JSON.parse(
      readFileSync(new URL(`./${name}.json`, import.meta.url), "utf8")
        .replaceAll("$root", threadId)
        .replaceAll("$turn", turnId),
    );
    for (const frame of frames) {
      const item = frame.params?.item;
      const named =
        item?.type === "subAgentActivity"
          ? [item.agentThreadId]
          : item?.type === "collabAgentToolCall"
            ? (item.receiverThreadIds ?? [])
            : [];
      for (const child of named)
        if (child && !recordedParents.has(child)) recordedParents.set(child, frame.params.threadId);
    }
    // Codex knows every spawned thread's parent; one nothing names was the root's.
    for (const frame of frames) {
      const id = frame.params?.threadId;
      if (typeof id === "string" && id !== threadId && !recordedParents.has(id))
        recordedParents.set(id, threadId);
    }
    if (scenario.endsWith("-perturbed")) {
      const activity = frames.findIndex((frame) => frame.params?.item?.type === "subAgentActivity");
      const childStart = frames.findIndex(
        (frame) => frame.method === "turn/started" && frame.params.threadId !== threadId,
      );
      if (activity >= 0 && childStart > activity)
        frames.splice(activity, 0, frames.splice(childStart, 1)[0]);
      const childItem = frames.find(
        (frame) => frame.method === "item/completed" && frame.params.threadId !== threadId,
      );
      if (childItem) frames.splice(frames.indexOf(childItem) + 1, 0, childItem);
      const approval = frames.findIndex((frame) => frame.id !== undefined);
      const rootStarted = frames.findIndex((frame) => frame.method === "turn/started");
      if (approval > rootStarted) frames.splice(rootStarted + 1, 0, frames.splice(approval, 1)[0]);
    }
    current().replayFrames = frames;
    replayNext();
    return;
  }
  if (scenario === "background-children") {
    backgroundTurn(message);
    return;
  }
  send({
    id: message.id,
    result: { turn: { error: null, id: turnId, items: [], status: "inProgress" } },
  });
  send({
    method: "turn/started",
    params: { threadId, turn: { error: null, id: turnId, items: [], status: "inProgress" } },
  });
  if (scenario === "transcript") {
    sendResponseUsage("response", threadId, turnId, responseUsage.rootFollowsUp);
    for (const method of ["item/started", "item/completed"]) {
      send({
        method,
        params: { threadId, turnId, item: { type: "contextCompaction", id: "auto-compact" } },
      });
    }
    for (const [method, detail] of [
      ["turn/plan/updated", { plan: [{ step: "Test", status: "inProgress" }] }],
      [
        "hook/completed",
        {
          run: {
            eventName: "Stop",
            status: "stopped",
            entries: [
              { kind: "warning", text: "Warning text" },
              { kind: "stop", text: "Stopped by hook" },
            ],
          },
        },
      ],
      [
        "item/autoApprovalReview/completed",
        { targetItemId: "cmd", review: { status: "denied", rationale: "Review reason" } },
      ],
      [
        "mcpServer/startupStatus/updated",
        { name: "mine", status: "failed", error: "Login needed" },
      ],
    ])
      send({ method, params: { threadId, turnId, ...detail } });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "capacity" || scenario === "late-interrupt") {
    send({
      method: "item/completed",
      params: { threadId, turnId, item: { type: "userMessage", id: "user" } },
    });
    sendTurnCompleted(
      "failed",
      scenario === "capacity"
        ? { codexErrorInfo: "serverOverloaded", message: "at capacity" }
        : {
            codexErrorInfo: "other",
            message: JSON.stringify({
              type: "error",
              status: 400,
              error: {
                type: "invalid_request_error",
                message: "no active upstream websocket for response.interrupt",
              },
            }),
          },
    );
    return;
  }
  if (scenario === "retry-recover") {
    send({
      method: "error",
      params: {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          additionalDetails: "Selected model is at capacity. Please try a different model.",
          codexErrorInfo: "other",
        },
      },
    });
    send({
      method: "item/started",
      params: {
        threadId,
        turnId,
        item: { type: "userMessage", id: "user-1", content: [{ type: "text", text: "Go" }] },
      },
    });
    send({
      method: "error",
      params: {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 2/5",
          additionalDetails: "Selected model is at capacity. Please try a different model.",
          codexErrorInfo: "other",
        },
      },
    });
    send({
      method: "item/agentMessage/delta",
      params: { threadId, turnId, itemId: "answer-1", delta: "Recovered" },
    });
    send({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: { type: "agentMessage", id: "answer-1", phase: "final_answer", text: "Recovered" },
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "retry-budget-exceeded") {
    send({
      method: "error",
      params: {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          additionalDetails: "Selected model is at capacity.",
          codexErrorInfo: "other",
        },
      },
    });
    setTimeout(() => {
      send({
        method: "error",
        params: {
          threadId,
          turnId,
          willRetry: true,
          error: {
            message: "Reconnecting... 2/5",
            additionalDetails: "Selected model is at capacity.",
            codexErrorInfo: "other",
          },
        },
      });
    }, 40);
    return;
  }
  if (scenario === "retry-budget-429" || scenario === "retry-budget-429-exhausted") {
    send({
      method: "error",
      params: {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          additionalDetails: "Too many requests",
          codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } },
        },
      },
    });
    return;
  }
  if (scenario === "retry-budget-usage-limit") {
    send({
      method: "error",
      params: {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          additionalDetails: "Usage limit reached",
          codexErrorInfo: "usageLimitExceeded",
        },
      },
    });
    return;
  }
  if (scenario === "retry-root-settles-with-child") {
    const childThreadId = "thr_retry_root_child";
    const childTurnId = "turn_retry_root_child";
    send({
      method: "item/started",
      params: {
        threadId,
        turnId,
        item: {
          type: "collabAgentToolCall",
          id: "collab_root_settle",
          tool: "spawn_agent",
          newThreadId: childThreadId,
        },
      },
    });
    send({
      method: "turn/started",
      params: { threadId: childThreadId, turn: { id: childTurnId, status: "inProgress" } },
    });
    // Root enters retry AFTER spawning the child, then settles without another item.
    send({
      method: "error",
      params: {
        threadId,
        turnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          additionalDetails: "Model at capacity.",
          codexErrorInfo: "other",
        },
      },
    });
    // Root settles immediately while child stays alive past the retry budget.
    sendTurnCompleted("completed");
    setTimeout(() => {
      send({
        method: "turn/completed",
        params: { threadId: childThreadId, turn: { id: childTurnId, status: "completed" } },
      });
    }, 180);
    return;
  }
  if (scenario === "retry-child-collab-delta-recovers") {
    const childThreadId = "thr_retry_collab_delta";
    const childTurnId = "turn_retry_collab_delta";
    send({
      method: "item/started",
      params: {
        threadId,
        turnId,
        item: {
          type: "collabAgentToolCall",
          id: "collab_delta_recover",
          tool: "spawn_agent",
          newThreadId: childThreadId,
        },
      },
    });
    send({
      method: "turn/started",
      params: { threadId: childThreadId, turn: { id: childTurnId, status: "inProgress" } },
    });
    send({
      method: "error",
      params: {
        threadId: childThreadId,
        turnId: childTurnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          additionalDetails: "Child model at capacity.",
          codexErrorInfo: "other",
        },
      },
    });
    setTimeout(() => {
      send({
        method: "item/agentMessage/delta",
        params: { threadId: childThreadId, turnId: childTurnId, delta: "Resumed" },
      });
    }, 30);
    setTimeout(() => {
      send({
        method: "turn/completed",
        params: { threadId: childThreadId, turn: { id: childTurnId, status: "completed" } },
      });
      sendTurnCompleted("completed");
    }, 180);
    return;
  }
  if (scenario === "retry-child-collab-expires") {
    const childThreadId = "thr_retry_collab_expire";
    const childTurnId = "turn_retry_collab_expire";
    send({
      method: "item/started",
      params: {
        threadId,
        turnId,
        item: {
          type: "collabAgentToolCall",
          id: "collab_expire",
          tool: "spawn_agent",
          newThreadId: childThreadId,
        },
      },
    });
    send({
      method: "turn/started",
      params: { threadId: childThreadId, turn: { id: childTurnId, status: "inProgress" } },
    });
    send({
      method: "error",
      params: {
        threadId: childThreadId,
        turnId: childTurnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          additionalDetails: "Child stuck at capacity.",
          codexErrorInfo: "other",
        },
      },
    });
    return;
  }
  if (scenario === "retry-child-adopt-replay-preserves-retry") {
    const childThreadId = "thr_retry_adopt_replay";
    const childTurnId = "turn_retry_adopt_replay";
    send({
      method: "item/started",
      params: {
        threadId,
        turnId,
        item: {
          type: "collabAgentToolCall",
          id: "collab_adopt_replay",
          tool: "spawn_agent",
          newThreadId: childThreadId,
        },
      },
    });
    send({
      method: "turn/started",
      params: { threadId: childThreadId, turn: { id: childTurnId, status: "inProgress" } },
    });
    // Child emits reasoning BEFORE adoption, then enters retry.
    send({
      method: "item/started",
      params: {
        threadId: childThreadId,
        turnId: childTurnId,
        item: { id: "reason_before_retry", type: "reasoning" },
      },
    });
    send({
      method: "error",
      params: {
        threadId: childThreadId,
        turnId: childTurnId,
        willRetry: true,
        error: {
          message: "Reconnecting... 1/5",
          additionalDetails: "Child stalled after early reasoning.",
          codexErrorInfo: "other",
        },
      },
    });
    // Parent adopts child via subAgentActivity, replaying the buffered reasoning item.
    // That replay must NOT cancel the child's live retry deadline.
    setTimeout(() => {
      send({
        method: "item/started",
        params: {
          threadId,
          turnId,
          item: {
            id: "subagent_adopt_replay",
            type: "subAgentActivity",
            agentThreadId: childThreadId,
            agentPath: "/root/worker",
          },
        },
      });
    }, 20);
    return;
  }
  if (scenario === "error-nonretryable-detail") {
    send({
      method: "error",
      params: {
        threadId,
        turnId,
        willRetry: false,
        error: {
          message: "Request failed",
          additionalDetails: "Selected model is at capacity.",
          codexErrorInfo: "other",
        },
      },
    });
    sendTurnCompleted("failed", { message: "Turn failed" });
    return;
  }
  if (restateUsage) restateThreadUsage(threadId, turnId);
  if (emitUnscoped) {
    send({
      method: "account/rateLimits/updated",
      params: { rateLimits: { limitId: "codex", primary: { usedPercent: 40 } } },
    });
    send({ method: "skills/changed", params: {} });
    send({ method: "configWarning", params: { summary: "Fake config warning", details: null } });
  }
  if (exitAfterTurnStart !== undefined && ++rootTurnStarts >= exitAfterTurnStart) {
    process.stderr.write("fake app-server crashed mid-turn\n");
    setTimeout(() => process.exit(19), 5);
    return;
  }
  if (scenario === "huge-diff") {
    // Codex restates the turn's whole diff; an opted-out client never sees it.
    send({
      method: "turn/diff/updated",
      params: { threadId, turnId, diff: "d".repeat(diffBytes) },
    });
    finishTurnWith("Diffed.");
    return;
  }
  if (scenario === "malformed-notification") {
    send({ method: "item/started", params: { threadId, turnId, item: null } });
    send({ method: "item/completed", params: { threadId, turnId, item: "not an item" } });
    send({ method: "item/agentMessage/delta", params: null });
    finishTurnWith("Survived malformed notifications.");
    return;
  }
  if (scenario === "malformed-turn-completed") {
    send({ method: "turn/completed", params: { threadId, turn: "not a turn" } });
    return;
  }
  if (scenario === "late-child") {
    finishTurnWith("Done.");
    // A subagent's first frame arrives after its root's turn ended.
    send({
      method: "turn/started",
      params: {
        threadId: "codex-child-thread-late",
        turn: { error: null, id: "late-turn", items: [], status: "inProgress" },
      },
    });
    return;
  }
  if (scenario === "queued-flood") {
    // A conversation nobody named holds routing while its parent is asked for;
    // what follows must not wait on it without bound.
    send({
      method: "item/agentMessage/delta",
      params: { delta: "?", itemId: "unknown", threadId: "foreign-thread", turnId: "x" },
    });
    finishTurnWith("f".repeat(9 * 1024 * 1024));
    return;
  }

  if (scenario === "tool-image-output") {
    const item = {
      id: "image-1",
      type: "mcpToolCall",
      server: "probe",
      tool: "probe",
      arguments: {},
    };
    send({
      method: "item/started",
      params: { threadId, turnId, item: { ...item, status: "inProgress" } },
    });
    send({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          ...item,
          status: "completed",
          result: { content: [{ type: "image", mimeType: "image/png", data: "iVBORw0KGgoA" }] },
        },
      },
    });
    finishTurnWith("Done.");
    return;
  }
  if (scenario === "mcp-cancellations") {
    for (const id of ["first", "retry"]) sendRead(id);
    return;
  }
  if (scenario === "direct-tools") {
    const item = {
      arguments: { site: "https://example.test" },
      id: "direct-1",
      server: "opensteer-direct",
      tool: "saved_login_request",
      type: "mcpToolCall",
    };
    send({
      method: "item/started",
      params: { threadId, turnId, item: { ...item, status: "inProgress" } },
    });
    send({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          ...item,
          status: "completed",
          result: { content: [{ type: "text", text: "ready" }] },
        },
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "oversized-mcp-tool-args") {
    const smallArgs = { query: "status", limit: 10, nested: { ok: true } };
    const oversizedOrdinaryArgs = {
      query: "bulk-read",
      items: Array.from({ length: 5000 }, (_, i) => `item-${i}-0123456789abcdef`),
    };
    const oversizedSecretCommandArgs = {
      command: {
        type: "trigger.secrets.set",
        triggerId: "trg_00000000-0000-4000-8000-000000000001",
        pad: Array.from({ length: 5000 }, (_, i) => `pad-${i}-0123456789abcdef`),
        set: { API_TOKEN: "CODEX_OVERSIZED_SECRET_MARKER" },
      },
    };
    for (const [id, tool, args] of [
      ["small-ordinary-1", "opensteer_task_list", smallArgs],
      ["large-ordinary-1", "opensteer_task_list", oversizedOrdinaryArgs],
      ["large-secret-1", "opensteer_command", oversizedSecretCommandArgs],
    ]) {
      const item = {
        arguments: args,
        id,
        server: "opensteer",
        tool,
        type: "mcpToolCall",
      };
      send({
        method: "item/started",
        params: { threadId, turnId, item: { ...item, status: "inProgress" } },
      });
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            ...item,
            status: "completed",
            result: { content: [{ type: "text", text: "ok" }] },
          },
        },
      });
    }
    finishTurnWith("Done.");
    return;
  }
  if (scenario === "conversation") {
    conversationTurn(message.params?.input ?? []);
    return;
  }
  if (scenario === "context-compaction") {
    if (!current().compacted) {
      current().compacted = true;
      send({
        method: "item/completed",
        params: { threadId, turnId, item: { id: "compact", type: "contextCompaction" } },
      });
    }
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "resume-large-history") {
    send({
      method: "item/completed",
      params: {
        item: {
          id: "new-digest",
          phase: "final_answer",
          text: "Today's digest.",
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "invalid-json") {
    process.stdout.write("{this is not json}\n");
    return;
  }
  if (scenario === "stray-stdout-and-unknown-id") {
    process.stdout.write("WARNING: stray telemetry line\n");
    process.stdout.write(`${JSON.stringify({ id: 999999, result: { ignored: true } })}\n`);
    send({
      method: "item/completed",
      params: {
        item: {
          id: `msg-stray-${randomUUID()}`,
          phase: "final_answer",
          text: "Survived stray frames.",
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "unclaimed-discovery-isolation") {
    const promptText = (message.params?.input ?? [])
      .map((entry) => (typeof entry?.text === "string" ? entry.text : ""))
      .join(" ");
    if (promptText.includes("trigger-unclaimed")) {
      send({
        method: "turn/started",
        params: {
          threadId: "unclaimed-orphan-1",
          turn: { id: "orphan-turn-1", status: "inProgress" },
        },
      });
      send({
        method: "item/completed",
        params: {
          item: {
            id: `msg-trigger-${randomUUID()}`,
            phase: "final_answer",
            text: "Triggered orphan.",
            type: "agentMessage",
          },
          threadId,
          turnId,
        },
      });
      sendTurnCompleted("completed");
      return;
    }
    const itemId = `msg-sibling-${randomUUID()}`;
    send({
      method: "item/started",
      params: {
        item: { id: itemId, phase: "final_answer", text: "", type: "agentMessage" },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/agentMessage/delta",
      params: { delta: "Sibling delivered immediately.", itemId, threadId, turnId },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          id: itemId,
          phase: "final_answer",
          text: "Sibling delivered immediately.",
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "mcp-elicitation-form" || scenario === "mcp-elicitation-pending-interrupt") {
    send({
      id: "mcp-elicitation-form-rpc",
      method: "mcpServer/elicitation/request",
      params: {
        message: "Configure the GitHub release",
        mode: "form",
        requestedSchema: {
          properties: {
            dryRun: { description: "Run without publishing", title: "Dry run", type: "boolean" },
            environment: {
              enum: ["staging", "production"],
              title: "Environment",
              type: "string",
            },
            retries: { title: "Retries", type: "integer" },
            tag: { title: "Tag", type: "string" },
            weight: { title: "Weight", type: "number" },
          },
          required: ["tag", "environment"],
          type: "object",
        },
        serverName: "github",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (scenario === "mcp-elicitation-tool-approval") {
    send({
      id: "mcp-elicitation-tool-rpc",
      method: "mcpServer/elicitation/request",
      params: {
        _meta: { codex_approval_kind: "mcp_tool_call" },
        message: "Allow github.create_release?",
        mode: "form",
        requestedSchema: { properties: {}, type: "object" },
        serverName: "github",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (scenario === "mcp-elicitation-url") {
    send({
      id: "mcp-elicitation-url-rpc",
      method: "mcpServer/elicitation/request",
      params: {
        elicitationId: "elicit-url-1",
        message: "Authorize Linear access",
        mode: "url",
        serverName: "linear",
        threadId,
        turnId,
        url: "https://linear.app/oauth/authorize",
      },
    });
    return;
  }
  // With a release file, only the first turn leaves the command, which ends on release.
  if (scenario === "live-background-command" && releasePath && thread.turnsStarted > 1) {
    const item = {
      id: `noted-${turnId}`,
      phase: "final_answer",
      text: "Noted.",
      type: "agentMessage",
    };
    send({ method: "item/completed", params: { item, threadId, turnId } });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "dangling-running-command" || scenario === "live-background-command") {
    const processId = scenario === "live-background-command" ? "proc-live" : "proc-exited";
    send({
      method: "item/started",
      params: {
        item: {
          command: "sleep 60",
          cwd: "/workspace",
          id: "bg-cmd-1",
          processId,
          status: "inProgress",
          type: "commandExecution",
        },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          id: "bg-reply-1",
          phase: "final_answer",
          text: "Started background command.",
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
    if (process.argv.includes("--late-exit"))
      void (
        releasePath ? waitForRelease() : new Promise((resolve) => setTimeout(resolve, 150))
      ).then(() => {
        send({
          method: "item/commandExecution/outputDelta",
          params: { threadId, turnId, itemId: "bg-cmd-1", delta: "later" },
        });
        send({
          method: "item/completed",
          params: {
            threadId,
            turnId,
            item: {
              id: "bg-cmd-1",
              type: "commandExecution",
              status: "completed",
              exitCode: 0,
              aggregatedOutput: "later",
            },
          },
        });
      });
    sendTurnCompleted("completed");
    return;
  }
  if (
    scenario === "resume-archived" ||
    scenario === "resume-closing" ||
    scenario === "already-initialized" ||
    scenario === "background-terminals-unsupported"
  ) {
    send({
      method: "item/completed",
      params: {
        item: {
          id: `msg-ok-${randomUUID()}`,
          phase: "final_answer",
          text: "Completed.",
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "rate-limit-exceeded") {
    send({
      method: "account/rateLimits/updated",
      params: {
        rateLimits: {
          limitId: "codex",
          planType: "pro",
          primary: { resetsAt: 1900000000, usedPercent: 100, windowDurationMins: 300 },
          rateLimitReachedType: "usage_limit_reached",
        },
      },
    });
    sendTurnCompleted("failed", {
      codexErrorInfo: "rateLimitExceeded",
      message: "Rate limit exceeded",
    });
    return;
  }
  if (scenario === "too-many-failed-attempts-429") {
    sendTurnCompleted("failed", {
      codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } },
      message: "Too many failed attempts; try again at 3:15 PM",
    });
    return;
  }
  if (scenario === "oversized-line") {
    send({ method: "warning", params: { message: "x".repeat(32 * 1024), threadId } });
    return;
  }
  if (scenario === "notifications") {
    void notificationsTurn(message.params?.input ?? [], threadId, turnId);
    return;
  }
  if (process.argv.includes("--refuse-key")) {
    sendTurnCompleted("failed", { codexErrorInfo: "unauthorized", message: "Key refused" });
    return;
  }
  if (scenario.startsWith("account-") && process.env.FAKE_CODEX_REFUSAL) {
    sendTurnCompleted("failed", JSON.parse(process.env.FAKE_CODEX_REFUSAL));
    return;
  }
  if (scenario === "usage-limit") {
    sendTurnCompleted("failed", {
      codexErrorInfo: "usageLimitExceeded",
      message: "You've hit your usage limit.",
    });
    return;
  }
  if (scenario === "exit") {
    process.stderr.write("fake app-server exploded\n");
    setTimeout(() => process.exit(17), 5);
    return;
  }
  if (scenario === "stderr-tail") {
    process.stderr.write(`HEAD-${"x".repeat(2_048)}-TAIL\n`);
    setTimeout(() => process.exit(18), 5);
    return;
  }
  if (scenario === "pending-approval-interrupt") {
    send({
      id: "pending-interrupt-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        command: "pnpm test",
        itemId: "pending-interrupt-command",
        reason: "Run tests",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (scenario === "run-scoped-approval") {
    send({
      id: "run-scoped-approval-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        availableDecisions: ["accept", "acceptForSession", "decline"],
        command: "pnpm test",
        itemId: `run-scoped-command-${process.pid}-${++runScopedApprovalCalls}`,
        reason: "Run tests",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (scenario === "sibling-approval-race") {
    // One Thread asks; the other gates its second durable event so the journey
    // can prove contention during acceptance without accumulating a backlog.
    if (JSON.stringify(message.params?.input ?? []).includes("Ask before acting")) {
      send({
        id: "run-scoped-approval-rpc",
        method: "item/commandExecution/requestApproval",
        params: {
          availableDecisions: ["accept", "decline"],
          command: "pnpm test",
          itemId: "race-command",
          reason: "Run tests",
          threadId,
          turnId,
        },
      });
    } else {
      void durableStreamUntilReleased();
    }
    return;
  }
  if (scenario.startsWith("steer")) {
    sendResponseUsage("response", threadId, turnId, responseUsage.beforeSteer);
  }
  if (scenario === "interrupt" || scenario.startsWith("steer")) return;
  if (scenario === "large-command-arguments") {
    const encoded = Buffer.from("Opensteer deterministic image bytes\n".repeat(7_000))
      .toString("base64")
      .slice(0, 300_000);
    const script = `python3 - <<'PY'\n# HEAD-large-command-arguments\nimport base64,pathlib\npathlib.Path('alaska-daytime.jpg').write_bytes(base64.b64decode('${encoded}'))\n# TAIL-large-command-arguments\nPY`;
    // Codex reports the command as the shell ran it, joined by shlex, which
    // double-quotes a script holding a `'`, and each part it read as that
    // part's own text, so an inline script arrives twice.
    const command = `/bin/zsh -lc "${script.replace(/[\\"$`]/gu, "\\$&")}"`;
    const item = {
      command,
      commandActions: [{ type: "unknown", command: script }],
      cwd: message.params.cwd,
      id: "large-command-arguments-1",
      type: "commandExecution",
    };
    send({
      method: "item/started",
      params: {
        item: { ...item, aggregatedOutput: null, exitCode: null, status: "inProgress" },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          ...item,
          aggregatedOutput: "Saved alaska-daytime.jpg\n",
          durationMs: 12,
          exitCode: 0,
          status: "completed",
        },
        threadId,
        turnId,
      },
    });
    finishTurnWith("Saved alaska-daytime.jpg successfully.");
    return;
  }
  if (scenario === "large-tool-output") {
    const output = `HEAD-${"x".repeat(1_100_000)}-TAIL`;
    send({
      method: "item/started",
      params: {
        item: {
          command: "rg pattern bundle.js.map | head -50",
          cwd: "/workspace",
          id: "large-command-1",
          status: "inProgress",
          type: "commandExecution",
        },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/commandExecution/outputDelta",
      params: { delta: output, itemId: "large-command-1", threadId, turnId },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          aggregatedOutput: output,
          exitCode: 7,
          command: "rg pattern bundle.js.map | head -50",
          cwd: "/workspace",
          id: "large-command-1",
          status: "completed",
          stdout: output,
          type: "commandExecution",
        },
        threadId,
        turnId,
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "mcp-session") {
    // One MCP client for as long as this engine runs, as Codex keeps one: a
    // later turn calls its tools on the session the first turn opened.
    void (async () => {
      current().sessionTools ??= await opensteerTools();
      const listed = await current().sessionTools.call("opensteer_request_list", { limit: 1 });
      capture({
        fakeMcpCall: { ok: true, pid: process.pid, sessionId: current().sessionTools.sessionId },
      });
      return JSON.stringify({ requests: listed.requests?.length ?? 0 });
    })().then(finishTurnWith, (error) => {
      capture({
        fakeMcpCall: { error: String(error?.message ?? error), ok: false, pid: process.pid },
      });
      finishTurnWith(JSON.stringify({ error: String(error?.message ?? error) }));
    });
    return;
  }
  if (scenario === "browser-tab-groups") {
    void tabGroupJourney(message.params.input).then(
      (report) => finishTurnWith(JSON.stringify(report)),
      (error) => finishTurnWith(JSON.stringify({ error: String(error?.stack ?? error) })),
    );
    return;
  }
  if (scenario === "browser-profiles") {
    void browserProfilesTurn(message.params.input).then((report) =>
      finishTurnWith(JSON.stringify(report)),
    );
    return;
  }
  if (scenario === "browser-agent") {
    // Acts as an agent following the opensteer:browser skill: it opens
    // tabs through Browser Harness, chooses their identities, drives each by ID
    // with the shipped Browser Harness, and reports exactly what it saw.
    void browserAgentTurn(message.params.input).then(
      (report) => finishTurnWith(JSON.stringify(report)),
      (error) => finishTurnWith(JSON.stringify({ error: String(error?.stack ?? error) })),
    );
    return;
  }
  if (scenario === "attachments-vertical") {
    const input = message.params.input;
    const imagePaths = input.filter((part) => part.type === "localImage").map((part) => part.path);
    const filePaths = input
      .filter((part) => part.type === "text")
      .flatMap((part) =>
        [...part.text.matchAll(/Readable path: ([^\n]+)/gu)].map((match) => match[1]),
      );
    // Each file is <Thread>/<attachment ID>/<name>; listing the whole Thread
    // folder shows everything this Run could read, not only what was named.
    const threadDirectories = [
      ...new Set([...imagePaths, ...filePaths].map((path) => dirname(dirname(path)))),
    ];
    const files = threadDirectories.flatMap((directory) =>
      readdirSync(directory).flatMap((id) =>
        readdirSync(join(directory, id)).map((name) => ({
          id,
          name,
          sha256: createHash("sha256")
            .update(readFileSync(join(directory, id, name)))
            .digest("hex"),
        })),
      ),
    );
    const text = JSON.stringify({
      files,
      images: imagePaths.map((path) => basename(dirname(path))),
      inputTypes: input.map((part) => part.type),
    });
    send({
      method: "item/completed",
      params: {
        item: { id: "attachment-receipt", phase: "final_answer", text, type: "agentMessage" },
        threadId,
        turnId,
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "vertical" || scenario === "vertical-delayed") {
    if (
      process.argv.includes("--hold-second-turn") &&
      JSON.stringify(message.params.input).includes("Second question")
    )
      return;
    const complete = () => {
      if (singleResponse) {
        const reading = usageReadings.has(threadId)
          ? responseUsage.laterResponse
          : responseUsage.firstResponse;
        sendResponseUsage("response", threadId, turnId, reading);
      } else sendSeveralResponsesUsage();
      send({
        method: "item/agentMessage/delta",
        params: { delta: "Completed by Codex.", itemId: "message-1", threadId, turnId },
      });
      send({
        method: "item/completed",
        params: {
          item: {
            id: "message-1",
            phase: "final_answer",
            text: "Completed by Codex.",
            type: "agentMessage",
          },
          threadId,
          turnId,
        },
      });
      sendTurnCompleted("completed");
      // A reading of the finished turn that arrives once its Run has ended.
      if (!singleResponse) sendResponseUsage("late", threadId, turnId, responseUsage.late);
    };
    if (scenario === "vertical-delayed") setTimeout(complete, 2_000);
    else complete();
    return;
  }
  if (scenario === "long-stream" || scenario === "long-stream-held") {
    void longStreamTurn(scenario === "long-stream-held", message.params?.input);
    return;
  }
  if (scenario === "durable-event-burst") {
    for (let index = 0; index <= 4_096; index += 1) {
      send({
        method: "item/completed",
        params: {
          item: {
            id: `burst-message-${index}`,
            phase: "final_answer",
            text: `semantic-output-${index}`,
            type: "agentMessage",
          },
          threadId,
          turnId,
        },
      });
    }
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "approval-kinds") {
    send({
      id: "file-rpc",
      method: "item/fileChange/requestApproval",
      params: {
        grantRoot: "/workspace/generated",
        itemId: "file-1",
        reason: "Write generated files",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (scenario.startsWith("denial-note-")) {
    const kind = scenario.slice("denial-note-".length);
    const method =
      kind === "command"
        ? "item/commandExecution/requestApproval"
        : kind === "file"
          ? "item/fileChange/requestApproval"
          : "item/permissions/requestApproval";
    send({
      id: `denial-note-${kind}-rpc`,
      method,
      params: {
        ...(kind === "command" ? { command: "pnpm publish" } : {}),
        ...(kind === "file" ? { grantRoot: "/workspace/generated" } : {}),
        ...(kind === "permissions"
          ? {
              cwd: "/workspace",
              environmentId: "fake-environment",
              permissions: { network: { enabled: true } },
            }
          : {}),
        itemId: `denial-note-${kind}`,
        reason: "Approval is required",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (scenario === "cancel-only-approval") {
    send({
      id: "cancel-only-approval-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        availableDecisions: [
          "accept",
          {
            acceptWithExecpolicyAmendment: {
              execpolicy_amendment: ["touch"],
            },
          },
          "cancel",
        ],
        command: "touch ran.txt",
        itemId: "cancel-only-command-1",
        proposedExecpolicyAmendment: ["touch"],
        reason: "Create ran.txt",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (scenario === "structured-execpolicy-approval") {
    send({
      id: "execpolicy-approval-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        availableDecisions: [
          "accept",
          {
            acceptWithExecpolicyAmendment: {
              execpolicy_amendment: ["curl", "-sS"],
            },
          },
          "decline",
        ],
        command: "curl -sS https://api.github.com/search/repositories",
        itemId: "execpolicy-command-1",
        proposedExecpolicyAmendment: ["curl", "-sS"],
        reason: "Search GitHub for a Gmail MCP server",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (scenario === "structured-network-policy-approval") {
    send({
      id: "network-policy-approval-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        availableDecisions: [
          "accept",
          {
            applyNetworkPolicyAmendment: {
              network_policy_amendment: { action: "allow", host: "api.github.com" },
            },
          },
          {
            applyNetworkPolicyAmendment: {
              network_policy_amendment: { action: "deny", host: "api.github.com" },
            },
          },
          "decline",
        ],
        command: "curl -sS https://api.github.com/search/repositories",
        itemId: "network-policy-command-1",
        networkApprovalContext: { host: "api.github.com", protocol: "https" },
        proposedNetworkPolicyAmendments: [
          { action: "allow", host: "api.github.com" },
          { action: "deny", host: "api.github.com" },
        ],
        reason: "Network access to api.github.com is required",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (scenario === "foreign-request") {
    // A request on a conversation no Opensteer session holds or spawned.
    send({
      id: "foreign-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        command: "ls",
        itemId: "foreign-item",
        reason: "Not this Run's",
        threadId: "foreign-thread",
        turnId: "foreign-turn",
      },
    });
    return;
  }
  if (scenario === "unknown-request") {
    send({ id: "unknown-rpc", method: "fake/unsupported", params: { threadId, turnId } });
    return;
  }
  if (scenario === "subagents-late-root-followup" && thread.turnsStarted > 1) {
    thread.activeTurnId = turnId;
    thread.inFlightTurn = true;
    return;
  }
  if (scenario === "subagents-reported") {
    const ids = ["codex-child-thread-a", "codex-child-thread-b", childThreadOf()];
    for (const [index, child] of ids.entries()) {
      sendSubagentActivity(`spawn-${index}`, "started", child);
      if (index !== 1)
        send({
          method: "turn/started",
          params: { threadId: child, turn: childTurn(`turn-${index}`, "inProgress") },
        });
    }
    // The app server tells the parent first. The third child is still running.
    sendSubagentActivity("subagent-completed-turn-0", "completed", ids[0]);
    send({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          id: "wait-siblings",
          type: "collabAgentToolCall",
          tool: "wait",
          status: "completed",
          receiverThreadIds: ids,
          senderThreadId: threadId,
          agentsStates: {
            [ids[1]]: { status: "completed", message: "Checked the diff" },
            [ids[2]]: { status: "running", message: null },
          },
        },
      },
    });
    // Child stream lags behind the parent. Neither frame is a resumption.
    send({
      method: "turn/started",
      params: { threadId: ids[1], turn: childTurn("turn-1", "inProgress") },
    });
    send({
      method: "item/completed",
      params: {
        threadId: ids[1],
        turnId: "turn-1",
        item: { id: "late", type: "userMessage", content: [] },
      },
    });
    return;
  }
  if (scenario.startsWith("subagents-wait-")) {
    const child = childThreadOf();
    const first = childTurn("first", "completed");
    const second = childTurn("second", "completed");
    const stale = scenario === "subagents-wait-stale";
    const inherited =
      scenario === "subagents-wait-inherited"
        ? [childTurn(turnId, "interrupted"), childTurn("older-parent-turn", "completed")]
        : [];
    current().turnList = [
      scenario === "subagents-wait-both-ended" || scenario === "subagents-wait-fast"
        ? [second, first]
        : [first, ...inherited],
      ...(stale ? [[childTurn("second", "inProgress"), first]] : []),
      [second, first],
    ];
    const report = (id, status) =>
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "collabAgentToolCall",
            id,
            tool: "wait",
            status: "completed",
            receiverThreadIds: [child],
            agentsStates: { [child]: { status, message: id } },
          },
        },
      });
    sendSubagentActivity("spawn-1", "started");
    report("missing", "notFound");
    if (scenario.startsWith("subagents-wait-late-")) {
      send({
        method: "turn/started",
        params: { threadId: child, turn: childTurn("first", "inProgress") },
      });
      if (scenario === "subagents-wait-late-commentary")
        sendChildItem(
          "item/completed",
          { id: "progress", type: "agentMessage", text: "Checking…", phase: "commentary" },
          "first",
        );
      sendSubagentActivity("subagent-completed-first", "completed");
      if (scenario !== "subagents-wait-late-child") {
        threads.get(child).inFlightTurn = false;
        report("first result", "completed");
        report("first result", "completed");
        if (scenario === "subagents-wait-late-commentary")
          sendChildItem(
            "item/completed",
            { id: "progress-2", type: "agentMessage", text: "Reading…", phase: "commentary" },
            "first",
          );
      } else {
        // The first reply arrives after a new invocation on the same child.
        send({
          method: "turn/started",
          params: { threadId: child, turn: childTurn("second", "inProgress") },
        });
        const reply = { id: "late", type: "agentMessage", text: "first result" };
        sendChildItem("item/completed", reply, "first");
        sendChildItem("item/completed", reply, "first");
        sendChildTurnCompleted(child, "first", "completed");
        sendChildItem("item/completed", { ...reply, text: "second result" }, "second");
        sendChildTurnCompleted(child, "second", "completed");
      }
      sendTurnCompleted("completed");
      return;
    }
    report("first result", "completed");
    sendSubagentActivity("follow-up", "interacted");
    if (scenario === "subagents-wait-fast") {
      // Only the follow-up reaches the child stream, entirely before the list response.
      send({
        method: "turn/started",
        params: { threadId: child, turn: childTurn("second", "inProgress") },
      });
      sendChildItem(
        "item/completed",
        { id: "reply", type: "agentMessage", text: "second result" },
        "second",
      );
      sendChildTurnCompleted(child, "second", "completed");
      sendTurnCompleted("completed");
      return;
    }
    send({
      method: "turn/started",
      params: { threadId: child, turn: childTurn("first", "inProgress") },
    });
    sendChildTurnCompleted(child, "first", "completed");
    send({
      method: "turn/started",
      params: { threadId: child, turn: childTurn("second", "inProgress") },
    });
    current().afterHeader = () => {
      // Ended natively, but only the parent's wait result reaches the client.
      threads.get(child).inFlightTurn = false;
      if (stale) report("first result", "completed");
      report("second result", "completed");
      sendTurnCompleted("completed");
    };
    return;
  }
  if (scenario === "subagents-resumed") {
    const child = childThreadOf();
    sendSubagentActivity("spawn-1", "started");
    // Missing first start, followed by a new invocation and delayed old frames.
    sendChildTurnCompleted(child, "first", "completed");
    send({
      method: "turn/started",
      params: { threadId: child, turn: childTurn("second", "inProgress") },
    });
    sendSubagentActivity("subagent-completed-first", "completed");
    sendChildTurnCompleted(child, "first", "completed");
    sendChildItem(
      "item/completed",
      { id: "reply", type: "agentMessage", text: "Second result" },
      "second",
    );
    sendChildTurnCompleted(child, "second", "completed");
    sendTurnCompleted("completed");
    return;
  }
  if (scenario.startsWith("subagents")) {
    sendResponseUsage("response", threadId, turnId, responseUsage.rootDelegates);
    // A subagent asking before the Runner has heard of it.
    if (scenario === "subagents-early-approval") sendChildApproval();
    sendSubagentActivity("spawn-1", "started");
    if (scenario === "subagents-late-start") {
      announceChildThread();
      return;
    }
    const emitChildTurn = () => {
      send({
        method: "turn/started",
        params: { threadId: announceChildThread(), turn: childTurn("child-turn-1", "inProgress") },
      });
      sendChildItem("item/completed", {
        content: [{ text: "Look up the release notes", type: "text" }],
        id: "child-prompt-1",
        type: "userMessage",
      });
      sendChildItem("item/started", {
        command: "cat NOTES.md",
        cwd: "/workspace",
        id: "child-command-1",
        status: "inProgress",
        type: "commandExecution",
      });
      sendResponseUsage("response", childThreadOf(), "child-turn-1", responseUsage.childRuns);
      if (scenario === "subagents") sendChildApproval();
      if (scenario === "subagents-late-sibling" || scenario === "subagents-late-root-followup") {
        // Root finishes its turn while child 1 keeps running (root idle).
        const child = threads.get(childThreadOf());
        if (child) {
          child.inFlightTurn = true;
          child.activeTurnId = "child-turn-1";
        }
        sendTurnCompleted("completed");
      }
    };
    if (holdChildTurnStartFile && !existsSync(holdChildTurnStartFile)) {
      const heldThread = current();
      const timer = setInterval(() => {
        if (!existsSync(holdChildTurnStartFile)) return;
        clearInterval(timer);
        threadScope.run(heldThread, emitChildTurn);
      }, 10);
      timer.unref();
      return;
    }
    emitChildTurn();
    // `subagents-hold` leaves the child working until it is interrupted.
    return;
  }
  if (scenario === "native-child-actions") {
    send({
      id: "root-approval-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        command: "pnpm test",
        itemId: "root-command",
        reason: "Run root tests",
        threadId,
        turnId,
      },
    });
    send({
      id: "child-approval-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        command: "pnpm lint",
        itemId: "child-command",
        reason: "Run child checks",
        threadId: "codex-child-thread-1",
        turnId: "codex-child-turn-1",
      },
    });
    return;
  }
  if (scenario === "provider-cancels-action") {
    send({
      id: "cancelled-child-approval-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        command: "pnpm test",
        itemId: "cancelled-child-command",
        reason: "Run child tests",
        threadId: "codex-child-thread-1",
        turnId: "codex-child-turn-1",
      },
    });
    send({
      method: "serverRequest/resolved",
      params: {
        requestId: "cancelled-child-approval-rpc",
        threadId: "codex-child-thread-1",
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "message-phases") {
    for (const phase of ["commentary", "partial_answer", "unknown", "final_answer"]) {
      send({
        method: "item/completed",
        params: { threadId, turnId, item: { id: phase, phase, text: phase, type: "agentMessage" } },
      });
    }
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "reasoning") {
    send({
      method: "item/started",
      params: {
        item: { content: [], id: "reasoning-1", summary: [], type: "reasoning" },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/reasoning/summaryTextDelta",
      params: { delta: "Weighing", itemId: "reasoning-1", summaryIndex: 0, threadId, turnId },
    });
    send({
      method: "item/reasoning/summaryTextDelta",
      params: { delta: " options", itemId: "reasoning-1", summaryIndex: 0, threadId, turnId },
    });
    send({
      method: "item/reasoning/summaryPartAdded",
      params: { itemId: "reasoning-1", summaryIndex: 1, threadId, turnId },
    });
    send({
      method: "item/reasoning/summaryTextDelta",
      params: {
        delta: "Choosing a plan",
        itemId: "reasoning-1",
        summaryIndex: 1,
        threadId,
        turnId,
      },
    });
    send({
      method: "item/reasoning/summaryTextDelta",
      params: {
        delta: "FOREIGN-THREAD",
        itemId: "reasoning-1",
        summaryIndex: 0,
        threadId: "foreign-thread",
        turnId,
      },
    });
    send({
      method: "item/reasoning/textDelta",
      params: {
        contentIndex: 0,
        delta: "FOREIGN-TURN",
        itemId: "reasoning-1",
        threadId,
        turnId: "foreign-turn",
      },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          content: [],
          id: "reasoning-1",
          summary: ["Weighing options", "Choosing a plan"],
          type: "reasoning",
        },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          content: ["Raw reasoning content"],
          id: "reasoning-2",
          summary: ["Summarized reasoning"],
          type: "reasoning",
        },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/completed",
      params: {
        item: { content: [], id: "reasoning-3", summary: [], type: "reasoning" },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/completed",
      params: {
        item: { id: "message-1", phase: "final_answer", text: "Done.", type: "agentMessage" },
        threadId,
        turnId,
      },
    });
    sendTurnCompleted("completed");
    return;
  }

  send({
    method: "item/agentMessage/delta",
    params: { delta: "FOREIGN", itemId: "foreign-message", threadId: "foreign-thread", turnId },
  });
  send({
    method: "item/started",
    params: {
      item: {
        command: "pnpm test",
        commandActions: [{ command: "pnpm test", type: "unknown" }],
        cwd: "/workspace",
        id: "command-1",
        status: "inProgress",
        type: "commandExecution",
      },
      threadId,
      turnId,
    },
  });
  send({
    id: "approval-rpc",
    method: "item/commandExecution/requestApproval",
    params: {
      command: "pnpm test",
      itemId: "command-1",
      reason: "Run the project tests",
      threadId,
      turnId,
    },
  });
}

function sendRead(id, child = false) {
  const item = {
    id,
    type: "mcpToolCall",
    server: "opensteer",
    tool: "opensteer_task_read",
    arguments: {},
    status: "inProgress",
  };
  if (child) sendChildItem("item/started", item);
  else
    send({
      method: "item/started",
      params: { threadId: current().id, turnId: current().turnId, item },
    });
}

function handleTurnSteer(message) {
  const { id: threadId, turnId } = current();
  if (scenario === "mcp-cancellations") {
    send({ id: message.id, result: { turnId } });
    sendRead("early");
    send({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          id: "retry",
          type: "mcpToolCall",
          server: "opensteer",
          tool: "opensteer_task_read",
          arguments: {},
          status: "completed",
          result: { content: [{ type: "text", text: "done" }] },
        },
      },
    });
    sendSubagentActivity("spawn-1", "started");
    send({
      method: "turn/started",
      params: { threadId: announceChildThread(), turn: childTurn("child-turn-1", "inProgress") },
    });
    sendRead("first", true);
    return;
  }
  if (scenario === "conversation") {
    // Every message steered in is kept; one without `[hold]` ends the turn,
    // which then answers all of them in the order they arrived.
    const text = (message.params?.input ?? [])
      .filter((item) => item.type === "text")
      .map((item) => item.text)
      .join("\n");
    current().conversationSteers.push(text);
    send({ id: message.id, result: { turnId } });
    if (text.includes("[hold]")) return;
    send({
      method: "item/completed",
      params: {
        item: {
          content: [{ text, type: "text" }],
          id: `steered-${randomUUID()}`,
          type: "userMessage",
        },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          id: `conversation-handled-${randomUUID()}`,
          phase: "final_answer",
          text: `Handled ${current().conversationSteers.length}: ${current().conversationSteers.join(" | ")}`,
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
    current().conversationSteers.length = 0;
    sendTurnCompleted("completed");
    return;
  }
  if (scenario === "steer-not-steerable") {
    send({
      id: message.id,
      error: {
        code: -32600,
        data: {
          additional_details: null,
          codexErrorInfo: { activeTurnNotSteerable: { turnKind: "review" } },
          message: "cannot steer a review turn",
        },
        message: "cannot steer a review turn",
      },
    });
    return;
  }
  if (scenario === "steer-rejected") {
    send({ id: message.id, error: { code: -32602, message: "steer refused" } });
    return;
  }
  if (scenario === "steer-overloaded") {
    send({ id: message.id, error: { code: -32001, message: "steer overloaded" } });
    return;
  }
  if (scenario === "steer-failure") {
    send({ id: message.id, error: { code: -32603, message: "steer exploded" } });
    return;
  }
  send({ id: message.id, result: { turnId } });
  if (scenario.startsWith("denial-note-")) return;
  sendResponseUsage("response", threadId, turnId, responseUsage.steered);
  send({
    method: "item/completed",
    params: {
      item: {
        id: "message-1",
        phase: "final_answer",
        text: `Handled: ${message.params.input[0].text}`,
        type: "agentMessage",
      },
      threadId,
      turnId,
    },
  });
  sendTurnCompleted("completed");
}

/**
 * A conversation's turn: one holding for the person's next message (`[hold]`),
 * one asking for approval first and then holding (`[approve]`), or one that
 * answers at once naming every input it was started with, so a test can see
 * which messages reached the same turn.
 */
function conversationTurn(input) {
  const { id: threadId, turnId } = current();
  const texts = input.filter((item) => item.type === "text").map((item) => item.text);
  const joined = texts.join("\n");
  if (joined.includes("[approve]")) {
    send({
      id: "conversation-approval-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        availableDecisions: ["accept", "decline"],
        command: "pnpm test",
        itemId: "conversation-command",
        reason: "Run tests",
        threadId,
        turnId,
      },
    });
    return;
  }
  if (joined.includes("[hold]")) return;
  // Codex gives its final answer, then a message steered in keeps the turn going.
  if (joined.includes("[answer-first]")) {
    send({
      method: "item/completed",
      params: {
        item: {
          id: `conversation-first-${randomUUID()}`,
          phase: "final_answer",
          text: "First answer.",
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
    return;
  }
  send({
    method: "item/completed",
    params: {
      item: {
        id: `conversation-answer-${randomUUID()}`,
        phase: "final_answer",
        text: `Answered ${texts.length}: ${joined}`,
        type: "agentMessage",
      },
      threadId,
      turnId,
    },
  });
  sendTurnCompleted("completed");
}

function sendVoiceFinal(turnId, text) {
  const { id: threadId } = current();
  send({
    method: "item/completed",
    params: {
      threadId,
      turnId,
      item: { type: "agentMessage", id: `final-${randomUUID()}`, phase: "final_answer", text },
    },
  });
}

function sendVoiceReplies() {
  const { id: threadId } = current();
  const start = (id) => send({ method: "turn/started", params: { threadId, turn: { id } } });
  const done = (id, status = "completed") =>
    send({ method: "turn/completed", params: { threadId, turn: { id, status } } });
  const item = (turnId, content) =>
    send({ method: "item/completed", params: { threadId, turnId, item: content } });
  const say = (turnId, id, text, phase) =>
    item(turnId, { type: "agentMessage", id, text, ...(phase === undefined ? {} : { phase }) });

  start("missing");
  say("missing", "progress", "I will check.");
  say("missing", "answer", "The library is open.");
  say("missing", "answer", "The library is open.");
  done("missing");
  // A late replay must not speak again or resurrect the previous turn.
  start("missing");
  say("missing", "answer", "The library is open.");
  done("missing");

  start("working");
  say("working", "interim", "Looking for the hours.", null);
  item("working", { type: "reasoning", id: "reason", summary: ["Checking"] });
  done("working");
  start("cancelled");
  say("cancelled", "abandoned", "Do not say this.");
  done("cancelled", "interrupted");

  start("explicit");
  say("explicit", "status", "Checking.", "commentary");
  say("explicit", "status", "Checking.", "commentary");
  say("explicit", "result", "It closes at six.", "final_answer");
  done("explicit");
  start("nullable");
  const child = announceChildThread();
  item("nullable", {
    type: "subAgentActivity",
    id: "spawn",
    agentThreadId: child,
    kind: "started",
  });
  send({
    method: "turn/started",
    params: { threadId: child, turn: childTurn("child-turn-1", "inProgress") },
  });
  say("nullable", "hours", "It opens at nine.", null);
  sendChildItem("item/completed", {
    type: "agentMessage",
    id: "child-reply",
    text: "Private child reply.",
  });
  sendChildTurnCompleted(child, "child-turn-1", "completed");
  done("nullable");
}

function childTurn(id, status) {
  return { error: null, id, items: [], status };
}

function sendSubagentActivity(id, kind, agentThreadId = childThreadOf()) {
  const { id: threadId, turnId } = current();
  const item = {
    agentPath: "/root/researcher",
    agentThreadId,
    id,
    kind,
    type: "subAgentActivity",
  };
  send({ method: "item/started", params: { item, threadId, turnId } });
  send({ method: "item/completed", params: { item, threadId, turnId } });
}

function sendChildItem(method, item, childTurnId = "child-turn-1") {
  send({ method, params: { item, threadId: childThreadOf(), turnId: childTurnId } });
}

function sendChildApproval() {
  send({
    id: "child-approval-1",
    method: "item/commandExecution/requestApproval",
    params: {
      command: "cat NOTES.md",
      itemId: "child-command-1",
      reason: "Read the release notes",
      threadId: childThreadOf(),
      turnId: "child-turn-1",
    },
  });
}

function sendChildTurnCompleted(childThread, childTurnId, status) {
  send({
    method: "turn/completed",
    params: { threadId: childThread, turn: childTurn(childTurnId, status) },
  });
}

/** The child finishes, is followed up on as a new invocation, and the root answers. */
function finishSubagents() {
  const { id: threadId, turnId } = current();
  sendChildItem("item/completed", {
    aggregatedOutput: "v2 ships Friday",
    command: "cat NOTES.md",
    cwd: "/workspace",
    id: "child-command-1",
    status: "completed",
    type: "commandExecution",
  });
  sendChildItem("item/completed", {
    id: "child-answer-1",
    text: "The release notes say v2 ships Friday.",
    type: "agentMessage",
  });
  sendResponseUsage("response", childThreadOf(), "child-turn-1", responseUsage.childAnswers);
  sendChildTurnCompleted(childThreadOf(), "child-turn-1", "completed");
  sendSubagentActivity("followup-1", "interacted");
  send({
    method: "turn/started",
    params: { threadId: childThreadOf(), turn: childTurn("child-turn-2", "inProgress") },
  });
  sendChildItem(
    "item/completed",
    { id: "child-answer-2", text: "Confirmed: Friday.", type: "agentMessage" },
    "child-turn-2",
  );
  sendResponseUsage("response", childThreadOf(), "child-turn-2", responseUsage.childConfirms);
  sendChildTurnCompleted(childThreadOf(), "child-turn-2", "completed");
  sendResponseUsage("response", threadId, turnId, responseUsage.rootAnswers);
  send({
    method: "item/completed",
    params: {
      item: {
        id: "message-1",
        phase: "final_answer",
        text: "The researcher confirmed Friday.",
        type: "agentMessage",
      },
      threadId,
      turnId,
    },
  });
  sendTurnCompleted("completed");
}

function replayNext() {
  while (current().replayFrames.length) {
    const frame = current().replayFrames.shift();
    send(frame);
    if (frame.id !== undefined) return;
  }
}

function handleServerResponse(message) {
  const { id: threadId, turnId } = current();
  if (scenario.startsWith("recorded-")) {
    replayNext();
    return;
  }
  if (message.id === "child-approval-1") {
    capture({ childApproval: message.result });
    finishSubagents();
    return;
  }
  if (String(message.id).startsWith("denial-note-") && String(message.id).endsWith("-rpc")) {
    send({ method: "serverRequest/resolved", params: { requestId: message.id, threadId } });
    sendTurnCompleted("completed");
    return;
  }
  if (message.id === "run-scoped-approval-rpc") {
    sendTurnCompleted("completed");
    return;
  }
  // The answered turn goes on working until the person's next message reaches it.
  if (message.id === "conversation-approval-rpc") return;
  // A declined ask waits for the interrupt that follows it, as Codex does.
  if (message.id === "notifications-approval-rpc") {
    if (message.result?.decision === "accept") {
      send({
        method: "item/completed",
        params: {
          item: {
            id: `notifications-reply-${randomUUID()}`,
            phase: "final_answer",
            text: "Tests passed.",
            type: "agentMessage",
          },
          threadId,
          turnId,
        },
      });
      sendTurnCompleted("completed");
    }
    return;
  }
  if (message.id === "root-approval-rpc" || message.id === "child-approval-rpc") {
    current().resolvedNativeChildRequests.add(message.id);
    if (current().resolvedNativeChildRequests.size === 2) sendTurnCompleted("completed");
    return;
  }

  if (message.id === "cancel-only-approval-rpc") {
    send({
      method: "serverRequest/resolved",
      params: { requestId: message.id, threadId },
    });
    sendTurnCompleted(message.result?.decision === "cancel" ? "interrupted" : "completed");
    return;
  }
  if (message.id === "execpolicy-approval-rpc" || message.id === "network-policy-approval-rpc") {
    send({
      method: "serverRequest/resolved",
      params: { requestId: message.id, threadId },
    });
    sendTurnCompleted("completed");
    return;
  }

  if (
    message.id === "mcp-elicitation-form-rpc" ||
    message.id === "mcp-elicitation-tool-rpc" ||
    message.id === "mcp-elicitation-url-rpc"
  ) {
    capture({ mcpElicitationResponse: { id: message.id, result: message.result } });
    send({ method: "serverRequest/resolved", params: { requestId: message.id, threadId } });
    if (scenario === "mcp-elicitation-pending-interrupt") return;
    send({
      method: "item/completed",
      params: {
        item: {
          id: `elicitation-reply-${randomUUID()}`,
          phase: "final_answer",
          text: `Elicitation ${message.result?.action ?? "unknown"}`,
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
    sendTurnCompleted("completed");
    return;
  }
  if (message.id === "mcp-approval-rpc") {
    send({
      method: "serverRequest/resolved",
      params: { requestId: "mcp-approval-rpc", threadId },
    });
    sendTurnCompleted("completed");
    return;
  }

  if (message.id === "file-rpc") {
    send({ method: "serverRequest/resolved", params: { requestId: "file-rpc", threadId } });
    send({
      id: "permissions-rpc",
      method: "item/permissions/requestApproval",
      params: {
        cwd: "/workspace",
        environmentId: "fake-environment",
        itemId: "permission-1",
        permissions: {
          fileSystem: { read: ["/workspace/shared"], write: ["/workspace/generated"] },
          network: { enabled: true },
        },
        reason: "Use the build service",
        threadId,
        turnId,
      },
    });
    return;
  }

  if (message.id === "permissions-rpc") {
    send({
      method: "serverRequest/resolved",
      params: { requestId: "permissions-rpc", threadId },
    });
    sendTurnCompleted("completed");
    return;
  }

  if (message.id === "approval-rpc") {
    send({
      method: "serverRequest/resolved",
      params: { requestId: "approval-rpc", threadId },
    });
    send({
      method: "item/commandExecution/outputDelta",
      params: { delta: "tests passed", itemId: "command-1", threadId, turnId },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          aggregatedOutput: "tests passed",
          command: "pnpm test",
          cwd: "/workspace",
          exitCode: 0,
          id: "command-1",
          status: "completed",
          type: "commandExecution",
        },
        threadId,
        turnId,
      },
    });
    send({
      id: "input-rpc",
      method: "item/tool/requestUserInput",
      params: {
        autoResolutionMs: null,
        itemId: "input-item",
        questions: [
          {
            header: "Deploy",
            id: "environment",
            isOther: false,
            isSecret: false,
            options: [
              { description: "Use staging", label: "Staging" },
              { description: "Use production", label: "Production" },
            ],
            question: "Where should this deploy?",
          },
          {
            header: "Ticket",
            id: "ticket",
            isOther: true,
            isSecret: true,
            options: null,
            question: "What is the private ticket reference?",
          },
        ],
        threadId,
        turnId,
      },
    });
    return;
  }

  if (message.id === "empty-options-rpc") {
    send({
      method: "serverRequest/resolved",
      params: { requestId: "empty-options-rpc", threadId },
    });
    sendTurnCompleted("completed");
    return;
  }

  if (message.id === "input-rpc") {
    send({ method: "serverRequest/resolved", params: { requestId: "input-rpc", threadId } });
    send({
      method: "item/started",
      params: {
        item: {
          arguments: { taskId: "thread_00000000-0000-4000-8000-000000000001" },
          id: "mcp-core-1",
          server: "opensteer",
          status: "inProgress",
          tool: "opensteer_task_read",
          type: "mcpToolCall",
        },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/completed",
      params: {
        item: {
          arguments: { taskId: "thread_00000000-0000-4000-8000-000000000001" },
          id: "mcp-core-1",
          result: { content: [{ text: '{"messages":[]}', type: "text" }] },
          server: "opensteer",
          status: "completed",
          tool: "opensteer_task_read",
          type: "mcpToolCall",
        },
        threadId,
        turnId,
      },
    });
    send({
      method: "item/agentMessage/delta",
      params: { delta: "Done", itemId: "message-1", threadId, turnId },
    });
    send({
      method: "item/agentMessage/delta",
      params: { delta: ".", itemId: "message-1", threadId, turnId },
    });
    send({
      method: "item/completed",
      params: {
        item: { id: "message-1", phase: "final_answer", text: "Done.", type: "agentMessage" },
        threadId,
        turnId,
      },
    });
    sendTurnCompleted("completed");
    return;
  }

  if (message.id === "unknown-rpc") sendTurnCompleted("completed");
}

/** The text of one long-stream message, built from exactly the deltas sent. */
function longStreamMessageText(messageIndex) {
  return Array.from({ length: longStreamDeltasPerMessage }, (_value, index) =>
    longStreamDelta(messageIndex, index),
  ).join("");
}

const longStreamMessages = 3;
const longStreamDeltasPerMessage = 1_200;
const longStreamReasoningDeltas = 300;
const longStreamCommandsPerMessage = 7;
const longStreamCommandDeltas = 30;

function longStreamDelta(messageIndex, index) {
  return `m${messageIndex}t${index} `;
}

/**
 * Thousands of live deltas around a few dozen durable items: three answers,
 * three reasoning blocks and twenty-one commands with streamed output. A held turn
 * stops after its first answer has begun and waits for the release file.
 */
async function longStreamTurn(held, input) {
  const { id: threadId, turnId } = current();
  const text = Array.isArray(input)
    ? input
        .filter((part) => part && part.type === "text" && typeof part.text === "string")
        .map((part) => part.text)
        .join("\n")
    : "";
  const agentTabUrl = /AGENT_TAB_URL=(\S+)/u.exec(text)?.[1];
  for (let message = 0; message < longStreamMessages; message += 1) {
    const reasoningId = `long-reasoning-${message}`;
    send({
      method: "item/started",
      params: {
        item: { content: [], id: reasoningId, summary: [], type: "reasoning" },
        threadId,
        turnId,
      },
    });
    let summary = "";
    for (let index = 0; index < longStreamReasoningDeltas; index += 1) {
      const delta = `r${message}d${index} `;
      summary += delta;
      send({
        method: "item/reasoning/summaryTextDelta",
        params: { delta, itemId: reasoningId, summaryIndex: 0, threadId, turnId },
      });
    }
    send({
      method: "item/completed",
      params: {
        item: { content: [], id: reasoningId, summary: [summary], type: "reasoning" },
        threadId,
        turnId,
      },
    });
    const messageId = `long-message-${message}`;
    for (let index = 0; index < longStreamDeltasPerMessage; index += 1) {
      send({
        method: "item/agentMessage/delta",
        params: { delta: longStreamDelta(message, index), itemId: messageId, threadId, turnId },
      });
      if (held && message === 0 && index === 199) {
        if (agentTabUrl) {
          const harnessLogPath = process.env.FAKE_CODEX_HARNESS_LOG;
          const recordHarness = (entry) => {
            capture(entry);
            if (harnessLogPath) {
              try {
                appendFileSync(
                  harnessLogPath,
                  `${JSON.stringify({ ...entry, time: Date.now() })}\n`,
                );
              } catch {
                // Best-effort diagnostic file beside capture records.
              }
            }
          };
          const resolvedEnv = threadEnvironment();
          recordHarness({
            fakeAgentTabStart: {
              agentTabUrl,
              processHarness: process.env.OPENSTEER_BROWSER_HARNESS ?? null,
              threadHarness: resolvedEnv.OPENSTEER_BROWSER_HARNESS ?? null,
              processCdpWs: Boolean(process.env.OPENSTEER_BROWSER_CDP_WS),
              threadCdpWs: Boolean(resolvedEnv.OPENSTEER_BROWSER_CDP_WS),
            },
          });
          void browserJourneyHarness(
            undefined,
            `await newTab(${JSON.stringify(agentTabUrl)}, { guest: true }); await new Promise(() => {});`,
          ).then(
            (result) => {
              recordHarness({
                fakeAgentTabResult: {
                  agentTabUrl,
                  code: result.code,
                  stdout: result.stdout,
                  stderr: result.stderr,
                },
              });
              if (result.code !== 0) {
                process.stderr.write(
                  `fake-codex browser-harness exited ${result.code}: ${result.stderr || result.stdout}\n`,
                );
              }
            },
            (error) => {
              const message =
                error instanceof Error ? (error.stack ?? error.message) : String(error);
              recordHarness({ fakeAgentTabError: { agentTabUrl, error: message } });
              process.stderr.write(`fake-codex browser-harness failed: ${message}\n`);
            },
          );
        }
        await waitForRelease(releasePath, threadId);
      }
    }
    send({
      method: "item/completed",
      params: {
        item: {
          id: messageId,
          phase: message === longStreamMessages - 1 ? "final_answer" : "commentary",
          text: longStreamMessageText(message),
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
    for (let command = 0; command < longStreamCommandsPerMessage; command += 1) {
      const commandId = `long-command-${message}-${command}`;
      send({
        method: "item/started",
        params: {
          item: {
            command: `echo ${commandId}`,
            cwd: "/workspace",
            id: commandId,
            status: "inProgress",
            type: "commandExecution",
          },
          threadId,
          turnId,
        },
      });
      let output = "";
      for (let index = 0; index < longStreamCommandDeltas; index += 1) {
        const delta = `${commandId}:${index}\n`;
        output += delta;
        send({
          method: "item/commandExecution/outputDelta",
          params: { delta, itemId: commandId, threadId, turnId },
        });
      }
      send({
        method: "item/completed",
        params: {
          item: {
            aggregatedOutput: output,
            command: `echo ${commandId}`,
            cwd: "/workspace",
            exitCode: 0,
            id: commandId,
            status: "completed",
            stdout: output,
            type: "commandExecution",
          },
          threadId,
          turnId,
        },
      });
    }
  }
  sendTurnCompleted("completed");
}

async function durableStreamUntilReleased() {
  const { id: threadId, turnId } = current();
  if (!releasePath) throw new Error("The sibling race needs a release file");
  for (let index = 0; index < 2; index += 1) {
    if (index === 1) await waitForRelease(`${releasePath}.sibling`);
    send({
      method: "item/completed",
      params: {
        item: {
          id: `race-note-${index}`,
          phase: "commentary",
          text: `Note ${index}`,
          type: "agentMessage",
        },
        threadId,
        turnId,
      },
    });
  }
  await waitForRelease();
  sendTurnCompleted("completed");
}

async function waitForRelease(path = releasePath, threadId) {
  if (!path) return;
  const scopedPath = threadId ? `${path}.${threadId}` : undefined;
  while (!existsSync(path) && !(scopedPath && existsSync(scopedPath))) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * The notification journeys' agent. Its turn input says what it does:
 * `[[fail]]` fails the turn, `[[hold]]` keeps it running until stopped,
 * `[[ask]]` asks the person to approve a command, each
 * `[[call <tool> <base64url JSON>]]` calls one Opensteer tool, and
 * `[[reply <text>]]` is its final answer (otherwise "Completed by Codex.").
 */
async function notificationsTurn(input, turnThreadId, turnTurnId) {
  const text = input
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  capture({ notificationsTurn: { text, threadId: turnThreadId } });
  if (text.includes("[[fail]]")) {
    sendTurnCompleted("failed", { message: "The engine could not continue." }, turnTurnId);
    return;
  }
  if (text.includes("[[hold]]")) return;
  if (text.includes("[[ask]]")) {
    send({
      id: "notifications-approval-rpc",
      method: "item/commandExecution/requestApproval",
      params: {
        availableDecisions: ["accept", "decline"],
        command: "pnpm test",
        itemId: "notifications-command",
        reason: "Run the test suite",
        threadId: turnThreadId,
        turnId: turnTurnId,
      },
    });
    return;
  }
  const results = [];
  for (const [, name, encoded] of text.matchAll(/\[\[call ([a-z_]+) ([A-Za-z0-9_-]+)\]\]/gu)) {
    try {
      current().sessionTools ??= await opensteerTools();
      const result = await current().sessionTools.call(
        name,
        JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
      );
      results.push({ name, ok: true, result });
    } catch (error) {
      results.push({ error: String(error?.message ?? error), name, ok: false });
    }
  }
  if (results.length > 0) capture({ notificationsToolCalls: results });
  const failed = results.find((result) => !result.ok);
  const reply = failed
    ? `Tool ${failed.name} failed: ${failed.error}`
    : (/\[\[reply (.+?)\]\]/su.exec(text)?.[1] ?? "Completed by Codex.");
  send({
    method: "item/completed",
    params: {
      item: {
        id: `notifications-reply-${randomUUID()}`,
        phase: "final_answer",
        text: reply,
        type: "agentMessage",
      },
      threadId: turnThreadId,
      turnId: turnTurnId,
    },
  });
  sendTurnCompleted("completed", undefined, turnTurnId);
}

function finishTurnWith(text) {
  const { id: threadId, turnId } = current();
  send({
    method: "item/completed",
    params: {
      item: { id: "browser-agent-report", phase: "final_answer", text, type: "agentMessage" },
      threadId,
      turnId,
    },
  });
  sendTurnCompleted("completed");
}

async function browserJourneyHarness(tabId, program) {
  // Codex reports each command it runs, so a turn of several programs shows progress.
  const thread = current();
  const item = {
    command: "browser-harness",
    commandActions: [{ type: "unknown", command: "browser-harness" }],
    id: `browser-harness-${randomUUID()}`,
    type: "commandExecution",
  };
  send({
    method: "item/started",
    params: {
      item: { ...item, aggregatedOutput: null, exitCode: null, status: "inProgress" },
      threadId: thread.id,
      turnId: thread.turnId,
    },
  });
  const env = threadEnvironment();
  const harnessExecutable = env.OPENSTEER_BROWSER_HARNESS;
  const isNodeScript = /\.[cm]?js$/u.test(harnessExecutable ?? "");
  const child = spawn(
    isNodeScript ? process.execPath : harnessExecutable,
    [...(isNodeScript ? [harnessExecutable] : []), ...(tabId ? ["--tab", tabId] : [])],
    { env, timeout: 60_000 },
  );
  const stdout = [];
  const stderr = [];
  child.stdout.on("data", (chunk) => stdout.push(chunk));
  child.stderr.on("data", (chunk) => stderr.push(chunk));
  const completed = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      const output = Buffer.concat(stdout).toString("utf8").trim();
      send({
        method: "item/completed",
        params: {
          item: {
            ...item,
            aggregatedOutput: output,
            exitCode: code,
            status: code === 0 ? "completed" : "failed",
          },
          threadId: thread.id,
          turnId: thread.turnId,
        },
      });
      resolve({
        code,
        stderr: Buffer.concat(stderr).toString("utf8").trim(),
        stdout: output,
      });
    });
  });
  const helpers = [
    "currentTab",
    "pageInfo",
    "gotoUrl",
    "waitForLoad",
    "js",
    "setInputFiles",
    "pressKey",
    "cdp",
    "respondDialog",
    "click",
    "fill",
    "typeText",
    "screenshot",
    "drainEvents",
    "waitForElement",
    "scroll",
    "readPage",
  ];
  let body = program
    .replace(/\bnewTab\(/gu, "fixtureOpen(")
    .replace(/\blistTabs\(/gu, "fixtureTabs(")
    .replace(/\bswitchTab\(/gu, "fixtureBind(")
    .replace(/\bcloseTab\(/gu, "fixtureClose(")
    .replace(/\borganizeTabs\(/gu, "fixtureOrganize(")
    .replace(/\bpage\./gu, "fixturePage.");
  for (const helper of helpers)
    body = body.replace(new RegExp(`(?<![.\\w])${helper}\\(`, "gu"), `fixturePage.${helper}(`);
  child.stdin.end(`
let fixturePage = page;
const fixtureCall = async (name, input) => { const result = await opensteer.callTool(name, input); if (result.error) throw Object.assign(new Error(result.error.message), result.error); return result; };
const fixtureTabs = async () => { const tabs = []; let cursor; do { const result = await fixtureCall("tab_list", { kind: "page", ...(cursor ? {cursor} : {}) }); tabs.push(...result.tabs); cursor = result.nextCursor; } while(cursor); return tabs; };
const fixtureBind = async (value) => { fixturePage = await openPage(typeof value === "string" ? value : value.tabId); return fixturePage; };
const fixtureOpen = async (url, identity = {}) => { const result = await fixtureCall("tab_open", { url, ...(identity.profile ? {profileId: identity.profile} : {}) }); await fixtureBind(result.tab.tabId); return result.tab.tabId; };
const fixtureClose = async (tabId) => fixtureCall("tab_close", {tabId});
const fixtureOrganize = async (input) => fixtureCall("tab_organize", input);
${body}`);
  return completed;
}

async function browserJourneyJson(tabId, program) {
  const result = await browserJourneyHarness(tabId, program);
  if (result.code !== 0) throw new Error(`Browser Harness: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

async function tabGroupJourney(input) {
  const text = input
    .filter((p) => p.type === "text")
    .map((p) => p.text)
    .join("\n");
  const plan = JSON.parse(/TAB_GROUP_JOURNEY:([^\n]+)/u.exec(text)[1]);
  const report = { calls: [] };
  for (const call of plan.calls ?? []) {
    try {
      const args = JSON.stringify(call.input);
      const program =
        call.method === "listTabs"
          ? `console.log(JSON.stringify(await listTabs(${args})));`
          : call.method === "switchTab"
            ? `await switchTab(${JSON.stringify(call.input.tabId)}); console.log(JSON.stringify(await currentTab()));`
            : call.method === "closeTab"
              ? `console.log(JSON.stringify(await closeTab(${JSON.stringify(call.input.tabIds[0])})));`
              : `console.log(JSON.stringify(await organizeTabs(${args})));`;
      report.calls.push({ result: await browserJourneyJson(undefined, program) });
    } catch (error) {
      report.calls.push({ error: String(error?.message ?? error) });
    }
  }
  if (plan.immediate) {
    report.immediate = await browserJourneyJson(
      undefined,
      `
const tabId = await newTab("about:blank", { guest: true });
const input = { action: "group", tabIds: [tabId], title: "Organize research" };
const first = await organizeTabs(input);
console.log(JSON.stringify({ tabId, first }));`,
    );
  }
  if (plan.paginate) {
    report.tabs = await browserJourneyJson(
      undefined,
      `console.log(JSON.stringify(await listTabs({all:true})));`,
    );
  }
  return report;
}

async function browserAgentTurn(input) {
  const text = input
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  const dialogPage = /DIALOG_PAGE=(\S+)/u.exec(text)?.[1];
  if (dialogPage)
    return browserDialogTurn(dialogPage, /DIALOG_TRIGGER=(\w+)/u.exec(text)?.[1] ?? "mousedown");
  const uploadPage = /UPLOAD_PAGE=(\S+)/u.exec(text)?.[1];
  const checkProfile = /CHECK_PROFILE=(\S+)/u.exec(text)?.[1];
  if (checkProfile && uploadPage) {
    // A later Run: reopen the profile and read what it kept.
    const result = await browserJourneyHarness(
      undefined,
      `const tabs = await listTabs();
const existing = tabs.find(tab => tab.profile?.profileId === ${JSON.stringify(checkProfile)} && tab.url.startsWith(${JSON.stringify(uploadPage)}));
if (existing) await switchTab(existing);
else await newTab(${JSON.stringify(`${uploadPage}?account`)}, {profile:${JSON.stringify(checkProfile)}});
await waitForLoad();
console.log(JSON.stringify(await js("document.cookie")));`,
    );
    return { cookie: result.code === 0 ? JSON.parse(result.stdout) : result.stderr };
  }
  const photo =
    input.find((part) => part.type === "localImage")?.path ??
    /Readable path: ([^\n]+)/u.exec(text)?.[1];
  if (!uploadPage || !photo) throw new Error("The prompt names no upload page or attached photo");
  const tools = await opensteerTools();
  const report = { photoName: basename(photo) };

  const profileId = /PROFILE_ID=(\S+)/u.exec(text)?.[1];
  const first = await browserJourneyJson(
    undefined,
    `console.log(JSON.stringify(await newTab(${JSON.stringify(uploadPage)}, {guest:true})));`,
  );
  const second = await browserJourneyJson(
    undefined,
    `console.log(JSON.stringify(await newTab(${JSON.stringify(`${uploadPage}?second`)}, {profile:${JSON.stringify(profileId)}})));`,
  );
  report.opened = [first, second];
  report.profileSibling = await browserJourneyJson(
    undefined,
    `console.log(JSON.stringify(await newTab(${JSON.stringify(`${uploadPage}?sibling`)}, {profile:${JSON.stringify(profileId)}})));`,
  );
  report.listed = await browserJourneyJson(
    undefined,
    `console.log(JSON.stringify(await listTabs()));`,
  );
  report.reused = await browserJourneyJson(
    undefined,
    `
const before = await listTabs();
const existing = before.find(tab => tab.tabId === ${JSON.stringify(first)});
await switchTab(existing);
console.log(JSON.stringify({before:before.length, after:(await listTabs()).length, tabId:(await currentTab()).tabId}));`,
  );

  const upload = await browserJourneyHarness(
    first,
    `
await waitForLoad();
const direct = await setInputFiles("#single", [${JSON.stringify(photo)}]);
const box = await js("(() => { const r = document.querySelector('#choose').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()");
const chooser = await setInputFiles(box, [${JSON.stringify(photo)}]);
await page.waitForFunction(() => window.received.single && window.received.hidden);
console.log(JSON.stringify({ chooser, direct, received: await js("window.received"), tabId: (await currentTab()).tabId }));`,
  );
  report.upload = upload.code === 0 ? JSON.parse(upload.stdout) : upload;

  const other = await browserJourneyHarness(
    second,
    `
await waitForLoad();
console.log(JSON.stringify(await pageInfo()));`,
  );
  report.second = other.code === 0 ? JSON.parse(other.stdout) : other;
  const back = await browserJourneyHarness(
    first,
    `console.log(JSON.stringify(await js("({ received: Object.keys(window.received), url: location.href })")));`,
  );
  report.backToFirst = back.code === 0 ? JSON.parse(back.stdout) : back;

  // Browsing as a person does: one tab carries each visit, and
  // a tab that went nowhere or served its purpose does not stay open.
  const browsing = await browserJourneyJson(
    undefined,
    `console.log(JSON.stringify(await newTab(${JSON.stringify(`${uploadPage}?first`)}, {guest:true})));`,
  );
  report.guestReuse = { first, second: browsing };
  const visit = async (program) => {
    const result = await browserJourneyHarness(browsing, program);
    return result.code === 0 ? { ...JSON.parse(result.stdout), stderr: result.stderr } : result;
  };
  const tabState = `console.log(JSON.stringify({ tabs: (await listTabs()).filter(t => !t.profile).length, url: (await pageInfo()).url }));`;
  report.browsing = {
    start: await visit(`await gotoUrl(${JSON.stringify(`${uploadPage}?first`)});
await waitForLoad();
${tabState}`),
    inPlace: await visit(`await gotoUrl(${JSON.stringify(`${uploadPage}?next`)});
await waitForLoad();
${tabState}`),
    failed: await visit(`const failures = [];
for (const url of ["example.com", "http://127.0.0.1:1/"]) {
  try {
    const opened = await newTab(url);
    failures.push({opened});
    await closeTab(opened);
  } catch (error) {
    failures.push({ error: error.message });
  }
}
await switchTab(${JSON.stringify(browsing)});
console.log(JSON.stringify({ failures, tabs: (await listTabs()).filter(t => !t.profile).length, url: (await pageInfo()).url }));`),
    many: await visit(`const opened = [];
for (let index = 0; index < 7; index += 1) {
  opened.push(await newTab(${JSON.stringify(`${uploadPage}?tab=`)} + index));
}
const whileMany = (await listTabs()).filter(t => !t.profile).length;
for (const targetId of opened) await closeTab(targetId);
console.log(JSON.stringify({ tabs: (await listTabs()).filter(t => !t.profile).length, whileMany }));`),
    // Each way an agent presses Cmd+V, reported without what a paste would hold.
    paste: await visit(`await gotoUrl(${JSON.stringify(`${uploadPage}?paste`)});
await waitForLoad();
await js("(() => { document.body.insertAdjacentHTML('beforeend', '<div id=paste-probe contenteditable=true></div>'); window.pastes = 0; window.vKeys = 0; document.addEventListener('paste', () => window.pastes++, true); document.addEventListener('keydown', (event) => { if (event.key.toLowerCase() === 'v') window.vKeys++; }, true); document.querySelector('#paste-probe').focus(); return true; })()");
const refusals = [];
for (const attempt of [
  () => page.keyboard.press("Meta+V"),
  () => pressKey("v", { modifiers: 4 }),
  () => pressKey("v", { modifiers: 4, commands: [] }),
  () => cdp("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "v", code: "KeyV", windowsVirtualKeyCode: 86, modifiers: 4 }),
]) {
  try {
    await attempt();
    refusals.push("sent");
  } catch (error) {
    refusals.push(String(error));
  }
}
await page.keyboard.type("ok");
console.log(JSON.stringify({ refusals, ...(await js("({ pastes: window.pastes, vKeys: window.vKeys, typedOnly: document.querySelector('#paste-probe').textContent === 'ok' })")) }));`),
  };
  await browserJourneyJson(
    undefined,
    `console.log(JSON.stringify(await closeTab(${JSON.stringify(browsing)})));`,
  );

  report.withoutTab = await browserJourneyHarness(undefined, "await pageInfo()");
  report.outsideFile = await browserJourneyHarness(
    first,
    `const found = await cdp("Runtime.evaluate", { expression: "document.querySelector('#single')" });
await cdp("DOM.setFileInputFiles", { files: ["/etc/hosts"], objectId: found.result.objectId });`,
  );
  await browserJourneyJson(
    undefined,
    `console.log(JSON.stringify(await closeTab(${JSON.stringify(second)})));`,
  );
  report.endedTab = await browserJourneyHarness(second, "await pageInfo()");
  report.unknownTab = await browserJourneyHarness(
    "surface_00000000-0000-4000-8000-00000000dead",
    "await pageInfo()",
  );

  // A granted profile: asking again is answered at once, and browsing in it
  // saves the profile's state while in use.
  if (profileId) {
    report.accessAlreadyAvailable = await tools
      .call("access_request", {
        ask: { kind: "browser-profile", profileId },
        reason: "List the mattress",
      })
      .then(
        (result) => ({ result }),
        (error) => ({ error: String(error.message) }),
      );
    const profiled = await browserJourneyJson(
      undefined,
      `console.log(JSON.stringify(await newTab(${JSON.stringify(`${uploadPage}?account`)}, {profile:${JSON.stringify(profileId)}})));`,
    );
    report.profileTab = profiled;
    report.signedIn = await browserJourneyHarness(
      profiled,
      `
await waitForLoad();
await js("document.cookie = 'marketplace_session=signed-in; max-age=86400; path=/'");
console.log(JSON.stringify(await js("document.cookie")));`,
    );
  }
  return report;
}

/**
 * Dialogs through the Host's CDP route, as an agent meets them. `trigger` is
 * the event whose handler opens the dialog (mousedown, click or keydown), or
 * "replacement": a dialog whose answer opens a second one.
 */
async function browserDialogTurn(page, trigger) {
  const opened = await browserJourneyJson(
    undefined,
    `console.log(JSON.stringify(await newTab(${JSON.stringify(page)}, {guest:true})));`,
  );
  const timed = async (program) => {
    const started = Date.now();
    const result = await browserJourneyHarness(opened, program);
    let output;
    try {
      output = JSON.parse(result.stdout.split("\n").at(-1));
    } catch {
      output = { stdout: result.stdout };
    }
    // `doneAt` is the program's last moment; what follows is the harness leaving.
    const exitMs = typeof output.doneAt === "number" ? Date.now() - output.doneAt : undefined;
    return {
      ...output,
      code: result.code,
      exitMs,
      runMs: Date.now() - started,
      stderr: result.stderr,
    };
  };
  const replacement = trigger === "replacement";
  const event = replacement ? "mousedown" : trigger;
  const prepare = `(() => {
  document.body.insertAdjacentHTML('beforeend', '<button id=dialog-target style=position:fixed;left:0;top:0;width:200px;height:100px;z-index:9>Delete</button>');
  const target = document.querySelector('#dialog-target');
  window.inputs = 0;
  window.answers = [];
  target.addEventListener(${JSON.stringify(event)}, () => {
    window.inputs++;
    window.answers.push(confirm('Delete this listing?'));
    ${replacement ? "window.answers.push(confirm('Really delete it?'));" : ""}
  });
  target.focus();
  return true;
})()`;
  const act = event === "keydown" ? `pressKey("a")` : "clickAt(100, 50)";
  const setup = `await gotoUrl(${JSON.stringify(page)});
await waitForLoad();
await js(${JSON.stringify(prepare)});
const started = Date.now();
let outcome = "acted";
let dialogId;
try {
  await ${act};
} catch (error) {
  outcome = String(error?.name) + ": " + String(error?.message).slice(0, 160);
  dialogId = error?.dialog?.id;
}
const actMs = Date.now() - started;`;
  const settled = `for (let attempt = 0; attempt < 50 && (await js("window.answers.length")) < ${replacement ? 2 : 1}; attempt += 1) await sleep(100);
const seen = await js("({ inputs: window.inputs, answers: window.answers })");`;
  let report;
  if (replacement) {
    report = {
      replacement: await timed(`${setup}
await cdp("Page.handleJavaScriptDialog", { accept: true, dialogId });
let replacementId;
for (let attempt = 0; attempt < 50; attempt += 1) {
  replacementId = (await currentTab()).dialog?.id;
  if (replacementId && replacementId !== dialogId) break;
  await sleep(100);
}
let stale;
try {
  await cdp("Page.handleJavaScriptDialog", { accept: false, dialogId });
  stale = "answered";
} catch (error) {
  stale = "refused: " + String(error?.message).slice(0, 160);
}
const stillOpen = (await currentTab()).dialog?.id;
await cdp("Page.handleJavaScriptDialog", { accept: true, dialogId: stillOpen });
${settled}
console.log(JSON.stringify({ outcome, dialogId, replacementId, stale, stillOpen, ...seen, doneAt: Date.now() }));`),
    };
  } else {
    report = {
      leftOpen: await timed(`${setup}
console.log(JSON.stringify({ outcome, actMs, dialogId, doneAt: Date.now() }));`),
    };
    report.answeredLater = await timed(`const openId = (await currentTab()).dialog?.id;
const answering = Date.now();
await cdp("Page.handleJavaScriptDialog", { accept: true, dialogId: openId });
${settled}
console.log(JSON.stringify({ openId, ...seen, answerMs: Date.now() - answering, doneAt: Date.now() }));`);
    report.sameProgram = await timed(`${setup}
const answering = Date.now();
await cdp("Page.handleJavaScriptDialog", { accept: true });
${settled}
console.log(JSON.stringify({ outcome, actMs, dialogId, ...seen, answerMs: Date.now() - answering, doneAt: Date.now() }));`);
  }
  await browserJourneyJson(
    undefined,
    `console.log(JSON.stringify(await closeTab(${JSON.stringify(opened)})));`,
  );
  return report;
}

/** Profile journeys use only the agent's MCP surface and shipped Browser Harness. */
async function browserProfilesTurn(input) {
  const inputText = input
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n");
  const marker = /BROWSER_PROFILE_JOURNEY:([^\n]+)/u.exec(inputText)?.[1];
  const plan = marker ? JSON.parse(marker) : {};
  const report = { inputText };
  try {
    const tools = await opensteerTools();
    report.tools = (await tools.list()).tools.map((tool) => tool.name).sort();
    const call = (name, args, replayId) => {
      if (!report.tools.includes(name)) throw new Error(`${name} is not offered`);
      return tools.call(name, args, replayId);
    };
    if (plan.delegate)
      report.delegated = await call("opensteer_task_delegate", {
        message: 'Report your tool inventory. BROWSER_PROFILE_JOURNEY:{"kind":"delegated"}',
        title: "Profile authority inventory",
      });
    if (plan.request) {
      const input = {
        ask: plan.request.ask ?? { kind: "browser-profile", name: "brex-ops" },
        reason: "Create an isolated profile for the fixture account",
      };
      report.request = await call("access_request", input, 9001);
      if (plan.request.replay) report.replayed = await call("access_request", input, 9001);
      if (report.request.status === "pending") return report;
    }
    let tabId = plan.tabId;
    if (plan.open) {
      tabId = await browserJourneyJson(
        undefined,
        `console.log(JSON.stringify(await newTab(${JSON.stringify(plan.visit ?? "about:blank")}, ${JSON.stringify(plan.open)})));`,
      );
      report.opened = { tabId };
    } else if (tabId && plan.visit) {
      await browserJourneyJson(
        undefined,
        `await switchTab(${JSON.stringify(tabId)}); console.log(JSON.stringify(await currentTab()));`,
      );
      report.opened = { tabId };
    }
    if (plan.visit) {
      report.page = await browserJourneyJson(
        tabId,
        `await gotoUrl(${JSON.stringify(plan.visit)});\nawait waitForLoad();\nconsole.log(JSON.stringify(await js("({signedIn: document.body.dataset.signedIn === 'true', url: location.href})")));`,
      );
    }
    if (plan.tabs)
      report.tabs = await browserJourneyJson(
        undefined,
        `console.log(JSON.stringify(await listTabs({all:true})));`,
      );
    if (plan.close)
      report.closed = await browserJourneyJson(
        undefined,
        `console.log(JSON.stringify(await closeTab(${JSON.stringify(tabId)})));`,
      );
    report.profiles = await call("browser_profile_list", {});
  } catch (error) {
    report.error = String(error?.message ?? error);
  }
  return report;
}

/** The smallest Streamable HTTP MCP client: initialize once, then call tools. */
async function mcpClient(url, token, headers = {}) {
  if (!url || (!token && Object.keys(headers).length === 0))
    throw new Error("The Opensteer MCP server is not configured");
  let sessionId;
  let nextId = 1;
  const post = async (body) => {
    const response = await fetch(url, {
      body: JSON.stringify(body),
      headers: {
        accept: "application/json, text/event-stream",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "application/json",
        ...headers,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      },
      method: "POST",
    });
    sessionId = response.headers.get("mcp-session-id") ?? sessionId;
    const raw = await response.text();
    if (!("id" in body)) return undefined;
    const payload = raw.trim().startsWith("{")
      ? raw
      : raw
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .at(-1);
    const message = JSON.parse(payload ?? "{}");
    if (message.error) throw new Error(message.error.message);
    return message.result;
  };
  await post({
    id: nextId++,
    jsonrpc: "2.0",
    method: "initialize",
    params: {
      capabilities: {},
      clientInfo: { name: "fake-codex", version },
      protocolVersion: "2025-06-18",
    },
  });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  return {
    get sessionId() {
      return sessionId;
    },
    async list() {
      return post({ id: nextId++, jsonrpc: "2.0", method: "tools/list", params: {} });
    },
    async call(name, argumentsValue, replayId) {
      const result = await post({
        id: replayId ?? nextId++,
        jsonrpc: "2.0",
        method: "tools/call",
        params: { arguments: argumentsValue, name },
      });
      if (result.isError) throw new Error(result.content?.[0]?.text ?? `${name} failed`);
      return result.structuredContent ?? JSON.parse(result.content?.[0]?.text ?? "{}");
    },
  };
}

function sendTurnCompleted(status, error, id = current().turnId) {
  send({
    method: "turn/completed",
    params: {
      threadId: current().id,
      turn: {
        error: status === "failed" ? (error ?? { message: "fake failure" }) : null,
        id,
        items: [],
        status,
      },
    },
  });
}

function sendInitialize(message) {
  send({
    id: message.id,
    result: {
      codexHome: "/tmp/fake-codex-home",
      platformFamily: "unix",
      platformOs: "linux",
      userAgent: `Codex Desktop/${version} (Fake; arm64)`,
    },
  });
}

function requireInitialized(message) {
  if (initialized) return;
  send({ id: message.id, error: { code: -32000, message: "Not initialized" } });
}

function send(message) {
  const thread = current();
  if (message.method !== undefined && message.id !== undefined) {
    // Request ids are unique on a connection: a scenario id another thread
    // still awaits an answer to goes out under a name of this thread's own.
    let wireId = message.id;
    if (serverRequests.has(wireId) && serverRequests.get(wireId).thread !== thread)
      wireId = `${message.id}@${thread.id}`;
    serverRequests.set(wireId, { id: message.id, thread });
    thread.serverRequestIds.set(message.id, wireId);
    message = { ...message, id: wireId };
  } else if (message.method !== undefined) {
    const target = threads.get(message.params?.threadId);
    if (target && message.method === "turn/started") {
      target.inFlightTurn = true;
      target.turnInterrupted = false;
    } else if (target && message.method === "turn/completed") {
      target.inFlightTurn = false;
      target.turnInterrupted = false;
    }
    if (optedOutNotifications.has(message.method)) return;
    // Codex sends nothing more about a thread this connection unsubscribed from.
    if (target && !target.subscribed && message.method !== "thread/closed") return;
    if (message.method === "serverRequest/resolved") {
      const wireId = thread.serverRequestIds.get(message.params.requestId);
      if (wireId !== undefined)
        message = { ...message, params: { ...message.params, requestId: wireId } };
    }
  }
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function capture(message) {
  if (capturePath && process.argv.includes("--capture-records")) {
    const scoped = threadScope.getStore()?.id;
    if (message.params?.threadId) captureRunId = message.params.threadId;
    else if (scoped) captureRunId = scoped;
    // initialize has no thread yet. The immutable process identity correlates
    // its credentials with the later thread/start or thread/resume record.
    writeCaptureRecord(message, captureRunId);
    return;
  }
  if (capturePath)
    appendFileSync(
      capturePath,
      `${JSON.stringify(
        process.argv.includes("--capture-process-id")
          ? { ...message, captureProcessId: process.pid }
          : message,
      )}\n`,
    );
}

/** The value half of a `-c key=<TOML literal>` override, or undefined when unset. */
function overrideValue(key) {
  const argument = process.argv.find((value) => value.startsWith(`${key}=`));
  return argument?.slice(key.length + 1);
}

/**
 * The root starts a researcher and answers while it works; a later message is
 * a turn of its own; the researcher finishes when the release file appears.
 */
function backgroundTurn(message) {
  const { id: threadId } = current();
  current().backgroundTurns += 1;
  const id = `codex-turn-${current().backgroundTurns}`;
  const turn = (status) => ({ error: null, id, items: [], status });
  const answerStart = () => send({ id: message.id, result: { turn: turn("inProgress") } });
  const announce = () =>
    send({ method: "turn/started", params: { threadId, turn: turn("inProgress") } });
  const start = () => {
    answerStart();
    announce();
  };
  const answer = (text) => {
    send({
      method: "item/completed",
      params: {
        item: { id: `message-${id}`, phase: "final_answer", text, type: "agentMessage" },
        threadId,
        turnId: id,
      },
    });
    send({ method: "turn/completed", params: { threadId, turn: turn("completed") } });
  };
  if (current().backgroundTurns > 1) {
    const noted = `Noted: ${message.params.input.map((part) => part.text ?? "").join(" ")}`;
    const respond = () => {
      sendResponseUsage("response", threadId, id, responseUsage.rootFollowsUp);
      answer(noted);
    };
    // A new turn that is still starting when a Stop reaches the engine: it
    // starts only once the Stop has asked for the child to be interrupted,
    // and then works until it is stopped too.
    if (process.argv.includes("--slow-follow-up-start")) {
      // `--announce-before-answer` names the turn at once and answers the
      // request that started it only well after the Runner's stop grace.
      current().followUpStart = process.argv.includes("--announce-before-answer")
        ? () => {
            announce();
            setTimeout(answerStart, 5_000);
          }
        : start;
      return;
    }
    if (process.argv.includes("--child-ends-while-starting") && !current().backgroundChildDone) {
      // The child finishes while the root's new turn is still starting.
      finishBackgroundChild();
      setTimeout(() => {
        start();
        respond();
      }, 200);
      return;
    }
    start();
    respond();
    return;
  }
  start();
  sendResponseUsage("response", threadId, id, responseUsage.rootDelegatesInBackground);
  sendSubagentActivity("spawn-1", "started");
  send({
    method: "turn/started",
    params: { threadId: announceChildThread(), turn: childTurn("child-turn-1", "inProgress") },
  });
  sendChildItem("item/started", {
    command: "sleep 600",
    cwd: "/workspace",
    id: "child-command-1",
    status: "inProgress",
    type: "commandExecution",
  });
  sendResponseUsage("response", childThreadOf(), "child-turn-1", responseUsage.childWorks);
  if (process.argv.includes("--root-overloaded")) {
    sendTurnCompleted(
      "failed",
      { message: "Server overloaded", codexErrorInfo: "serverOverloaded" },
      id,
    );
    return;
  }
  answer("The researcher is working in the background.");
  const watch = setInterval(() => {
    if (current().backgroundChildDone) clearInterval(watch);
    if (!releasePath || !existsSync(releasePath)) return;
    clearInterval(watch);
    finishBackgroundChild();
  }, 50);
}

function finishBackgroundChild() {
  if (current().backgroundChildDone) return;
  current().backgroundChildDone = true;
  sendChildItem("item/completed", {
    aggregatedOutput: "done",
    command: "sleep 600",
    cwd: "/workspace",
    id: "child-command-1",
    status: "completed",
    type: "commandExecution",
  });
  // A step the child takes after the root has answered.
  sendChildItem("item/started", {
    command: "cat findings.md",
    cwd: "/workspace",
    id: "child-command-2",
    status: "inProgress",
    type: "commandExecution",
  });
  sendChildItem("item/completed", {
    aggregatedOutput: "findings",
    command: "cat findings.md",
    cwd: "/workspace",
    id: "child-command-2",
    status: "completed",
    type: "commandExecution",
  });
  sendChildItem("item/completed", {
    id: "child-answer-1",
    text: "Background research finished.",
    type: "agentMessage",
  });
  sendResponseUsage("response", childThreadOf(), "child-turn-1", responseUsage.childFinishes);
  sendChildTurnCompleted(childThreadOf(), "child-turn-1", "completed");
}

function tokens(inputTokens, cachedInputTokens, cacheWriteInputTokens, outputTokens, reasoning) {
  return {
    cacheWriteInputTokens,
    cachedInputTokens,
    inputTokens,
    outputTokens,
    reasoningOutputTokens: reasoning,
    totalTokens: inputTokens + outputTokens,
  };
}

/** Each model response's own usage, as Codex states it in `last`. */
const responseUsage = {
  // Captured from Codex 0.156.0: a first response, then a short second one.
  first: tokens(17_492, 11_008, 0, 151, 51),
  second: tokens(17_669, 17_152, 0, 5, 0),
  // Shaped like Codex 0.156.0's: a thread's one-response turn (17,515 in
  // all), then a resumed engine's turn (17,742; 35,257 running).
  firstResponse: tokens(17_364, 11_008, 0, 151, 51),
  laterResponse: tokens(17_590, 17_152, 0, 152, 64),
  foreignTurn: tokens(4_096, 3_072, 0, 64, 32),
  foreignThread: tokens(2_560, 0, 0, 48, 16),
  // A compaction's summary response; the running total restarts from it.
  compaction: tokens(2_100, 0, 0, 300, 0),
  afterCompaction: tokens(2_900, 1_792, 256, 88, 21),
  late: tokens(1_000, 512, 0, 10, 0),
  beforeSteer: tokens(11_000, 5_120, 0, 77, 33),
  steered: tokens(11_350, 10_880, 128, 64, 16),
  rootDelegates: tokens(12_000, 6_144, 0, 240, 128),
  childRuns: tokens(8_000, 0, 0, 410, 190),
  childAnswers: tokens(8_650, 7_936, 0, 95, 0),
  childConfirms: tokens(9_100, 8_448, 0, 37, 12),
  rootAnswers: tokens(12_700, 12_032, 0, 61, 9),
  rootDelegatesInBackground: tokens(15_000, 9_984, 0, 180, 64),
  childWorks: tokens(6_400, 0, 0, 520, 300),
  rootFollowsUp: tokens(15_400, 15_104, 0, 46, 0),
  childFinishes: tokens(7_100, 6_272, 0, 140, 40),
};

/**
 * Where a thread's reading outlives this process, as Codex keeps it with the
 * thread's history: in the profile's home, which every engine of the profile
 * shares.
 */
function usageStorePath() {
  return process.env.CODEX_HOME ? join(process.env.CODEX_HOME, "fake-token-usage.json") : undefined;
}

function storedUsage() {
  const path = usageStorePath();
  return path && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

function storeUsage(thread, turn, reading) {
  if (ephemeralThreads.has(thread)) return;
  const path = usageStorePath();
  if (path)
    writeFileSync(path, JSON.stringify({ ...storedUsage(), [thread]: { reading, turnId: turn } }));
}

function addTokens(left, right) {
  return Object.fromEntries(Object.keys(right).map((key) => [key, left[key] + right[key]]));
}

/** One model response on `thread`: its own usage added to the thread's running total. */
function sendResponseUsage(label, thread, turn, last) {
  const previous = usageReadings.get(thread)?.total;
  sendUsage(label, thread, turn, { last, total: previous ? addTokens(previous, last) : last });
}

function sendUsage(label, thread, turn, reading) {
  if (!tokenUsage) return;
  usageReadings.set(thread, reading);
  storeUsage(thread, turn, reading);
  const params = {
    threadId: thread,
    tokenUsage: { last: reading.last, modelContextWindow: 258_400, total: reading.total },
    turnId: turn,
  };
  capture({ usageFrame: { label, ...params } });
  send({ method: "thread/tokenUsage/updated", params });
}

/** The thread's newest reading stated again, unchanged, for `turn`. */
function restateThreadUsage(thread, turn, label = "restated") {
  const reading = usageReadings.get(thread);
  if (reading) sendUsage(label, thread, turn, reading);
}

/**
 * A turn of several responses: one reading stated twice, readings of a turn
 * and of a thread no Run here ran, and a compaction that resets the total.
 */
function sendSeveralResponsesUsage() {
  const { id: threadId, turnId } = current();
  sendResponseUsage("response", threadId, turnId, responseUsage.first);
  if (impossibleUsage) sendResponseUsage("impossible", threadId, turnId, tokens(100, 90, 20, 5, 0));
  restateThreadUsage(threadId, turnId, "duplicate");
  sendResponseUsage("foreign turn", threadId, "codex-turn-0", responseUsage.foreignTurn);
  sendResponseUsage(
    "foreign thread",
    "codex-foreign-thread",
    "codex-foreign-turn",
    responseUsage.foreignThread,
  );
  sendResponseUsage("response", threadId, turnId, responseUsage.second);
  sendUsage("compaction", threadId, turnId, {
    last: responseUsage.compaction,
    total: responseUsage.compaction,
  });
  sendResponseUsage("response", threadId, turnId, responseUsage.afterCompaction);
}

/** Durable side effects and real child processes for restart-recovery acceptance. */
function recoveryHeldTurn(message) {
  const thread = current();
  const { id: threadId, turnId } = thread;
  const turnCwd = message.params.cwd ?? thread.settings.cwd ?? process.cwd();
  const input = JSON.stringify(message.params.input);
  const recovery = input.includes("your turn was cut off.");
  const effect = process.argv.find((value) => value.startsWith("--effect-file="))?.slice(14);
  if (effect && !recovery) appendFileSync(effect, "effect\n");
  if (input.includes("[effect]") && !recovery)
    appendFileSync(join(turnCwd, "recovery-effect"), "effect\n");
  const watchPids = process.argv.find((value) => value.startsWith("--watch-pids-file="))?.slice(18);
  const watchPidsFile = watchPids ? resolve(turnCwd, watchPids) : undefined;
  const priorPidsAlive =
    watchPidsFile && existsSync(watchPidsFile)
      ? JSON.parse(readFileSync(watchPidsFile, "utf8")).map((pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        })
      : [];
  capture({
    recoveryTurn: {
      pid: process.pid,
      threadId,
      input: message.params.input,
      recovery,
      scope: threadEnvironment().OPENSTEER_EXECUTION_SCOPE ?? null,
      acceptedAt: Date.now(),
      priorPidsAlive,
    },
  });
  send({
    id: message.id,
    result: { turn: { error: null, id: turnId, items: [], status: "inProgress" } },
  });
  send({
    method: "turn/started",
    params: { threadId, turn: { error: null, id: turnId, items: [], status: "inProgress" } },
  });
  if (process.argv.includes("--recovery-tool") && !recovery) {
    const environment = threadEnvironment();
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      env: environment,
      stdio: "ignore",
    });
    capture({
      recoveryChild: { pid: child.pid, scope: environment.OPENSTEER_EXECUTION_SCOPE ?? null },
    });
    send({
      method: "item/started",
      params: {
        threadId,
        turnId,
        item: {
          id: "recovery-command",
          type: "commandExecution",
          command: "sleep 600 # recovery acceptance",
          cwd: turnCwd,
          status: "inProgress",
        },
      },
    });
  }
  send({
    method: "item/agentMessage/delta",
    params: { threadId, turnId, itemId: "recovery-answer", delta: "RECOVERY_STREAM_HELD" },
  });
  const watch = setInterval(() => {
    if (!releasePath || !existsSync(releasePath)) return;
    clearInterval(watch);
    send({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          id: "recovery-answer",
          type: "agentMessage",
          phase: "final_answer",
          text: "Recovery task completed.",
        },
      },
    });
    sendTurnCompleted("completed");
  }, 25);
}
