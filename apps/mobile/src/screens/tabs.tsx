import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import { useHostSelector, useTabsSyncing, useUnreadableResources } from "@opensteer/client/react";
import type { TabId, WorkOwner } from "@opensteer/core";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { memo, useCallback, useEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { tabRoute } from "../browser/surface-route.js";
import type { RootParamList } from "../navigation.js";
import { useHereDeviceId } from "../computers/here-device.js";
import { useTabZoom, type ReadCard } from "../shell/tab-zoom.js";
import { useLastShownTab } from "../tabs/last-tab.js";
import { tabActionKey, tabActionSpecs } from "../tabs/tab-actions.js";
import type { SetTabHeader } from "../tabs/tab-heading.js";
import { EmptyTabs, TabList, type TabOpenVia } from "../tabs/tab-list.js";
import { useTaskTabScope } from "../tabs/use-tabs.js";
import { Gated } from "../ui/connection-gate.js";
import { useConnectionReady } from "../ui/connection-live.js";
import { useScreenAction } from "../ui/client-feedback.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { Notice, SecondaryButton } from "../ui/primitives.js";
import { ConnectionRouteGate } from "../ui/route-gate.js";
import { useContentInsets } from "../ui/pane.js";
import { Screen } from "../ui/screen.js";
import { useVerticalBar } from "../ui/vertical-bar.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";

interface TabsProps {
  readonly deploymentId: string;
  readonly originThreadId?: string;
  readonly onHeaderChange?: SetTabHeader | undefined;
}

/** The same grid over a conversation. The native stack owns its return route. */
export function ThreadTabsScreen(props: StaticScreenProps<RootParamList["ThreadTabs"]>): ReactNode {
  const { setOptions } = useNavigation();
  const onHeaderChange = useCallback<SetTabHeader>(
    (options) =>
      setOptions(
        options ?? {
          headerTitle: "Tabs",
          headerRight: () => null,
          unstable_headerRightItems: () => [],
        },
      ),
    [setOptions],
  );
  return <TabsPlace {...props.route.params} onHeaderChange={onHeaderChange} />;
}

/**
 * Home and task grids share the Host's tab order. A card opens its tab and the
 * agent mark opens its task. Visible cards reuse a saved picture or ask for a
 * still of an already loaded page without waking it or subscribing to a stream.
 */
export const TabsPlace = memo(function TabsPlace(props: TabsProps): ReactNode {
  const { deploymentId } = props;
  const hostClient = useAttachedHost(deploymentId);
  return (
    <Gated gate={hostClient === null ? <DeploymentGate deploymentId={deploymentId} /> : null}>
      {hostClient === null ? null : <AttachedTabs {...props} hostClient={hostClient} />}
    </Gated>
  );
});

const selectBrowsing = (snapshot: HostSnapshot) => snapshot.browserAvailable;

const selectReader = (snapshot: HostSnapshot) =>
  snapshot.session === "authenticated" ? (snapshot.user?.id ?? null) : null;

const tabKinds = ["tab", "tab-layout"] as const;

function AttachedTabs(props: TabsProps & { readonly hostClient: HostClient }): ReactNode {
  const { hostClient } = props;
  // Only who is reading: a streamed token re-renders nothing here.
  const reader = useHostSelector(hostClient, selectReader);
  // Tabs never listed and no connection to list them: the gate is the one explanation.
  const syncing = useTabsSyncing(hostClient);
  const held = useTabsHeld(hostClient);
  const ready = useConnectionReady(hostClient.connection);
  const tabsRead = useUnreadableResources(hostClient, tabKinds);
  useEffect(() => {
    void hostClient.load().catch(() => undefined);
  }, [hostClient]);
  // Tabs that could not be read, with none held: said so, with Try again, never listed empty.
  if (reader !== null && tabsRead.unreadable && !tabsRead.held)
    return (
      <Screen>
        <Notice
          action={{ label: "Try again", onPress: tabsRead.retry }}
          detail="Your computer sent a tab list this phone couldn't read."
          title="Couldn't load your tabs."
        />
      </Screen>
    );
  // Only a list never received waits behind the gate. Rows held stay in view while the stream
  // restarts (the client marks them `syncing` again on every reconnect), never covered by it.
  const gate =
    reader === null || (syncing && !ready && !held) ? (
      <ConnectionRouteGate connection={hostClient.connection} />
    ) : null;
  return (
    <Gated gate={gate}>
      {/* Nothing one person was shown is ever shown to another. */}
      {reader === null ? null : <TabsForReader {...props} key={reader} />}
    </Gated>
  );
}

/** Whether this phone holds any tab rows, re-rendering only when that changes. */
function useTabsHeld(hostClient: HostClient): boolean {
  const tabs = hostClient.getSnapshot().tabs;
  const subscribe = useCallback((listener: () => void) => tabs.subscribe(listener), [tabs]);
  const read = useCallback(() => tabs.rows.size > 0, [tabs]);
  return useSyncExternalStore(subscribe, read, read);
}

function TabsForReader(props: TabsProps & { readonly hostClient: HostClient }): ReactNode {
  const { deploymentId, hostClient, originThreadId } = props;
  const { matches, task } = useTaskTabScope(hostClient, originThreadId ?? null);
  const navigation = useNavigation();
  const focused = useIsFocused();
  // Beside iOS's vertical bar Home has no row (`homeBar`): the grid names itself and keeps clear
  // of the status bar, as the new task does.
  const noRow = useVerticalBar() && originThreadId === undefined;
  const top = useContentInsets().top;
  const syncing = useTabsSyncing(hostClient);
  const hereId = useHereDeviceId(deploymentId);
  const lastShown = useLastShownTab(hostClient);
  const canOpen = useHostSelector(hostClient, selectCanOpen);
  const browsing = useHostSelector(hostClient, selectBrowsing);
  const openApp = useCallback(
    () => navigation.dispatch(StackActions.push("OpenApp", { deploymentId })),
    [deploymentId, navigation],
  );
  const openGuest = useCallback(
    () => navigation.dispatch(StackActions.push("OpenApp", { deploymentId, guest: true })),
    [deploymentId, navigation],
  );
  const reopen = useScreenAction(
    hostClient,
    tabActionKey("reopenLast", "list"),
    tabActionSpecs.reopenLast,
  );
  const { run: runReopen } = reopen;
  const reopenClosed = useCallback(
    () => void runReopen(() => hostClient.reopenTab()),
    [hostClient, runReopen],
  );
  // A tab opens out of its card: the destination is pushed immediately underneath the expanding
  // card overlay so activation and first-frame load overlap with the transition (`tab-zoom.tsx`).
  // Where the card cannot grow (Reduce Motion, a card not yet measured) it pushes as any screen is.
  const zoom = useTabZoom();
  const selectedCard = useRef<ReadCard | null>(null);
  useEffect(() => {
    if (focused) zoom?.revealed(selectedCard);
  }, [focused, zoom]);
  const open = useCallback(
    (tabId: TabId, via: TabOpenVia) => {
      if (!navigation.isFocused()) return;
      if (via.kind === "bar") {
        navigation.dispatch(
          StackActions.push("WorkspaceBrowser", {
            ...tabRoute(deploymentId, tabId),
            arrival: "new-tab",
          }),
        );
        return;
      }
      const push = (arrival?: "card") => {
        // The person went elsewhere before pushing: do not push over the new screen.
        if (!navigation.isFocused()) {
          zoom?.cancel();
          return;
        }
        navigation.dispatch(
          StackActions.push("WorkspaceBrowser", {
            ...tabRoute(deploymentId, tabId),
            ...(arrival === undefined ? {} : { arrival }),
          }),
        );
      };
      if (via.from === undefined || zoom === null) push();
      else zoom.open(via.from, push, selectedCard);
    },
    [deploymentId, navigation, zoom],
  );
  const openAgent = useCallback(
    (owner: WorkOwner) => {
      if (owner.kind === "task" && owner.threadId === originThreadId) {
        navigation.goBack();
        return;
      }
      navigation.dispatch(
        owner.kind === "task"
          ? StackActions.push("Thread", { deploymentId, threadId: owner.threadId })
          : StackActions.push("AgentView", { deploymentId, connectionId: owner.connectionId }),
      );
    },
    [deploymentId, navigation, originThreadId],
  );
  // A held list stays with its controls; above it, that it could not be refreshed.
  const tabsRead = useUnreadableResources(hostClient, tabKinds);
  const unreadable = tabsRead.unreadable ? (
    <Notice
      action={{ label: "Try again", onPress: tabsRead.retry }}
      detail="Your computer sent a tab list this phone couldn't read. These are the tabs it last read."
      title="Couldn't refresh your tabs."
    />
  ) : null;
  return (
    <Screen edgeToEdge>
      <TabList
        deploymentId={deploymentId}
        empty={
          syncing ? (
            <PlaceholderRows />
          ) : (
            <EmptyTabs title="No tabs yet" detail="Tabs you and your agents open appear here.">
              {canOpen ? <SecondaryButton compact label="New tab" onPress={openApp} /> : null}
              <SecondaryButton
                busy={reopen.running}
                compact
                label="Reopen closed tab"
                onPress={reopenClosed}
              />
            </EmptyTabs>
          )
        }
        header={unreadable}
        hereId={hereId}
        hostClient={hostClient}
        matches={matches}
        task={task}
        onNewTab={canOpen ? openApp : null}
        onOpen={open}
        onOpenAgent={openAgent}
        onNewGuestTab={browsing ? openGuest : null}
        selectedCard={selectedCard}
        selectedTabId={lastShown}
        shown={focused}
        tabDock
        onHeaderChange={props.onHeaderChange}
        topInset={noRow ? top : 0}
      />
    </Screen>
  );
}

/**
 * Whether there is anything to open: a browser to start a tab in, or a Mac or
 * phone screen of their own, which they own or is their Personal deployment's
 * Main computer.
 */
function selectCanOpen(snapshot: HostSnapshot): boolean {
  if (snapshot.browserAvailable) return true;
  return snapshot.machines.some(
    (machine) =>
      machine.computerUse !== undefined &&
      machine.computerUse !== null &&
      (machine.ownership === "mine" || machine.ownership === "deployment"),
  );
}
