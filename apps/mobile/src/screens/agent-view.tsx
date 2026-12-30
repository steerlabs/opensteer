import { AccessReceipt } from "../thread/access-receipt.js";
import {
  agentHistoryDayLabel,
  agentWatchTab,
  agentWords,
  connectedAgentDistinctions,
  connectedAgentRosterName,
  phoneSentence,
  requestAgentId,
  workWords,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import {
  useAgentView,
  useHeldTouch,
  useHostSelector,
  useMinuteClock,
} from "@opensteer/client/react";
import { AgentConnectionIdSchema, type AgentLivePlace, type TabId } from "@opensteer/core";
import { useHeaderHeight } from "@react-navigation/elements";
import {
  useFocusEffect,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from "react-native";
import type { VisibleView } from "../notifications/notification-routing.js";
import { useSidebarVisible } from "../sidebar/sidebar-context.js";
import { useShowTab } from "../tabs/viewer-open.js";
import { color, space, touchTarget } from "../theme.js";
import { AgentAsk, AgentDockBar, AgentHoldingRow } from "../thread/agent-cards.js";
import { ComposerDockLayout } from "../thread/composer-dock.js";
import { EarlierButton } from "../thread/earlier-button.js";
import { TraceStretchView } from "../thread/work-trace.js";
import { issueLine } from "../ui/client-feedback.js";
import { useMobileNotifications } from "../ui/notifications-context.js";
import { useContentInsets } from "../ui/pane.js";
import { AppText } from "../ui/primitives.js";
import { Screen, useCenteredContentInsets } from "../ui/screen.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";

export type AgentViewScreenProps = StaticScreenProps<{
  readonly deploymentId: string;
  readonly connectionId: string;
  /** The ask a notification or a pop-up opened the view for: the view opens at it. */
  readonly requestId?: string;
}>;

/** How near the end the reader must be for new work to keep the view at the end. */
const followSlop = 48;

/**
 * A connected agent's one view: everything it did here, oldest first, one day after another,
 * then what it asks now, answered in place, and where the composer would be, how it stands with
 * Stop or Resume and Watch. Nobody types to another agent here: the person steers it from its own
 * app. Its access and connection are in Settings, under Access in the bar.
 */
export function AgentViewScreen(props: AgentViewScreenProps): ReactNode {
  const { deploymentId, connectionId, requestId } = props.route.params;
  const host = useAttachedHost(deploymentId);
  const headerHeight = useHeaderHeight();
  if (host === null)
    return <DeploymentGate deploymentId={deploymentId} paddingTop={headerHeight} />;
  return (
    <AgentView
      connectionId={connectionId}
      deploymentId={deploymentId}
      host={host}
      key={`${deploymentId}:${connectionId}`}
      requestId={requestId ?? null}
    />
  );
}

function AgentView(props: {
  readonly connectionId: string;
  readonly deploymentId: string;
  readonly host: HostClient;
  readonly requestId: string | null;
}): ReactNode {
  const { connectionId, deploymentId, host, requestId } = props;
  const navigation = useNavigation();
  const headerHeight = useHeaderHeight();
  const insets = useContentInsets();
  const sides = useCenteredContentInsets();
  const minute = useMinuteClock(true);
  const today = new Date(minute);
  const [touched, touches] = useHeldTouch();
  const view = useAgentView(host, connectionId, { requestId, touched });
  const { agents, asks, connection, dock, history } = view;
  const distinction = connection
    ? (connectedAgentDistinctions(agents.connections ?? []).get(connectionId) ?? null)
    : null;
  const title = dock
    ? [
        phoneSentence(connectedAgentRosterName(dock.agent).parts, { quoteNames: false }),
        distinction,
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  const access = phoneSentence(view.access, { quoteNames: false });
  useEffect(() => {
    navigation.setOptions({
      title,
      headerTitle: () => (
        <View style={styles.header}>
          <AppText role="bodyMedium" numberOfLines={1} maxFontSizeMultiplier={1.2}>
            {title}
          </AppText>
          {access ? (
            <Pressable
              accessibilityHint="Opens this agent in Settings"
              accessibilityLabel={access}
              accessibilityRole="button"
              hitSlop={8}
              onPress={() => navigation.navigate("ConnectedAgent", { deploymentId, connectionId })}
            >
              <AppText role="caption" tone="muted" numberOfLines={1} maxFontSizeMultiplier={1.2}>
                {access}
              </AppText>
            </Pressable>
          ) : null}
        </View>
      ),
    });
  }, [connectionId, deploymentId, navigation, title, access]);

  // A computer's screen can be available even without a held tab in the list.
  const screen = useWatchTab(host, connectionId, dock?.watch ?? null);
  const watchTab = view.holdings.some((h) => h.id === screen) ? null : screen;
  const showTab = useShowTab(deploymentId);

  // The view keeps to the end while the reader is there.
  const scroll = useRef<ScrollViewInstance | null>(null);
  const atEnd = useRef(true);
  const viewportHeight = useRef(0);
  const [readingLatest, setReadingLatest] = useState(true);
  const reachEnd = useCallback((at: boolean) => {
    atEnd.current = at;
    setReadingLatest(at);
  }, []);
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
    reachEnd(contentSize.height - contentOffset.y - layoutMeasurement.height <= followSlop);
  };
  // An alert about this agent (`notificationAbout`) tells the reader nothing while its view is in
  // front of them at its latest work, and opening the view answers those already delivered.
  const notifications = useMobileNotifications();
  const navigationFocused = useIsFocused();
  const sidebarVisible = useSidebarVisible();
  // Its alerts name their ask: one is this agent's while the phone holds it among its waiting asks.
  const shown = useMemo(
    (): VisibleView => ({
      kind: "agent",
      deploymentId,
      connectionId,
      askedBy: (id) => {
        const asked = host
          .getSnapshot()
          .waitingRequests.find(({ request }) => request.id === id)?.request;
        return asked ? requestAgentId(asked) : null;
      },
    }),
    [connectionId, deploymentId, host],
  );
  useFocusEffect(useCallback(() => notifications.enterView(shown), [notifications, shown]));
  useEffect(() => {
    notifications.readingLatest(shown, navigationFocused && !sidebarVisible && readingLatest);
  }, [navigationFocused, notifications, readingLatest, shown, sidebarVisible]);
  // Opened for one ask (a notification, a pop-up), the view opens at it and keeps it in view
  // while the history above it loads, until the reader scrolls on their own.
  const focus = useRef(requestId);
  const askAt = useRef(new Map<string, number>());
  const showAsk = useCallback(
    (y: number) => {
      reachEnd(false);
      scroll.current?.scrollTo({ y, animated: false });
    },
    [reachEnd],
  );
  useEffect(() => {
    focus.current = requestId;
    const y = requestId === null ? undefined : askAt.current.get(requestId);
    if (y !== undefined) showAsk(y);
  }, [requestId, showAsk]);
  const placeAsk = (id: string, event: LayoutChangeEvent) => {
    const { y } = event.nativeEvent.layout;
    askAt.current.set(id, y);
    if (focus.current === id) showAsk(y);
  };

  if (connection === null || dock === null)
    return (
      <Screen>
        <AppText role="secondary" tone="muted">
          {agents.connections === null && !agents.readFailed
            ? agentWords("common.loading")
            : agentWords("agent.notFound")}
        </AppText>
      </Screen>
    );

  // Opening history is a deliberate move away from the latest item. Leave the
  // disclosure where it was tapped as the content below it grows.
  const readHistory = () => {
    focus.current = null;
    reachEnd(false);
  };
  const earlier = history.more ? (
    <EarlierButton
      page={history.more}
      testID="agent-view-earlier"
      onPress={() => {
        readHistory();
        view.showEarlier();
      }}
    />
  ) : null;
  const earlierIssue = history.more?.issue ? (
    <View accessibilityRole="alert" accessible>
      <AppText role="caption" tone="soft">
        {history.more.issue}
      </AppText>
    </View>
  ) : null;
  const control = dock.control;
  const dockBar = (
    <View>
      {view.disclosure?.expanded && (
        <ScrollView style={styles.holdings}>
          {view.holdings.map((holding) => (
            <AgentHoldingRow
              key={holding.id}
              host={host}
              holding={holding}
              onOpen={() =>
                holding.kind === "tab"
                  ? showTab(holding.id)
                  : navigation.navigate("Thread", { deploymentId, threadId: holding.id })
              }
            />
          ))}
        </ScrollView>
      )}
      <AgentDockBar
        disclosure={view.disclosure}
        busy={view.controlBusy}
        touched={touched}
        distinction={distinction}
        dock={dock}
        // What Stop or Resume came to when it did not go through; a list that could not be read
        // says so on its own.
        issue={agents.issue && !agents.readFailed ? issueLine(agents.issue, "agent-control") : null}
        minute={minute}
        onControl={() => {
          if (control === null) return;
          void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
          void (control.kind === "resume" ? view.resume() : view.stop());
        }}
        onWatch={watchTab === null ? null : () => showTab(watchTab)}
      />
    </View>
  );

  return (
    <Screen edgeToEdge>
      <ComposerDockLayout avoidKeyboard={false} dock={<View {...touches}>{dockBar}</View>}>
        {(clearance) => (
          <ScrollView
            automaticallyAdjustsScrollIndicatorInsets={false}
            contentContainerStyle={{
              paddingLeft: sides.paddingLeft,
              paddingRight: sides.paddingRight,
              paddingBottom: clearance + space[16],
              paddingTop: headerHeight + space[8],
            }}
            contentInsetAdjustmentBehavior="never"
            onLayout={(event) => {
              viewportHeight.current = event.nativeEvent.layout.height;
            }}
            onContentSizeChange={(_, height) => {
              if (height <= viewportHeight.current) reachEnd(true);
              if (atEnd.current && focus.current === null)
                scroll.current?.scrollToEnd({ animated: false });
            }}
            onScroll={onScroll}
            onScrollBeginDrag={() => {
              focus.current = null;
            }}
            ref={scroll}
            scrollEventThrottle={100}
            scrollIndicatorInsets={{ bottom: clearance, right: insets.right, top: headerHeight }}
            testID="agent-view-scroll"
          >
            <View style={styles.content} testID="agent-view">
              {history.days.length === 0 ? (
                <>
                  {earlier}
                  {earlierIssue}
                </>
              ) : null}
              {history.failed ? (
                <View style={styles.failed}>
                  <AppText role="secondary" tone="muted">
                    Couldn’t load this agent’s activity.
                  </AppText>
                  <Pressable accessibilityRole="button" onPress={view.retry} style={styles.retry}>
                    <AppText role="secondaryMedium" tone="ember">
                      {agentWords("common.tryAgain")}
                    </AppText>
                  </Pressable>
                </View>
              ) : history.loading ? (
                <AppText role="secondary" tone="muted">
                  {workWords("work.activityLoading")}
                </AppText>
              ) : history.empty && !view.receipt && asks.length === 0 ? (
                <AppText role="secondary" tone="muted">
                  {workWords("work.activityEmpty")}
                </AppText>
              ) : null}
              {history.days.map((day, index) => (
                <View key={day.day} style={styles.day} testID={`agent-view-day:${day.day}`}>
                  <View style={styles.dayHeading}>
                    <View accessibilityRole="header" accessible>
                      <AppText role="caption" tone="muted">
                        {agentHistoryDayLabel(day, today)}
                      </AppText>
                    </View>
                    <View style={styles.rule} />
                    {index === 0 ? earlier : null}
                  </View>
                  {index === 0 ? earlierIssue : null}
                  {day.items.map((stretch) => (
                    <TraceStretchView
                      key={stretch.key}
                      client={host}
                      connectionId={connectionId}
                      onToggle={readHistory}
                      stretch={stretch}
                    />
                  ))}
                </View>
              ))}
              {view.receipt && <AccessReceipt card={view.receipt} deploymentId={deploymentId} />}
              {asks.map(({ request }) => (
                <View
                  key={request.id}
                  onLayout={(event) => placeAsk(request.id, event)}
                  testID={`agent-view-ask:${request.id}`}
                >
                  <AgentAsk
                    connections={agents.connections}
                    deploymentId={deploymentId}
                    hostClient={host}
                    request={request}
                  />
                </View>
              ))}
            </View>
          </ScrollView>
        )}
      </ComposerDockLayout>
    </Screen>
  );
}

/**
 * The tab Watch opens while the agent's work holds a place: the page it works in, else the page it
 * holds, or a computer's own phone tab. Null when this phone has nothing of that place to show.
 */
function useWatchTab(
  host: HostClient,
  connectionId: string,
  place: AgentLivePlace | null,
): TabId | null {
  const select = useCallback(
    (snapshot: HostSnapshot) => {
      if (place?.kind !== "computer") return null;
      const id = AgentConnectionIdSchema.safeParse(connectionId);
      return id.success ? (agentWatchTab(snapshot, id.data, place)?.tabId ?? null) : null;
    },
    [connectionId, place],
  );
  return useHostSelector(host, select);
}

const styles = StyleSheet.create({
  header: { alignItems: "center", maxWidth: "100%" },
  holdings: { maxHeight: 190 },
  content: { gap: space[16] },
  day: { gap: space[8] },
  dayHeading: {
    alignItems: "center",
    columnGap: space[12],
    flexDirection: "row",
    flexWrap: "wrap",
  },
  rule: { backgroundColor: color.lineStrong, flex: 1, height: StyleSheet.hairlineWidth },
  failed: { gap: space[4] },
  retry: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
});
