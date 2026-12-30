import { cloudFirstMinutes, laptopCanBeShut, offersOwnAi } from "@opensteer/client/computers";
import type {
  HostClient,
  HostSnapshot,
  ThreadPlacementOption,
  ThreadSummary,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useCallback, useSyncExternalStore, type RefObject } from "react";
import { useNavigate } from "react-router";
import { desktopBridge } from "../desktop/desktop-bridge.js";
import { ComposerNotice } from "./composer-notices.js";
import { browserNoticeDismissals } from "./usage-notice.js";
import { setupPath } from "./workspace/navigation.js";

/**
 * During a first task on a Cloud Computer, say when it can run unattended. Once the task is
 * done, offer the person's own AI. Each notice can be dismissed.
 */
export function CloudFirstNotices({
  canRespond,
  hostClient,
  live,
  phone,
  placements,
  returnFocusTo,
  thread,
}: {
  readonly canRespond: boolean;
  readonly hostClient: HostClient;
  /** Connected, and this is the task as it stands. */
  readonly live: boolean;
  readonly phone: boolean;
  readonly placements: readonly ThreadPlacementOption[];
  /** Where the keyboard goes once one is closed: the words being written. */
  readonly returnFocusTo: RefObject<HTMLElement | null>;
  readonly thread: ThreadSummary;
}) {
  const navigate = useNavigate();
  const shows = useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) => {
        if (!live) return null;
        if (laptopCanBeShut(snapshot, thread)) return "leave";
        return canRespond && offersOwnAi(snapshot, thread, placements) ? "own-ai" : null;
      },
      [canRespond, live, placements, thread],
    ),
  );
  const store = browserNoticeDismissals("opensteer.usage-notices.dismissed");
  const dismissed = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const key = `cloud-first:${shows}`;
  if (shows === null || dismissed === null || dismissed.has(key)) return null;
  const onClose = () => {
    returnFocusTo.current?.focus();
    store.dismiss(key);
  };
  return shows === "leave" ? (
    <ComposerNotice
      about="next"
      detail={
        desktopBridge()
          ? cloudFirstMinutes.leaveDetail
          : `${cloudFirstMinutes.leaveDetail} ${cloudFirstMinutes.leaveQuestion}`
      }
      icon={phone ? "phone" : "laptop"}
      onClose={onClose}
      title={phone ? cloudFirstMinutes.leavePhone : cloudFirstMinutes.leave}
    />
  ) : (
    <ComposerNotice
      about="next"
      action={{
        label: cloudFirstMinutes.ownAiAction,
        run: () => void navigate(setupPath),
      }}
      detail={cloudFirstMinutes.ownAiDetail}
      icon="sparkles"
      onClose={onClose}
      title={cloudFirstMinutes.ownAi}
    />
  );
}
