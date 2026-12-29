import { isRaisedBeforeEffect } from "@opensteer/core";
import { expect, it } from "vitest";
import { isConfirmedCommandFailure } from "../../commands/command-effect.js";
import {
  pluginComputerStoppedMessage,
  pluginComputerStoppedReason,
  PluginServiceError,
} from "../engine-protocol.js";
import { hostError } from "./sandbox-part.js";

it.each([
  "ScheduleConflict",
  "ScheduleNotFound",
  "AccountFieldsInvalid",
  "AppWebhooksActive",
  "AppWorkflowsActive",
])("confirms the engine refusal %s", (tag) => {
  expect.assertions(1);
  try {
    hostError(new PluginServiceError("engine", "Plugin engine operation failed", tag));
  } catch (error) {
    expect(isConfirmedCommandFailure(error)).toBe(true);
  }
});

it.each([
  ["engine", "AppVersionChanged"],
  ["engine", "VersionBuildFailed"],
  ["engine", "StorageError"],
  ["unavailable", undefined],
  ["cancelled", undefined],
  ["interrupted", undefined],
] as const)("leaves the outcome uncertain for %s (%s)", (code, tag) => {
  expect.assertions(2);
  try {
    hostError(new PluginServiceError(code, "The engine did not return an outcome.", tag));
  } catch (error) {
    expect(isConfirmedCommandFailure(error)).toBe(false);
    expect(isRaisedBeforeEffect(error)).toBe(false);
  }
});

it("maps a stopped-computer engine refusal before effect with reason computer-stopped", () => {
  expect.assertions(2);
  try {
    hostError(
      new PluginServiceError(
        "unavailable",
        pluginComputerStoppedMessage,
        pluginComputerStoppedReason,
      ),
    );
  } catch (error) {
    expect(isRaisedBeforeEffect(error)).toBe(true);
    expect(error).toMatchObject({
      code: "conflict",
      reason: "computer-stopped",
      message: pluginComputerStoppedMessage,
      retryable: false,
    });
  }
});
