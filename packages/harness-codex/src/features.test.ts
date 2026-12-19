import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { initializeCodexClient } from "./app-server.js";
import { packagedCodexExecutable } from "./executable.js";
import {
  codexThreadRuntimeDefaults,
  codexTitleFeatureArgs,
  codexTitleFeatureArgument,
  codexTitleFeatureOverrides,
} from "./features.js";
import { CodexStdioClient } from "./process.js";

/**
 * Verifies the targeted feature override strategy against the packaged Codex
 * CLI without global `codex features list` / `experimentalFeature/list`
 * enumeration: new default-on or locked flags like `daemon_updates` never break
 * background-text or normal threads, while tool-exposing features stay off.
 */
describe("packaged Codex targeted feature overrides", () => {
  const directories: string[] = [];
  const launch = { arguments: [], executable: packagedCodexExecutable() };

  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
    );
  });

  async function startCodex(appServerArgs: readonly string[]): Promise<CodexStdioClient> {
    const home = await mkdtemp(join(tmpdir(), "opensteer-codex-features-"));
    directories.push(home);
    await writeFile(
      join(home, "config.toml"),
      "[features]\nmemories = true\nplugins = true\nshell_snapshot = false\n",
    );
    const client = await CodexStdioClient.start({
      appServerArgs,
      cwd: home,
      environment: { CODEX_HOME: home, HOME: home, PATH: process.env.PATH ?? "" },
      launch,
      onFailure: () => undefined,
      onMethodMessage: () => undefined,
      signal: new AbortController().signal,
    });
    await initializeCodexClient(client, {
      capabilities: { experimentalApi: true },
      clientInfo: { name: "opensteer", title: "Opensteer", version: "0.0.0" },
    });
    return client;
  }

  it("starts a background-text Codex process with targeted overrides without failing on default-on features like daemon_updates", async () => {
    const client = await startCodex(codexTitleFeatureArgs());
    try {
      const started = (await client.request("thread/start", {
        approvalPolicy: "never",
        baseInstructions: "Follow the prompt. Never use tools.",
        config: {
          developer_instructions: "",
          features: codexTitleFeatureOverrides,
          project_doc_max_bytes: 0,
          suppress_unstable_features_warning: true,
          "tools.update_plan.enabled": false,
          web_search: "disabled",
        },
        cwd: directories.at(-1)!,
        developerInstructions: "",
        dynamicTools: [],
        ephemeral: true,
        sandbox: "read-only",
      })) as { sandbox?: { type?: string }; thread?: { id?: string } };
      expect(started.sandbox?.type).toBe("readOnly");
      expect(started.thread?.id).toEqual(expect.any(String));
      expect(codexTitleFeatureOverrides.shell_tool).toBe(false);
      expect(codexTitleFeatureOverrides.plugins).toBe(false);
      expect("daemon_updates" in codexTitleFeatureOverrides).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("applies targeted thread runtime defaults including MCP startup grace and update_plan", () => {
    expect(codexThreadRuntimeDefaults).toEqual({
      "features.concurrent_reasoning_summaries": true,
      mcp_optional_startup_grace_ms: 10_000,
      suppress_unstable_features_warning: true,
      "tools.update_plan.enabled": true,
    });
  });
});

describe("Codex title feature override arguments", () => {
  it("encodes targeted overrides as one inline features table plus unstable-warning suppression", () => {
    const overrides = { "guardianv3.shadow_enabled": false, plugins: false, shell_tool: false };
    expect(codexTitleFeatureArgument(overrides)).toBe(
      'features={"guardianv3.shadow_enabled"=false,"plugins"=false,"shell_tool"=false}',
    );
    expect(codexTitleFeatureArgs(overrides)).toEqual([
      "-c",
      'features={"guardianv3.shadow_enabled"=false,"plugins"=false,"shell_tool"=false}',
      "-c",
      "suppress_unstable_features_warning=true",
    ]);
  });
});
