import type { HostClient } from "@opensteer/client/host";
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
import { useListedTabCount, useTaskTabs } from "../tabs/use-tabs.js";
import { useTabsSyncing } from "@opensteer/client/react";
import { color, space, touchTarget } from "../theme.js";
import { useMobileState } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";
import { SheetBar } from "../ui/sheet-bar.js";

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
 * Tabs screen. Opened from a tab a conversation opened, it starts with that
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
  const allTabs = useCallback(() => {
    navigation.goBack();
    navigation.dispatch(StackActions.push("Tabs", { deploymentId }));
  }, [deploymentId, navigation]);

  // The list is the sheet's own child, as iOS sizes it to each detent. Its held first item is the
  // bar and, under it, what the list shows and where else to look; the tabs scroll beneath both.
  return (
    <TabList
      bar={
        <View style={styles.held}>
          <SheetBar
            onClose={() => navigation.goBack()}
            title={syncing ? "Tabs" : tabCount(count)}
          />
          <View style={styles.scopes}>
            {threadId === null ? (
              <View style={styles.scope} />
            ) : (
              <Pressable
                accessibilityHint={
                  taskOnly ? "Shows every tab" : "Shows only the tabs this task uses"
                }
                accessibilityLabel={taskOnly ? "This task's tabs" : "Every tab"}
                accessibilityRole="button"
                onPress={() => setTaskOnly((value) => !value)}
                style={styles.scope}
              >
                <AppText role="caption" tone="ember">
                  {taskOnly ? "This task's tabs · Show all" : "Every tab · Only this task's"}
                </AppText>
              </Pressable>
            )}
            <Pressable
              accessibilityHint="Closes this sheet and shows the Tabs screen"
              accessibilityLabel="All tabs"
              accessibilityRole="button"
              hitSlop={space[6]}
              onPress={allTabs}
              style={({ pressed }) => [styles.all, pressed && styles.dim]}
            >
              <AppText role="secondaryMedium" tone="ember">
                All tabs
              </AppText>
            </Pressable>
          </View>
        </View>
      }
      contentStyle={[styles.list, { paddingBottom: insets.bottom + space[16] }]}
      empty={
        syncing ? (
          <AppText role="secondary" style={styles.finding} tone="muted">
            Finding tabs…
          </AppText>
        ) : null
      }
      hostClient={hostClient}
      matches={matches}
      onOpen={choose}
      onOpenAgent={openAgent}
      selectedTabId={tabId}
    />
  );
}

/** The rows' gutter; the held bar reaches past it to the sheet's edges. */
const gutter = space[16];

const styles = StyleSheet.create({
  all: { justifyContent: "center", minHeight: touchTarget },
  dim: { opacity: 0.6 },
  finding: { paddingHorizontal: space[14], paddingTop: space[12] },
  // Opaque, since the tabs scroll beneath it, and as wide as the sheet past the rows' gutter.
  held: { backgroundColor: color.surfaceElevated, marginHorizontal: -gutter },
  // The sheet's own colour behind every row, however few there are.
  list: { backgroundColor: color.surfaceElevated, flexGrow: 1, paddingHorizontal: gutter },
  scope: { flex: 1, justifyContent: "center", minHeight: touchTarget, minWidth: 0 },
  scopes: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    marginHorizontal: gutter + space[4],
  },
});
