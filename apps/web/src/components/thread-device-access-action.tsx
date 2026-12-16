import { accessCopy } from "@opensteer/client/access";
import { agentAskAnswers, deviceUseQuestion, requestDecision } from "@opensteer/client/host";
import { useContext, useState, type ReactNode } from "react";
import type { Request } from "@opensteer/core";
import { answerDeviceAccessRequest } from "@opensteer/client/computers";
import { mutationIdempotencyKey } from "@opensteer/client/host";
import { outcomeWords, runAction } from "./use-action.js";
import { ActionNote } from "./action-rows.js";
import { useShell } from "./app-shell.js";
import { useHereId } from "./computers/here.js";
import { Icon } from "./icon.js";
import { capabilityName } from "./devices/device-access.js";
import {
  MacosPermissionRows,
  missingMacosGrant,
  readMacosGrants,
  useMacosGrants,
} from "./devices/macos-permission-rows.js";
import { SetupList } from "./first-run/setup-list.js";
import {
  DeviceGrantDock,
  DeviceGrantFollowUpContext,
  type DeviceGrantFollowUp,
} from "./workspace/device-grant-follow-ups.js";

export { turnOnDeviceAccess } from "@opensteer/client/computers";

export function deviceAccessRequestTitle(payload: {
  readonly access: string;
  readonly machineName: string;
}): string {
  return deviceUseQuestion(capabilityName(payload.access), payload.machineName);
}

/**
 * The follow-ups a surface shows: those pressed in this conversation's dock
 * whose Request is no longer on it, narrowed to one subagent in its own view.
 */
export function useDeviceGrantFollowUps(scope: {
  /** The view the follow-ups were pressed in (`RequestStack`'s `scope`). */
  readonly scope: string;
  readonly nodeId?: string | undefined;
  readonly liveRequestIds?: readonly string[];
}): ReactNode {
  const store = useContext(DeviceGrantFollowUpContext);
  const { deploymentId } = useShell().snapshot;
  const shown = (store?.followUps ?? []).filter(
    (entry) =>
      entry.deploymentId === deploymentId &&
      entry.scope === scope.scope &&
      (scope.nodeId === undefined || entry.nodeId === scope.nodeId) &&
      !scope.liveRequestIds?.includes(entry.requestId),
  );
  if (!store || shown.length === 0) return null;
  return shown.map((followUp) => (
    <DeviceGrantFollowUpCard
      followUp={followUp}
      key={followUp.requestId}
      onDone={() => store.release(followUp.requestId)}
    />
  ));
}

function DeviceGrantFollowUpCard({
  followUp,
  onDone,
}: {
  readonly followUp: DeviceGrantFollowUp;
  readonly onDone: () => void;
}) {
  const { desktopBridge } = useShell();
  const { grants, reload } = useMacosGrants(desktopBridge);
  if (!desktopBridge) return null;
  const label = capabilityName(followUp.access);
  const missing = grants === null || missingMacosGrant(grants, followUp.access);
  return (
    <div className="request-card">
      <section
        aria-label={`${label} on ${followUp.machineName}`}
        className="action-panel action-panel--icon"
      >
        <div className="action-panel__head">
          <span aria-hidden className="action-panel__icon">
            <Icon name={missing ? "lock" : "check"} />
          </span>
          <span className="action-panel__title">{`${label} is on for ${followUp.machineName}`}</span>
        </div>
        <div className="action-panel__content">
          <ActionNote>
            {missing ? "macOS still has to allow it here." : "macOS allows it now."}
          </ActionNote>
          <SetupList label="macOS permissions">
            <MacosPermissionRows
              apps={followUp.access === "apps"}
              bridge={desktopBridge}
              files={followUp.access === "files"}
              grants={grants}
              onAsked={reload}
            />
          </SetupList>
          <div className="action-buttons">
            <button className="btn" onClick={onDone} type="button">
              {missing ? "Do this later" : "Done"}
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}

/**
 * An agent asking for a capability that is off on one device. "Allow"
 * turns it on; where this window is that Mac, any macOS grant it still
 * needs follows where it was pressed, after the Request itself has resolved. "Not now"
 * sticks for this task.
 */
export function ThreadDeviceAccessAction({
  disabled = false,
  request,
}: {
  readonly disabled?: boolean;
  readonly request: Request;
}) {
  const { desktopBridge, hostClient, snapshot } = useShell();
  const followUps = useContext(DeviceGrantFollowUpContext);
  // The view whose dock this is; a Request shown outside one follows into its own task.
  const scope = useContext(DeviceGrantDock) ?? request.originatingThreadId;
  const hereId = useHereId();
  const [pending, setPending] = useState<"on" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const payload = request.payload.kind === "device.access" ? request.payload : null;
  const onThisMac = payload !== null && desktopBridge !== null && hereId === payload.machineId;
  if (!payload) return <ActionNote alert>This device request is invalid.</ActionNote>;
  const { access, machineId, machineName } = payload;

  async function turnOn() {
    if (pending || disabled) return;
    setPending("on");
    setError(null);
    let followUp = false;
    const outcome = await runAction(hostClient, {
      label: "turn this on",
      done: "turned on",
      happened: "this turned on",
      execute: async () => {
        // Retained before the write: fulfilling resolves this Request and unmounts it.
        followUp =
          onThisMac && desktopBridge !== null && scope !== null
            ? missingMacosGrant(await readMacosGrants(desktopBridge), access)
            : false;
        if (followUp && scope !== null)
          followUps?.retain({
            access,
            deploymentId: snapshot.deploymentId,
            machineId,
            machineName,
            nodeId: request.originatingNodeId ?? null,
            requestId: request.id,
            scope,
          });
        await answerDeviceAccessRequest(hostClient, request, "fulfilled");
      },
    });
    if (outcome.kind !== "confirmed") {
      if (followUp) followUps?.release(request.id);
      setError(outcomeWords(outcome));
    }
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
      <ActionNote>
        Allowing it may still need an app, browser profile or macOS permission.
      </ActionNote>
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
