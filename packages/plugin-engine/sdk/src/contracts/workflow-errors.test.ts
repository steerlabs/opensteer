import { describe, expect, it } from "vitest";
import { WorkflowFailure } from "apps/contracts";
import {
  decodeWorkflowFailure,
  workflowFailureFinish,
  workflowFailureMessage,
} from "./workflow-errors.ts";

describe("how a failed run ends", () => {
  const refused = new WorkflowFailure({
    reason: "approval",
    retryable: false,
    message: "Stopped: the starter's access changed.",
  });

  it("ends with the failure's own reason and message, never a bare engine error", () => {
    expect(workflowFailureFinish(refused)).toEqual({
      ok: false,
      error: "approval",
      detail: { message: "Stopped: the starter's access changed." },
    });
  });

  it("keeps both across the native engine's error message", () => {
    const crossed = decodeWorkflowFailure(new Error(workflowFailureMessage(refused)));
    expect(workflowFailureFinish(crossed)).toEqual(workflowFailureFinish(refused));
  });

  it("says nothing for a retryable engine failure, which the native engine runs again", () => {
    expect(workflowFailureFinish(new WorkflowFailure({ reason: "engine", retryable: true }))).toBe(
      undefined,
    );
    expect(
      workflowFailureFinish(new WorkflowFailure({ reason: "engine", retryable: false })),
    ).toEqual({ ok: false, error: "engine" });
  });
});
