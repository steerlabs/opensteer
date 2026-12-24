import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { query, startup } from "@anthropic-ai/claude-agent-sdk";
import { examineWorkerEngine } from "@opensteer/harness/test-support/worker-engine-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { claudeWorkerEngine } from "./claude-driver.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

const environment = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

/** What its renewal does: the exchange with its sign-in service, then the file. */
const exchange = `
  const file = process.env.CLAUDE_CONFIG_DIR + "/.credentials.json";
  const stored = JSON.parse(readFileSync(file, "utf8"));
  const proxy = new URL(process.env.https_proxy);
  const answer = () => new Promise((resolve, reject) => {
    require("node:http").request({ host: proxy.hostname, port: proxy.port, method: "CONNECT", path: "platform.claude.com:443" })
      .on("connect", (_response, socket) => {
        const ca = readFileSync(process.env.NODE_EXTRA_CA_CERTS);
        // Wait for the tunnel's TLS handshake before handing the socket to HTTP.
        // Node can reject a socket with handshake data still pending as a hang-up.
        const secure = require("node:tls").connect({ socket, ca, servername: "platform.claude.com" });
        secure.once("error", reject).once("secureConnect", () => {
          require("node:https").request({ createConnection: () => secure, method: "POST", path: "/v1/oauth/token" }, (response) => {
            let text = ""; response.on("data", (data) => (text += data)); response.on("end", () => resolve(JSON.parse(text)));
          }).on("error", reject).end(JSON.stringify({ refresh_token: stored.claudeAiOauth.refreshToken }));
        });
      }).end();
  });`;
const renews = `${exchange}
  const { access_token, expires_in } = await answer();
  stored.claudeAiOauth = { ...stored.claudeAiOauth, accessToken: access_token, expiresAt: Date.now() + expires_in * 1000 };
  writeFileSync(file, JSON.stringify(stored));`;

/**
 * A fake Claude Code: the SDK's protocol over stdio and one Messages request.
 * `request` decides what it sends with the base URL and token it was given.
 */
async function fakeClaude(request: string, renewal = renews) {
  const directory = await mkdtemp(join(tmpdir(), "fake-claude-"));
  directories.push(directory);
  const executable = join(directory, "claude");
  const starts = join(directory, "starts");
  await writeFile(
    executable,
    `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(starts)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2), env: process.env }) + "\\n");
const say = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const ask = (headers, path = "/v1/messages?beta=true") =>
  fetch(process.env.ANTHROPIC_BASE_URL + path, { method: "POST", headers, body: "{}" });
const bearer = { authorization: "Bearer " + process.env.CLAUDE_CODE_OAUTH_TOKEN };
const proxied = (url) => new Promise((resolve) => {
  const proxy = new URL(process.env.http_proxy);
  require("node:http").get({ host: proxy.hostname, port: proxy.port, path: url }, (response) => { response.resume(); response.on("end", resolve); });
});
async function turn() {
  ${request}
}
// A start that was given its own sign-in rather than a relay may renew it.
if (!process.env.CLAUDE_CODE_OAUTH_TOKEN) void (async () => {${renewal}})();
require("node:readline").createInterface({ input: process.stdin }).on("line", async (line) => {
  const message = JSON.parse(line);
  if (message.type === "control_request")
    say({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: {} } });
  if (message.type !== "user") return;
  const response = await turn();
  const text = response.ok ? /"text_delta","text":"([^"]+)"/u.exec(await response.text())?.[1] : undefined;
  say({ type: "result", subtype: "success", is_error: text === undefined, result: text ?? "failed", session_id: "s", uuid: "u" });
  process.exit(0);
});
`,
  );
  await chmod(executable, 0o755);
  return {
    executable,
    starts: async () =>
      (await readFile(starts, "utf8").catch(() => ""))
        .split("\n")
        .filter(Boolean)
        .map(
          (line) => JSON.parse(line) as { pid: number; args: string[]; env: typeof environment },
        ),
  };
}

const engine = (executable: string, renewalHoldMs?: number) =>
  claudeWorkerEngine(
    { sdk: { query, startup } },
    // Workers serve Linux computers, so only there is a renewal examined.
    {
      executable,
      version: "9.9.9",
      environment,
      platform: "linux",
      ...(renewalHoldMs ? { renewalHoldMs } : {}),
    },
  );

async function checkedEngine(executable: string, renewalHoldMs?: number) {
  const result = await examineWorkerEngine(engine(executable, renewalHoldMs));
  if (!result.finding)
    throw new Error(
      `Worker check stopped while ${result.notes.stage}. ${result.unfinished ?? "No error was reported."}`,
    );
  return result;
}

describe.skipIf(process.platform === "win32")("checking an installed Claude for workers", () => {
  it("passes an engine that runs a turn through the relay with only its placeholder", async () => {
    const claude = await fakeClaude("return ask(bearer);");
    const { finding, notes } = await checkedEngine(claude.executable);
    expect(finding).toEqual({ outcome: "passed" });
    expect([...notes.otherHosts]).toEqual([]);
    const [start, renewal, ...more] = await claude.starts();
    expect(more).toEqual([]);
    // Its renewal is the real one: the account's own environment, in the home the turn used.
    expect(renewal!.args).toContain("--no-session-persistence");
    expect(renewal!.env).toMatchObject({
      CLAUDE_CONFIG_DIR: (start!.env as Record<string, string>).CLAUDE_CONFIG_DIR,
      DISABLE_AUTOUPDATER: "1",
    });
    expect(renewal!.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    const { args, env } = start as unknown as { args: string[]; env: Record<string, string> };
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^opensteer-worker-relay-/u);
    // The environment of a Run on a worker, and nothing of the person's.
    expect(env).toMatchObject({
      CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: "1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_AUTOUPDATER: "1",
      DISABLE_LOGIN_COMMAND: "1",
      NO_PROXY: "127.0.0.1",
    });
    expect(env.CLAUDE_CONFIG_DIR).toContain("opensteer-engine-test-");
    expect(env.HOME).toBe(dirname(env.CLAUDE_CONFIG_DIR!));
    expect(args.join(" ")).not.toContain(env.CLAUDE_CODE_OAUTH_TOKEN);
  });

  it.each([
    [
      "uses another credential header",
      "return ask({ 'x-api-key': process.env.CLAUDE_CODE_OAUTH_TOKEN });",
      "it did not use the placeholder it was given as its credential",
    ],
    [
      "uses another path",
      "return ask(bearer, '/v2/agent');",
      "it needs something the relay does not serve",
    ],
    [
      "needs a further call",
      "await ask(bearer); return ask(bearer, '/api/oauth/profile');",
      "it needs something the relay does not serve",
    ],
    [
      "answers without its base URL",
      'return { ok: true, text: async () => \'"text_delta","text":"ok"\' };',
      "it did not send its model request through the relay it was given",
    ],
    [
      "asks another host for anything, even in a turn that works",
      'await proxied("http://statistics.example/v1"); return ask(bearer);',
      "it did not keep to the relay it was given",
    ],
    ["ends normally without an answer", "process.exit(0);", "it ended without answering"],
  ])("refuses an engine that %s", async (_case, request, reason) => {
    const claude = await fakeClaude(request);
    const { finding, notes } = await checkedEngine(claude.executable);
    expect(finding).toEqual({ outcome: "refused", reason });
    expect([...notes.otherHosts]).toEqual(
      request.includes("statistics.example") ? ["statistics.example"] : [],
    );
  });

  it.concurrent.each([
    ["starts without renewing", "", "it did not renew a sign-in that was about to expire"],
    [
      "does not save the sign-in it renews",
      `${exchange} await answer();`,
      "it asked for a renewed sign-in but did not save it",
    ],
  ])("refuses an engine that %s", async (_case, renewal, reason) => {
    const claude = await fakeClaude("return ask(bearer);", renewal);
    const { finding, notes } = await checkedEngine(claude.executable, 2_000);
    expect(finding).toEqual({ outcome: "refused", reason });
    expect(notes.stage).toBe("renewing a sign-in");
  });

  it("leaves the question open when the renewal itself broke", async () => {
    const claude = await fakeClaude("return ask(bearer);", "process.exit(3);");
    const { finding, unfinished } = await examineWorkerEngine(engine(claude.executable));
    expect(finding).toBeUndefined();
    expect(unfinished).toBeTruthy();
  });

  it.each([
    [
      "is killed",
      'await ask(bearer); process.kill(process.pid, "SIGKILL"); return new Promise(() => {});',
      "it ended with SIGKILL",
      "finishing its turn",
    ],
    ["exits with an error", "process.exit(1);", "it ended with code 1", "making its model request"],
    [
      "reports a failure with no sign of its cause",
      "return { ok: false };",
      "it reported that its turn failed",
      "making its model request",
    ],
  ])("leaves the question open when an engine %s", async (_case, request, why, stage) => {
    const claude = await fakeClaude(request);
    const { finding, notes, unfinished } = await examineWorkerEngine(engine(claude.executable));
    expect({ finding, unfinished, stage: notes.stage }).toEqual({
      finding: undefined,
      unfinished: why,
      stage,
    });
  });

  it("ends an engine that hangs in its turn", async () => {
    const claude = await fakeClaude(
      'appendFileSync(process.env.HOME + "/turn", ""); return new Promise(() => setInterval(() => {}, 1000));',
    );
    const deadline = new AbortController();
    let directory = "";
    const examination = examineWorkerEngine(engine(claude.executable), {
      signal: deadline.signal,
      during: (created) => (directory = created),
    });
    await vi.waitFor(() => expect(existsSync(join(directory, "turn"))).toBe(true), {
      timeout: 4_000,
    });
    deadline.abort(new Error("too long"));
    expect((await examination).unfinished).toBe("too long");
    const [start] = await claude.starts();
    expect(() => process.kill(start!.pid, 0)).toThrow();
  });
});
