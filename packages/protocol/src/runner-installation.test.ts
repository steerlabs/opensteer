import { describe, expect, it } from "vitest";
import { hostApi } from "./host-api.js";
import { commandDoneWords, commandSentence } from "./command-words.js";
import { RunnerCommandSchema, RunnerHarnessDriverSchema } from "./runner.js";

describe("runner installed-engine compatibility", () => {
  it("accepts an old Runner advertisement without installation maintenance", () => {
    expect(
      RunnerHarnessDriverSchema.parse({
        accessModes: ["full-access"],
        driverKind: "codex",
        readiness: "runtime-check",
        sources: [
          {
            kind: "first-party",
            label: "OpenAI",
            quota: "none",
            sourceId: "openai",
            stateKinds: ["ambient"],
          },
        ],
      }),
    ).not.toHaveProperty("installation");
  });

  it("keeps repair information on an unavailable driver", () => {
    expect(
      RunnerHarnessDriverSchema.parse({
        driverKind: "claude",
        installation: {
          latestVersion: "2.1.316",
          scope: "all",
          update: "available",
          version: "2.1.200",
        },
        readiness: "unavailable",
        reason: "Claude Code is too old",
      }).installation,
    ).toMatchObject({ update: "available", version: "2.1.200" });
  });

  it.each([
    [{}, "Update an AI engine", "updated an AI engine"],
    [
      { automaticUpdates: true },
      "Turn on automatic updates for an AI engine",
      "turned on automatic updates for an AI engine",
    ],
    [
      { automaticUpdates: false },
      "Turn off automatic updates for an AI engine",
      "turned off automatic updates for an AI engine",
    ],
  ] as const)("keeps %j distinct from the other update actions", (setting, title, activity) => {
    const update = {
      driverKind: "codex",
      environmentId: "env_00000000-0000-4000-8000-000000000001",
      type: "harness.update",
      ...setting,
    };
    const request = { ...update, idempotencyKey: "update-codex" };
    const parsed = hostApi["commands.dispatch"].payload.parse(request);
    expect(parsed).toStrictEqual(request);
    expect(commandSentence(parsed, () => "Codex")).toBe(`${title}: Codex`);
    expect(commandDoneWords(parsed)).toBe(activity);
    const dispatched = {
      ...update,
      commandId: "cmd_00000000-0000-4000-8000-000000000002",
      correlationId: "update-codex",
    };
    expect(RunnerCommandSchema.parse(dispatched)).toStrictEqual(dispatched);
  });
});
