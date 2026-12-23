import { failureLine } from "../ui/client-feedback.js";
import { type HostClient, type RunningNow } from "@opensteer/client/host";
import { useBackgroundOutput, useHostSelector } from "@opensteer/client/react";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { useContentInsets } from "../ui/pane.js";
import { useGutter } from "../ui/screen.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { SheetBar } from "../ui/sheet-bar.js";
import { Symbol } from "../ui/symbol.js";
import { AnswerPill } from "../thread/answer-pill.js";
import { RunningCommandView, RunningRowView, useRunningHere } from "../thread/running-now.js";
import { AgentEngine, threadEngine } from "../thread/agent-mark.js";
import { AgentGround } from "../thread/agent-ground.js";
import { AgentsLive } from "../thread/subagent-rows.js";
import { useShowsLive } from "../ui/connection-live.js";
import { useScreenShowing } from "../thread/screen-showing.js";
import { useAttachedHost } from "./deployment-gate.js";
import { DeploymentSheetGate } from "./sheet-gate.js";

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
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null)
    return <DeploymentSheetGate deploymentId={deploymentId} title="Running now" />;
  return <RunningList deploymentId={deploymentId} hostClient={hostClient} threadId={threadId} />;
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
  const [shown, setShown] = useState<string | null>(null);
  const output = useBackgroundOutput(hostClient, reachable && shown !== null ? threadId : null);
  const left = model?.commands.flatMap((command) => (command.left ? [command.left] : [])) ?? [];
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
                <RunningCommandView
                  command={item.command}
                  onPress={
                    item.command.left && item.command.left.kind !== "scheduled"
                      ? () => setShown(shown === item.command.key ? null : item.command.key)
                      : undefined
                  }
                  output={
                    shown !== item.command.key || !item.command.left
                      ? undefined
                      : reachable
                        ? output?.get(item.command.left.id)?.trimEnd() || "No output yet"
                        : "Its output shows when this computer is back."
                  }
                />
              )
            }
            extraData={[shown, output, reachable]}
            {...(left.length
              ? {
                  ListFooterComponent: (
                    <StopLeft
                      count={left.length}
                      hostClient={hostClient}
                      stopping={left[0]!.stopping}
                      threadId={threadId}
                    />
                  ),
                }
              : {})}
            stickyHeaderIndices={[0]}
            style={styles.sheet}
          />
        </AgentGround>
      </AgentEngine>
    </AgentsLive>
  );
}

/** Ends everything that outlived a reply: it runs in one AI session, which ends whole. */
function StopLeft(props: {
  readonly count: number;
  readonly hostClient: HostClient;
  readonly stopping: boolean;
  readonly threadId: string;
}): ReactNode {
  const [asked, setAsked] = useState(false);
  const [line, setLine] = useState<ActionLineValue | null>(null);
  const busy = asked || props.stopping;
  return (
    <View style={styles.stop}>
      <AnswerPill
        busy={busy}
        icon={<Symbol name="stop.fill" size={10} tint={color.textSoft} />}
        label={props.count === 1 ? "Stop" : `Stop all ${props.count}`}
        onPress={() => {
          setAsked(true);
          setLine(null);
          void props.hostClient
            .stopBackgroundWork(props.threadId)
            .catch((error: unknown) =>
              setLine(
                failureLine(error, { label: "stop what this task left running" }, "stop-left"),
              ),
            )
            .finally(() => setAsked(false));
        }}
        tone="secondary"
      />
      {line ? <ActionLine line={line} /> : null}
    </View>
  );
}

const styles = StyleSheet.create({
  stop: { alignItems: "flex-start", gap: space[8], paddingTop: space[12] },
  sheet: { backgroundColor: color.surfaceElevated, flex: 1 },
});
