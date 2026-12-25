import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HarnessInspectionContext } from "@opensteer/harness";
import { startOauthMcpServer } from "@opensteer/harness/test-support/oauth-mcp-server";
import { afterEach, expect, it } from "vitest";
import { CodexHarnessDriver, packagedCodexExecutable } from "./index.js";

/**
 * The shipped Codex, in a temporary `CODEX_HOME`, against a service's MCP server on this computer:
 * no account, Keychain or configuration of the person's is read or written.
 */
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const service = await startOauthMcpServer();
  cleanups.push(() => service.close());
  const root = await realpath(await mkdtemp(join(tmpdir(), "opensteer-codex-servers-")));
  cleanups.push(() => rm(root, { force: true, maxRetries: 20, recursive: true, retryDelay: 100 }));
  const codexHome = join(root, ".codex");
  await mkdir(codexHome);
  const command = JSON.stringify(process.execPath);
  await writeFile(
    join(codexHome, "config.toml"),
    [
      // Never the computer's own Keychain.
      'mcp_oauth_credentials_store = "file"',
      "[mcp_servers.service]",
      `url = ${JSON.stringify(service.url)}`,
      "[mcp_servers.broken]",
      `command = ${command}`,
      'args = ["-e", "process.exit(1)"]',
      "[mcp_servers.left-out]",
      `command = ${command}`,
      'args = ["-e", "process.exit(1)"]',
      "[mcp_servers.off-in-codex]",
      `command = ${command}`,
      "enabled = false",
      "",
    ].join("\n"),
  );
  const driver = new CodexHarnessDriver({
    launch: {
      arguments: [],
      executable: process.env.OPENSTEER_CODEX_EXECUTABLE || packagedCodexExecutable(),
    },
  });
  const context = (): HarnessInspectionContext => ({
    config: {},
    environment: {
      CODEX_HOME: codexHome,
      HOME: root,
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      TMPDIR: root,
    },
    providerState: {
      continuationKey: root,
      kind: "ambient",
      privateStateRoot: root,
      providerHomeDirectory: undefined,
      store: { directory: codexHome, id: "mcp-servers" },
    },
    signal: AbortSignal.timeout(120_000),
    sourceId: "openai",
    workingDirectory: root,
  });
  const list = async (off: readonly string[] = []) =>
    Object.fromEntries(
      (await driver.mcpServers.list(context(), off)).map(({ name, status }) => [name, status]),
    );
  return { context, driver, list, service };
}

it("lists every server with what it needs, but none Codex itself turns off", async () => {
  const { list } = await setup();
  expect(await list(["left-out", "gone-from-the-configuration"])).toEqual({
    broken: "failed",
    "left-out": "off",
    service: "sign-in",
  });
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
      throw new Error("Codex did not ask for a browser");
    const { callbackUrl } = await service.approve(started.challenge.authorizationUrl);
    if (way.startsWith("a browser")) expect(await service.visit(callbackUrl)).toBe(200);
    else await started.submit!(callbackUrl);
    expect(await started.result).toEqual({ status: "ready" });
    expect(await list()).toMatchObject({ service: "on" });
  },
);
