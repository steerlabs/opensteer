import { agentUseLine, agentUseWords } from "@opensteer/client/access";
import {
  grantDevices,
  agentWords,
  type ConnectedAgentRosterLine,
  type HostClient,
} from "@opensteer/client/host";
import { useConnectedAgentRoster } from "@opensteer/client/react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { useSheetChrome } from "../ui/sheet-chrome-context.js";
import { SheetScroll } from "../ui/sheet-scroll.js";
import { Symbol } from "../ui/symbol.js";
import {
  AgentRow,
  agentRowWordsInset,
  rosterAgentRow,
  signInAgentRow,
  type AgentRowModel,
} from "./agent-row.js";
import { useConnectionReady } from "../ui/connection-live.js";
import { useConnectAgentFlow } from "./connect-agent-flow.js";
import { useAttachedHost } from "./deployment-gate.js";
import { ConnectionSheetGate, DeploymentSheetGate } from "./sheet-gate.js";
import { useWorkspaceSheetRows, WorkspaceRows } from "../voice/workspace-items.js";

export type AgentsScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly connect?: "choose" | "chatgpt" | "claude";
}>;

const title = agentUseWords.agents;

/**
 * Every agent the person connected, from the drawer: one calm list in the roster's order, each
 * row in one shape (`AgentRow`), sign-ins waiting for the person first, the working and asking
 * ones set apart from the quiet ones by a hairline only when there are both. A row opens that
 * agent's one view, with everything it did here and what it asks now. Connect an agent and
 * Manage agents stand at its foot. As a sheet it leads nowhere while open: every way on closes it
 * first.
 */
export function AgentsScreen(props: AgentsScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null) return <DeploymentSheetGate deploymentId={deploymentId} title={title} />;
  return <AgentsList {...props.route.params} hostClient={hostClient} />;
}

function AgentsList(props: {
  readonly deploymentId: string;
  readonly connect?: "choose" | "chatgpt" | "claude";
  readonly hostClient: HostClient;
}): ReactNode {
  const { deploymentId, hostClient } = props;
  const navigation = useNavigation();
  const close = useCallback(() => navigation.goBack(), [navigation]);
  // Closes the sheet, then goes on from the screen it was opened over.
  const leaveTo = useCallback(
    (action: ReturnType<typeof StackActions.push>) => {
      navigation.goBack();
      navigation.dispatch(action);
    },
    [navigation],
  );
  const roster = useConnectedAgentRoster(hostClient);
  const flow = useConnectAgentFlow({
    host: hostClient,
    initial: props.connect,
    onReview: (requestId) =>
      leaveTo(StackActions.push("AgentAuthorization", { deploymentId, requestId })),
    onAI: () => leaveTo(StackActions.push("SettingsAI", { deploymentId })),
    onAccount: () => leaveTo(StackActions.push("SettingsAccount", { deploymentId })),
  });
  const snapshot = hostClient.getSnapshot();
  const names = { profiles: snapshot.browserProfiles, devices: grantDevices(snapshot.machines) };
  const open = (line: ConnectedAgentRosterLine) => {
    leaveTo(
      StackActions.push(line.state === "asking" ? "AgentView" : "ConnectedAgent", {
        deploymentId,
        connectionId: line.connectionId,
      }),
    );
  };
  const now = new Date();
  const signIns = (flow.signIns ?? []).map((signIn) => ({
    id: signIn.requestId,
    row: signInAgentRow(signIn, now),
    onPress: () => flow.openSignIn(signIn.requestId),
  }));
  const agents = (roster ?? []).map((line) => ({
    id: line.connectionId,
    row: rosterAgentRow(line, {
      now,
      opens: line.state === "asking" ? "work" : "page",
      access: agentUseLine(line.connection.grant, names, flow.access.view ?? null),
    }),
    onPress: () => open(line),
  }));
  const active = [...signIns, ...agents.filter(({ row }) => row.active)];
  const quiet = agents.filter(({ row }) => !row.active);
  const { scroll, bar, rows } = useWorkspaceSheetRows(
    useSheetChrome()?.top,
    useContentInsets().bottom,
    !flow.connecting,
  );
  const ready = useConnectionReady(hostClient.connection);
  const unreadable = roster === null && flow.agents.error !== null;
  const empty = roster !== null && active.length === 0 && quiet.length === 0;
  if (roster === null && !ready)
    return (
      <ConnectionSheetGate
        connection={hostClient.connection}
        missing="Your agents aren't saved on this phone, so they need a connection to show."
        title={title}
      />
    );
  return (
    <>
      <SheetScroll
        ref={scroll}
        bar={<SheetBar ref={bar} onClose={close} title={title} />}
        gap={0}
        testID="agents-sheet"
      >
        <View style={styles.rows}>
          {roster === null ? (
            <View style={styles.note}>
              <AppText role="secondary" tone="muted">
                {unreadable ? agentWords("agents.unreadable") : agentWords("common.loading")}
              </AppText>
              {unreadable ? (
                <Pressable
                  accessibilityRole="button"
                  onPress={() => void flow.agents.refresh?.()}
                  style={styles.retry}
                >
                  <AppText role="secondaryMedium" tone="ember">
                    {agentWords("common.tryAgain")}
                  </AppText>
                </Pressable>
              ) : null}
            </View>
          ) : empty ? (
            <View style={styles.note}>
              <AppText role="secondary" tone="muted">
                {agentWords("agents.connect.hero")}
              </AppText>
            </View>
          ) : (
            <WorkspaceRows value={rows}>
              <Rows rows={active} />
              {active.length > 0 && quiet.length > 0 ? (
                <View style={styles.hairline} testID="agents-split" />
              ) : null}
              <Rows rows={quiet} />
            </WorkspaceRows>
          )}
        </View>
        <View style={styles.foot}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ disabled: flow.connectDisabled }}
            disabled={flow.connectDisabled}
            onPress={flow.openConnect}
            style={({ pressed }) => [styles.connect, pressed && styles.pressed]}
          >
            <Symbol
              name="plus"
              size={15}
              tint={flow.connectDisabled ? color.muted : color.textSoft}
              weight="medium"
            />
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              numberOfLines={1}
              role="secondaryMedium"
              tone={flow.connectDisabled ? "muted" : empty ? "ember" : "soft"}
            >
              {agentWords("agents.connect.action")}
            </AppText>
          </Pressable>
          {flow.refused === null ? null : (
            <AppText role="secondary" tone="muted">
              {flow.refused}
            </AppText>
          )}
          <Pressable
            accessibilityHint={`Opens ${title} in Settings`}
            accessibilityLabel="Manage agents"
            accessibilityRole="button"
            onPress={() => leaveTo(StackActions.push("SettingsExternalAgents", { deploymentId }))}
            style={({ pressed }) => [styles.manage, pressed && styles.pressed]}
          >
            <Symbol name="gearshape" size={17} tint={color.textSoft} />
          </Pressable>
        </View>
      </SheetScroll>
      {flow.connectSheet}
    </>
  );
}

function Rows(props: {
  readonly rows: readonly {
    readonly id: string;
    readonly row: AgentRowModel;
    readonly onPress: () => void;
  }[];
}): ReactNode {
  return props.rows.map(({ id, row, onPress }) => (
    <AgentRow key={row.key} onPress={onPress} row={row} workspaceId={id} />
  ));
}

const styles = StyleSheet.create({
  connect: {
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    flexShrink: 1,
    gap: space[8],
    minHeight: touchTarget,
    paddingHorizontal: space[8],
  },
  // The foot is ruled off from the list: what it holds acts on the list, not on one agent.
  foot: {
    alignItems: "center",
    borderTopColor: color.line,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    justifyContent: "space-between",
    marginHorizontal: -space[8],
    marginTop: space[8],
    paddingTop: space[4],
  },
  hairline: {
    backgroundColor: color.line,
    height: StyleSheet.hairlineWidth,
    marginVertical: space[4],
    // From where the words start, as a grouped list's separator: the marks stand clear of it.
    marginStart: agentRowWordsInset,
  },
  manage: {
    alignItems: "center",
    borderRadius: radius.full,
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  note: { gap: space[4], paddingHorizontal: space[8], paddingVertical: space[12] },
  pressed: { backgroundColor: color.surfacePressed },
  retry: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
  // The rows' own inset sets their marks on the bar's title edge.
  rows: { marginHorizontal: -space[8] },
});
