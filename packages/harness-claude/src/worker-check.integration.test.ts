import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { query, startup } from "@anthropic-ai/claude-agent-sdk";
import { examineWorkerEngine } from "@opensteer/harness/test-support/worker-engine-check";
import { describe, expect, it } from "vitest";
import { claudeWorkerEngine } from "./claude-driver.js";
import { inspectClaudeExecutable } from "./executable.js";

const environment = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() };

/**
 * The real engines against the stand-in, with no account: the one this repository pins, so a
 * pin that breaks the relay fails here before it is released, and the one
 * installed on this machine, when there is one.
 */
function pinnedClaude(): string | undefined {
  const require = createRequire(
    createRequire(import.meta.url).resolve("@anthropic-ai/claude-agent-sdk"),
  );
  try {
    const name = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
    return join(dirname(require.resolve(`${name}/package.json`)), "claude");
  } catch {
    return undefined;
  }
}

describe.skipIf(process.platform === "win32")("real Claude Code through the relay", () => {
  const real = async (executable: string) => {
    const inspected = await inspectClaudeExecutable(executable, environment);
    return inspected.status === "available" ? inspected : undefined;
  };
  const passes = async (installed: { executable: string; version: string }) => {
    const { finding, notes, unfinished } = await examineWorkerEngine(
      claudeWorkerEngine({ sdk: { query, startup } }, { ...installed, environment }),
    );
    expect({ finding, unfinished }).toEqual({
      finding: { outcome: "passed" },
      unfinished: undefined,
    });
    // Only a computer that workers serve has its renewal examined; CI's is one.
    expect(notes.stage).toBe(
      process.platform === "darwin" ? "finishing its turn" : "renewing a sign-in",
    );
    // Nothing but the relay is asked for anything.
    expect([...notes.otherHosts]).toEqual([]);
  };

  it("runs the pinned engine through the relay", async () => {
    const executable = pinnedClaude();
    const engine = executable ? await real(executable) : undefined;
    if (!engine) throw new Error("The pinned Claude Code is missing; run pnpm install");
    await passes(engine);
  });

  it("runs the installed engine through the relay", async (context) => {
    const engine = await real(process.env.OPENSTEER_CLAUDE_EXECUTABLE ?? "claude");
    if (!engine) return context.skip();
    await passes(engine);
  });
});
