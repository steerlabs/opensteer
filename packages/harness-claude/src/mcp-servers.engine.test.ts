import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessInspectionContext } from "@opensteer/harness";
import { startOauthMcpServer } from "@opensteer/harness/test-support/oauth-mcp-server";
import { afterEach, expect, it } from "vitest";
import { ClaudeHarnessDriver, claudeAgentSdk } from "./claude-driver.js";

/**
 * Claude Code itself, in a temporary home, against a service's MCP server on this computer: no
 * account, Keychain or configuration of the person's is read or written.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const service = await startOauthMcpServer();
  cleanups.push(() => service.close());
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-claude-servers-")));
  cleanups.push(() => rm(root, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 }));
  const config = join(root, ".claude");
  const bin = join(root, "bin");
  await Promise.all([mkdir(config), mkdir(bin)]);
  // macOS has no Keychain for a temporary home. Refused one, Claude keeps sign-ins in its file.
  await writeFile(join(bin, "security"), "#!/bin/sh\nexit 44\n");
  await chmod(join(bin, "security"), 0o755);
  const started = join(root, "left-out-started");
  await writeFile(
    join(config, ".claude.json"),
    JSON.stringify({
      mcpServers: {
        broken: { args: ["-e", "process.exit(1)"], command: process.execPath },
        "left-out": {
          args: ["-e", `require("fs").writeFileSync(${JSON.stringify(started)}, "")`],
          command: process.execPath,
        },
        service: { type: "http", url: service.url },
      },
    }),
  );
  const sdk = await realpath(fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk")));
  const executable = join(
    dirname(dirname(sdk)),
    `claude-agent-sdk-${process.platform}-${process.arch}`,
    process.platform === "win32" ? "claude.exe" : "claude",
  );
  const driver = new ClaudeHarnessDriver({ executable, sdk: claudeAgentSdk });
  const context = (): HarnessInspectionContext => ({
    config: {},
    environment: {
      ANTHROPIC_API_KEY: "sk-ant-local-stub",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
      CLAUDE_CONFIG_DIR: config,
      HOME: root,
      PATH: [bin, process.env.PATH ?? "/usr/bin:/bin"].join(delimiter),
    },
    providerState: {
      continuationKey: root,
      kind: "ambient",
      privateStateRoot: root,
      providerHomeDirectory: undefined,
      store: { directory: root, id: "mcp-servers" },
    },
    signal: AbortSignal.timeout(120_000),
    sourceId: "anthropic",
    workingDirectory: root,
  });
  const list = async (off: readonly string[] = []) =>
    Object.fromEntries(
      (await driver.mcpServers.list(context(), off)).map(({ name, status }) => [name, status]),
    );
  return { context, driver, list, service, started };
}

it("lists every server with what it needs, and starts none that is turned off", async () => {
  const { list, started } = await setup();
  expect(await list(["left-out"])).toEqual({
    broken: "failed",
    "left-out": "off",
    service: "sign-in",
  });
  await expect(readFile(started)).rejects.toThrow();
  // On again, it starts; this one is no MCP server, so it fails.
  expect(await list()).toMatchObject({ "left-out": "failed" });
  await readFile(started);
}, 240_000);

it("ends a sign-in the service refuses, and lets the person start another", async () => {
  const { context, driver, list, service } = await setup();
  const started = await driver.mcpServers.signIn(context(), "service");
  if (started.status !== "pending" || started.challenge.kind !== "browser-code")
    throw new Error("The engine did not ask for a browser");
  const { callbackUrl } = await service.approve(started.challenge.authorizationUrl);
  await started.submit!(callbackUrl.replace(/code=[^&]+/u, "error=access_denied"));
  expect(await started.result).toMatchObject({ status: "failed" });
  expect(await list()).toMatchObject({ service: "sign-in" });
}, 240_000);

it.for(["a browser on this computer", "an address pasted on another device"])(
  "signs in through %s, once and for every later start",
  { timeout: 240_000 },
  async (way) => {
    const { context, driver, list, service } = await setup();
    const started = await driver.mcpServers.signIn(context(), "service");
    if (started.status !== "pending" || started.challenge.kind !== "browser-code")
      throw new Error("Claude did not ask for a browser");
    const { callbackUrl } = await service.approve(started.challenge.authorizationUrl);
    if (way.startsWith("a browser")) expect(await service.visit(callbackUrl)).toBe(200);
    else await started.submit!(callbackUrl);
    expect(await started.result).toEqual({ status: "ready" });
    expect(await list()).toMatchObject({ service: "on" });
    expect(await driver.mcpServers.signIn(context(), "service")).toEqual({ status: "ready" });
  },
);
