import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { isolate } from "./isolation.js";

const temporaryDirectories: string[] = [];
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const originalCodexHome = process.env.CODEX_HOME;

afterEach(async () => {
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
  else process.env.CODEX_HOME = originalCodexHome;
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

async function makeTempDir(prefix: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

describe("eval isolation credentials", () => {
  it("strips rotating refreshToken from copied Claude credentials and keeps accessToken", async () => {
    const sourceHome = await makeTempDir("eval-claude-src-");
    const sampleRoot = await makeTempDir("eval-claude-sample-");
    process.env.CLAUDE_CONFIG_DIR = sourceHome;
    await writeFile(
      join(sourceHome, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-live-access",
          refreshToken: "sk-ant-ort01-single-use-refresh",
          expiresAt: Date.now() + 60 * 60_000,
          scopes: ["user:inference"],
          subscriptionType: "max",
        },
      }),
      { mode: 0o600 },
    );

    const isolated = await isolate(sampleRoot, "claude", new AbortController().signal);
    const copied = JSON.parse(
      await readFile(join(isolated.providerHome, ".credentials.json"), "utf8"),
    ) as { claudeAiOauth: Record<string, unknown> };

    expect(copied.claudeAiOauth.accessToken).toBe("sk-ant-oat01-live-access");
    expect(copied.claudeAiOauth.subscriptionType).toBe("max");
    expect(copied.claudeAiOauth).not.toHaveProperty("refreshToken");
    expect(copied.claudeAiOauth).not.toHaveProperty("refresh_token");
  });

  it("refuses expired Claude credentials instead of copying a refresh token into parallel workers", async () => {
    const sourceHome = await makeTempDir("eval-claude-expired-");
    const sampleRoot = await makeTempDir("eval-claude-sample-");
    process.env.CLAUDE_CONFIG_DIR = sourceHome;
    await writeFile(
      join(sourceHome, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "sk-ant-oat01-expired",
          refreshToken: "sk-ant-ort01-single-use-refresh",
          expiresAt: Date.now() - 60_000,
        },
      }),
      { mode: 0o600 },
    );

    await expect(isolate(sampleRoot, "claude", new AbortController().signal)).rejects.toThrow(
      /expired|refresh/i,
    );
  });

  it("strips rotating refresh_token from copied Codex auth.json and keeps access_token", async () => {
    const sourceHome = await makeTempDir("eval-codex-src-");
    const sampleRoot = await makeTempDir("eval-codex-sample-");
    await mkdir(sourceHome, { recursive: true });
    process.env.CODEX_HOME = sourceHome;
    await writeFile(
      join(sourceHome, "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          access_token: "codex-live-access",
          refresh_token: "codex-single-use-refresh",
          id_token: "codex-id-token",
          account_id: "acct_123",
        },
      }),
      { mode: 0o600 },
    );

    const isolated = await isolate(sampleRoot, "codex", new AbortController().signal);
    const copied = JSON.parse(await readFile(join(isolated.providerHome, "auth.json"), "utf8")) as {
      tokens: Record<string, unknown>;
    };

    expect(copied.tokens.access_token).toBe("codex-live-access");
    expect(copied.tokens.account_id).toBe("acct_123");
    expect(copied.tokens).not.toHaveProperty("refresh_token");
    expect(copied.tokens).not.toHaveProperty("refreshToken");
  });
});
