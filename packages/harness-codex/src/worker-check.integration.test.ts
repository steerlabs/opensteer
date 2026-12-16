import { tmpdir } from "node:os";
import { examineWorkerEngine } from "@opensteer/harness/test-support/worker-engine-check";
import { resolveCommand } from "@opensteer/shared/command";
import { describe, expect, it } from "vitest";
import { codexWorkerEngine } from "./codex-driver.js";
import { packagedCodexExecutable } from "./executable.js";
import { codexTransportDefaults } from "./process.js";

const environment = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: tmpdir() };

/**
 * The real engines against the stand-ins, with no account: the one this
 * repository pins, so a pin that breaks the sign-in fails here before it is
 * released, and the one installed on this machine, when there is one.
 */
describe.skipIf(process.platform === "win32")("real Codex on a lent sign-in", () => {
  const passes = async (executable: string, kind: "ambient" | "isolated") => {
    const engine = codexWorkerEngine({ executable, arguments: [] }, codexTransportDefaults, {
      environment,
      // Never read: an examination is given a home of its own.
      providerState: {
        kind,
        continuationKey: "test",
        providerHomeDirectory: kind === "isolated" ? "/nonexistent" : undefined,
        privateStateRoot: "/nonexistent",
        store: { id: "test", directory: "/nonexistent" },
      },
    });
    const { finding, notes, unfinished } = await examineWorkerEngine(engine);
    expect({ finding, unfinished }).toEqual({
      finding: { outcome: "passed" },
      unfinished: undefined,
    });
    expect(notes.version).toBe(await engine.version());
  };

  it("lends the pinned engine a sign-in and renews it", () =>
    passes(packagedCodexExecutable(), "isolated"));

  it("lends the installed engine a sign-in and renews it", async (context) => {
    const executable = resolveCommand(process.env.OPENSTEER_CODEX_EXECUTABLE ?? "codex", {
      cwd: process.cwd(),
      environment,
      platform: process.platform === "darwin" ? "darwin" : "linux",
    })?.path;
    if (!executable) return context.skip();
    await passes(executable, "ambient");
  });
});
