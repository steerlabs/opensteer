import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { packagedCodexExecutable } from "./executable.js";
import {
  assertCodexFeatureBoundary,
  codexApprovedFeatures,
  codexBlockedFeatures,
  codexFeatureBoundary,
  codexFeatureBoundaryArgs,
  codexRequiredFeatures,
  codexTitleFeatureBoundary,
} from "./features.js";
import { CodexStdioClient, codexTransportDefaults } from "./process.js";

/**
 * Drives the packaged Codex itself, because every way this boundary fails is a
 * fact about a real release:
 *
 * - a release adds a feature, or turns one on by default, and a Run has it;
 * - the person's own configuration turns on a feature Opensteer never approved;
 * - the person's own configuration turns off a feature a Run relies on;
 * - another feature keeps one on that Opensteer asked to turn off;
 * - a feature name holds a dot, which a dotted `-c` path reads as a nested table;
 * - a release refuses a listed feature through `-c` (0.177 and later);
 * - the table cannot be read, and the Run starts at Codex's own defaults.
 */
describe("packaged Codex feature boundary", () => {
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

  it("runs with exactly the approved features on, whatever the person configured", async () => {
    const boundary = await codexFeatureBoundary(launch);
    const client = await startCodex(codexFeatureBoundaryArgs(boundary, "exact"));
    try {
      await assertCodexFeatureBoundary(client, boundary, codexTransportDefaults.requestTimeoutMs);
      const listed = (await client.request("experimentalFeature/list", {})) as {
        data: { name: string; stage: string; enabled: boolean }[];
      };
      const enabled = listed.data
        .filter((feature) => feature.stage !== "removed" && feature.enabled)
        .map((feature) => feature.name)
        .sort();
      expect(enabled).toEqual(
        Object.keys(boundary)
          .filter((name) => codexApprovedFeatures.has(name))
          .sort(),
      );
      expect(enabled).toContain("shell_snapshot");
      expect(enabled).toContain("image_generation");
      expect(enabled).not.toContain("plugins");
    } finally {
      await client.close();
    }
  });

  it("refuses a Codex whose features were not bounded", async () => {
    const boundary = await codexFeatureBoundary(launch);
    const client = await startCodex([]);
    try {
      await expect(
        assertCodexFeatureBoundary(client, boundary, codexTransportDefaults.requestTimeoutMs),
      ).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("plugins") });
    } finally {
      await client.close();
    }
  });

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
      codexFeatureBoundary({ arguments: [], executable: join(tmpdir(), "missing-codex") }),
    ).rejects.toMatchObject({ code: "not_found" });
  });

  it("enforces ambient invariants without failing on unlisted default-on features", async () => {
    const boundary = await codexFeatureBoundary(
      { arguments: [], executable: join(tmpdir(), "never-spawned-for-invariants") },
      "invariants",
    );
    const client = await startCodex(codexFeatureBoundaryArgs(boundary, "invariants"));
    try {
      await assertCodexFeatureBoundary(
        client,
        boundary,
        codexTransportDefaults.requestTimeoutMs,
        "invariants",
      );
      const listed = (await client.request("experimentalFeature/list", {})) as {
        data: { name: string; stage: string; enabled: boolean }[];
      };
      const byName = new Map(
        listed.data
          .filter((feature) => feature.stage !== "removed")
          .map((feature) => [feature.name, feature.enabled]),
      );
      for (const name of codexRequiredFeatures) {
        if (byName.has(name)) expect(byName.get(name)).toBe(true);
      }
      for (const name of codexBlockedFeatures) {
        if (byName.has(name)) expect(byName.get(name)).toBe(false);
      }
    } finally {
      await client.close();
    }
  });

  it("still refuses an ambient Codex whose blocked features stay enabled", async () => {
    const boundary = await codexFeatureBoundary(launch, "invariants");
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
