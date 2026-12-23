import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ResolvedSettings } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeAutoUnavailableNotice,
  isClaudeRemovalSafetyCheck,
  readClaudeModeLimits,
} from "./claude-modes.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-modes-"));
});
afterEach(() => rm(root, { force: true, recursive: true }));

const save = async (path: string, settings: unknown) => {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), JSON.stringify(settings));
};
const read = (resolve?: () => Promise<ResolvedSettings | undefined>) =>
  readClaudeModeLimits({
    claudeConfigDir: join(root, "home"),
    workspacePath: join(root, "work"),
    ...(resolve ? { resolve } : {}),
  });

describe("the modes Claude's settings turn off", () => {
  it("allows everything when no settings speak", async () => {
    expect(await read()).toEqual({ bypassDisabled: false });
    await writeFile(join(root, "home"), "not a folder");
    expect(await read(() => Promise.reject(new Error("no settings")))).toEqual({
      bypassDisabled: false,
    });
  });

  it("names the broadest owner that turns auto mode off", async () => {
    await save("work/.claude/settings.local.json", { disableAutoMode: "disable" });
    expect(await read()).toEqual({ autoDisabledBy: "project", bypassDisabled: false });
    await save("home/settings.json", { permissions: { disableAutoMode: "disable" } });
    expect((await read()).autoDisabledBy).toBe("user");
    await save("home/remote-settings.json", {
      permissions: { disableAutoMode: "disable", disableBypassPermissionsMode: "disable" },
    });
    expect(await read()).toEqual({ autoDisabledBy: "managed", bypassDisabled: true });
  });

  it("uses what the SDK merges from sources it alone can read", async () => {
    const settings = { permissions: { disableBypassPermissionsMode: "disable" } } as const;
    expect(
      await read(() =>
        Promise.resolve({
          effective: settings,
          provenance: {},
          sources: [{ settings: { disableAutoMode: "disable" }, source: "flag" }],
        } satisfies ResolvedSettings),
      ),
    ).toEqual({ autoDisabledBy: "other", bypassDisabled: true });
  });

  it("offers to change only a setting the person can change", () => {
    expect(claudeAutoUnavailableNotice("managed")).not.toContain("change the setting");
    expect(claudeAutoUnavailableNotice("user")).toContain("change the setting");
    expect(claudeAutoUnavailableNotice(undefined)).toContain("did not say why");
  });
});

it("recognizes Claude Code's removal check and nothing else", () => {
  expect(isClaudeRemovalSafetyCheck("Dangerous rm operation on /")).toBe(true);
  expect(isClaudeRemovalSafetyCheck("This shell -c script runs rm and could not be checked")).toBe(
    true,
  );
  expect(isClaudeRemovalSafetyCheck("This command requires approval")).toBe(false);
});
