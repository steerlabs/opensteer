import { describe, expect, it, vi } from "vitest";
import { electronUtilityProcessFork } from "./local-runner-service.js";
import {
  RunnerWorkerPowerMessageSchema,
  RunnerWorkerSecretsMessageSchema,
  runnerWorkerSecretsMessage,
} from "./runner-worker-secrets.js";

describe("runner worker IPC messages", () => {
  it("parses the strict power sleeping message and rejects unknown fields", () => {
    expect(RunnerWorkerPowerMessageSchema.parse({ type: "runner.worker.power.sleeping" })).toEqual({
      type: "runner.worker.power.sleeping",
    });
    expect(RunnerWorkerPowerMessageSchema.parse({ type: "runner.worker.power.awake" })).toEqual({
      type: "runner.worker.power.awake",
    });
    expect(
      RunnerWorkerPowerMessageSchema.safeParse({
        type: "runner.worker.power.sleeping",
        extra: 1,
      }).success,
    ).toBe(false);
  });

  it("carries typed agentsStoppedSince over the bootstrap secrets message", () => {
    expect(
      RunnerWorkerSecretsMessageSchema.parse(
        runnerWorkerSecretsMessage({ TOKEN: "abc" }, { agentsStoppedSince: null }),
      ),
    ).toEqual({
      type: "runner.worker.secrets",
      secrets: { TOKEN: "abc" },
      agentsStoppedSince: null,
    });
    const at = "2026-12-05T14:00:00.000Z";
    expect(
      RunnerWorkerSecretsMessageSchema.parse(
        runnerWorkerSecretsMessage({ TOKEN: "abc" }, { agentsStoppedSince: at }),
      ),
    ).toEqual({
      type: "runner.worker.secrets",
      secrets: { TOKEN: "abc" },
      agentsStoppedSince: at,
    });
    expect(
      RunnerWorkerSecretsMessageSchema.safeParse({
        type: "runner.worker.secrets",
        secrets: {},
        agentsStoppedSince: "",
      }).success,
    ).toBe(false);
  });

  it("refuses empty OPENSTEER_* environment values on utilityProcess.fork while preserving shell vars", () => {
    const rawFork = vi.fn(() => ({}) as ReturnType<typeof import("electron").utilityProcess.fork>);
    const wrapped = electronUtilityProcessFork(rawFork);
    expect(() =>
      wrapped("/worker.js", [], {
        cwd: "/tmp",
        env: { OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE: "" },
        serviceName: "Opensteer",
        stdio: "pipe",
      }),
    ).toThrow(/OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE.*must not be empty/);
    expect(rawFork).not.toHaveBeenCalled();

    wrapped("/worker.js", [], {
      cwd: "/tmp",
      env: { OPENSTEER_MODE: "production", USER_EMPTY_SHELL_VAR: "" },
      serviceName: "Opensteer",
      stdio: "pipe",
    });
    expect(rawFork).toHaveBeenCalledOnce();
  });
});
