import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { createRequire } from "node:module";

const version = createRequire(import.meta.url)("@opencode/cli/package.json").version;
const argument = (name) =>
  process.argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const scenario = argument("scenario") ?? (process.argv[2] === "serve" ? "happy" : process.argv[2]);
const abortDelay = Number(argument("abort-delay-ms") ?? 0);
const holdMs = Number(argument("hold-ms") ?? 0);
const answerDelay = Number(argument("answer-delay-ms") ?? 0);
let held;

const profile = process.env.XDG_DATA_HOME;
const capturePath = argument("capture") ?? process.env.FAKE_OPENCODE_CAPTURE_PATH;
const configPath = join(process.env.XDG_CONFIG_HOME, "opencode", "opencode.json");
const model = { providerID: "opencode", id: "union-alpha" };
const root = "ses_root";
const child = "ses_child";
const job = {
  kind: "subagent",
  id: child,
  childSessionID: child,
  sessionID: root,
  time: { started: Date.now() },
  description: "Investigate",
  status: "running",
};
const permission = {
  id: "per_fixture",
  sessionID: root,
  action: "shell",
  resources: ["echo fixture"],
  source: { type: "tool", messageID: "msg_a", id: "tool_1" },
};
const form = {
  id: "frm_fixture",
  sessionID: root,
  title: "Questions",
  metadata: { kind: "question" },
  fields: [
    {
      key: "q0",
      type: "string",
      description: "Pick a color.",
      options: [{ label: "Blue", value: "blue" }],
    },
    { key: "quantity", type: "number" },
    { key: "confirmed", type: "boolean" },
  ],
};
const shellJob = {
  kind: "shell",
  id: "job_shell",
  sessionID: root,
  time: { started: Date.now() },
  status: "running",
};
const running = new Set();
const databasePath = join(profile, "fixture-session.json");
const sessions = new Map();
const resumed = existsSync(databasePath);
if (resumed) sessions.set(root, JSON.parse(readFileSync(databasePath, "utf8")));
const history = new Map();
const inbox = new Map();
const prompts = new Map();
const permissions = new Map();
const forms = new Map();
const credentials = new Map();
const events = new Set();
const counters = new Map();
let childInvocation = 0;
let nextId = 0;
let assistant = "msg_a";
let text = "";
let activePrompt;
let startTime = 0;
let promptCount = 0;
const initialConfig = JSON.parse(readFileSync(configPath, "utf8"));

function capture(value) {
  if (capturePath) appendFileSync(capturePath, JSON.stringify(value) + "\n");
}
capture({
  kind: "launch",
  pid: process.pid,
  profile,
  config: initialConfig,
  env: {
    legacyPassword: Boolean(process.env.OPENCODE_SERVER_PASSWORD),
    isolatedHome: process.env.OPENCODE_TEST_HOME,
    browserCdp: process.env.OPENSTEER_BROWSER_CDP_WS,
    executionScope: process.env.OPENSTEER_EXECUTION_SCOPE,
    path: process.env.PATH,
    projectConfigDisabled: process.env.OPENCODE_DISABLE_PROJECT_CONFIG,
    runConfiguration: process.env.OPENCODE_CONFIG_CONTENT,
  },
});

function result(response, data, status = 200) {
  if (status === 204) {
    response.writeHead(status).end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
}
function wrapped(response, data) {
  result(response, { data });
}
function error(response, code, tag = "FixtureError") {
  result(response, { _tag: tag }, code);
}

function emit(type, data) {
  const event = { id: `evt_${++nextId}`, created: Date.now(), type, data };
  for (const response of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
}
function drop() {
  for (const response of events) response.destroy();
}
function push(id, item) {
  const messages = history.get(id) ?? [];
  messages.push({ time: { created: Date.now() }, ...item });
  history.set(id, messages);
}
function patchAssistant(id = root, complete = false) {
  const messages = history.get(id) ?? [];
  const index = messages.findIndex((item) => item.id === assistant);
  const item = {
    type: "assistant",
    id: assistant,
    time: { created: startTime, ...(complete ? { completed: Date.now() } : {}) },
    content: [{ type: "text", text }],
    ...(complete ? { tokens } : {}),
  };
  if (index < 0) push(id, item);
  else messages[index] = item;
}
const tokens = { input: 5, output: 4, reasoning: 2, cache: { read: 3, write: 1 } };
function step(type, fields = {}, id = root) {
  emit(`session.${type}`, { sessionID: id, assistantMessageID: assistant, ...fields });
}
function say(value, { finish = false, usage = tokens } = {}) {
  text += value;
  patchAssistant(root, finish);
  step("text.delta", { ordinal: 0, delta: value });
  if (finish) {
    step("text.ended", { ordinal: 0, text });
    step("step.ended", { finish: "stop", tokens: usage, cost: 0 });
  }
}
function end(
  outcome = "succeeded",
  { notify = true, unreadable = false, reason = "user" } = {},
  id = root,
) {
  const failure = { type: "provider.rate-limit", message: "Model rate limited", status: 429 };
  push(id, {
    type: "idle",
    id: `msg_idle_${++nextId}`,
    outcome,
    ...(outcome === "failed" ? { error: failure } : {}),
    ...(outcome === "interrupted" && reason !== "user"
      ? { error: { type: reason, message: `OpenCode interrupted the execution (${reason})` } }
      : {}),
  });
  running.delete(id);
  if (notify)
    emit(`session.execution.${outcome}`, {
      sessionID: id,
      ...(outcome === "failed" ? { error: unreadable ? false : failure } : {}),
      ...(outcome === "interrupted" ? { reason } : {}),
    });
}
function deliver(id, item) {
  const entry = inbox.get(item);
  if (!entry) return;
  push(id, { ...entry.payload, id: item, type: entry.type });
  inbox.delete(item);
  emit("session.inbox.delivered", { sessionID: id, inboxID: item });
}
function begin(id, item) {
  running.add(id);
  emit("session.execution.started", { sessionID: id });
  deliver(id, item);
  if (id === root) {
    startTime = Date.now();
    text = "";
    assistant = `msg_assistant_${++nextId}`;
    step("step.started", { model });
  }
}
function ask(id, { withForm = false } = {}) {
  permissions.set(id, { ...permission, sessionID: id });
  emit("permission.asked", permissions.get(id));
  if (withForm) {
    forms.set(id, { ...form, sessionID: id });
    emit("form.created", { form: forms.get(id) });
  }
}
function childStarted() {
  childInvocation += 1;
  const call = `call_task_${childInvocation}`;
  const input = {
    agent: "general",
    description: "Research release notes",
    prompt: "Look up the release notes",
  };
  const first = childInvocation === 1;
  step("tool.input.started", { id: call, name: "subagent" });
  step("tool.called", { id: call, input });
  if (first) {
    sessions.set(child, {
      id: child,
      parentID: root,
      model,
      permissions: sessions.get(root).permissions,
    });
    emit("session.created", { sessionID: child, parentID: root });
  }
  running.add(child);
  emit("session.execution.started", { sessionID: child });
  job.status = "running";
  job.time = { started: Date.now() };
  job.title = input.description;
  emit("experimental.job.updated", { info: job });
  const childStep = (event, detail) =>
    emit(`session.${event}`, {
      sessionID: child,
      assistantMessageID: `msg_child_${childInvocation}`,
      ...detail,
    });
  childStep("step.started", { model });
  if (scenario.includes("early") && first) ask(child);
  step("tool.success", {
    id: call,
    content: [{ type: "text", text: "Working in the background" }],
    metadata: { sessionID: child },
  });
  if (first) {
    if (scenario !== "subagents-hold" && !scenario.includes("early")) ask(child);
  } else {
    setTimeout(() => finishChildInvocation(), 20);
  }
  end();
}

function finishChildInvocation() {
  const first = childInvocation === 1;
  const reply = first ? "The release notes say v2 ships Friday." : "Confirmed: Friday.";
  const messageId = `msg_child_${childInvocation}`;
  emit("session.text.ended", {
    sessionID: child,
    assistantMessageID: messageId,
    ordinal: 0,
    text: reply,
  });
  emit("session.step.ended", {
    sessionID: child,
    assistantMessageID: messageId,
    tokens: { input: 20, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
    cost: 0,
  });
  end("succeeded", {}, child);
  const item = {
    id: `msg_wake_${childInvocation}`,
    sessionID: root,
    type: "synthetic",
    payload: { metadata: { source: "subagent", childID: child }, text: reply },
  };
  inbox.set(item.id, item);
  emit("session.inbox.enqueued", { sessionID: root, inboxID: item.id, item });
  job.status = "completed";
  job.time.completed = Date.now();
  emit("experimental.job.updated", { info: job });
  setTimeout(() => {
    begin(root, item.id);
    if (first) childStarted();
    else {
      say("The researcher confirmed Friday.", { finish: true, usage: { ...tokens, input: 30 } });
      end();
    }
  }, 10);
}

function runPrompt(id, item) {
  const asked = inbox.get(item)?.payload.text ?? "";
  begin(id, item);
  promptCount += 1;
  capture({ kind: "prompt", pid: process.pid });
  if (scenario === "steer-restart") {
    if (asked.includes("[hold]")) {
      say("Working on the original request.", { finish: true });
      if (holdMs > 0) held = setTimeout(() => end(), holdMs);
    } else {
      setTimeout(() => {
        say(`Answered: ${asked.replaceAll("\n\n", " | ")}`, { finish: true });
        end();
      }, answerDelay);
    }
    return;
  }

  if (scenario === "process-exit") {
    setTimeout(() => {
      console.error("fixture server crash");
      process.exit(23);
    }, 100);
    return;
  }
  if (scenario === "oversized") {
    for (const response of events) response.write("data: " + "x".repeat(4096));
    return;
  }
  if (scenario === "drop" || scenario === "silent") {
    say("FIRST");
    setTimeout(() => {
      text += " SECOND";
      patchAssistant();
      if (scenario === "drop") drop();
    }, 40);
    return;
  }
  if (scenario.startsWith("gap-") || scenario === "broken-reconcile") {
    say("FIRST");
    setTimeout(() => {
      text += " BACKFILLED";
      patchAssistant(root, true);
      if (scenario === "gap-inactivity")
        end("interrupted", { notify: false, reason: "inactivity" });
      else if (scenario !== "broken-reconcile") end(scenario.slice(4), { notify: false });
      drop();
    }, 35);
    return;
  }
  if (scenario === "requests-reconnect") {
    ask(root, { withForm: true });
    setTimeout(() => {
      permissions.delete(root);
      drop();
    }, 45);
    return;
  }
  if (scenario.startsWith("steer-") || scenario.startsWith("interrupt-")) {
    if (scenario === "steer-long-absent") {
      const now = Date.now();
      history.get(id).unshift(
        ...Array.from({ length: 120 }, (_, i) => ({
          id: `msg_old_${i}`,
          type: "user",
          time: { created: i < 60 ? now - 10_000 : now },
        })),
      );
    }
    say("FIRST");
    if (scenario === "interrupt-recovered-tail") {
      text += " SNAPSHOT";
      patchAssistant();
      drop();
    }
    return;
  }
  if (scenario.startsWith("subagents")) {
    childStarted();
    return;
  }
  if (scenario.startsWith("child-")) {
    job.time.started = Date.now();
    sessions.set(child, {
      id: child,
      parentID: root,
      model,
      permissions: sessions.get(root).permissions,
    });
    emit("session.created", { sessionID: child, parentID: root });
    running.add(child);
    emit("experimental.job.updated", { info: job });
    ask(child);
    end();
    return;
  }
  if (scenario === "generate-fallback") {
    if (sessions.get(root).permissions[0]?.effect === "deny") {
      say("A fallback title", { finish: true });
      end();
    } else ask(root);
    return;
  }
  emit("fixture.future.event", { sessionID: root });
  step("reasoning.delta", { ordinal: 0, delta: "Think" });
  step("reasoning.ended", { ordinal: 0, text: "Think" });
  step("tool.input.started", { id: "tool_1", name: "shell" });
  step("tool.called", { id: "tool_1", input: { command: "echo fixture" } });
  step("tool.success", { id: "tool_1", content: [{ type: "text", text: "fixture" }] });
  say("Ready", { finish: true });
  end(scenario === "unreadable" ? "failed" : "succeeded", {
    unreadable: scenario === "unreadable",
  });
  if (scenario === "stray-execution" && promptCount === 1) {
    setTimeout(() => {
      running.add(root);
      ask(root);
      capture({ kind: "stray" });
    }, 50);
  }
}

async function handle(request, response) {
  const url = new URL(request.url, "http://127.0.0.1");
  const path = url.pathname;
  const method = request.method;
  const expectedAuth =
    "Basic " + Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString("base64");
  if (request.headers.authorization !== expectedAuth)
    return error(response, 401, "UnauthorizedError");
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
  capture({ kind: "request", path, method, body, query: Object.fromEntries(url.searchParams) });
  counters.set(path, (counters.get(path) ?? 0) + 1);
  if (path === "/api/info")
    return result(response, { version: scenario === "bad-version" ? "0.0.0" : version });
  if (path === "/api/event") {
    if (scenario === "event-401") return error(response, 401, "UnauthorizedError");
    if (scenario === "event-html")
      return response.writeHead(200, { "content-type": "text/html" }).end("<html>");
    response.writeHead(200, { "content-type": "text/event-stream" });
    events.add(response);
    response.on("close", () => events.delete(response));
    response.write(
      `data: ${JSON.stringify({ type: "server.connected", data: { stream: "stream" } })}\n\n: heartbeat\n\n`,
    );
    if (activePrompt && ["drop", "silent"].includes(scenario)) {
      setTimeout(() => {
        if (running.has(root)) {
          say(" THIRD", { finish: true });
          end();
        }
      }, 55);
    }
    return;
  }
  if (path === "/api/config")
    return scenario === "restart-failure"
      ? error(response, 503)
      : result(response, [
          {
            type: "document",
            info:
              scenario === "config-reload" && counters.get(path) === 1
                ? initialConfig
                : JSON.parse(readFileSync(configPath, "utf8")),
          },
        ]);
  if (path === "/api/mcp")
    return wrapped(response, [{ name: "opensteer", status: { status: "connected" } }]);
  if (path === "/api/provider") return wrapped(response, [{ id: model.providerID }]);
  if (path === "/api/model") {
    const selected = JSON.parse(readFileSync(configPath, "utf8")).model?.split("/")[1];
    return wrapped(
      response,
      scenario === "credentials" && counters.get(path) === 1
        ? []
        : [
            {
              ...model,
              id: selected ?? model.id,
              name: "Union Alpha",
              variants: [{ id: "low" }],
              limit: { context: 8192, output: 1024 },
            },
          ],
    );
  }
  if (path === "/api/model/default") return wrapped(response, model);
  if (path === "/api/credential" && method === "GET") {
    if (scenario === "restart-failure" && resumed)
      return error(response, 503, "FixtureRestartError");
    if (scenario === "credentials" && !credentials.size && counters.get(path) === 1) {
      credentials.set("old", {
        id: "old",
        integrationID: "opencode",
        active: true,
        value: { type: "key", key: "old fixture key" },
      });
      credentials.set("stale", {
        id: "stale",
        integrationID: "groq",
        active: true,
        value: { type: "key", key: "stale fixture key" },
      });
      credentials.set("unmanaged", {
        id: "unmanaged",
        integrationID: "legacy-oauth-integration",
        active: true,
        value: { type: "oauth" },
      });
    }
    return wrapped(response, [...credentials.values()]);
  }
  if (path === "/api/credential" && method === "POST") {
    const entry = { ...body, id: "new", active: false };
    credentials.set(entry.id, entry);
    return wrapped(response, entry);
  }
  if (path.startsWith("/api/credential/")) {
    if (method === "DELETE") credentials.delete(path.split("/").at(-1));
    return result(response, undefined, 204);
  }
  if (path === "/api/permission/saved") return wrapped(response, []);
  if (path === "/api/experimental/job") {
    const kind = url.searchParams.get("kind");
    const jobs = sessions.has(child) && (!kind || kind === job.kind) ? [job] : [];
    if (scenario === "stray-shell" && promptCount && (!kind || kind === "shell"))
      jobs.push(shellJob);
    return wrapped(response, jobs);
  }
  if (path === `/api/experimental/job/${child}/cancel`) {
    job.status = "cancelled";
    running.delete(child);
    return result(response, undefined, 204);
  }
  if (path === "/api/experimental/generate/text") {
    return scenario === "generate-fallback"
      ? error(response, 403)
      : wrapped(response, { text: "A fixture title" });
  }
  if (path.endsWith("/instructions/entries/opensteer-run")) return result(response, undefined, 204);
  if (path === "/api/session/active") {
    if (scenario === "broken-reconcile" && activePrompt)
      return error(response, 503, "RetryableFixtureError");
    return wrapped(
      response,
      Object.fromEntries([...running].map((id) => [id, { type: "running" }])),
    );
  }
  if (path === "/api/session") {
    if (method === "GET")
      return wrapped(
        response,
        [...sessions.values()].filter(
          (session) => session.parentID === url.searchParams.get("parentID"),
        ),
      );
    const session = { ...body, id: root };
    sessions.set(root, session);
    mkdirSync(profile, { recursive: true });
    writeFileSync(databasePath, JSON.stringify(session));
    return wrapped(response, session);
  }
  const [, id, action, requestId] =
    /^\/api\/session\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?/u.exec(path) ?? [];
  if (!id || !sessions.has(id)) return error(response, 404);
  if (!action && method === "GET") return wrapped(response, sessions.get(id));
  if (!action && method === "PATCH") {
    Object.assign(sessions.get(id), body);
    return result(response, undefined, 204);
  }
  if ((!action && method === "DELETE") || ["model", "environment"].includes(action))
    return result(response, undefined, 204);
  if (action === "inbox") {
    if (method === "DELETE") {
      inbox.delete(requestId);
      emit("session.inbox.cancelled", { sessionID: id, inboxID: requestId });
      return result(response, undefined, 204);
    }
    return wrapped(
      response,
      [...inbox.values()].filter((item) => item.sessionID === id),
    );
  }
  if (action === "message") {
    const messages = [...(history.get(id) ?? [])].reverse();
    const offset = Number(url.searchParams.get("cursor"));
    const limit = Number(url.searchParams.get("limit") ?? 50);
    const end = offset + limit;
    return result(response, {
      data: messages.slice(offset, end),
      cursor: { next: end < messages.length ? String(end) : null },
    });
  }
  if (action === "prompt") {
    if (scenario === "prompt-refused") return error(response, 409);
    const previous = prompts.get(body.id);
    if (previous) return wrapped(response, previous);
    const item = { id: body.id, sessionID: id, type: "user", payload: { text: body.text } };
    if (body.delivery === "steer" && activePrompt) {
      if (scenario === "steer-refused") return error(response, 409);
      if (scenario === "steer-unknown") return response.destroy();
      if (scenario === "steer-delayed" || scenario === "steer-long-absent") {
        running.delete(id);
        response.destroy();
        if (scenario === "steer-long-absent") {
          end("succeeded", { notify: false }, id);
          return;
        }
      } else {
        prompts.set(body.id, item);
        inbox.set(body.id, item);
        if (scenario === "steer-found") response.destroy();
        else wrapped(response, item);
      }
      if (scenario !== "steer-stranded") {
        setTimeout(
          () => {
            if (scenario === "steer-delayed") {
              capture({ kind: "delayed-steer" });
              prompts.set(body.id, item);
              inbox.set(body.id, item);
            }
            deliver(id, body.id);
            say(" STEERED", { finish: true });
            end();
          },
          scenario === "steer-delayed" ? 450 : 50,
        );
      }
      return;
    }
    activePrompt = body.id;
    prompts.set(body.id, item);
    inbox.set(body.id, item);
    wrapped(response, item);
    if (scenario === "stray-execution" && promptCount) {
      if (running.has(id)) return;
      // A straggling terminal envelope can also arrive after prompt admission.
      setTimeout(() => emit("session.execution.succeeded", { sessionID: id }), 2);
    }
    setTimeout(() => runPrompt(id, body.id), 8);
    return;
  }
  if (action === "interrupt") {
    if (scenario === "stray-execution") permissions.delete(id);
    const interrupted = running.has(id) && scenario !== "interrupt-false";
    result(response, { interrupted });
    if (running.has(id)) {
      if (scenario === "interrupt-recovered-tail") {
        text += " TAIL";
        patchAssistant();
        step("text.delta", { ordinal: 0, delta: " TAIL" });
      }
      clearTimeout(held);
      if (abortDelay > 0)
        setTimeout(() => end("interrupted", { notify: interrupted }, id), abortDelay).unref();
      else end("interrupted", { notify: interrupted }, id);
    }
    return;
  }
  if (action === "permission" && method === "GET")
    return wrapped(response, permissions.has(id) ? [permissions.get(id)] : []);
  if (action === "permission" && method === "POST") {
    permissions.delete(id);
    emit("permission.replied", { requestID: requestId, sessionID: id });
    result(response, undefined, 204);
    if (id === child && scenario.startsWith("subagents")) {
      finishChildInvocation();
    } else if (id === child) {
      end("succeeded", {}, child);
      job.status = "completed";
      job.time.completed = Date.now();
      emit("experimental.job.updated", { info: job });
      if (scenario !== "child-lost-wake") {
        const item = {
          id: "msg_wake",
          sessionID: root,
          type: "synthetic",
          payload: { metadata: { source: "subagent", childID: child }, text: "Child result" },
        };
        inbox.set(item.id, item);
        emit("session.inbox.enqueued", { sessionID: root, inboxID: item.id, item });
        setTimeout(() => {
          begin(root, item.id);
          say("Child wake", { finish: true });
          end();
        }, 20);
      }
    } else if (scenario === "generate-fallback") {
      say("A fallback title", { finish: true });
      end();
    }
    return;
  }
  if (action === "form" && method === "GET")
    return wrapped(response, forms.has(id) ? [forms.get(id)] : []);
  if (action === "form" && method === "POST") {
    forms.delete(id);
    emit("form.replied", { id: requestId });
    if (scenario === "requests-reconnect") response.destroy();
    else result(response, undefined, 204);
    say("Answered", { finish: true });
    end();
    return;
  }
  if (action === "form" && method === "DELETE") return result(response, undefined, 204);
  return error(response, 404, "UnknownRoute");
}

const server = createServer((request, response) => {
  void handle(request, response).catch((cause) => {
    console.error(cause);
    if (!response.headersSent) error(response, 500);
    else response.destroy();
  });
});
server.listen(0, "127.0.0.1", () => {
  console.log(`server listening on http://127.0.0.1:${server.address().port}`);
});
setInterval(() => {
  if ((scenario === "silent" && activePrompt) || !events.size) return;
  for (const response of events) response.write(": heartbeat\n\n");
}, 20).unref();
