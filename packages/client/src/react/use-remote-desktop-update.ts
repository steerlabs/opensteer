import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { DesktopUpdates } from "../connections/desktop-updates-contract.js";
import {
  DesktopUpdateController,
  emptyDesktopUpdateSnapshot,
  type DesktopUpdateSnapshot,
} from "../settings/desktop-update-controller.js";
import {
  desktopUpdateActive,
  desktopUpdateView,
  type DesktopUpdateAction,
} from "../settings/desktop-update-view.js";

const noSubscription = () => () => undefined;
const emptySnapshot = () => emptyDesktopUpdateSnapshot;

type RequestAction = Extract<DesktopUpdateAction, { readonly kind: "request" }>;

// A long poll can repeat the same offer. A new operation supersedes it even if already finished.
function stillOffered(previous: DesktopUpdateSnapshot, current: DesktopUpdateSnapshot) {
  return (
    current.failure === null &&
    !current.requesting &&
    current.status !== null &&
    current.status.revision === previous.status?.revision &&
    current.status.operation?.id === previous.status.operation?.id &&
    !desktopUpdateActive(current.status.operation)
  );
}

/** Reads nothing until `visible`, and stops reading as soon as it is not. */
export function useRemoteDesktopUpdate(
  updates: DesktopUpdates | null,
  computerName: string,
  visible: boolean,
  signIn?: () => Promise<unknown>,
) {
  const controller = useMemo(
    () => (updates === null ? null : new DesktopUpdateController(updates)),
    [updates],
  );
  const read = controller?.getSnapshot ?? emptySnapshot;
  const snapshot = useSyncExternalStore(controller?.subscribe ?? noSubscription, read, read);
  useEffect(() => (visible ? controller?.show() : undefined), [controller, visible]);
  const [question, setQuestion] = useState<{
    action: RequestAction;
    snapshot: DesktopUpdateSnapshot;
  } | null>(null);
  if (question && !stillOffered(question.snapshot, snapshot)) setQuestion(null);
  return {
    confirming: question?.action ?? null,
    setConfirming: (action: RequestAction | null) => setQuestion(action && { action, snapshot }),
    view: desktopUpdateView({ ...snapshot, computerName, now: Date.now() }),
    run: (action: DesktopUpdateAction) => {
      if (action.kind === "retry" && snapshot.failure === "unauthorized" && signIn) {
        void signIn()
          .then(() => controller?.retry())
          .catch(() => undefined);
        return;
      }
      if (action.kind === "retry") controller?.retry();
      // A native alert can outlive the render that opened it.
      else if (stillOffered(snapshot, read())) controller?.request(action.intent);
    },
  };
}
