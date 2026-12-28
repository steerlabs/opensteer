import { useWebAnswer } from "./answer-place.js";
import { agentAskAnswers } from "@opensteer/client/host";
import {
  DeviceIdSchema,
  isDeviceNeedMet,
  type DeviceNeedEvaluationState,
  type Request,
  type RequestSettlement,
} from "@opensteer/core";
import {
  finishOn,
  goesOnWhenAwake,
  mutationIdempotencyKey,
  removedDeviceForId,
  removedDeviceLabel,
  requestDecision,
  turnOnLabel,
} from "@opensteer/client/host";
import type { MachineSummary } from "@opensteer/protocol";
import { useState } from "react";
import { ActionNote } from "./action-rows.js";
import { useShell } from "./app-shell.js";
import { useIsHere, useTurnOn } from "./devices/device-permissions.js";
import { outcomeWords, runAction } from "./use-action.js";

function evaluationStateForMachine(machine: MachineSummary): DeviceNeedEvaluationState {
  return {
    deviceId: DeviceIdSchema.parse(machine.id),
    online: machine.status === "online",
    asleep: machine.asleepSince !== null && machine.asleepSince !== undefined,
    facts: machine.facts ?? null,
    runtimeVersion: machine.facts?.runtimeVersion ?? null,
    updateRequired: machine.status === "needs-update",
  };
}

/**
 * What a task needs of a device: answered here, or on that device when only it can. Opensteer sees
 * each one settle for itself, so the task goes on without another press.
 */
export function UnifiedRequestAction({
  disabled = false,
  request,
  settlement,
}: {
  readonly disabled?: boolean;
  readonly request: Request;
  readonly settlement: RequestSettlement;
}) {
  const { hostClient, snapshot } = useShell();
  const isHere = useIsHere();
  const turnOn = useTurnOn();
  const [declining, setDeclining] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const delay = useWebAnswer(request);
  async function decline() {
    const reviewed = delay.read();
    if (!reviewed || declining || disabled) return;
    setDeclining(true);
    setError(null);
    const outcome = await runAction(hostClient, {
      label: "send your answer",
      done: "sent",
      happened: "your answer was sent",
      execute: () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
          ...requestDecision(reviewed),
          response: { kind: "external", value: { decision: "declined" } },
          type: "request.respond",
        }),
    });
    if (outcome.kind !== "confirmed") setError(outcomeWords(outcome));
    setDeclining(false);
  }

  const deviceId = settlement.deviceId ?? null;
  const machine = deviceId ? snapshot.machines.find((entry) => entry.id === deviceId) : undefined;
  const removedDevice =
    !machine && deviceId ? removedDeviceForId(deviceId, snapshot.removedDevices) : null;
  const deviceName = removedDevice
    ? removedDeviceLabel(removedDevice.name)
    : (settlement.deviceName ?? "this device");
  const evalState = machine ? evaluationStateForMachine(machine) : null;
  const needs = settlement.needs ?? [];
  const onThisDevice = isHere(deviceId);
  const unmet = needs.filter((need) => !evalState || !isDeviceNeedMet(need, evalState));
  const switches = unmet.filter((need) => need.kind === "os-permission");
  // One Turn on is for one app in System Settings: Opensteer, or one plugin.
  const plugin = switches[0]?.plugin?.bundleId;
  const permissions = switches
    .filter((need) => need.plugin?.bundleId === plugin)
    .map((need) => need.permission);
  const update = unmet.find((need) => need.kind === "update");
  const note = unmet.some((need) => need.kind === "awake")
    ? goesOnWhenAwake
    : update
      ? `Update Opensteer on ${update.deviceName}.`
      : !onThisDevice && unmet.length > 0
        ? finishOn(deviceName)
        : null;

  return (
    <div className="unified-ask">
      {note ? <ActionNote>{note}</ActionNote> : null}

      <div {...delay.bind} className="action-buttons">
        <button
          className="btn"
          disabled={disabled || declining}
          onClick={() => void decline()}
          type="button"
        >
          {declining ? agentAskAnswers.notNowBusy : agentAskAnswers.notNow}
        </button>
        {permissions.length > 0 && onThisDevice ? (
          <button
            className="btn btn--primary"
            disabled={disabled || declining}
            onClick={() => turnOn(permissions, plugin)}
            type="button"
          >
            {turnOnLabel}
          </button>
        ) : null}
      </div>
      {error ? <ActionNote alert>{error}</ActionNote> : null}
    </div>
  );
}
