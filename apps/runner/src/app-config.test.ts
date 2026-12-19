import { access } from "node:fs/promises";
import {
  harnessExecutableEnvironmentVariable,
  harnessKindRecord,
  harnessKinds,
  shippedHarnessCatalogEntry,
  shippedHarnessKinds,
} from "@opensteer/core";
import { describe, expect, it } from "vitest";
import {
  consumeRunnerApplicationConfig,
  parseAgentExecutionConfig,
  parseRunnerApplicationConfig,
  runnerAgentsRunningSentinel,
} from "./app-config.js";

describe("Runner application configuration", () => {
  it("defaults to existing packaged harness executables", async () => {
    const { harnessExecutables } = parseAgentExecutionConfig({});
    for (const kind of shippedHarnessKinds) {
      await expect(access(harnessExecutables[kind])).resolves.toBeUndefined();
    }
  });

  it("accepts absolute harness executable paths from the environment", () => {
    const named = Object.fromEntries(
      harnessKinds.map((kind) => [
        harnessExecutableEnvironmentVariable(kind),
        `/opt/opensteer/bin/${kind}`,
      ]),
    );

    expect(parseAgentExecutionConfig(named).harnessExecutables).toEqual(
      harnessKindRecord((kind) => {
        const shape = shippedHarnessCatalogEntry(kind).runtime.shape;
        return shape === "downloaded" || shape === "sdk" ? "" : `/opt/opensteer/bin/${kind}`;
      }),
    );
    for (const kind of harnessKinds) {
      const variable = harnessExecutableEnvironmentVariable(kind);
      const shape = shippedHarnessCatalogEntry(kind).runtime.shape;
      if (shape === "downloaded" || shape === "sdk") {
        expect(
          parseAgentExecutionConfig({ [variable]: "relative-path" }).harnessExecutables[kind],
        ).toBe("");
        continue;
      }
      expect(() => parseAgentExecutionConfig({ [variable]: kind })).toThrow(
        new RegExp(`${variable} must be an absolute path`, "u"),
      );
    }
  });

  it("enables workspace behavior only on a deliberately configured Runner", () => {
    expect(parseRunnerApplicationConfig({})).not.toHaveProperty("workspaceMode");
    const env = { OPENSTEER_RUNNER_WORKSPACE_MODE: "pcc" };
    expect(consumeRunnerApplicationConfig(env).workspaceMode).toBe("pcc");
    expect(env).toEqual({});
    expect(() =>
      parseRunnerApplicationConfig({ OPENSTEER_RUNNER_WORKSPACE_MODE: "unknown" }),
    ).toThrow();
  });

  it("scrubs legacy provider variables before any child can inherit them", () => {
    const environment: NodeJS.ProcessEnv = {
      OPENSTEER_NATIVE_MODEL: "provider-model",
      OPENSTEER_NATIVE_MODEL_API_KEY: "provider-secret-key",
      OPENSTEER_NATIVE_MODEL_API_KEY_FILE: "/run/secrets/provider-key",
      OPENSTEER_NATIVE_MODEL_BASE_URL: "https://models.example/v1",
      SAFE_CHILD_VALUE: "retained",
    };

    consumeRunnerApplicationConfig(environment);

    expect(environment).not.toHaveProperty("OPENSTEER_NATIVE_MODEL");
    expect(environment).not.toHaveProperty("OPENSTEER_NATIVE_MODEL_BASE_URL");
    expect(environment).not.toHaveProperty("OPENSTEER_NATIVE_MODEL_API_KEY");
    expect(environment).not.toHaveProperty("OPENSTEER_NATIVE_MODEL_API_KEY_FILE");
    expect(environment.SAFE_CHILD_VALUE).toBe("retained");
  });

  it("scrubs legacy provider variables even when configuration parsing fails", () => {
    const environment: NodeJS.ProcessEnv = {
      OPENSTEER_NATIVE_MODEL_API_KEY: "provider-secret-key",
      OPENSTEER_NATIVE_MODEL_API_KEY_FILE: "/run/secrets/provider-key",
    };

    environment.OPENSTEER_NATIVE_FS_HELPER = "relative-path";
    expect(() => consumeRunnerApplicationConfig(environment)).toThrow();
    expect(environment).not.toHaveProperty("OPENSTEER_NATIVE_MODEL_API_KEY");
    expect(environment).not.toHaveProperty("OPENSTEER_NATIVE_MODEL_API_KEY_FILE");
  });

  it("parses explicit local-stop env values and rejects empty string", () => {
    expect(parseRunnerApplicationConfig({}).agentsStoppedSince).toBeUndefined();
    expect(
      parseRunnerApplicationConfig({
        OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE: runnerAgentsRunningSentinel,
      }).agentsStoppedSince,
    ).toBeNull();
    const stoppedAt = "2026-12-05T14:00:00.000Z";
    expect(
      parseRunnerApplicationConfig({
        OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE: stoppedAt,
      }).agentsStoppedSince,
    ).toBe(stoppedAt);
    expect(() =>
      parseRunnerApplicationConfig({ OPENSTEER_RUNNER_AGENTS_STOPPED_SINCE: "" }),
    ).toThrow();
  });
});
