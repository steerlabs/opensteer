import { useEffect, useState } from "react";
import type { DeploymentAccessSnapshot, OpensteerDesktopBridge } from "@opensteer/protocol/desktop";
import { feedbackActions } from "@opensteer/client/feedback";
import { useStandingPopUp } from "./pop-up.js";
import { outcomeWords, runAction } from "./use-action.js";

interface DeploymentOperationPresentation {
  readonly canCancel: boolean;
  readonly canRepairLink: boolean;
  readonly canRetry: boolean;
  readonly detail: string | null;
  readonly failed: boolean;
  readonly title: string;
}

export function deploymentOperationPresentation(
  snapshot: DeploymentAccessSnapshot | null,
): DeploymentOperationPresentation | null {
  if (!snapshot) return null;
  const selected = snapshot.deployments.find(({ id }) => id === snapshot.selectedDeploymentId);
  if (selected?.failure) {
    return {
      canCancel: selected.availableActions.includes("cancel"),
      canRepairLink: snapshot.personalAccountLink.status === "needs-repair",
      // `retryable` says whether the Desktop will try again on its own; whether
      // a person may ask is the action the row advertises, and nothing else.
      canRetry: selected.availableActions.includes("retry"),
      detail: selected.failure.detail,
      failed: true,
      title: `Couldn’t open ${selected.name}`,
    };
  }
  if (selected?.status === "connecting") {
    return {
      canCancel: selected.availableActions.includes("cancel"),
      canRepairLink: false,
      canRetry: false,
      detail: null,
      failed: false,
      title: `Opening ${selected.name}…`,
    };
  }
  return null;
}

export function deploymentMutationsBlockedReason(
  snapshot: DeploymentAccessSnapshot | null,
): string | null {
  if (!snapshot) return null;
  const selected = snapshot.deployments.find(({ id }) => id === snapshot.selectedDeploymentId);
  if (selected?.status === "connecting") return `Opening ${selected.name}. Wait for it to finish.`;
  if (selected?.failure)
    return `Opening ${selected.name} needs attention. Try again or cancel it first.`;
  if (snapshot.account.status === "authorizing")
    return "Finish signing in before making another change.";
  return null;
}

type OperationBridge = Pick<OpensteerDesktopBridge, "cancel" | "linkPersonal" | "retry">;

/** A place being opened, or that couldn't be: it outlives whichever page is routed meanwhile. */
export function DeploymentOperation({
  bridge,
  snapshot,
}: {
  readonly bridge: OperationBridge | null;
  readonly snapshot: DeploymentAccessSnapshot | null;
}) {
  const operation = deploymentOperationPresentation(snapshot);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signature = operation && `${operation.title}:${operation.failed}`;
  useEffect(() => {
    setPending(false);
    setError(null);
  }, [signature]);
  const act = (label: string, execute: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    setError(null);
    void runAction(null, { label, execute }).then((outcome) => {
      if (outcome.kind === "confirmed") return;
      setError(outcomeWords(outcome));
      setPending(false);
    });
  };
  const cancel = () => act("cancel this", () => bridge!.cancel());
  const action = !operation
    ? null
    : operation.canRepairLink
      ? { label: "Repair sign-in", run: () => act("repair this", () => bridge!.linkPersonal()) }
      : operation.canRetry
        ? { label: feedbackActions.tryAgain, run: () => act("open this", () => bridge!.retry()) }
        : operation.canCancel
          ? { label: "Cancel", run: cancel }
          : null;
  useStandingPopUp(
    "deployment-operation",
    operation && bridge
      ? {
          title: operation.title,
          detail: error ?? operation.detail,
          ...(operation.failed ? { tone: "failed" as const } : { icon: "reload" as const }),
          ...(action ? { action: { ...action, busy: pending } } : {}),
          // Closing a failure gives up on opening it.
          ...(operation.failed && operation.canCancel ? { onClose: cancel } : {}),
        }
      : null,
  );
  return null;
}
