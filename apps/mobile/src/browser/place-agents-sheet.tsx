import type { HostClient } from "@opensteer/client/host";
import type { TabId, WorkOwner } from "@opensteer/core";
import { CommonActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { color, space, touchTarget } from "../theme.js";
import { useFitSheetHeight } from "../ui/fit-sheet.js";
import { useAttachedHost } from "../screens/deployment-gate.js";
import { DeploymentSheetGate } from "../screens/sheet-gate.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { Symbol } from "../ui/symbol.js";
import { PlaceAgentRow } from "./place-agent-row.js";
import { useRankedPlaceAgents } from "./place-agents.js";
import type { PlaceChoice } from "./surface-route.js";

export type PlaceAgentsScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly tabId: TabId;
}>;

/**
 * Who is in a tab, from Ask on its bar: one row per agent, ranked as the tab's capsule speaks
 * for them, each with its state and its own Stop, and Ask about this page last. A row opens
 * that agent's task and Ask starts a new one about the page, each as the tab's own bar does:
 * the sheet closes and hands the choice back to the tab under it.
 */
export function PlaceAgentsScreen(props: PlaceAgentsScreenProps): ReactNode {
  const { deploymentId, tabId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title={agentsTitle} />;
  return <PlaceAgentsSheet hostClient={hostClient} tabId={tabId} />;
}

const agentsTitle = "In this tab";

function PlaceAgentsSheet(props: { readonly hostClient: HostClient; readonly tabId: TabId }) {
  const { hostClient, tabId } = props;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const tallest = useFitSheetHeight();
  const ranked = useRankedPlaceAgents(hostClient, tabId);
  const close = useCallback(() => navigation.goBack(), [navigation]);
  // The tab under this sheet acts on the choice; it is the screen the sheet was presented
  // over, so it is found by where it is rather than by name.
  const choose = useCallback(
    (chosen: PlaceChoice) => {
      const state = navigation.getState();
      const tab = state?.routes[state.index - 1];
      if (tab !== undefined)
        navigation.dispatch({ ...CommonActions.setParams({ chosen }), source: tab.key });
      navigation.goBack();
    },
    [navigation],
  );
  const openAgent = useCallback((owner: WorkOwner) => choose({ kind: "agent", owner }), [choose]);
  return (
    <ScrollView
      contentContainerStyle={{ paddingBottom: insets.bottom + space[16] }}
      // The bar is held over the rows as they scroll, and measured with them.
      stickyHeaderIndices={[0]}
      // As tall as who is here, so a long list stops short of the screen's top and scrolls.
      style={[styles.sheet, { maxHeight: tallest }]}
    >
      <SheetBar onClose={close} title={agentsTitle} />
      <View style={styles.rows}>
        {ranked.agents.map((agent) => (
          <PlaceAgentRow
            agent={agent}
            hostClient={hostClient}
            key={agent.key}
            onOpen={openAgent}
            tabId={tabId}
          />
        ))}
        <Pressable
          accessibilityHint="Starts a new task about this page"
          accessibilityLabel="Ask about this page"
          accessibilityRole="button"
          onPress={() => choose({ kind: "ask" })}
          style={({ pressed }) => [styles.ask, pressed && styles.pressed]}
        >
          <View style={styles.askGlyph}>
            <Symbol name="square.and.pencil" size={17} tint={color.ember} />
          </View>
          <AppText role="bodyMedium" tone="ember">
            Ask about this page
          </AppText>
        </Pressable>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  ask: {
    alignItems: "center",
    borderColor: color.line,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[12],
    paddingHorizontal: space[8],
  },
  askGlyph: { alignItems: "center", justifyContent: "center", width: 24 },
  pressed: { backgroundColor: color.surfacePressed },
  rows: { paddingHorizontal: space[12], paddingTop: space[8] },
  sheet: { backgroundColor: color.surfaceElevated },
});
