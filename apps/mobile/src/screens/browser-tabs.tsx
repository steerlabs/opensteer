import type { HostClient, HostSnapshot } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import {
  CommonActions,
  StackActions,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import { useCallback, useState, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import type { PlaceChoice } from "../browser/surface-route.js";
import { TabList } from "../tabs/tab-list.js";
import { enterTopLevel } from "../top-level.js";
import { useListedTabCount, useTaskTabs } from "../tabs/use-tabs.js";
import { useHostSelector, useTabsSyncing } from "@opensteer/client/react";
import { useHereDeviceId } from "../computers/here-device.js";
import { color, space, touchTarget } from "../theme.js";
import { useMobileState } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";

export type BrowserTabsScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly tabId: TabId;
  /** The conversation the tab was opened from: the sheet opens narrowed to the tabs it uses. */
  readonly threadId?: string;
}>;

/**
 * The one tab list over the tab it was opened from, that tab marked, as
 * Safari's tab button shows tabs. Choosing any tab — a page, a window, a
 * phone or an app — puts it in front in that tab's place; an agent's mark
 * opens that agent's task as the tab's own bar does; All tabs goes to the
 * Tabs screen, and `+` to the new-tab page, each once the sheet has closed. Opened from a tab a conversation opened, it starts with that
 * conversation's tabs, and can show every tab.
 */
export function BrowserTabsScreen(props: BrowserTabsScreenProps): ReactNode {
  const { deploymentId, tabId, threadId } = props.route.params;
  const { selection } = useMobileState();
  if (selection.deploymentId !== deploymentId || selection.hostClient === null) return null;
  return (
    <BrowserTabs
      deploymentId={deploymentId}
      hostClient={selection.hostClient}
      tabId={tabId}
      threadId={threadId ?? null}
    />
  );
}

function tabCount(count: number): string {
  return count === 0 ? "No tabs" : count === 1 ? "1 tab" : `${count} tabs`;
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
  const [taskOnly, setTaskOnly] = useState(threadId !== null);
  const scope = taskOnly ? threadId : null;
  const matches = useTaskTabs(hostClient, scope, tabId);
  // The Tabs button that opened the sheet says this same number for the scope it opens on.
  const count = useListedTabCount(hostClient, scope, tabId);

  // The tab under this sheet takes the chosen one; it is the screen the sheet
  // was presented over, so it is found by where it is rather than by name.
  const choose = useCallback(
    (id: TabId) => {
      const state = navigation.getState();
      const page = state?.routes[state.index - 1];
      if (id !== tabId && page !== undefined)
        navigation.dispatch({
          ...CommonActions.setParams({ editAddress: false, popup: false, tabId: id }),
          source: page.key,
        });
      navigation.goBack();
    },
    [navigation, tabId],
  );
  // An agent's task opens as the tab under this sheet opens it, once the sheet has closed.
  const openAgent = useCallback(
    (agentThreadId: string) => {
      const state = navigation.getState();
      const page = state?.routes[state.index - 1];
      const chosen: PlaceChoice = { kind: "agent", threadId: agentThreadId };
      if (page !== undefined)
        navigation.dispatch({ ...CommonActions.setParams({ chosen }), source: page.key });
      navigation.goBack();
    },
    [navigation],
  );
  // Tabs is Home's place: entering it from here goes back to Home with Tabs in front, as the dock does.
  const allTabs = useCallback(() => {
    if (!enterTopLevel(navigation, { name: "Tabs", params: { deploymentId } })) navigation.goBack();
  }, [deploymentId, navigation]);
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

  return (
    <View style={[styles.sheet, { paddingTop: insets.top }]}>
      <TabList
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
        scope={
          <View style={styles.scopes}>
            {threadId === null ? null : (
              <Pressable
                accessibilityHint={
                  taskOnly ? "Shows every tab" : "Shows only the tabs this task uses"
                }
                accessibilityLabel={taskOnly ? "This task's tabs" : "Every tab"}
                accessibilityRole="button"
                hitSlop={space[6]}
                onPress={() => setTaskOnly((value) => !value)}
                style={({ pressed }) => [styles.link, pressed && styles.dim]}
              >
                <AppText numberOfLines={1} role="caption" tone="ember">
                  {taskOnly ? "This task · Show all" : "Only this task"}
                </AppText>
              </Pressable>
            )}
            <Pressable
              accessibilityHint="Closes this sheet and shows the Tabs screen"
              accessibilityLabel="All tabs"
              accessibilityRole="button"
              hitSlop={space[6]}
              onPress={allTabs}
              style={({ pressed }) => [styles.link, pressed && styles.dim]}
            >
              <AppText role="secondaryMedium" tone="ember">
                All tabs
              </AppText>
            </Pressable>
          </View>
        }
        selectedTabId={tabId}
        title={syncing ? "Tabs" : tabCount(count)}
      />
    </View>
  );
}

const selectBrowsing = (snapshot: HostSnapshot) => snapshot.browserAvailable;

const styles = StyleSheet.create({
  dim: { opacity: 0.6 },
  finding: { paddingHorizontal: space[4], paddingTop: space[12] },
  link: { justifyContent: "center", minHeight: touchTarget },
  scopes: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[12],
    justifyContent: "flex-end",
  },
  // The sheet's own colour behind every card, however few there are.
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
});
