import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { isolate } from "./isolation.js";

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
// Only what a sample is lent is looked at here; no engine starts on a system without a sandbox.
beforeEach(() => void vi.stubEnv("OPENSTEER_EVAL_UNCONFINED", "1"));

it("lends a Claude login that cannot be renewed, and no other login", async () => {
  const [home, root] = [await folder(), await folder()];
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  await writeFile(
    join(home, ".credentials.json"),
    JSON.stringify({
      claudeAiOauth: {
        accessToken: "access",
        refreshToken: "works-once",
        expiresAt: Date.now() + 3_600_000,
        subscriptionType: "max",
      },
      mcpOAuth: { mail: { accessToken: "mail" } },
    }),
  );
  onTestFinished(clear);
  const sample = await isolate(root, "claude", signal());
  const lent = JSON.parse(await readFile(join(sample.providerHome, ".credentials.json"), "utf8"));
  expect(lent).toEqual({
    claudeAiOauth: {
      accessToken: "access",
      expiresAt: expect.any(Number),
      subscriptionType: "max",
    },
  });
});

it("says so at once when the Claude login has run out", async () => {
  const home = await folder();
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  onTestFinished(clear);
  await writeFile(
    join(home, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { accessToken: "access", expiresAt: Date.now() - 1 } }),
  );
  await expect(isolate(await folder(), "claude", signal())).rejects.toThrow("has run out");
});

const tokens = { access_token: "access", account_id: "account", id_token: "id" };
const login = { auth_mode: "chatgpt", last_refresh: "2026-01-01T00:00:00Z" };
it("lends a Codex subscription that cannot be renewed, and never an API key", async () => {
  const home = await folder();
  vi.stubEnv("CODEX_HOME", home);
  onTestFinished(clear);
  const lend = async (login: object) => {
    await writeFile(join(home, "auth.json"), JSON.stringify(login));
    const sample = await isolate(await folder(), "codex", signal());
    return JSON.parse(await readFile(join(sample.providerHome, "auth.json"), "utf8")) as unknown;
  };
  expect(
    await lend({
      ...login,
      OPENAI_API_KEY: "costs-money",
      tokens: { ...tokens, refresh_token: "works-once" },
    }),
  ).toEqual({ ...login, OPENAI_API_KEY: null, tokens: { ...tokens, refresh_token: "" } });
  await expect(lend({ auth_mode: "apikey", OPENAI_API_KEY: "costs-money" })).rejects.toThrow(
    "not signed in with a subscription",
  );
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
  it("finds Node and no neighbour of it, whatever the person installed", async () => {
    expect(await run("node -p 6*7")).toBe("42");
    expect(await run('for f in "$(dirname "$(command -v node)")"/*; do basename "$f"; done')).toBe(
      "node",
    );
  });
});
