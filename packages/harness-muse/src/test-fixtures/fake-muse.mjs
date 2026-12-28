#!/usr/bin/env node
import { appendFile } from "node:fs/promises";
import { existsSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2);
const capture = process.env.FAKE_MUSE_CAPTURE;
const scenario = process.env.FAKE_MUSE_SCENARIO ?? "happy";
// The device flow runs in separate usage and login processes. Only the
// login process can publish a successful sign-in, even while Home is down.
const device = args.find((arg) => arg.startsWith("--test-device="))?.slice("--test-device=".length);

async function record(value) {
  if (capture) await appendFile(capture, `${JSON.stringify(value)}\n`);
}

// `slow-start-*`: the test holds the answer to turn/start back until it writes this file.
function onceTestAllows(answer) {
  const allowed = join(dirname(capture), "answer-turn-start");
  const poll = setInterval(() => {
    if (!existsSync(allowed)) return;
    clearInterval(poll);
    answer();
  }, 5);
}

await record({
  argv: args,
  environment: Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => key.startsWith("META_") || key.startsWith("XDG_") || key === "MUSE_PROJECTS_HOME",
    ),
  ),
});

// Scenarios named `legacy-*` play a Muse Code from before `usage/refresh` (1.4.x): it refuses the
// experimental API, so sign-in comes from the `muse usage` CLI.
const legacy = scenario.startsWith("legacy");
const signedOut = () =>
  scenario.endsWith("logged-out") ||
  (device !== undefined && !existsSync(join(device, "connected")));
const observedUsage = {
  observedAtMs: 1_800_000_000_000,
  tier: "tier_pro_v2",
  weekly: { resetsAtMs: 1_800_604_800_000, usedPercent: 12 },
  window: { resetsAtMs: 1_800_018_000_000, usedPercent: 25, windowDurationMins: 300 },
};

if (args.includes("--version")) {
  process.stdout.write(
    legacy ? "Muse Code 1.4.14 (1.4.14-R7309.1)\n" : "Muse Code 1.5.0 (1.5.0-R11039.1)\n",
  );
  process.exit(0);
}

if (args.includes("usage")) {
  if (signedOut()) {
    // Recorded from Muse Code 1.5.0 with no stored login (exit 1).
    process.stderr.write("muse usage: not logged in: run `muse login` first\n");
    process.exit(1);
  }
  process.stdout.write(
    JSON.stringify(
      scenario === "legacy-envelope"
        ? // Recorded from Muse Code 1.5.0: a Meta login with no subscription.
          { allowance: null, hint: null, reason: "no_allowance", schemaVersion: 1 }
        : observedUsage,
    ),
  );
  process.exit(0);
}

if (args.includes("login") && device) {
  let issued = false;
  await appendFile(join(device, "attempts"), "login\n");
  setInterval(() => {
    if (!issued && existsSync(join(device, "issue"))) {
      console.log("Open this page to sign in: https://example.test/verify?code=ABCD-EFGH");
      console.log("confirm this code matches: ABCD-EFGH");
      issued = true;
    }
    if (issued && existsSync(join(device, "approved"))) {
      writeFileSync(join(device, "connected"), "");
      process.exit(0);
    }
  }, 10);
} else if (args.includes("login")) {
  process.stdout.write(
    "Open this page to sign in: https://auth.meta.com/oauth/device/?code=ABCD-EFGH\nconfirm this code matches: ABCD-EFGH\n",
  );
  setInterval(() => undefined, 1_000);
} else if (args.includes("logout")) {
  process.exit(0);
} else {
  serve();
}

function send(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function response(id, result) {
  send({ jsonrpc: "2.0", id, result });
}

function notification(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

function session(sessionId) {
  return {
    activeTurnId: null,
    createdAt: "2026-01-01T00:00:00Z",
    forkedFrom: null,
    path: "/tmp",
    providerId: "meta",
    sessionId,
    status: "idle",
    updatedAt: "2026-01-01T00:00:00Z",
  };
}

function serve() {
  const lines = createInterface({ input: process.stdin });
  let sessionId = "019a1111-1111-7111-8111-111111111111";
  let turnId = "019a2222-2222-7222-8222-222222222222";
  let changedBack = false;
  /** An approval at one stage, as it is while its one choice grants `rule`. */
  const changing = (rule, scope = "once") => ({
    approvalId: "chg-1",
    availableChoices: [
      {
        choiceId: rule,
        decision: "approved",
        label: "Allow",
        rulePreview: rule,
        scope,
      },
    ],
    change: { kind: "reviewCompleted" },
    currentRequirementId: { approvalId: "chg-1", sourceIndex: 0 },
    sessionId,
    subject: {
      access: "write",
      command: "x".repeat(30_000),
      host: "api.example.test",
      kind: "network",
      port: 8443,
      protocol: "https",
    },
  });
  const handle = async (line) => {
    const message = JSON.parse(line);
    await record({ message });
    if (!("id" in message)) return;
    // A result for a server-to-client request, not a new client request.
    if (!("method" in message)) return;
    const { id, method, params = {} } = message;
    if (method === "initialize") {
      if (scenario === "startup-crash-stderr") {
        process.stderr.write("startup fatal via http://alice:startup-secret@proxy.invalid:8080\n");
        process.exit(2);
        return;
      }
      response(id, {
        experimentalApi: !legacy && params.capabilities?.experimentalApi === true,
        grantedCapabilities:
          scenario === "no-mcp" ? [] : (params.capabilities?.requestedCapabilities ?? []),
        museHome: process.env.XDG_CONFIG_HOME ?? "/tmp/muse",
        platformFamily: "unix",
        platformOs: "darwin",
        schema: { version: 1 },
        serverInfo: { name: "fake-muse", version: legacy ? "1.4.14" : "1.5.0" },
        userAgent: legacy ? "fake-muse/1.4.14" : "fake-muse/1.5.0",
      });
      return;
    }
    if (method === "usage/refresh") {
      if (legacy) {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32601,
            data: { kind: "methodNotFound", retryable: false },
            message: "method not found",
          },
        });
        return;
      }
      if (signedOut()) {
        // Recorded from Muse Code 1.5.0 with no stored login.
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32081,
            data: { kind: "usageRefreshUnavailable", retryable: false },
            message: "usage/refresh needs a Meta-account login on this host",
          },
        });
        return;
      }
      if (scenario === "refresh-rate-limited" || scenario === "refresh-rate-limited-no-models") {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32080,
            data: { kind: "usageRefreshRateLimited", retryAfterMs: 30_000, retryable: true },
            message: "usage/refresh inside the per-host window",
          },
        });
        return;
      }
      // Recorded from Muse Code 1.5.0: a Meta login with no subscription.
      if (scenario === "no-subscription") response(id, { subscriptionActive: false });
      else if (scenario === "refresh-malformed-usage")
        response(id, { subscriptionActive: true, usage: { tier: 7 } });
      else
        response(id, {
          subscriptionActive: true,
          tierDisplayName: "Pro",
          usage:
            scenario === "quota-typed-soon-weekly-spent"
              ? // The short limit has passed, but the week's allowance is now spent too.
                { ...observedUsage, weekly: { ...observedUsage.weekly, usedPercent: 100 } }
              : scenario === "quota-typed-soon-not-rolled-over"
                ? // Read just after the window's reset, before Muse rolled it over.
                  {
                    ...observedUsage,
                    window: {
                      ...observedUsage.window,
                      resetsAtMs: observedUsage.observedAtMs - 400,
                      usedPercent: 100,
                    },
                  }
                : observedUsage,
        });
      return;
    }
    if (method === "model/list") {
      if (scenario === "hang-model-list") {
        setInterval(() => undefined, 1_000);
        return;
      }
      if (signedOut() || scenario === "refresh-rate-limited-no-models") {
        // Recorded from Muse Code 1.5.0 with no stored login.
        response(id, {
          models: [],
          profileId: "tbh",
          providerId: "meta",
          source: "bundledCatalog",
        });
        return;
      }
      response(id, {
        models: [
          {
            contextLimit: 131072,
            cost: null,
            defaultReasoningEffort: "high",
            description: "Muse test model",
            displayLabel: "Muse Test",
            isActive: false,
            isDefault: true,
            modelId: "muse-test",
            outputLimit: 8192,
            profileId: "test",
            providerId: "meta",
            reasoningEffortVariants: [],
            releaseDate: null,
            variants: scenario === "stale-effort" ? ["low"] : "unknown",
          },
        ],
        profileId: "test",
        providerId: "meta",
        source: "providerCatalog",
      });
      return;
    }
    if (method === "skill/list") {
      response(id, {
        skills: [{ selector: "project:review", description: "Review", argumentHint: "path" }],
      });
      return;
    }
    if (method === "session/start") {
      sessionId = params.sessionId ?? sessionId;
      response(id, { session: session(sessionId), viewCursor: "v1" });
      return;
    }
    if (method === "session/fork") {
      sessionId = "019a2222-2222-7222-8222-222222222222";
      response(id, {
        history: { mode: "none", items: [], snapshot: null },
        pendingRequests: [],
        session: {
          ...session(sessionId),
          forkedFrom: { sessionId: params.sessionId, cutExplicit: !!params.cutPoint },
        },
        viewCursor: "v2",
      });
      return;
    }
    if (method === "session/resume") {
      if (scenario === "missing-session") {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32011,
            data: { kind: "notFound", retryable: false },
            message: "not found",
          },
        });
        return;
      }
      if (scenario === "projection-unavailable-resume") {
        sessionId = params.sessionId;
        response(id, {
          history: {
            items: null,
            mode: "none",
            noneReason: "projectionUnavailable",
            snapshot: null,
          },
          pendingRequests: [],
          session: session(sessionId),
          viewCursor: "v2",
        });
        return;
      }
      sessionId = params.sessionId;
      response(id, {
        history: { items: [], mode: "none", snapshot: null },
        pendingRequests: [],
        session: session(sessionId),
        viewCursor: "v2",
      });
      return;
    }
    if (method === "session/setApprovalMode") {
      response(id, {
        applyOutcome: "completed",
        commandId: params.commandId,
        effectiveMode: {
          lastCommandId: params.commandId,
          mode: params.mode,
          source: "approvalReconfigure",
        },
        status: "accepted",
      });
      return;
    }
    if (method === "session/setModel") {
      if (scenario === "hang-set-model") {
        setInterval(() => undefined, 1_000);
        return;
      }
      response(id, { commandId: params.commandId, status: "accepted" });
      return;
    }
    if (method === "session/compact") {
      response(id, { status: "accepted" });
      notification("item/completed", {
        sessionId,
        item: { itemId: "compact", revision: 1, status: "completed", kind: "compaction", turnId },
      });
      return;
    }
    if (method === "turn/start") {
      if ("ifBusy" in params && !["queue", "steer", "replace"].includes(params.ifBusy)) {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32602,
            data: { kind: "invalidParams", retryable: false },
            message: "Invalid turn/start ifBusy: expected queue, steer or replace",
          },
        });
        return;
      }
      if (
        scenario === "queued" ||
        scenario === "queued-launched" ||
        scenario === "steered" ||
        scenario === "slow-start-queued"
      ) {
        const respond = () => {
          notification("turn/started", { sessionId, turnId });
          streamItems();
          send({
            jsonrpc: "2.0",
            id: 99,
            method: "userInput/request",
            params: {
              itemId: "old-input",
              questions: [],
              sessionId,
              toolCallId: "old-call",
              toolName: "ask",
              turnId,
              userInputId: "old-request",
            },
          });
          response(id, {
            commandId: params.commandId,
            disposition: scenario === "steered" ? "steered" : "queued",
            startedNewTurn: false,
            status: "accepted",
            turnId: scenario === "steered" ? turnId : params.commandId,
          });
          finishTurn();
        };
        if (scenario === "slow-start-queued") onceTestAllows(respond);
        else respond();
        return;
      }
      if (scenario === "slow-start-started") {
        turnId = "019a2222-2222-7222-8222-222222222222";
        onceTestAllows(() => {
          response(id, {
            commandId: params.commandId,
            disposition: "started",
            startedNewTurn: true,
            status: "accepted",
            turnId,
          });
        });
        return;
      }
      if (scenario === "early-output") {
        turnId = "019a3333-3333-7333-8333-333333333333";
        notification("turn/started", { sessionId, turnId });
        streamItems();
        finishTurn("Old output");
      }
      turnId = "019a2222-2222-7222-8222-222222222222";
      if (scenario === "early-output") finishTurn();
      if (scenario === "early-approval") {
        send({
          jsonrpc: "2.0",
          id: 98,
          method: "approval/request",
          params: {
            approvalId: "early-approval-1",
            availableChoices: [
              {
                acceptsFeedback: false,
                choiceId: "approve-once",
                decision: "approved",
                label: "Allow once",
                scope: "once",
              },
            ],
            currentRequirementId: { approvalId: "early-approval-1", sourceIndex: 0 },
            itemId: "tool-item-early",
            rawArgs: "pwd",
            sessionId,
            subject: { command: "pwd", kind: "command" },
            toolCallId: "tool-call-early",
            toolName: "shell",
            turnId,
          },
        });
      }
      if (scenario === "early-child-approval-before-item") {
        send({
          jsonrpc: "2.0",
          id: 97,
          method: "approval/request",
          params: {
            approvalId: "early-child-approval-1",
            availableChoices: [
              {
                acceptsFeedback: false,
                choiceId: "approve-once",
                decision: "approved",
                label: "Allow once",
                scope: "once",
              },
            ],
            currentRequirementId: { approvalId: "early-child-approval-1", sourceIndex: 0 },
            itemId: "tool-item-early-child",
            rawArgs: "pwd",
            sessionId,
            subagentOrigin: {
              childRunId: "early-child-run-1",
              childSessionId: "019a6666-6666-7666-8666-666666666666",
              subagentId: "early-child-1",
            },
            subject: { command: "pwd", kind: "command" },
            toolCallId: "tool-call-early-child",
            toolName: "shell",
            turnId: "019a7777-7777-7777-8777-777777777777",
          },
        });
        notification("item/started", {
          item: {
            childSessionId: "019a6666-6666-7666-8666-666666666666",
            itemId: "early-subagent-item",
            kind: "subagent",
            objective: "Check early child",
            revision: 1,
            status: "running",
            subagentId: "early-child-1",
            turnId,
          },
        });
      }
      response(id, {
        commandId: params.commandId,
        disposition: "started",
        startedNewTurn: true,
        status: "accepted",
        turnId,
      });
      if (
        scenario === "early-output" ||
        scenario === "early-approval" ||
        scenario === "early-child-approval-before-item"
      ) {
        return;
      }
      queueMicrotask(() => {
        notification("turn/started", {
          commandId: params.commandId,
          sessionId,
          sourceRange: { first: "1", last: "1" },
          turnId,
          viewCursor: "v3",
        });
        if (scenario === "host-death") {
          process.exit(7);
          return;
        }
        if (scenario === "host-death-stderr") {
          process.stderr.write("fatal crash via http://alice:top-secret@proxy.invalid:8080\n");
          process.exit(7);
          return;
        }
        if (scenario === "stdout-eof-hang") {
          process.stderr.write("transport pipe severed\n");
          setInterval(() => undefined, 1_000);
          return;
        }
        if (scenario === "malformed-notification") {
          notification("turn/completed", { bad: true });
          notification("item/completed", { item: null });
          notification("item/delta", { delta: 123 });
          notification("approval/updated", { bad: true });
          notification("future/unknownEvent", { hello: "world" });
          finishTurn("Recovered after malformed notifications");
          return;
        }
        if (scenario === "view-gap") {
          // A gap for another session must be ignored.
          notification("view/gap", {
            after: "v0",
            next: "v1",
            sessionId: "019a0000-0000-7000-8000-000000000000",
          });
          notification("view/gap", {
            after: "v1",
            next: "v5",
            sessionId,
          });
          return;
        }
        if (scenario === "projection-unavailable-push") {
          notification("session/viewHealthChanged", {
            health: "unavailable",
            noneReason: "projectionUnavailable",
            sessionId,
          });
          return;
        }
        if (/^approval-(changed-in-flight|changed-back|rule-changed)$/u.test(scenario)) {
          send({
            jsonrpc: "2.0",
            id: 203,
            method: "approval/request",
            params: {
              ...changing("git status:*"),
              itemId: "tool-item-chg",
              rawArgs: "x".repeat(30_000),
              toolCallId: "tool-call-chg",
              toolName: process.env.FAKE_MUSE_TOOL ?? "fetch",
              turnId,
            },
          });
          if (scenario === "approval-rule-changed") {
            notification("approval/updated", changing("git:*"));
            notification("approval/updated", changing("git:*", "localPersistent"));
          }
          return;
        }
        if (scenario === "approval-updated-same-stage") {
          send({
            jsonrpc: "2.0",
            id: 201,
            method: "approval/request",
            params: {
              approvalId: "upd-1",
              availableChoices: [
                {
                  acceptsFeedback: false,
                  choiceId: "old-choice",
                  decision: "approved",
                  label: "Old choice",
                  scope: "once",
                },
              ],
              currentRequirementId: { approvalId: "upd-1", sourceIndex: 0 },
              itemId: "tool-item-upd",
              rawArgs: "ls",
              sessionId,
              subject: { command: "ls", kind: "shell" },
              toolCallId: "tool-call-upd",
              toolName: "shell",
              turnId,
            },
          });
          // Untracked approval/updated must be ignored.
          notification("approval/updated", {
            approvalId: "unknown-apr",
            availableChoices: [
              {
                acceptsFeedback: false,
                choiceId: "noop",
                decision: "approved",
                label: "Noop",
                scope: "once",
              },
            ],
            change: { kind: "reviewCompleted" },
            currentRequirementId: { approvalId: "unknown-apr", sourceIndex: 0 },
            sessionId,
            subject: { command: "echo hi", kind: "shell" },
          });
          notification("approval/updated", {
            approvalId: "upd-1",
            availableChoices: [
              {
                acceptsFeedback: false,
                choiceId: "refreshed-choice",
                decision: "approved",
                label: "Allow refreshed",
                scope: "once",
              },
            ],
            change: { kind: "reviewCompleted" },
            currentRequirementId: { approvalId: "upd-1", sourceIndex: 0 },
            sessionId,
            subject: { command: "ls -la", kind: "shell" },
          });
          notification("item/completed", {
            item: {
              itemId: "upd-marker",
              kind: "reasoning",
              revision: 1,
              status: "completed",
              text: "Approval refreshed",
              turnId,
            },
          });
          return;
        }
        if (scenario === "approval-resolved-external") {
          send({
            jsonrpc: "2.0",
            id: 202,
            method: "approval/request",
            params: {
              approvalId: "ext-1",
              availableChoices: [
                {
                  acceptsFeedback: false,
                  choiceId: "approve-once",
                  decision: "approved",
                  label: "Allow once",
                  scope: "once",
                },
              ],
              currentRequirementId: { approvalId: "ext-1", sourceIndex: 0 },
              itemId: "tool-item-ext",
              rawArgs: "pwd",
              sessionId,
              subject: { command: "pwd", kind: "shell" },
              toolCallId: "tool-call-ext",
              toolName: "shell",
              turnId,
            },
          });
          setTimeout(() => {
            notification("approval/resolved", {
              approvalId: "ext-1",
              decision: "approved",
              policyResult: "allow",
              resolvedBy: "llmJudge",
              sessionId,
              turnId,
            });
            finishTurn("Externally approved");
          }, 25);
          return;
        }
        if (scenario === "user-input-settled-external") {
          send({
            jsonrpc: "2.0",
            id: 203,
            method: "userInput/request",
            params: {
              itemId: "input-item-ext",
              questions: [
                {
                  header: "Choice",
                  id: "q1",
                  options: [{ label: "Yes" }, { label: "No" }],
                  question: "Continue?",
                  selection: { mode: "single" },
                },
              ],
              sessionId,
              toolCallId: "input-call-ext",
              toolName: "request_user_input",
              turnId,
              userInputId: "inp-ext-1",
            },
          });
          setTimeout(() => {
            notification("userInput/settled", {
              outcome: "timedOut",
              sessionId,
              userInputId: "inp-ext-1",
            });
            finishTurn("Input timed out");
          }, 25);
          return;
        }
        if (
          scenario === "multi-stage-approval" ||
          scenario === "multi-stage-approval-resolved-midway"
        ) {
          const approvalId = scenario === "multi-stage-approval" ? "multi-1" : "multi-mid-1";
          send({
            jsonrpc: "2.0",
            id: 204,
            method: "approval/request",
            params: {
              approvalId,
              availableChoices: [
                {
                  acceptsFeedback: false,
                  choiceId: "approve-stage-0",
                  decision: "approved",
                  label: "Allow stage 1",
                  scope: "once",
                },
              ],
              currentRequirementId: { approvalId, sourceIndex: 0 },
              itemId: "tool-item-multi",
              rawArgs: "cat a | grep b",
              sessionId,
              subject: { command: "cat a | grep b", kind: "shell" },
              toolCallId: "tool-call-multi",
              toolName: "shell",
              turnId,
            },
          });
          return;
        }
        if (scenario === "user-input-mixed") {
          send({
            jsonrpc: "2.0",
            id: 205,
            method: "userInput/request",
            params: {
              itemId: "input-item-mix",
              questions: [
                {
                  header: "Mode",
                  id: "q1",
                  options: [{ label: "Alpha" }, { label: "Beta" }],
                  question: "Pick a mode",
                  selection: { mode: "single" },
                },
                {
                  header: "Flags",
                  id: "q2",
                  options: [{ label: "One" }, { label: "Two" }, { label: "Three" }],
                  question: "Pick flags",
                  selection: { maxSelections: 2, minSelections: 1, mode: "multiple" },
                },
              ],
              sessionId,
              toolCallId: "input-call-mix",
              toolName: "request_user_input",
              turnId,
              userInputId: "inp-mix-1",
            },
          });
          return;
        }
        if (
          scenario === "steer" ||
          scenario.startsWith("steer-") ||
          scenario === "hang-interrupt" ||
          scenario === "hang-interrupt-unconfirmed"
        ) {
          if (scenario.startsWith("hang-interrupt")) setInterval(() => undefined, 1_000);
          return;
        }
        if (scenario === "compaction") {
          notification("item/started", {
            item: {
              itemId: "compaction-1",
              kind: "compaction",
              revision: 1,
              status: "running",
              turnId,
            },
          });
          notification("item/completed", {
            item: {
              itemId: "compaction-observed",
              kind: "reasoning",
              revision: 1,
              status: "completed",
              text: "Compacting context",
              turnId,
            },
          });
          return;
        }
        if (scenario === "proxy-failure" || scenario === "refresh-failure") {
          notification("turn/completed", {
            error: {
              kind: "provider",
              message:
                scenario === "proxy-failure"
                  ? `Connection failed via ${process.env.HTTPS_PROXY}; password p@ss-word`
                  : `Connection failed with refresh token ${process.env.REFRESH_TOKEN}`,
              retryable: false,
            },
            sessionId,
            sourceRange: { first: "2", last: "2" },
            terminal: "failed",
            turnId,
            viewCursor: "v4",
          });
          return;
        }
        if (
          scenario === "quota" ||
          scenario === "quota-typed" ||
          scenario.startsWith("quota-typed-soon") ||
          scenario === "auth-required-turn" ||
          scenario === "auth-required-quota-words" ||
          scenario === "model-denied" ||
          scenario === "payment-required"
        ) {
          notification("turn/completed", {
            error: scenario.startsWith("quota-typed-soon")
              ? {
                  kind: "rateLimited",
                  // A short rate limit, over before the account is inspected again.
                  message: "Slow down.",
                  quota: { resetsAtMs: Date.now() + 600 },
                  retryable: false,
                }
              : scenario === "quota-typed"
                ? {
                    kind: "modelError",
                    // Typed quota with words that name no limit: clients branch on `quota`.
                    message: "Plan capacity exhausted. Try again later.",
                    quota: { resetsAtMs: 4_102_444_800_000 },
                    retryable: false,
                  }
                : scenario === "auth-required-turn"
                  ? {
                      kind: "authRequired",
                      message: "Your Meta session ended.",
                      retryable: false,
                    }
                  : scenario === "auth-required-quota-words"
                    ? {
                        kind: "authRequired",
                        // Typed sign-in whose words mention a quota: the type decides.
                        message: "Log in again to keep using your plan quota.",
                        retryable: false,
                      }
                    : scenario === "quota"
                      ? {
                          kind: "provider",
                          message: "429 usage limit exceeded",
                          // 2100-01-01: a reset that stays in the future.
                          quota: { resetsAtMs: 4_102_444_800_000 },
                          retryable: false,
                        }
                      : scenario === "payment-required"
                        ? {
                            kind: "provider",
                            // Muse Code 1.5.0's refusal text for a login with no subscription or payment method.
                            message:
                              "Muse Code requires a payment method; subscribe at https://accountscenter.meta.com/muse_code/?ep=no_payg, then log in again.",
                            retryable: false,
                          }
                        : {
                            kind: "provider",
                            message: "model does not exist or you lack access",
                            retryable: false,
                          },
            sessionId,
            sourceRange: { first: "2", last: "2" },
            terminal: "failed",
            turnId,
            viewCursor: "v4",
          });
          return;
        }
        if (scenario === "workflow" || scenario === "workflow-cancel") {
          const base = {
            itemId: "workflow-item",
            kind: "workflow",
            workflowRunId: "real-workflow-run",
            callId: "launch-call",
            entryId: "Review",
            turnId,
          };
          const child = {
            childId: "reviewer",
            label: "Review code",
            phase: "Review",
            attempt: 1,
            status: "running",
          };
          notification("item/started", {
            item: { ...base, revision: 1, status: "inProgress", children: [child] },
          });
          if (scenario === "workflow-cancel") return;
          notification("item/updated", {
            item: {
              ...base,
              revision: 2,
              status: "inProgress",
              children: [
                {
                  ...child,
                  status: "completed",
                  terminal: "completed",
                  failureKind: "tool_error",
                  failureReason: "Try again",
                },
                { ...child, attempt: 2, status: "running" },
                {
                  childId: "reporter",
                  label: "Write report",
                  phase: "Report",
                  attempt: 1,
                  status: "completed",
                  terminal: "completed",
                  resultRef: "report-result",
                },
              ],
            },
          });
          notification("item/completed", {
            item: {
              ...base,
              revision: 3,
              status: "completed",
              finalSummary: "Reviewed",
              children: [
                {
                  childId: "reviewer",
                  attempt: 1,
                  status: "completed",
                  terminal: "completed",
                  failureKind: "tool_error",
                },
                {
                  childId: "reviewer",
                  attempt: 2,
                  status: "completed",
                  terminal: "completed",
                  resultRef: "review-result",
                },
              ],
            },
          });
          notification("item/updated", {
            item: { ...base, revision: 2, status: "inProgress", children: [child] },
          });
          finishTurn();
          return;
        }
        if (scenario === "child-approval-before-item") {
          send({
            jsonrpc: "2.0",
            id: 96,
            method: "approval/request",
            params: {
              approvalId: "child-approval-before-item-1",
              availableChoices: [
                {
                  acceptsFeedback: false,
                  choiceId: "approve-once",
                  decision: "approved",
                  label: "Allow once",
                  scope: "once",
                },
              ],
              currentRequirementId: { approvalId: "child-approval-before-item-1", sourceIndex: 0 },
              itemId: "tool-item-child-before",
              rawArgs: "pwd",
              sessionId,
              subagentOrigin: {
                childRunId: "child-before-run-1",
                childSessionId: "019a8888-8888-7888-8888-888888888888",
                subagentId: "child-before-1",
              },
              subject: { command: "pwd", kind: "command" },
              toolCallId: "tool-call-child-before",
              toolName: "shell",
              turnId: "019a9999-9999-7999-8999-999999999999",
            },
          });
          notification("item/started", {
            item: {
              childSessionId: "019a8888-8888-7888-8888-888888888888",
              itemId: "child-before-item",
              kind: "subagent",
              objective: "Check child after approval",
              revision: 1,
              status: "running",
              subagentId: "child-before-1",
              turnId,
            },
          });
          return;
        }
        if (scenario === "workflow-child-approval") {
          notification("item/started", {
            item: {
              children: [
                {
                  attempt: 1,
                  childId: "wf-child-1",
                  label: "Worker",
                  phase: "work",
                  status: "running",
                },
              ],
              itemId: "workflow-item",
              kind: "workflow",
              revision: 1,
              status: "running",
              title: "Review",
              turnId,
              workflowRunId: "wf-1",
            },
          });
          send({
            jsonrpc: "2.0",
            id: 99,
            method: "approval/request",
            params: {
              approvalId: "wf-approval-1",
              availableChoices: [
                {
                  acceptsFeedback: false,
                  choiceId: "approve-once",
                  decision: "approved",
                  label: "Allow once",
                  scope: "once",
                },
              ],
              currentRequirementId: { approvalId: "wf-approval-1", sourceIndex: 0 },
              itemId: "tool-item-wf",
              rawArgs: "pwd",
              sessionId,
              subagentOrigin: {
                childRunId: "wf-child-run-1",
                childSessionId: "019a4444-4444-7444-8444-444444444444",
                subagentId: "wf-child-1",
              },
              subject: { command: "pwd", kind: "command" },
              toolCallId: "tool-call-wf",
              toolName: "shell",
              turnId: "019a5555-5555-7555-8555-555555555555",
            },
          });
          return;
        }
        if (
          scenario === "child-approval" ||
          scenario === "child-approval-session" ||
          scenario === "home-tool"
        ) {
          notification("item/started", {
            item: {
              childSessionId: "019a3333-3333-7333-8333-333333333333",
              itemId: "subagent-item",
              kind: "subagent",
              objective: "Check the workspace",
              revision: 1,
              status: "running",
              subagentId: "child-1",
              turnId,
            },
          });
          send({
            jsonrpc: "2.0",
            id: 99,
            method: "approval/request",
            params: {
              approvalId: "approval-1",
              availableChoices: [
                ...(scenario === "child-approval-session"
                  ? []
                  : [
                      {
                        acceptsFeedback: false,
                        choiceId: "approve-once",
                        decision: "approved",
                        label: "Allow once",
                        scope: "once",
                      },
                    ]),
                {
                  acceptsFeedback: false,
                  choiceId: "approve-session",
                  decision: "approved",
                  label: "Allow for this session",
                  scope: "session",
                },
                {
                  acceptsFeedback: true,
                  choiceId: "reject-once",
                  decision: "rejected",
                  label: "Reject",
                  scope: "once",
                },
              ],
              currentRequirementId: { approvalId: "approval-1", sourceIndex: 0 },
              itemId: "tool-item-1",
              rawArgs: "pwd",
              sessionId,
              subagentOrigin: {
                childRunId: "child-run-1",
                childSessionId: "019a3333-3333-7333-8333-333333333333",
                subagentId: "child-1",
              },
              subject: { command: "pwd", kind: "command" },
              toolCallId: "tool-call-1",
              toolName: scenario === "home-tool" ? "mcp__opensteer__plugin_call" : "shell",
              turnId,
            },
          });
          notification("turn/completed", {
            sessionId,
            sourceRange: { first: "2", last: "3" },
            terminal: "completed",
            turnId,
            viewCursor: "v4",
          });
          return;
        }
        if (scenario === "streaming") streamItems();
        finishTurn();
      });
      return;
    }
    if (method === "turn/unqueue") {
      if (scenario === "queued-launched") {
        notification("turn/started", { sessionId, turnId: params.turnId });
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32011,
            data: { kind: "notFound", retryable: false },
            message: "Turn already launched",
          },
        });
        return;
      }
      response(id, { commandId: params.commandId, status: "accepted", turnId: params.turnId });
      notification("turn/unqueued", { commandId: params.turnId, sessionId, turnId: params.turnId });
      return;
    }
    if (method === "item/readOutput") {
      response(id, {
        content: params.outputRef === "report-result" ? "Report ready" : "Review passed",
        encoding: "utf8",
        byteLen: 12,
        offsetBytes: 0,
        eof: true,
        mediaType: "text/plain",
      });
      return;
    }
    if (method === "turn/steer") {
      if (scenario === "steer-timeout") {
        return;
      }
      if (scenario === "steer-exit") {
        process.exit(1);
      }
      if (scenario === "steer-other-turn") {
        response(id, {
          commandId: params.commandId,
          status: "accepted",
          turnId: "019a9999-9999-7999-8999-999999999999",
        });
        queueMicrotask(finishTurn);
        return;
      }
      if (scenario === "steer-invalid-result") {
        response(id, { unexpected: true });
        queueMicrotask(finishTurn);
        return;
      }
      if (scenario === "steer-refused") {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32030,
            data: {
              commandId: params.commandId,
              kind: "commandRejected",
              reason: "expectedTurnId is not running",
              retryable: false,
            },
            message: "turn is no longer running",
          },
        });
        queueMicrotask(finishTurn);
        return;
      }
      if (scenario === "steer-internal") {
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32603,
            data: { kind: "internal", retryable: false },
            message: "internal host error",
          },
        });
        queueMicrotask(finishTurn);
        return;
      }
      response(id, {
        commandId: params.commandId,
        status: "accepted",
        turnId: params.expectedTurnId,
      });
      queueMicrotask(finishTurn);
      return;
    }
    if (method === "turn/interrupt") {
      if (scenario === "hang-interrupt") {
        return;
      }
      response(id, {
        commandId: params.commandId,
        status: "accepted",
        turnId: params.turnId ?? turnId,
      });
      if (scenario === "hang-interrupt-unconfirmed") {
        return;
      }
      queueMicrotask(() =>
        notification("turn/completed", {
          sessionId,
          sourceRange: { first: "4", last: "4" },
          terminal: "cancelled",
          turnId,
          viewCursor: "v5",
        }),
      );
      return;
    }
    if (method === "approval/decide") {
      if (scenario === "multi-stage-approval") {
        const stage = params.requirementId?.sourceIndex ?? 0;
        if (stage === 0) {
          response(id, {
            approvalId: params.approvalId,
            commandId: params.commandId,
            status: "accepted",
            terminal: false,
          });
          setTimeout(() => {
            const stage1Choices = [
              {
                acceptsFeedback: false,
                choiceId: "approve-stage-1",
                decision: "approved",
                label: "Allow stage 2",
                scope: "once",
              },
            ];
            notification("approval/updated", {
              approvalId: params.approvalId,
              availableChoices: stage1Choices,
              change: { kind: "stageResolved", requirementId: params.requirementId },
              currentRequirementId: { approvalId: params.approvalId, sourceIndex: 1 },
              sessionId,
              subject: { command: "cat a | grep b", kind: "shell" },
            });
            // Also re-send approval/request for stage 1 to verify deduplication.
            send({
              jsonrpc: "2.0",
              id: 206,
              method: "approval/request",
              params: {
                approvalId: params.approvalId,
                availableChoices: stage1Choices,
                currentRequirementId: { approvalId: params.approvalId, sourceIndex: 1 },
                itemId: "tool-item-multi",
                rawArgs: "cat a | grep b",
                sessionId,
                subject: { command: "cat a | grep b", kind: "shell" },
                toolCallId: "tool-call-multi",
                toolName: "shell",
                turnId,
              },
            });
            notification("item/completed", {
              item: {
                itemId: "stage-2-marker",
                kind: "reasoning",
                revision: 1,
                status: "completed",
                text: "Stage 2 sent",
                turnId,
              },
            });
          }, 20);
          return;
        }
        response(id, {
          approvalId: params.approvalId,
          commandId: params.commandId,
          status: "accepted",
          terminal: true,
        });
        queueMicrotask(() => finishTurn("Both stages approved"));
        return;
      }
      if (scenario === "multi-stage-approval-resolved-midway") {
        response(id, {
          approvalId: params.approvalId,
          commandId: params.commandId,
          status: "accepted",
          terminal: false,
        });
        setTimeout(() => {
          notification("approval/resolved", {
            approvalId: params.approvalId,
            decision: "abort",
            policyResult: "deny",
            resolvedBy: "policy",
            sessionId,
            turnId,
          });
          finishTurn("Resolved midway");
        }, 25);
        return;
      }
      const back = scenario === "approval-changed-back" && !changedBack;
      if (
        back ||
        (scenario === "approval-changed-in-flight" && params.choiceId === "git status:*")
      ) {
        notification("approval/updated", changing("git:*"));
        if (back) notification("approval/updated", changing("git status:*"));
        changedBack = back;
        send({
          jsonrpc: "2.0",
          id,
          error: {
            code: -32052,
            data: { kind: "approvalChoiceInvalid", retryable: false },
            message: "choice is not one of the current choices",
          },
        });
        return;
      }
      if (
        scenario === "approval-changed-in-flight" ||
        scenario === "approval-changed-back" ||
        scenario === "approval-updated-same-stage"
      ) {
        response(id, {
          approvalId: params.approvalId,
          commandId: params.commandId,
          status: "accepted",
          terminal: true,
        });
        queueMicrotask(() => finishTurn("Refreshed choice approved"));
        return;
      }
      const accepted = () =>
        response(id, {
          approvalId: params.approvalId,
          commandId: params.commandId,
          status: "accepted",
          terminal: true,
        });
      // Muse can apply a decision and finish before it answers the command.
      if (scenario === "child-approval-session") setTimeout(accepted, 200);
      else accepted();
      if (
        scenario === "early-child-approval-before-item" ||
        scenario === "child-approval-before-item"
      ) {
        const early = scenario === "early-child-approval-before-item";
        queueMicrotask(() => {
          notification("item/completed", {
            item: {
              childSessionId: early
                ? "019a6666-6666-7666-8666-666666666666"
                : "019a8888-8888-7888-8888-888888888888",
              controlStatus: "closed",
              itemId: early ? "early-subagent-item" : "child-before-item",
              kind: "subagent",
              objective: early ? "Check early child" : "Check child after approval",
              revision: 2,
              status: "completed",
              subagentId: early ? "early-child-1" : "child-before-1",
              turnId,
            },
          });
          finishTurn();
        });
        return;
      }
      if (scenario === "early-approval") {
        queueMicrotask(finishTurn);
        return;
      }
      if (scenario === "workflow-child-approval") {
        queueMicrotask(() => {
          notification("item/completed", {
            item: {
              children: [
                {
                  attempt: 1,
                  childId: "wf-child-1",
                  label: "Worker",
                  phase: "work",
                  status: "completed",
                  terminal: "completed",
                },
              ],
              itemId: "workflow-item",
              kind: "workflow",
              revision: 2,
              status: "completed",
              title: "Review",
              turnId,
              workflowRunId: "wf-1",
            },
          });
          finishTurn();
        });
        return;
      }
      if (
        scenario === "child-approval" ||
        scenario === "child-approval-session" ||
        scenario === "home-tool"
      ) {
        queueMicrotask(() =>
          notification("item/completed", {
            item: {
              childSessionId: "019a3333-3333-7333-8333-333333333333",
              controlStatus: "closed",
              itemId: "subagent-item",
              kind: "subagent",
              objective: "Check the workspace",
              result: {
                artifactRefs: [],
                evidenceRefs: [],
                summary: "Workspace checked",
                text: "Workspace checked",
              },
              revision: 2,
              status: "completed",
              subagentId: "child-1",
              turnId,
            },
          }),
        );
      }
      return;
    }
    if (method === "userInput/answer") {
      response(id, {
        commandId: params.commandId,
        status: "accepted",
        userInputId: params.userInputId,
      });
      if (scenario === "user-input-mixed") {
        queueMicrotask(() => finishTurn("Answered mixed input"));
      }
      return;
    }
    response(id, { commandId: params.commandId, status: "accepted" });
  };
  // One line at a time, in order, as a real stdio peer reads them.
  let pending = Promise.resolve();
  lines.on("line", (line) => {
    pending = pending.then(() => handle(line));
  });

  function delta(itemId, text, field) {
    notification("item/delta", {
      delta: text,
      ...(field === undefined ? {} : { field }),
      itemId,
      sessionId,
      viewCursor: "v3",
    });
  }

  function streamItems() {
    const reasoning = { itemId: "reasoning-1", kind: "reasoning", turnId };
    notification("item/started", {
      item: { ...reasoning, revision: 1, status: "inProgress" },
      sessionId,
      viewCursor: "v3",
    });
    delta("reasoning-1", "Reading ", "summary.0");
    delta("reasoning-1", "the file", "summary.0");
    delta("reasoning-1", "Planning", "summary.1");
    notification("item/completed", {
      item: {
        ...reasoning,
        revision: 2,
        status: "completed",
        summary: ["Reading the file", "Planning"],
      },
      sessionId,
      sourceRange: { first: "2", last: "2" },
      viewCursor: "v3",
    });
    const tool = {
      args: '{"command":"ls"}',
      callId: "call-1",
      itemId: "tool-item-1",
      kind: "toolCall",
      tool: "shell",
      turnId,
    };
    notification("item/started", {
      item: { ...tool, revision: 1, status: "inProgress" },
      sessionId,
      sourceRange: { first: "3", last: "3" },
      viewCursor: "v3",
    });
    delta("tool-item-1", "README.md\n", "output");
    notification("item/completed", {
      item: { ...tool, revision: 2, status: "completed", visibleOutput: "README.md\n" },
      sessionId,
      sourceRange: { first: "4", last: "4" },
      viewCursor: "v3",
    });
    notification("item/started", {
      item: {
        itemId: "message-1",
        kind: "agentMessage",
        revision: 1,
        status: "inProgress",
        turnId,
      },
      sessionId,
      viewCursor: "v3",
    });
    delta("message-1", "Hello ");
    delta("message-1", "from Muse", "text");
  }

  let finishedTurns = 0;
  function finishTurn(text = "Hello from Muse") {
    finishedTurns++;
    if (scenario === "guidance-compaction" && finishedTurns === 2) {
      notification("session/compactionCompleted", { sessionId });
    }
    notification("session/tokenUsage", {
      promptTokens: 11,
      sessionId,
      totalTokens: 15,
      turnId,
      usage: {
        cachedTokens: 2,
        cacheWriteTokens: 3,
        inputTokens: 10,
        outputTokens: 4,
        reasoningTokens: 1,
      },
    });
    notification("item/completed", {
      item: {
        itemId: "message-1",
        kind: "agentMessage",
        revision: scenario === "streaming" ? 2 : 1,
        role: "assistant",
        status: "completed",
        text,
        turnId,
      },
    });
    notification("turn/completed", {
      sessionId,
      sourceRange: { first: "2", last: "3" },
      terminal:
        scenario === "guidance-cancelled" && finishedTurns === 1 ? "cancelled" : "completed",
      turnId,
      usage: {
        cachedTokens: 2,
        cacheWriteTokens: 3,
        inputTokens: 10,
        outputTokens: 4,
        reasoningTokens: 1,
      },
      viewCursor: "v4",
    });
    if (scenario === "native-wake" && finishedTurns === 1) {
      const turnId = "native-2";
      notification("turn/started", { sessionId, turnId });
      notification("session/contextUsage", { sessionId, usedTokens: 321 });
      notification("session/todoListChanged", {
        sessionId,
        items: [{ text: "Check", status: "completed" }],
      });
      notification("item/completed", {
        sessionId,
        item: {
          itemId: "m2",
          revision: 1,
          kind: "agentMessage",
          status: "completed",
          turnId,
          text: "Follow-up",
        },
      });
      notification("turn/completed", {
        sessionId,
        turnId,
        terminal: "completed",
        sourceRange: { first: "2", last: "3" },
        viewCursor: "v6",
      });
    }
    if (scenario === "guidance-compaction-item" && finishedTurns === 2) {
      notification("item/completed", {
        item: {
          itemId: "guidance-compaction",
          kind: "compaction",
          revision: 1,
          status: "completed",
          turnId,
        },
      });
    }
  }
}
