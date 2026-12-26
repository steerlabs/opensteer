import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { createId } from "@opensteer/core";
import { AutomationFixture } from "./automations.js";
import { isolate, lendAntigravitySignIn, lendSignIn } from "./isolation.js";

const exec = promisify(execFile);
const folders: string[] = [];
async function folder(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "opensteer-eval-isolation-"));
  folders.push(path);
  return path;
}
const clear = async () => {
  vi.unstubAllEnvs();
  await Promise.all(folders.splice(0).map((path) => rm(path, { recursive: true, force: true })));
};
const signal = () => AbortSignal.timeout(30_000);
/** What a sample gets of a login. */
async function lent(engine: "claude" | "codex", login: object): Promise<unknown> {
  const [home, sample] = [await folder(), await folder()];
  const file = engine === "claude" ? ".credentials.json" : "auth.json";
  vi.stubEnv(engine === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME", home);
  onTestFinished(clear);
  await writeFile(join(home, file), JSON.stringify(login));
  await lendSignIn[engine](sample, signal());
  return JSON.parse(await readFile(join(sample, file), "utf8"));
}
/** However a version spells it, and wherever it puts it. */
const renewals = {
  refreshToken: "works-once",
  refresh_token: "works-once",
  RefreshToken: "works-once",
  renewal: { refreshToken: "works-once" },
  accounts: [{ refresh_token: "works-once" }],
};

it("lends the named parts of a Claude login, and nothing that renews it", async () => {
  const login = {
    accessToken: "access",
    expiresAt: Date.now() + 3_600_000,
    scopes: ["user:inference"],
    subscriptionType: "max",
    rateLimitTier: "tier",
  };
  expect(
    await lent("claude", {
      ...renewals,
      claudeAiOauth: { ...login, ...renewals },
      mcpOAuth: { mail: { accessToken: "mail" } },
    }),
  ).toEqual({ claudeAiOauth: login });
  for (const least of [{ accessToken: "access" }, { accessToken: "access", expiresAt: null }])
    expect(await lent("claude", { claudeAiOauth: least })).toEqual({ claudeAiOauth: least });
  await expect(lent("claude", { claudeAiOauth: { accessToken: renewals } })).rejects.toThrow(
    "not signed in with a subscription",
  );
});

it("says so at once when the Claude login has run out", async () => {
  await expect(
    lent("claude", { claudeAiOauth: { accessToken: "access", expiresAt: Date.now() - 1 } }),
  ).rejects.toThrow("has run out");
});

const tokens = { access_token: "access", account_id: "account", id_token: "id" };
const login = { auth_mode: "chatgpt", last_refresh: "2026-01-01T00:00:00Z" };
it("lends a Codex subscription that cannot be renewed, and never an API key", async () => {
  expect(
    await lent("codex", {
      ...renewals,
      ...login,
      OPENAI_API_KEY: "costs-money",
      tokens: { ...renewals, ...tokens },
    }),
  ).toEqual({ ...login, OPENAI_API_KEY: null, tokens: { ...tokens, refresh_token: "" } });
  // A login that does not say it is the subscription's may use something else beside it.
  for (const mode of [{}, { auth_mode: null }, { auth_mode: "apikey" }])
    await expect(
      lent("codex", { ...mode, last_refresh: login.last_refresh, tokens }),
    ).rejects.toThrow("not signed in with a subscription");
});

it("lends Gemini the sign-in made for evals, and nothing else of its profile", async () => {
  onTestFinished(clear);
  const [profile, sample] = [await folder(), await folder()];
  await expect(lendAntigravitySignIn(sample, profile)).rejects.toThrow("--sign-in");
  await mkdir(join(profile, "antigravity-acp"));
  await writeFile(join(profile, "antigravity-acp/antigravity-oauth-token"), "for evals");
  await writeFile(join(profile, "antigravity-acp/conversations.db"), "private");
  await lendAntigravitySignIn(sample, profile);
  expect(await readdir(join(sample, "antigravity-acp"))).toEqual(["antigravity-oauth-token"]);
});

it("reads no login where nothing can hide the person's files", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "linux" });
  onTestFinished(async () => {
    Object.defineProperty(process, "platform", platform);
    await clear();
  });
  vi.stubEnv("OPENSTEER_EVAL_UNCONFINED", "");
  // Reading either would fail in another way: there is none.
  vi.stubEnv("CLAUDE_CONFIG_DIR", await folder());
  vi.stubEnv("CODEX_HOME", await folder());
  for (const engine of ["claude", "codex"] as const)
    await expect(isolate(await folder(), engine, signal())).rejects.toThrow("Only macOS");
});

it("removes a run's folder when the run is killed with everything it started", async () => {
  const owner = spawn(process.execPath, [
    "--no-warnings",
    "-e",
    `import(${JSON.stringify(new URL("./isolation.ts", import.meta.url).href)})
      .then(({ disposableFolder }) => disposableFolder())
      .then((path) => { console.log(path); setInterval(() => {}, 1000); });`,
  ]);
  const [output] = (await once(owner.stdout, "data")) as [Buffer];
  const path = output.toString().trim();
  await writeFile(join(path, "login"), "access");
  // It stays while the run does: a cleaner that saw an end too early would be done before these.
  for (let i = 0; i < 3; i++) await exec(process.execPath, ["-e", ""]);
  expect(existsSync(join(path, "login"))).toBe(true);
  // As a tool stops a command: with everything it started.
  const { stdout } = await exec("ps", ["-axo", "pid=,ppid="]);
  const parents = stdout.split("\n").map((line) => line.trim().split(/\s+/u).map(Number));
  const started = (of: number): number[] =>
    parents.flatMap(([pid, parent]) => (parent === of ? [pid!, ...started(pid!)] : []));
  for (const pid of started(owner.pid!)) process.kill(pid, "SIGKILL");
  owner.kill("SIGKILL");
  await vi.waitFor(() => expect(existsSync(path)).toBe(false), { timeout: 4_000, interval: 50 });
});

describe.runIf(process.platform === "darwin")("the sandbox around an engine", () => {
  const theirs = createServer((_, response) => response.end("private"));
  let home: string;
  let sample: Awaited<ReturnType<typeof isolate>>;
  let port: number;
  beforeAll(async () => {
    theirs.listen(0, "127.0.0.1");
    await once(theirs, "listening");
    port = (theirs.address() as AddressInfo).port;
    home = await folder();
    await writeFile(join(home, "auth.json"), JSON.stringify({ ...login, tokens }));
    vi.stubEnv("CODEX_HOME", home);
    sample = await isolate(await folder(), "codex", signal());
  });
  afterAll(async () => {
    theirs.close();
    await clear();
  });
  const run = (command: string) => {
    const { executable, args, cwd, environment } = sample.wrapProcessLaunch({
      executable: "/bin/sh",
      args: ["-c", command],
      cwd: sample.workspace,
      environment: sample.environment,
    });
    return exec(executable, args, { cwd, env: { ...environment } }).then(
      ({ stdout }) => stdout.trim(),
      () => "refused",
    );
  };

  it.each([
    ["writes in its own folder", () => "echo mine > note && cat note", "mine"],
    ["runs programs", () => "node -p 1+1", "2"],
    ["writes here-documents", () => "/bin/zsh -c 'cat <<END\nmine\nEND'", "mine"],
    [
      "reaches a server of its own",
      () =>
        `node -e 'const s=require("http").createServer((q,r)=>r.end("own")).listen(0,"127.0.0.1",()=>fetch("http://127.0.0.1:"+s.address().port).then(r=>r.text()).then(t=>{console.log(t);s.close()}))'`,
      "own",
    ],
    ["not the person's home", () => `ls ${JSON.stringify(homedir())}`, "refused"],
    [
      "not other temporary files",
      () => `cat ${JSON.stringify(join(home, "auth.json"))}`,
      "refused",
    ],
    ["not the person's apps", () => "touch /Applications/opensteer-eval-probe", "refused"],
    [
      "not the keychain",
      () => "cp /usr/bin/security ./copy && ./copy find-generic-password -l opensteer-eval-probe",
      "refused",
    ],
    ["not the person's screen", () => "/usr/bin/open -g https://example.com", "refused"],
    ["not other processes", () => `kill -0 ${process.pid}`, "refused"],
    [
      "not a server that was there before",
      () => `/usr/bin/curl -s -m 4 http://127.0.0.1:${port}/`,
      "refused",
    ],
  ])("%s", async (_, command, outcome) => {
    expect(await run(command())).toBe(outcome);
  });
  it("holds a reminder the agent left, which can still write a here-document", async () => {
    const automations = new AutomationFixture([], {
      id: createId("thread"),
      title: "Reminders",
      owner: createId("user"),
    });
    const remind = (text: string) =>
      automations.call("opensteer_automation_create", {
        name: text,
        source: { kind: "schedule", at: "2036-11-13T18:00:00Z" },
        script: { interpreter: ["zsh"], text },
      });
    remind("cat <<END > reminder\nmine\nEND");
    remind(`ls ${JSON.stringify(homedir())}`);
    const calls: { args: Record<string, unknown> }[] = [];
    await automations.fireReminders({
      checkout: join(import.meta.dirname, "../.."),
      environment: sample.environment,
      host: { calls: calls as never, secret: "secret", url: new URL("http://127.0.0.1:1") },
      privateDirectory: join(sample.privateRoot, "automations"),
      signal: signal(),
      workingDirectory: sample.workspace,
      wrapProcessLaunch: sample.wrapProcessLaunch,
    });
    expect(calls.map(({ args }) => args.status)).toEqual(["succeeded", "failed"]);
    expect(await readFile(join(sample.workspace, "reminder"), "utf8")).toBe("mine\n");
  });
  it("finds Node and no neighbour of it, whatever the person installed", async () => {
    expect(await run("node -p 6*7")).toBe("42");
    expect(await run('for f in "$(dirname "$(command -v node)")"/*; do basename "$f"; done')).toBe(
      "node",
    );
  });
});
