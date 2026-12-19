import { accessCopy } from "@opensteer/client/access";
import { agentAskAnswers } from "@opensteer/client/host";
import {
  DeviceIdSchema,
  RunnerIdSchema,
  desktopAppKey,
  isDeviceNeedMet,
  needPermission,
  type DeviceCapabilitySwitch,
  type DeviceNeed,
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
import { turnOnDeviceAccess } from "@opensteer/client/computers";
import { deviceAccess, isDevicePolicyCapability, type MachineSummary } from "@opensteer/protocol";
import { capabilityName } from "./devices/device-access.js";
import { useState } from "react";
import { ActionNote } from "./action-rows.js";
import { useShell } from "./app-shell.js";
import { useIsHere, useTurnOn } from "./devices/device-permissions.js";
import { Icon } from "./icon.js";
import { outcomeWords, runAction } from "./use-action.js";

function evaluationStateForMachine(machine: MachineSummary): DeviceNeedEvaluationState {
  const policy = machine.access?.policy;
  return {
    deviceId: DeviceIdSchema.parse(machine.id),
    online: machine.status === "online",
    asleep: machine.asleepSince !== null && machine.asleepSince !== undefined,
    switches: policy ? deviceAccess(policy) : { browser: false, apps: false, files: false },
    facts: machine.facts ?? null,
    appApprovalMode: machine.computerUse?.appApproval ?? null,
    runtimeVersion: machine.facts?.runtimeVersion ?? null,
    updateRequired: machine.status === "needs-update",
  };
}

/** What one app approval is busy under: a Mac app's bundle id, or another app's key. */
function appNeedKey(need: Extract<DeviceNeed, { kind: "app-approval" }>): string {
  return `app:${need.bundleId ?? need.appKey ?? need.appName}`;
}

/**
 * The Windows or Linux app an ask for `appKey` names, read from the ask's own request: only the
 * request that carries the full identity can ask the Home to allow it in one tap.
 */
function desktopAppOfRequest(request: Request, appKey: string) {
  const payload = request.payload;
  if (payload.kind !== "computer.app.access" || !payload.desktopApp) return undefined;
  return desktopAppKey(payload.desktopApp) === appKey ? payload.desktopApp : undefined;
}

/** The needs a person answers one by one. The rest are the ask itself, which its title says. */
type ListedNeed = Extract<DeviceNeed, { kind: "switch" | "app-approval" | "update" }>;

function isListed(need: DeviceNeed): need is ListedNeed {
  return need.kind === "switch" || need.kind === "app-approval" || need.kind === "update";
}

function needLabel(need: ListedNeed): string {
  switch (need.kind) {
    case "switch":
      return `Turn on ${capabilityName(need.capability)}`;
    case "app-approval":
      return `Allow ${need.appName}`;
    case "update":
      return `Update Opensteer on ${need.deviceName}`;
  }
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
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function decline() {
    if (busyKey || disabled) return;
    setBusyKey("decline");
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
    if (outcome.kind !== "confirmed") setError(outcomeWords(outcome));
    setBusyKey(null);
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
  const permissions = unmet.flatMap((need) =>
    need.kind === "os-permission" ? [needPermission(need)] : [],
  );
  const listed = needs.filter(isListed);
  const note = unmet.some((need) => need.kind === "awake")
    ? goesOnWhenAwake
    : !onThisDevice &&
        unmet.some((need) => need.settledOn === "device" && need.kind !== "app-approval")
      ? finishOn(deviceName)
      : null;

  async function turnOnSwitch(capability: DeviceCapabilitySwitch) {
    if (!deviceId || busyKey || disabled || !isDevicePolicyCapability(capability)) return;
    setBusyKey(`switch:${capability}`);
    setError(null);
    const outcome = await runAction(hostClient, {
      label: `turn on ${capabilityName(capability)}`,
      done: "turned on",
      happened: `${capabilityName(capability)} turned on`,
      execute: () => turnOnDeviceAccess(hostClient, deviceId, capability),
    });
    if (outcome.kind !== "confirmed") setError(outcomeWords(outcome));
    setBusyKey(null);
  }

  async function approveAppNeed(need: Extract<DeviceNeed, { kind: "app-approval" }>) {
    if (!deviceId || busyKey || disabled) return;
    const runnerId = RunnerIdSchema.safeParse(deviceId);
    if (!runnerId.success) return;
    // A Windows or Linux app is named by its opaque key, which the ask's own request carries
    // the full identity for; a Mac app by its bundle id, exactly as before.
    const desktopApp = need.appKey ? desktopAppOfRequest(request, need.appKey) : undefined;
    if (need.appKey && !desktopApp) {
      setError(`Allow ${need.appName} from ${deviceName} on the Computers page.`);
      return;
    }
    setBusyKey(appNeedKey(need));
    setError(null);
    const outcome = await runAction(hostClient, {
      label: `allow ${need.appName}`,
      done: `allowed ${need.appName}`,
      happened: `${need.appName} was allowed`,
      execute: async () => {
        const requested = await hostClient.dispatch({
          type: "integration.computer.setup.request",
          idempotencyKey: mutationIdempotencyKey(`app-allow:${request.id}:${need.appName}`),
          input: {
            kind: "app",
            runnerId: runnerId.data,
            definitionId: need.definitionId ?? "macos-app",
            app:
              !desktopApp && need.bundleId
                ? { bundleId: need.bundleId, displayName: need.appName, teamId: null }
                : null,
            ...(desktopApp ? { desktopApp } : {}),
            access: "read-write",
          },
        });
        if (
          requested.type === "integration.computer.setup.request" &&
          "request" in requested &&
          requested.request?.id
        ) {
          await hostClient.dispatch({
            type: "integration.computer.setup.respond",
            idempotencyKey: mutationIdempotencyKey(`app-allow-respond:${requested.request.id}`),
            setupRequestId: requested.request.id,
            decision: "allow",
          });
        }
      },
    });
    if (outcome.kind !== "confirmed") setError(outcomeWords(outcome));
    setBusyKey(null);
  }

  return (
    <div className="unified-ask">
      {listed.length > 0 ? (
        <ul className="unified-ask__checklist" role="list">
          {listed.map((need, index) => {
            const met = !unmet.includes(need);
            const key = `${need.kind}:${index}`;
            return (
              <li className={`unified-ask__row${met ? " unified-ask__row--met" : ""}`} key={key}>
                <span aria-hidden className="unified-ask__status">
                  <Icon name={met ? "check" : "lock"} />
                </span>
                <span className="unified-ask__label">{needLabel(need)}</span>
                {!met && need.kind === "switch" ? (
                  <button
                    className="btn btn--primary btn--small"
                    disabled={disabled || busyKey !== null}
                    onClick={() => void turnOnSwitch(need.capability)}
                    type="button"
                  >
                    {busyKey === `switch:${need.capability}`
                      ? agentAskAnswers.allowing
                      : accessCopy.always}
                  </button>
                ) : null}
                {!met && need.kind === "app-approval" ? (
                  <button
                    className="btn btn--primary btn--small"
                    disabled={disabled || busyKey !== null}
                    onClick={() => void approveAppNeed(need)}
                    type="button"
                  >
                    {busyKey === appNeedKey(need) ? agentAskAnswers.allowing : accessCopy.always}
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}

      {note ? <ActionNote>{note}</ActionNote> : null}

      <div className="action-buttons">
        <button
          className="btn"
          disabled={disabled || busyKey !== null}
          onClick={() => void decline()}
          type="button"
        >
          {busyKey === "decline" ? agentAskAnswers.notNowBusy : agentAskAnswers.notNow}
        </button>
        {permissions.length > 0 && onThisDevice ? (
          <button
            className="btn btn--primary"
            disabled={disabled || busyKey !== null}
            onClick={() => turnOn(permissions)}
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
