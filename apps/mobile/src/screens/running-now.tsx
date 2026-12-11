import { type HostClient, type RunningNow } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useEffect, type ReactNode } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { useMobileState } from "../ui/mobile-client-context.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";
import { useGutter } from "../ui/screen.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { RunningCommandView, RunningRowView, useRunningHere } from "../thread/running-now.js";
import { AgentEngine, threadEngine } from "../thread/agent-mark.js";
import { AgentGround } from "../thread/agent-ground.js";
import { AgentsLive } from "../thread/subagent-rows.js";
import { useShowsLive } from "../ui/connection-live.js";
import { useScreenShowing } from "../thread/screen-showing.js";

export type RunningNowScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly threadId: string;
}>;

type Item =
  | { readonly kind: "row"; readonly row: RunningNow["rows"][number] }
  | { readonly kind: "command"; readonly command: RunningNow["commands"][number] };

/**
 * Running now, opened from its capsule: each subagent, task and command
 * working for this conversation — every open task it handed out among them,
 * those that need the reader first — with its live line, its time and Stop
 * where its engine allows. Its bar is the form sheets' own: the title, and
 * one close control on iOS and Android alike. It closes itself when the last
 * one settles; a row opens over the conversation, so back returns there.
 */
export function RunningNowScreen(props: RunningNowScreenProps): ReactNode {
  const { deploymentId, threadId } = props.route.params;
  const { selection } = useMobileState();
  const navigation = useNavigation();
  if (selection.deploymentId !== deploymentId || selection.hostClient === null) {
    return (
      <View style={styles.sheet}>
        <SheetBar onClose={() => navigation.goBack()} title="Running now" />
        <View style={styles.gone}>
          <AppText role="secondary" tone="muted">
            This Opensteer is no longer open.
          </AppText>
        </View>
      </View>
    );
  }
  return (
    <RunningList
      deploymentId={deploymentId}
      hostClient={selection.hostClient}
      threadId={threadId}
    />
  );
}

function RunningList(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly threadId: string;
}): ReactNode {
  const { deploymentId, hostClient, threadId } = props;
  const navigation = useNavigation();
  const insets = useContentInsets();
  const gutter = useGutter();
  const live = useShowsLive(hostClient.connection);
  const connected = useHostSelector(
    hostClient,
    useCallback(
      (snapshot) => {
        const thread = snapshot.threads.find(({ id }) => id === threadId);
        const environment = snapshot.environments.find(({ id }) => id === thread?.environmentId);
        return environment?.status === "connected";
      },
      [threadId],
    ),
  );
  const reachable = live && connected;
  const engine = useHostSelector(
    hostClient,
    useCallback((snapshot) => threadEngine(snapshot, threadId), [threadId]),
  );
  const model = useRunningHere(hostClient, threadId, reachable, useScreenShowing());
  const empty = model === null;
  useEffect(() => {
    if (empty && navigation.isFocused()) navigation.goBack();
  }, [empty, navigation]);
  const items: readonly Item[] =
    model === null
      ? []
      : [
          ...model.rows.map((row) => ({ kind: "row" as const, row })),
          ...model.commands.map((command) => ({ command, kind: "command" as const })),
        ];
  const open = useCallback(
    (row: RunningNow["rows"][number]) => {
      const opens = row.card.opens;
      if (opens === null) return;
      navigation.goBack();
      navigation.dispatch(
        opens.kind === "thread"
          ? StackActions.push("Thread", { deploymentId, threadId: opens.threadId })
          : StackActions.push("Subagent", {
              deploymentId,
              nodeId: opens.nodeId,
              threadId: opens.threadId,
            }),
      );
    },
    [deploymentId, navigation],
  );
  return (
    <AgentsLive value={reachable}>
      <AgentEngine value={engine}>
        <AgentGround value={color.surfaceElevated}>
          {/* The list is the sheet's own child, as iOS sizes it to each detent; the bar is its
              held first row, and it scrolls beneath. */}
          <FlatList
            contentContainerStyle={{
              paddingBottom: insets.bottom + space[16],
              paddingLeft: gutter + insets.left,
              paddingRight: gutter + insets.right - space[8],
            }}
            data={items}
            keyExtractor={(item) => (item.kind === "row" ? item.row.card.key : item.command.key)}
            ListHeaderComponent={
              <SheetBar onClose={() => navigation.goBack()} title="Running now" />
            }
            // The bar runs to the sheet's edges, outside the rows' gutter.
            ListHeaderComponentStyle={{
              marginLeft: -(gutter + insets.left),
              marginRight: -(gutter + insets.right - space[8]),
            }}
            renderItem={({ item }) =>
              item.kind === "row" ? (
                <RunningRowView
                  hostClient={hostClient}
                  onOpen={() => open(item.row)}
                  row={item.row}
                />
              ) : (
                <RunningCommandView command={item.command} />
              )
            }
            stickyHeaderIndices={[0]}
            style={styles.sheet}
          />
        </AgentGround>
      </AgentEngine>
    </AgentsLive>
  );
}

const styles = StyleSheet.create({
  gone: { alignItems: "center", flex: 1, justifyContent: "center", padding: space[24] },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
});
