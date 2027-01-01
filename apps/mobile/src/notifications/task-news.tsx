import {
  askTarget,
  type HostClient,
  type RequestTarget,
  type WaitingRequestView,
} from "@opensteer/client/host";
import {
  useAsksWithoutRow,
  useHostSelector,
  useStandingAskIn,
  useTaskNewsIn,
} from "@opensteer/client/react";
import type { NotificationView } from "@opensteer/core";
import { useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { enterSide, navigationRef } from "../navigation-ref.js";
import { targetRoute } from "../screens/open-ask.js";
import { sidebarRef } from "../sidebar/sidebar-context.js";
import { usePopUps } from "../ui/pop-up.js";
import type { MobileNotifications } from "./mobile-notifications.js";
import type { VisibleView } from "./notification-routing.js";

/**
 * What the Home open on this phone has to say from elsewhere in it, while the phone is in hand:
 * the same news a push alert carries, as a pop-up in its place, and every question that belongs to
 * no task in the list, each until it is answered.
 */
export function TaskNews(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly notifications: MobileNotifications;
}): ReactNode {
  const { deploymentId, hostClient, notifications } = props;
  // What the person is looking at speaks for itself.
  const visible = useSyncExternalStore(
    notifications.subscribe,
    notifications.visibleView,
    notifications.visibleView,
  );
  const open = useCallback(
    ({ messageId, requestId, threadId }: NotificationView) => {
      if (threadId === null) return;
      // A failure can name the task already beneath the drawer, with no route change to close it.
      sidebarRef.current?.close();
      enterSide({
        name: "Thread",
        params: {
          deploymentId,
          threadId,
          ...(messageId ? { messageId } : {}),
          ...(requestId ? { requestId } : {}),
        },
      });
    },
    [deploymentId],
  );
  const tell = useTaskNewsIn(usePopUps(), hostClient, open);
  const [foreground, setForeground] = useState(true);
  useEffect(() => {
    setForeground(true);
    return hostClient.subscribeLifecycle?.((event) => {
      if (event === "background" || event === "foreground") setForeground(event === "foreground");
    });
  }, [hostClient]);
  useEffect(
    () =>
      foreground
        ? hostClient.subscribeNotifications((notification) => {
            const here = notifications.visibleView();
            if (here?.kind === "task" && here.threadId === notification.threadId) return;
            tell(notification);
          })
        : undefined,
    [foreground, hostClient, notifications, tell],
  );
  // While this Home answers, it tells the app itself; the system's alert would say it twice.
  const connected = useHostSelector(hostClient, ({ connection }) => connection === "connected");
  useEffect(
    () => (foreground && connected ? notifications.tellsItself(deploymentId) : undefined),
    [connected, deploymentId, foreground, notifications],
  );
  const asks = useAsksWithoutRow(hostClient);
  return asks.map((ask) => (
    <StandingAsk
      ask={ask}
      deploymentId={deploymentId}
      hostClient={hostClient}
      key={ask.request.id}
      visible={visible}
    />
  ));
}

function StandingAsk(props: {
  readonly ask: WaitingRequestView;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly visible: VisibleView | null;
}): ReactNode {
  const { ask, deploymentId, hostClient, visible } = props;
  const target = askTarget(ask.request);
  const here =
    target.kind === "agent"
      ? visible?.kind === "agent" && visible.connectionId === target.connectionId
      : target.kind === "task" && visible?.kind === "task" && visible.threadId === target.threadId;
  const open = useCallback(
    (chosen: RequestTarget) => {
      const route = targetRoute(deploymentId, chosen);
      if (route.name === "RequestSheet") navigationRef.navigate("RequestSheet", route.params);
      else enterSide(route);
    },
    [deploymentId],
  );
  useStandingAskIn(usePopUps(), hostClient, ask, { here, onOpen: open });
  return null;
}
