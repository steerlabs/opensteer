import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { packagedCodexExecutable } from "./executable.js";
import {
  assertCodexFeatureBoundary,
  codexFeatureBoundaryArgs,
  codexTitleFeatureBoundary,
} from "./features.js";
import { CodexStdioClient, codexTransportDefaults } from "./process.js";

/**
 * Drives the packaged Codex itself, because every way a background-text
 * thread's boundary fails is a fact about a real release: the person's own
 * configuration turns a tool back on, another feature keeps one on, or a
 * release refuses a listed feature through `-c`.
 */
describe("packaged Codex background-text feature boundary", () => {
  const directories: string[] = [];
  const launch = { arguments: [], executable: packagedCodexExecutable() };

  afterEach(async () => {
    await Promise.all(
      directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
    );
  });

  async function startCodex(appServerArgs: readonly string[]): Promise<CodexStdioClient> {
    const home = await mkdtemp(join(tmpdir(), "opensteer-codex-boundary-"));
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
    await client.request("initialize", {
      capabilities: { experimentalApi: true },
      clientInfo: { name: "opensteer", title: "Opensteer", version: "0.0.0" },
    });
    await client.notify("initialized", {});
    return client;
  }

  it("runs a shipped title thread with its shell tools off and the exact boundary held", async () => {
    const boundary = await codexTitleFeatureBoundary(launch);
    const client = await startCodex(codexFeatureBoundaryArgs(boundary, "exact"));
    try {
      await assertCodexFeatureBoundary(client, boundary, codexTransportDefaults.requestTimeoutMs);
      expect(boundary.shell_tool).toBe(false);
      expect(boundary.plugins).toBe(false);
    } finally {
      await client.close();
    }
  });

  it("reports a missing executable instead of starting without a boundary", async () => {
    await expect(
      codexTitleFeatureBoundary({ arguments: [], executable: join(tmpdir(), "missing-codex") }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("refuses a title thread whose tools the person's configuration keeps on", async () => {
    const boundary = await codexTitleFeatureBoundary(launch, "invariants");
    const client = await startCodex([]);
    try {
      await expect(
        assertCodexFeatureBoundary(
          client,
          boundary,
          codexTransportDefaults.requestTimeoutMs,
          "invariants",
        ),
      ).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("plugins") });
    } finally {
      await client.close();
    }
  });

  it("disables shell and blocked tools in ambient title mode", async () => {
    const boundary = await codexTitleFeatureBoundary(launch, "invariants");
    const client = await startCodex(codexFeatureBoundaryArgs(boundary, "invariants"));
    try {
      await assertCodexFeatureBoundary(
        client,
        boundary,
        codexTransportDefaults.requestTimeoutMs,
        "invariants",
      );
      expect(boundary.shell_tool).toBe(false);
      expect(boundary.plugins).toBe(false);
    } finally {
      await client.close();
    }
  });
});

describe("Codex feature boundary arguments", () => {
  const boundary = { "guardianv3.shadow_enabled": false, plugins: false, shell_tool: true };

  it("names each feature of a shipped release with its own flag", () => {
    expect(codexFeatureBoundaryArgs(boundary, "exact")).toEqual([
      "--disable",
      "guardianv3.shadow_enabled",
      "--disable",
      "plugins",
      "--enable",
      "shell_tool",
    ]);
  });

  it("bounds a person's own CLI with one table its older releases read without validating", () => {
    expect(codexFeatureBoundaryArgs(boundary, "invariants")).toEqual([
      "-c",
      'features={"guardianv3.shadow_enabled"=false,"plugins"=false,"shell_tool"=true}',
    ]);
  });
});
