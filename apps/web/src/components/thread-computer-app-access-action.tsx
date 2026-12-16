import { accessCopy } from "@opensteer/client/access";
import { agentAskAnswers, requestDecision } from "@opensteer/client/host";
import { requestSettlementLabel } from "@opensteer/client/host";
import { ActionNote } from "./action-rows.js";
import { useComputerAppApproval } from "./computer-apps/computer-app-approval.js";
import type { Request } from "@opensteer/core";
import { fullAccessOnThisMac, mutationIdempotencyKey } from "@opensteer/client/host";
import {
  computerAppAccessApproval,
  computerUseAccessLabel,
  setPhoneDisplayAccess,
} from "@opensteer/client/integrations";
import { isPhoneDisplayDefinitionId } from "@opensteer/core";
import { useState } from "react";
import { hostsDeployment } from "@opensteer/client/computers";

import { useShell } from "./app-shell.js";
import { act, failureWords, requestAnswer } from "./use-action.js";

/**
 * An agent asked to use an app on a Mac, or the whole screen of a phone.
 *
 * The computer owner can review and answer from this device. Decline takes
 * the pending setup request with it.
 */
export function ThreadComputerAppAccessAction({
  disabled = false,
  request,
}: {
  readonly disabled?: boolean;
  readonly request: Request;
}) {
  const { desktopBridge, desktopDeployment, hostClient, localExecutionStatus, snapshot } =
    useShell();
  const approval = useComputerAppApproval(hostClient);
  const [busy, setBusy] = useState<"allow" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (request.payload.kind !== "computer.app.access") {
    return <ActionNote alert>This app access request is invalid.</ActionNote>;
  }
  if (request.status !== "pending") {
    return (
      <ActionNote>
        {requestSettlementLabel(request) ?? "This request is no longer waiting"}
      </ActionNote>
    );
  }
  const { access, definitionId, deviceId } = request.payload;
  const machine = snapshot.machines.find((candidate) => candidate.id === deviceId);
  const { approveOn } = computerAppAccessApproval({
    definitionId,
    machines: snapshot.machines,
    onThatMac:
      machine !== undefined &&
      fullAccessOnThisMac({
        hostsDeployment: hostsDeployment(machine),
        hostsDeploymentOnThisComputer: desktopDeployment?.onThisComputer === true,
        inDesktopApp: desktopBridge !== null,
        lentByThisDesktop:
          machine !== undefined && localExecutionStatus?.runner.runnerId === machine.selfRunnerId,
      }),
    deviceId,
  });

  async function decline() {
    if (busy || disabled) return;
    setBusy("decline");
    setError(null);
    try {
      await act(hostClient, requestAnswer, () =>
        hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
          ...requestDecision(request),
          response: { kind: "external", value: { decision: "declined" } },
          type: "request.respond",
        }),
      );
    } catch (reason) {
      // Said on the card where it was declined, not again in the app-wide banner.
      setError(failureWords(reason));
      setBusy(null);
    }
  }

  async function allow() {
    if (busy || disabled) return;
    setBusy("allow");
    setError(null);
    try {
      if (request.payload.kind !== "computer.app.access") return;
      const setupRequestId = request.payload.setupRequestId;
      await act(hostClient, requestAnswer, async () => {
        if (isPhoneDisplayDefinitionId(definitionId))
          await setPhoneDisplayAccess(hostClient, { access, definitionId, deviceId });
        else await approval.ask(setupRequestId);
      });
    } catch (reason) {
      setError(failureWords(reason));
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {approval.dialog}
      <ActionNote>{`${computerUseAccessLabel[access]} · ${approveOn}`}</ActionNote>
      <div className="action-buttons">
        {
          <button
            className="btn btn--primary"
            disabled={busy !== null || disabled}
            onClick={() => void allow()}
            type="button"
          >
            {busy === "allow" ? agentAskAnswers.allowing : accessCopy.always}
          </button>
        }
        <button
          className="btn"
          disabled={busy !== null || disabled}
          onClick={() => void decline()}
          type="button"
        >
          {busy === "decline" ? "Declining…" : agentAskAnswers.notNow}
        </button>
      </div>
      {error ? <ActionNote alert>{error}</ActionNote> : null}
    </>
  );
}
