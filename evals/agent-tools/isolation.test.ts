import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { isolate } from "./isolation.js";

let home: string;
let sample: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "eval-login-"));
  sample = await mkdtemp(join(tmpdir(), "eval-sample-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", home);
  vi.stubEnv("CODEX_HOME", home);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all([home, sample].map((path) => rm(path, { force: true, recursive: true })));
});

async function copied(engine: "claude" | "codex", file: string, login: unknown): Promise<unknown> {
  await writeFile(join(home, file), JSON.stringify(login));
  const { providerHome } = await isolate(sample, engine, new AbortController().signal);
  return JSON.parse(await readFile(join(providerHome, file), "utf8"));
}

it("gives a sample a Claude login that cannot renew itself, nor those of its MCP servers", async () => {
  const claudeAiOauth = { accessToken: "a", expiresAt: Date.now() + 60_000, refreshToken: "r" };
  const mcpOAuth = { docs: { accessToken: "b", refreshToken: "s" } };
  expect(await copied("claude", ".credentials.json", { claudeAiOauth, mcpOAuth })).toEqual({
    claudeAiOauth: { ...claudeAiOauth, refreshToken: "" },
    mcpOAuth: { docs: { accessToken: "b", refreshToken: "" } },
  });
});

it("gives a sample a Codex login that cannot renew itself, in the shape Codex reads", async () => {
  const tokens = { access_token: "a", account_id: "acct", id_token: "i", refresh_token: "r" };
  // Codex refuses the whole file when the field is missing.
  expect(await copied("codex", "auth.json", { auth_mode: "chatgpt", tokens })).toEqual({
    auth_mode: "chatgpt",
    tokens: { ...tokens, refresh_token: "" },
  });
});

it("says so when the Claude login has run out", async () => {
  const claudeAiOauth = { accessToken: "a", expiresAt: Date.now() - 1, refreshToken: "r" };
  await expect(copied("claude", ".credentials.json", { claudeAiOauth })).rejects.toThrow(
    /run out/u,
  );
});
