import { agentWords, type ConnectedAgentRosterLine, type HostClient } from "@opensteer/client/host";
import { useConnectedAgentRoster, useConnectedAgentWork } from "@opensteer/client/react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { useMobileState } from "../ui/mobile-client-context.js";
import { AppText } from "../ui/primitives.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { SheetScroll } from "../ui/sheet-scroll.js";
import { enterTopLevel } from "../top-level.js";
import { Symbol } from "../ui/symbol.js";
import {
  AgentRow,
  agentRowWordsInset,
  rosterAgentRow,
  signInAgentRow,
  type AgentRowModel,
} from "./agent-row.js";
import { useConnectAgentFlow } from "./connect-agent-flow.js";

export type AgentsScreenProps = StaticScreenProps<{ readonly deploymentId: string }>;

const title = "External agents";

/**
 * Every agent the person connected, from the drawer: one calm list in the roster's order, each
 * row in one shape (`AgentRow`), sign-ins waiting for the person first, the working and asking
 * ones set apart from the quiet ones by a hairline only when there are both. A row with work
 * opens that work in the same Thread screen a task opens in, landing on the question when it
 * asks; one with nothing to open opens its page. Connect an agent and Manage agents stand at its
 * foot. As a sheet it leads nowhere while open: every way on closes it first.
 */
export function AgentsScreen(props: AgentsScreenProps): ReactNode {
  const { deploymentId } = props.route.params;
  const { selection } = useMobileState();
  const navigation = useNavigation();
  if (selection.deploymentId !== deploymentId || selection.hostClient === null)
    return (
      <SheetScroll bar={<SheetBar onClose={() => navigation.goBack()} title={title} />}>
        <AppText role="secondary" tone="muted">
          This Opensteer is no longer open.
        </AppText>
      </SheetScroll>
    );
  return <AgentsList deploymentId={deploymentId} hostClient={selection.hostClient} />;
}

function AgentsList(props: {
  readonly deploymentId: string;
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
  const flow = useConnectAgentFlow({
    host: hostClient,
    onReview: (requestId) =>
      leaveTo(StackActions.push("AgentAuthorization", { deploymentId, requestId })),
    onAccount: () => leaveTo(StackActions.push("SettingsAccount", { deploymentId })),
  });
  const roster = useConnectedAgentRoster(hostClient);
  // What an asking agent asks, so opening it lands on that question.
  const { view } = useConnectedAgentWork(hostClient, undefined, false);
  const asking = useMemo(
    () =>
      new Map(
        view.agents.flatMap((entry) =>
          entry.waiting ? [[entry.sessionId, entry.waiting.request.id] as const] : [],
        ),
      ),
    [view.agents],
  );
  const open = (line: ConnectedAgentRosterLine) => {
    if (line.threadId === null) {
      leaveTo(
        StackActions.push("ConnectedAgent", { deploymentId, connectionId: line.connectionId }),
      );
      return;
    }
    const requestId =
      line.state === "asking" && line.sessionId !== null ? asking.get(line.sessionId) : undefined;
    // Chosen from the sidebar, its work is a root as a task chosen there is, and the sheet goes
    // with whatever stood over Home.
    const target = {
      deploymentId,
      threadId: line.threadId,
      ...(requestId === undefined ? {} : { requestId }),
    };
    if (!enterTopLevel(navigation, { name: "Thread", params: target })) navigation.goBack();
  };
  const now = new Date();
  const signIns = (flow.signIns ?? []).map((signIn) => ({
    row: signInAgentRow(signIn, now),
    onPress: () => flow.openSignIn(signIn.requestId),
  }));
  const agents = (roster ?? []).map((line) => ({
    row: rosterAgentRow(line, { now, opens: line.threadId === null ? "page" : "work" }),
    onPress: () => open(line),
  }));
  const active = [...signIns, ...agents.filter(({ row }) => row.active)];
  const quiet = agents.filter(({ row }) => !row.active);
  const unreadable = roster === null && flow.agents.error !== null;
  const empty = roster !== null && active.length === 0 && quiet.length === 0;
  return (
    <>
      <SheetScroll bar={<SheetBar onClose={close} title={title} />} gap={0} testID="agents-sheet">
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
            <>
              <Rows rows={active} />
              {active.length > 0 && quiet.length > 0 ? (
                <View style={styles.hairline} testID="agents-split" />
              ) : null}
              <Rows rows={quiet} />
            </>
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
          <Pressable
            accessibilityHint="Opens External agents in Settings"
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
  readonly rows: readonly { readonly row: AgentRowModel; readonly onPress: () => void }[];
}): ReactNode {
  return props.rows.map(({ row, onPress }) => (
    <AgentRow key={row.key} onPress={onPress} row={row} />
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
