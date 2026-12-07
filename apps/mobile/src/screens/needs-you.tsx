import { useShowsLive } from "../ui/connection-live.js";
import { useSessionRow } from "../thread/agent-session-hooks.js";
import { presentClientIssue } from "@opensteer/client/feedback";
import { useHostSelector, useHostSnapshot } from "@opensteer/client/react";
import {
  needsYouAgentRequest,
  needsYouEntryKey,
  phoneSentence,
  sameTaskListSource,
  sessionSlotFromHome,
  taskList,
  threadInDirectory,
  type HostClient,
  type HostSnapshot,
  type TaskRow,
} from "@opensteer/client/host";
import { requestTitleText } from "@opensteer/core";
import type { NeedsYouEntry } from "@opensteer/protocol";
import { StackActions, useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useReducedMotion } from "react-native-reanimated";
import type { RootParamList } from "../navigation.js";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { setTaskDone, taskTextInset, TaskRowView } from "../threads/task-row.js";
import { openTopLevel } from "../top-level.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { PlaceholderRows } from "../ui/placeholder.js";
import { AppText } from "../ui/primitives.js";
import { Screen, useListContentInsets } from "../ui/screen.js";
import { ScrollEdgeSurface } from "../ui/scroll-edge.js";
import { Symbol } from "../ui/symbol.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { ConnectedAgentLine } from "../thread/connected-agent-line.js";

export function NeedsYouScreen(props: StaticScreenProps<{ readonly deploymentId: string }>) {
  const { deploymentId } = props.route.params;
  const client = useAttachedHost(deploymentId);
  if (!client) return <DeploymentGate deploymentId={deploymentId} />;
  return <NeedsYouList client={client} deploymentId={deploymentId} />;
}

const earlierFailed = presentClientIssue({ code: "read-failed", resource: "earlier requests" });

/**
 * What waits on the person, as the Host pages it: read once anything does,
 * and kept current by the Host client from then on. The Needs you list, Home's
 * card and the sidebar's pill all read this one page.
 */
function useNeedsYouPage(client: HostClient) {
  const page = useHostSelector(client, (snapshot) => snapshot.needsYou);
  const summaries = useHostSelector(client, (snapshot) => snapshot.attentionSummaries);
  const count = useHostSelector(client, (snapshot) => snapshot.needsYouCount);
  const ready = useHostSelector(client, (snapshot) => snapshot.connection === "connected");
  useEffect(() => {
    if (ready && count && page == null) void client.loadEarlierNeedsYou().catch(() => undefined);
  }, [client, count, page, ready, summaries]);
  return { count, page, summaries };
}

/**
 * Everything waiting on the person, each drawn as the task it waits in with
 * its ask under the title. A row opens the task at that request over this
 * list, so Back returns here.
 */
function NeedsYouList({ client, deploymentId }: { client: HostClient; deploymentId: string }) {
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList>>();
  const insets = useListContentInsets(space[32]);
  const { count, page, summaries } = useNeedsYouPage(client);
  const { snapshot } = useHostSnapshot(client, sameTaskListSource);
  // Each waiting task's own row, where the task list has it, for its mark and state.
  const listed = useMemo(() => {
    const list = taskList(snapshot);
    return new Map(
      [...list.working, ...list.ready, ...list.done].map((row) => [row.threadId, row]),
    );
  }, [snapshot]);
  const open = useCallback(
    (threadId: string, requestId: string) =>
      navigation.dispatch(StackActions.push("Thread", { deploymentId, requestId, threadId })),
    [deploymentId, navigation],
  );
  const moveTask = useCallback(
    (row: TaskRow, done: boolean) => setTaskDone(client, row.threadId, done),
    [client],
  );
  const [loading, setLoading] = useState(false);
  const [earlier, setEarlier] = useState<ActionLineValue | null>(null);
  const loadMore = async () => {
    setLoading(true);
    setEarlier(null);
    try {
      await client.loadEarlierNeedsYou();
    } catch {
      setEarlier({
        key: "earlier",
        text: earlierFailed.title,
        tone: "muted",
        link: { label: "Try again", onPress: () => void loadMore() },
      });
    } finally {
      setLoading(false);
    }
  };
  return (
    <Screen edgeToEdge>
      <ScrollEdgeSurface>
        <ScrollView
          contentContainerStyle={[
            styles.content,
            {
              // Rows carry their own inset, so the gutter is where their mark column begins.
              paddingBottom: insets.paddingBottom,
              paddingLeft: Math.max(0, insets.paddingLeft - space[12]),
              paddingRight: Math.max(0, insets.paddingRight - space[12]),
            },
          ]}
          contentInsetAdjustmentBehavior="automatic"
        >
          {page == null && count === undefined ? (
            <View style={styles.loading}>
              <PlaceholderRows />
            </View>
          ) : null}
          {count === 0 || page?.entries.length === 0 ? (
            <AppText role="secondary" style={styles.empty} tone="muted">
              Nothing needs you.
            </AppText>
          ) : null}
          {page == null &&
            summaries?.map((entry) => (
              <View key={entry.id} style={styles.summary}>
                <AppText numberOfLines={1} role="secondary">
                  {entry.title}
                </AppText>
                {entry.preview ? (
                  <AppText numberOfLines={1} role="caption" style={styles.ask}>
                    {entry.preview}
                  </AppText>
                ) : null}
              </View>
            ))}
          {page?.entries.map((entry) => (
            <NeedsYouRow
              client={client}
              entry={entry}
              key={needsYouEntryKey(entry)}
              listed={listed.get(entry.navigationThreadId)}
              onOpen={open}
              onSetDone={moveTask}
            />
          ))}
          {earlier ? (
            <View style={styles.earlier}>
              <ActionLine line={earlier} />
            </View>
          ) : null}
          {page?.window.hasMore ? (
            <Pressable
              accessibilityHint="Lists the requests from before these"
              accessibilityRole="button"
              accessibilityState={{ busy: loading }}
              disabled={loading}
              onPress={() => void loadMore()}
              style={({ pressed }) => [styles.more, pressed && styles.morePressed]}
            >
              {loading ? (
                <ActivityIndicator color={color.muted} size="small" />
              ) : (
                <AppText role="secondaryMedium" tone="muted">
                  Earlier requests
                </AppText>
              )}
            </Pressable>
          ) : null}
        </ScrollView>
      </ScrollEdgeSurface>
    </Screen>
  );
}

function NeedsYouRow(props: {
  readonly client: HostClient;
  readonly entry: NeedsYouEntry;
  readonly listed: TaskRow | undefined;
  readonly onOpen: (threadId: string, requestId: string) => void;
  readonly onSetDone: (row: TaskRow, done: boolean) => void;
}): ReactNode {
  const { client, entry, onOpen } = props;
  const threadId = entry.request.originatingThreadId;
  const thread = useHostSelector(client, (snapshot) => threadInDirectory(threadId, snapshot));
  const agentRequest = needsYouAgentRequest(
    entry.request,
    sessionSlotFromHome(thread?.externalWork),
  );
  const open = useCallback(
    () => onOpen(entry.navigationThreadId, entry.request.id),
    [entry.navigationThreadId, entry.request.id, onOpen],
  );
  const row = waitingRow(entry, props.listed);
  const live = useShowsLive(client.connection);
  const session = useSessionRow(agentRequest ? null : client, row.threadId);
  if (agentRequest) {
    return (
      <ConnectedAgentLine
        host={client}
        threadId={threadId}
        sessionId={agentRequest.stop?.sessionId ?? null}
        agent={agentRequest.agent}
        title={phoneSentence(agentRequest.listTitleParts)}
        onOpen={open}
        needsYou
      />
    );
  }
  return (
    <TaskRowView
      ask={requestTitleText(entry.request.presentation)}
      hostClient={client}
      live={live}
      onOpen={open}
      onSetDone={props.onSetDone}
      row={row}
      session={session}
      selected={false}
      shelf="open"
      time={null}
    />
  );
}

/**
 * The task a request waits in, as a task row draws it: its own row where the
 * task list has one, and otherwise what the request says of it.
 */
function waitingRow(entry: NeedsYouEntry, listed: TaskRow | undefined): TaskRow {
  if (listed !== undefined)
    return listed.tone === "needs-you" ? listed : { ...listed, tone: "needs-you" };
  return {
    askedAt: entry.request.createdAt,
    canBeDone: false,
    color: null,
    done: false,
    doneAt: null,
    icon: null,
    line: requestTitleText(entry.request.presentation),
    place: null,
    quiet: false,
    quietlyDone: false,
    stopped: false,
    threadId: entry.navigationThreadId,
    title: entry.title,
    tone: "needs-you",
    unread: false,
  };
}

/**
 * Home's word on what waits on the person, above what to ask next: the first
 * request, in the task it waits in, and how many more. Nothing while nothing
 * waits. The card opens that task at that request top-level, where its
 * notification would; the line under it pushes the Needs you list.
 */
export function NeedsYouCard(props: {
  readonly client: HostClient;
  readonly deploymentId: string;
}): ReactNode {
  const { deploymentId } = props;
  const navigation = useNavigation<NativeStackNavigationProp<RootParamList>>();
  const { page } = useNeedsYouPage(props.client);
  const first = page?.entries[0];
  if (page == null || first === undefined || page.count === 0) return null;
  const openFirst = (): void => {
    const state = navigation.getState();
    const action =
      state === undefined
        ? null
        : openTopLevel(state, {
            name: "Thread",
            params: {
              deploymentId,
              requestId: first.request.id,
              threadId: first.navigationThreadId,
            },
          });
    if (action !== null) navigation.dispatch(action);
  };
  return (
    <NeedsYouCardView
      ask={requestTitleText(first.request.presentation)}
      count={page.count}
      onMore={() => navigation.dispatch(StackActions.push("NeedsYou", { deploymentId }))}
      onOpen={openFirst}
      title={first.title}
    />
  );
}

/**
 * Whether a request waits on the person, for Home to give its card the stage: by the Host's
 * count before the page is read (the card reads it), then by the page.
 */
export function needsYouShown(snapshot: Pick<HostSnapshot, "needsYou" | "needsYouCount">): boolean {
  const page = snapshot.needsYou;
  return page == null
    ? (snapshot.needsYouCount ?? 0) > 0
    : page.entries.length > 0 && page.count > 0;
}

/**
 * The card as drawn: under "Needs you", in the attention colour as the
 * sidebar labels its sections, one request in its task, and the way to the
 * rest.
 */
export function NeedsYouCardView(props: {
  /** What the request asks. */
  readonly ask: string;
  /** Everything waiting, this one included. */
  readonly count: number;
  readonly onMore: () => void;
  readonly onOpen: () => void;
  /** The task it waits in. */
  readonly title: string;
}): ReactNode {
  const reduceMotion = useReducedMotion();
  const { count } = props;
  const more = count - 1;
  const position = count > 1 ? `1 of ${count}` : null;
  return (
    <View style={styles.waiting}>
      <View accessibilityRole="header" style={styles.label}>
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.labelText}
        >
          Needs you
        </AppText>
      </View>
      <Pressable
        accessibilityHint="Opens this task at its request"
        accessibilityLabel={[`Needs you: ${props.title}`, props.ask, position]
          .filter((part) => part !== null)
          .join(", ")}
        accessibilityRole="button"
        onPress={props.onOpen}
        style={({ pressed }) => [
          styles.card,
          pressed && (reduceMotion ? styles.cardPressedStill : styles.cardPressed),
        ]}
      >
        <Symbol name="exclamationmark.circle" size={18} tint={color.amber} weight="semibold" />
        <View style={styles.words}>
          <View style={styles.titleLine}>
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              numberOfLines={1}
              role="secondaryMedium"
              style={styles.title}
            >
              {props.title}
            </AppText>
            {position === null ? null : (
              <AppText
                maxFontSizeMultiplier={controlFontScaleLimit}
                role="caption"
                style={styles.position}
              >
                {position}
              </AppText>
            )}
          </View>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.ask}
          >
            {props.ask}
          </AppText>
        </View>
      </Pressable>
      {more === 0 ? null : (
        <Pressable
          accessibilityHint="Opens everything that needs you"
          accessibilityRole="button"
          onPress={props.onMore}
          style={({ pressed }) => [styles.moreWaiting, pressed && styles.morePressed]}
        >
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="secondaryMedium"
            style={styles.title}
            tone="muted"
          >
            {more === 1 ? "1 more needs you" : `${more} more need you`}
          </AppText>
          <Symbol name="chevron.right" size={13} tint={color.muted} weight="semibold" />
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  ask: { color: color.amber },
  card: {
    ...material.attention,
    alignItems: "center",
    borderRadius: radius.lg,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget,
    paddingHorizontal: space[12],
    paddingVertical: space[10],
  },
  cardPressed: { ...material.attentionPressed },
  cardPressedStill: { ...material.attentionPressed, transform: [] },
  content: { paddingTop: space[4] },
  earlier: { paddingLeft: taskTextInset },
  empty: { paddingHorizontal: taskTextInset, paddingVertical: space[12] },
  label: { paddingHorizontal: space[12] },
  labelText: { color: color.amber, fontWeight: "600" },
  loading: { paddingHorizontal: space[12], paddingTop: space[20] },
  more: {
    alignItems: "flex-start",
    borderRadius: radius.md,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingLeft: taskTextInset,
  },
  morePressed: { ...material.quiet },
  moreWaiting: {
    alignItems: "center",
    borderRadius: radius.md,
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
    paddingHorizontal: space[12],
  },
  position: { color: color.mutedDim, fontVariant: ["tabular-nums"] },
  summary: { gap: space[2], paddingLeft: taskTextInset, paddingVertical: space[8] },
  title: { flexShrink: 1 },
  titleLine: { alignItems: "center", flexDirection: "row", gap: space[8] },
  waiting: { gap: space[4] },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});
