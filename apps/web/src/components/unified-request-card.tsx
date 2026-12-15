import { agentAskAnswers } from "@opensteer/client/host";
import {
  DeviceIdSchema,
  DevicePermissionKeySchema,
  HarnessInstanceIdSchema,
  RunnerIdSchema,
  desktopAppKey,
  devicePermissionLabel,
  isDeviceNeedMet,
  type DeviceCapabilitySwitch,
  type DeviceNeed,
  type DeviceNeedEvaluationState,
  type DevicePermissionKey,
  type Request,
  type RequestSettlement,
} from "@opensteer/core";
import {
  mutationIdempotencyKey,
  removedDeviceForId,
  removedDeviceLabel,
  requestDecision,
  requestedSignIn,
} from "@opensteer/client/host";
import { turnOnDeviceAccess } from "@opensteer/client/computers";
import { deviceAccess, isDevicePolicyCapability, type MachineSummary } from "@opensteer/protocol";
import { capabilityName } from "./devices/device-access.js";
import { useState } from "react";
import { useNavigate } from "react-router";
import { ActionNote } from "./action-rows.js";
import { useShell } from "./app-shell.js";
import { useHereId } from "./computers/here.js";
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

function needLabel(need: DeviceNeed): string {
  switch (need.kind) {
    case "awake":
      return `Wake ${need.deviceName}`;
    case "switch":
      return `Turn on ${capabilityName(need.capability)}`;
    case "app-approval":
      return `Allow ${need.appName}`;
    case "os-permission":
      return `Allow ${devicePermissionLabel(need.permission)}`;
    case "update":
      return `Update Opensteer on ${need.deviceName}`;
  }
}

/**
 * Unified Request action body driven by `request.settlement` (`device-needs` and `home-auth`).
 * Renders live progress against `snapshot.machines`, inline controls where allowed from any
 * client, and crisp "Waiting for <Mac>" / "Finish on <Mac>" guidance for device-bound steps.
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
  const { desktopBridge, hostClient, placements, snapshot, openHarnessAuthentication } = useShell();
  const signIn = openHarnessAuthentication ? requestedSignIn(placements, settlement) : null;
  const navigate = useNavigate();
  const hereId = useHereId();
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

  async function switchEngine(harnessInstanceId: string, label: string) {
    if (busyKey || disabled) return;
    // Only a task runs on an engine; an ask with no task has none to switch.
    const threadId = request.originatingThreadId;
    if (threadId === null) return;
    const parsedId = HarnessInstanceIdSchema.safeParse(harnessInstanceId);
    const placement = parsedId.success
      ? placements.find((entry) => entry.harnessInstanceId === parsedId.data)
      : undefined;
    if (!parsedId.success || !placement) {
      setError(`Could not switch to ${label}.`);
      return;
    }
    setBusyKey(`engine:${harnessInstanceId}`);
    setError(null);
    const outcome = await runAction(hostClient, {
      label: `switch to ${label}`,
      done: `switched to ${label}`,
      happened: `switched to ${label}`,
      execute: () =>
        hostClient.dispatch({
          type: "thread.execution.update",
          idempotencyKey: mutationIdempotencyKey(`request-switch:${request.id}:${parsedId.data}`),
          threadId,
          harnessInstanceId: parsedId.data,
          modelSelection: placement.modelSelection,
        }),
    });
    if (outcome.kind !== "confirmed") setError(outcomeWords(outcome));
    setBusyKey(null);
  }

  async function restartApp() {
    if (busyKey || disabled) return;
    setBusyKey("relaunch");
    setError(null);
    try {
      if (desktopBridge?.relaunchApp) {
        await desktopBridge.relaunchApp();
      } else {
        setError("Quit and reopen Opensteer on this Mac to apply the permission.");
      }
    } catch {
      setError("Could not restart Opensteer.");
    } finally {
      setBusyKey(null);
    }
  }

  async function openSettingsPane(permission: DevicePermissionKey) {
    if (!desktopBridge || busyKey || disabled) return;
    setBusyKey(`perm:${permission}`);
    setError(null);
    try {
      if (desktopBridge.deviceAskOpenSettings) {
        const result = await desktopBridge.deviceAskOpenSettings({ permission });
        if (!result.opened) {
          setError(
            `Open System Settings → Privacy & Security → ${devicePermissionLabel(permission)}.`,
          );
        }
      } else if (permission === "full-disk-access") {
        await desktopBridge.requestFullDiskAccess();
      } else if (permission === "accessibility" || permission === "screen-recording") {
        await desktopBridge.computerUsePermissionsRequest({ pane: permission });
      } else {
        setError(
          `Open System Settings → Privacy & Security → ${devicePermissionLabel(permission)}.`,
        );
      }
    } catch {
      setError("Could not open System Settings.");
    } finally {
      setBusyKey(null);
    }
  }

  function signInToEngine() {
    if (signIn && openHarnessAuthentication)
      openHarnessAuthentication(signIn.placement, { request: signIn.request });
    else void navigate("/settings/ai");
  }

  async function runExternalAction() {
    const action = settlement.externalAction;
    if (!action || busyKey || disabled) return;
    switch (action.kind) {
      case "sign-in-engine":
        signInToEngine();
        return;
      case "restart-app":
        await restartApp();
        return;
      case "open-system-settings": {
        const pane = DevicePermissionKeySchema.safeParse(action.pane);
        if (pane.success) await openSettingsPane(pane.data);
        return;
      }
      case "open-url":
        if (action.url) {
          if (desktopBridge) {
            await desktopBridge.openExternalUrl({ url: action.url }).catch(() => undefined);
          } else {
            window.open(action.url, "_blank", "noopener,noreferrer");
          }
        }
        return;
    }
  }

  if (settlement.subjectKind === "home-auth") {
    const label = signIn?.label ?? settlement.externalAction?.label ?? "Sign in";
    const fallbacks = settlement.fallbackHarnesses ?? [];
    return (
      <div className="unified-ask">
        <ActionNote>
          {settlement.authReason === "usage-limit"
            ? "Your task paused because this AI account reached its usage limit. Sign in with another account or switch engines to keep going."
            : "Your task paused because this AI account needs sign-in. Once signed back in, the task resumes automatically."}
        </ActionNote>
        <div className="unified-ask__actions">
          <button
            className="btn btn--primary"
            disabled={disabled || busyKey !== null}
            onClick={signInToEngine}
            type="button"
          >
            {label}
          </button>
          {fallbacks.map((fallback) => (
            <button
              className="btn"
              disabled={disabled || busyKey !== null}
              key={fallback.harnessInstanceId}
              onClick={() => void switchEngine(fallback.harnessInstanceId, fallback.label)}
              type="button"
            >
              {busyKey === `engine:${fallback.harnessInstanceId}`
                ? `Switching to ${fallback.label}…`
                : `Use ${fallback.label}`}
            </button>
          ))}
          <button
            className="btn btn--ghost"
            disabled={disabled || busyKey !== null}
            onClick={() => void decline()}
            type="button"
          >
            {busyKey === "decline" ? "Dismissing…" : "Dismiss"}
          </button>
        </div>
        {error ? <ActionNote alert>{error}</ActionNote> : null}
      </div>
    );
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
  const onThisDevice = deviceId !== null && desktopBridge !== null && hereId === deviceId;
  const waitingForWake = needs.some(
    (need) => need.kind === "awake" && (!evalState || !isDeviceNeedMet(need, evalState)),
  );
  const hasUnmetOnDeviceNeed = needs.some(
    (need) =>
      need.settledOn === "device" &&
      need.kind !== "awake" &&
      (!evalState || !isDeviceNeedMet(need, evalState)),
  );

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

  async function alwaysAllowApps() {
    if (!deviceId || busyKey || disabled) return;
    const runnerId = RunnerIdSchema.safeParse(deviceId);
    if (!runnerId.success) return;
    setBusyKey("app:always-allow");
    setError(null);
    const outcome = await runAction(hostClient, {
      label: `always allow apps on ${deviceName}`,
      done: "automatic app approval turned on",
      happened: "automatic app approval was turned on",
      execute: async () => {
        const requested = await hostClient.dispatch({
          type: "integration.computer.setup.request",
          idempotencyKey: mutationIdempotencyKey(`app-policy:${request.id}:${runnerId.data}`),
          input: {
            kind: "policy",
            appApproval: "automatic",
            runnerId: runnerId.data,
          },
        });
        if (
          requested.type === "integration.computer.setup.request" &&
          "request" in requested &&
          requested.request?.id
        ) {
          await hostClient.dispatch({
            type: "integration.computer.setup.respond",
            idempotencyKey: mutationIdempotencyKey(`app-policy-respond:${requested.request.id}`),
            setupRequestId: requested.request.id,
            decision: "allow",
          });
        }
      },
    });
    if (outcome.kind !== "confirmed") setError(outcomeWords(outcome));
    setBusyKey(null);
  }

  const showStandaloneExternalAction =
    settlement.externalAction &&
    (settlement.externalAction.kind === "open-url" ||
      settlement.externalAction.kind === "sign-in-engine");

  return (
    <div className="unified-ask">
      <ul className="unified-ask__checklist" role="list">
        {needs.map((need, index) => {
          const met = evalState ? isDeviceNeedMet(need, evalState) : false;
          const key = `${need.kind}:${index}`;
          return (
            <li className={`unified-ask__row${met ? " unified-ask__row--met" : ""}`} key={key}>
              <span aria-hidden className="unified-ask__status">
                <Icon name={met ? "check" : need.kind === "awake" ? "clock" : "lock"} />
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
                    : agentAskAnswers.allow}
                </button>
              ) : null}
              {!met && need.kind === "app-approval" ? (
                <span className="unified-ask__row-actions">
                  <button
                    className="btn btn--primary btn--small"
                    disabled={disabled || busyKey !== null}
                    onClick={() => void approveAppNeed(need)}
                    type="button"
                  >
                    {busyKey === appNeedKey(need)
                      ? agentAskAnswers.allowing
                      : agentAskAnswers.allow}
                  </button>
                  {need.offerAlwaysAllow ? (
                    <button
                      className="btn btn--small"
                      disabled={disabled || busyKey !== null}
                      onClick={() => void alwaysAllowApps()}
                      type="button"
                    >
                      {busyKey === "app:always-allow"
                        ? "Enabling…"
                        : `Always allow apps on ${deviceName}`}
                    </button>
                  ) : null}
                </span>
              ) : null}
              {!met && need.kind === "os-permission" && onThisDevice ? (
                <button
                  className="btn btn--primary btn--small"
                  disabled={disabled || busyKey !== null}
                  onClick={() =>
                    need.state === "needs_restart"
                      ? void restartApp()
                      : void openSettingsPane(need.permission)
                  }
                  type="button"
                >
                  {need.state === "needs_restart"
                    ? busyKey === "relaunch"
                      ? "Restarting…"
                      : "Restart Opensteer"
                    : busyKey === `perm:${need.permission}`
                      ? "Opening…"
                      : "Open System Settings"}
                </button>
              ) : null}
            </li>
          );
        })}
      </ul>

      {waitingForWake ? (
        <ActionNote>
          {`Waiting for ${deviceName} to wake up. This task will continue automatically as soon as it reconnects.`}
        </ActionNote>
      ) : hasUnmetOnDeviceNeed && !onThisDevice ? (
        <ActionNote>
          {`Finish this on ${deviceName}. Opensteer will continue automatically once allowed there.`}
        </ActionNote>
      ) : null}

      <div className="unified-ask__actions">
        {showStandaloneExternalAction && settlement.externalAction ? (
          <button
            className="btn btn--primary"
            disabled={disabled || busyKey !== null}
            onClick={() => void runExternalAction()}
            type="button"
          >
            {settlement.externalAction.label}
          </button>
        ) : null}
        <button
          className="btn btn--ghost"
          disabled={disabled || busyKey !== null}
          onClick={() => void decline()}
          type="button"
        >
          {busyKey === "decline" ? agentAskAnswers.notNowBusy : agentAskAnswers.notNow}
        </button>
      </div>
      {error ? <ActionNote alert>{error}</ActionNote> : null}
    </div>
  );
}
