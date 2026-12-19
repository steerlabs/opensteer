import { accessCopy } from "@opensteer/client/access";
import {
  agentAskAnswers,
  deviceUseQuestion,
  mutationIdempotencyKey,
  requestDecision,
} from "@opensteer/client/host";
import { useState } from "react";
import type { Request } from "@opensteer/core";
import { answerDeviceAccessRequest } from "@opensteer/client/computers";
import { outcomeWords, runAction } from "./use-action.js";
import { ActionNote } from "./action-rows.js";
import { useShell } from "./app-shell.js";
import { capabilityName } from "./devices/device-access.js";

export { turnOnDeviceAccess } from "@opensteer/client/computers";

export function deviceAccessRequestTitle(payload: {
  readonly access: string;
  readonly machineName: string;
}): string {
  return deviceUseQuestion(capabilityName(payload.access), payload.machineName);
}

/**
 * An agent asking for a capability that is off on one device. A permission the device's own system
 * still keeps off is a question of its own, asked when the task runs into it.
 */
export function ThreadDeviceAccessAction({
  disabled = false,
  request,
}: {
  readonly disabled?: boolean;
  readonly request: Request;
}) {
  const { hostClient } = useShell();
  const [pending, setPending] = useState<"on" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  if (request.payload.kind !== "device.access")
    return <ActionNote alert>This device request is invalid.</ActionNote>;

  async function turnOn() {
    if (pending || disabled) return;
    setPending("on");
    setError(null);
    const outcome = await runAction(hostClient, {
      label: "turn this on",
      done: "turned on",
      happened: "this turned on",
      execute: () => answerDeviceAccessRequest(hostClient, request, "fulfilled"),
    });
    if (outcome.kind !== "confirmed") setError(outcomeWords(outcome));
    setPending(null);
  }

  async function decline() {
    if (pending || disabled) return;
    setPending("decline");
    setError(null);
    const outcome = await runAction(hostClient, {
      label: "send your answer",
      done: "sent",
      happened: "your answer was sent",
      execute: () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
          ...requestDecision(request),
          response: { kind: "external", value: { decision: "declined" } },
          type: "request.respond",
        }),
    });
    if (outcome.kind !== "confirmed") {
      setError(outcomeWords(outcome));
      setPending(null);
    }
  }

  return (
    <>
      <div className="action-buttons">
        <button
          className="btn"
          disabled={pending !== null || disabled}
          onClick={() => void decline()}
          type="button"
        >
          {agentAskAnswers.notNow}
        </button>
        <button
          className="btn btn--primary"
          disabled={pending !== null || disabled}
          onClick={() => void turnOn()}
          type="button"
        >
          {pending === "on" ? agentAskAnswers.allowing : accessCopy.always}
        </button>
      </div>
      {error ? <ActionNote alert>{error}</ActionNote> : null}
    </>
  );
}
