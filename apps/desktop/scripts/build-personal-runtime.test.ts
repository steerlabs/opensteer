import { createRequire } from "node:module";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { bundleNodeService, stageCursorSdkRuntime } from "./build-personal-runtime.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

describe("bundleNodeService", () => {
  it("keeps the page globals Browser Harness sends into pages", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "opensteer-harness-bundle-"));
    temporaryDirectories.push(directory);
    const script = path.join(directory, "browser-harness.mjs");
    await bundleNodeService(
      script,
      "browser-harness",
      fileURLToPath(new URL("../../runner/browser-harness/browser-harness.mjs", import.meta.url)),
    );
    const bundle = await readFile(script, "utf8");
    // Functions sent into a page run against its own globals; a bundler that
    // renames a same-named local makes them throw there (`document2 is not defined`).
    expect(bundle.match(/\b(?:document|window|location)\d+\b/gu)).toBeNull();
    // One other character doubles the memory its source holds (`asciiOutput`).
    expect(bundle).not.toMatch(/\P{ASCII}/u);
  });

  it("bundles the runner with @cursor/sdk external and stages a loadable Cursor SDK runtime", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "opensteer-runner-cursor-bundle-"));
    temporaryDirectories.push(directory);
    const runnerScript = path.join(directory, "services", "runner.mjs");
    await bundleNodeService(
      runnerScript,
      "runner",
      fileURLToPath(new URL("../../runner/src/main.ts", import.meta.url)),
    );
    const targetOs =
      process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux";
    const targetArch = process.arch === "arm64" ? "arm64" : "amd64";
    const staged = await stageCursorSdkRuntime(directory, targetOs, targetArch);
    expect(
      staged.some((entry) => entry.path === "services/node_modules/@cursor/sdk/package.json"),
    ).toBe(true);
    expect(staged.some((entry) => entry.path === "services/node_modules/zod/package.json")).toBe(
      true,
    );
    const sdkEsmPath = path.join(directory, "services/node_modules/@cursor/sdk/dist/esm/index.js");
    const sqliteEsmPath = path.join(
      directory,
      "services/node_modules/@cursor/sdk/dist/esm/sqlite.js",
    );
    const sdk = (await import(pathToFileURL(sdkEsmPath).href)) as Record<string, unknown>;
    const sqlite = (await import(pathToFileURL(sqliteEsmPath).href)) as Record<string, unknown>;
    expect(typeof sdk.Cursor).toBe("function");
    expect(typeof sdk.Agent).toBe("function");
    expect(typeof sqlite.SqliteLocalAgentStore).toBe("function");
    const requireFromRunner = createRequire(runnerScript);
    expect(typeof (requireFromRunner(sdkEsmPath) as Record<string, unknown>).Cursor).toBe(
      "function",
    );
  });
});
