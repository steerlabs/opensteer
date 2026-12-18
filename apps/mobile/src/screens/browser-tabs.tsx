import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import type { TabId, WorkOwner } from "@opensteer/core";
import {
  CommonActions,
  StackActions,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useCallback, useRef, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { selectedTabParams, type PlaceChoice } from "../browser/surface-route.js";
import { TabList } from "../tabs/tab-list.js";
import { useTabsHeld, useTaskTabScope } from "../tabs/use-tabs.js";
import { useHostSelector, useTabsSyncing } from "@opensteer/client/react";
import { useHereDeviceId } from "../computers/here-device.js";
import { color, space } from "../theme.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";
import { useConnectionReady } from "../ui/connection-live.js";
import { useAttachedHost } from "./deployment-gate.js";
import { ConnectionSheetGate, DeploymentSheetGate } from "./sheet-gate.js";

export type BrowserTabsScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly tabId: TabId;
  /** The conversation the tab was opened from: the sheet opens narrowed to the tabs it uses. */
  readonly threadId?: string;
}>;

/**
 * The one tab list over the tab it was opened from, that tab ringed, as
 * Safari's tab button shows tabs. Choosing any tab — a page, a window, a
 * phone or an app — puts it in front in that tab's place; an agent's mark
 * opens that agent's task as the tab's own bar does; `+` goes to the new-tab
 * page once the sheet has closed. Opened from a tab a conversation opened, it
 * starts with that conversation's tabs, and its scope can show every tab.
 */
export function BrowserTabsScreen(props: BrowserTabsScreenProps): ReactNode {
  const { deploymentId, tabId, threadId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={tabsTitle} />;
  return (
    <BrowserTabs
      deploymentId={deploymentId}
      hostClient={hostClient}
      tabId={tabId}
      threadId={threadId ?? null}
    />
  );
}

function BrowserTabs(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly tabId: TabId;
  readonly threadId: string | null;
}): ReactNode {
  const { deploymentId, hostClient, tabId, threadId } = props;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const hereId = useHereDeviceId(deploymentId);
  const browsing = useHostSelector(hostClient, selectBrowsing);
  const syncing = useTabsSyncing(hostClient);
  const held = useTabsHeld(hostClient);
  const ready = useConnectionReady(hostClient.connection);
  const { matches, task } = useTaskTabScope(hostClient, threadId, tabId);

  // Capture the page this sheet was presented over so a delayed async completion can never target
  // a different route if the stack changed while the sheet was open.
  const initialPageKey = useRef<string | null>(null);
  if (initialPageKey.current === null) {
    const state = navigation.getState();
    initialPageKey.current = state?.routes[state.index - 1]?.key ?? null;
  }

  // The tab under this sheet takes the chosen one; it is the screen the sheet
  // was presented over, so it is found by where it is rather than by name.
  const choose = useCallback(
    (id: TabId) => {
      if (!navigation.isFocused()) return;
      const state = navigation.getState();
      const page = state?.routes[state.index - 1];
      if (initialPageKey.current !== null && page?.key !== initialPageKey.current) return;
      if (id !== tabId && page !== undefined)
        navigation.dispatch({
          ...CommonActions.setParams(selectedTabParams(id)),
          source: page.key,
        });
      navigation.goBack();
    },
    [navigation, tabId],
  );
  // An agent's task opens as the tab under this sheet opens it, once the sheet has closed.
  const openAgent = useCallback(
    (owner: WorkOwner) => {
      const state = navigation.getState();
      const page = state?.routes[state.index - 1];
      const chosen: PlaceChoice = { kind: "agent", owner };
      if (page !== undefined)
        navigation.dispatch({ ...CommonActions.setParams({ chosen }), source: page.key });
      navigation.goBack();
    },
    [navigation],
  );
  // The new-tab page opens over the tab, as the sheet closes, never over the sheet.
  const newTab = useCallback(
    (guest: boolean) => {
      navigation.goBack();
      navigation.dispatch(
        StackActions.push("OpenApp", { deploymentId, ...(guest ? { guest: true } : {}) }),
      );
    },
    [deploymentId, navigation],
  );

  // As Tabs does: only a list never received waits for the connection.
  if (syncing && !ready && !held)
    return <ConnectionSheetGate connection={hostClient.connection} title={tabsTitle} />;
  return (
    <View style={[styles.sheet, { paddingTop: insets.top }]}>
      <TabList
        deploymentId={deploymentId}
        empty={
          syncing ? (
            <AppText role="secondary" style={styles.finding} tone="muted">
              Finding tabs…
            </AppText>
          ) : null
        }
        hereId={hereId}
        hostClient={hostClient}
        matches={matches}
        onDone={() => navigation.goBack()}
        onNewGuestTab={browsing ? () => newTab(true) : null}
        onNewTab={() => newTab(false)}
        onOpen={choose}
        onOpenAgent={openAgent}
        selectedTabId={tabId}
        sheet
        task={task}
      />
    </View>
  );
}

const tabsTitle = "Tabs";

const selectBrowsing = (snapshot: HostSnapshot) => snapshot.browserAvailable;

const styles = StyleSheet.create({
  finding: { paddingHorizontal: space[4], paddingTop: space[12] },
  // The sheet's own colour behind every card, however few there are.
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
});
