import { presentClientIssue } from "@opensteer/client/feedback";
import {
  accessModeOptions,
  agentWords,
  connectedAgentDistinctions,
  connectedAgentNamePart,
  connectedAgentRosterName,
  deriveSurface,
  formatClockTime,
  formatTimeAgo,
  mutationIdempotencyKey,
  phoneSentence,
  requestDecision,
  canRespondToRequests,
  sessionClock,
  sessionQuestionShare,
  sessionQuestionTitleParts,
  sessionQuestions,
  type HostClient,
  type HostSnapshot,
  type OperationRow,
  type RequestView,
  type SessionStatus,
  type SessionTaskView,
  type SessionTraceStep,
  workWords,
} from "@opensteer/client/host";
import { useStackedLayout } from "../ui/stacked-layout.js";
import {
  useConnectedAgents,
  useSyncingPlaceholder,
  useThreadAgentPlace,
  useThreadTranscript,
  type TaskActivityRead,
} from "@opensteer/client/react";
import { useHeaderHeight } from "@react-navigation/elements";
import {
  createContext,
  use,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  View,
  type HostInstance,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
} from "react-native";
import { TabIdSchema } from "@opensteer/core";
import { ExternalAgentMark } from "../screens/external-agent-mark.js";
import { useShowTab } from "../tabs/viewer-open.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { useContentInsets } from "../ui/pane.js";
import { useGutter, useReadingColumn } from "../ui/screen.js";
import { useScreenAction } from "../ui/client-feedback.js";
import { ComposerAction } from "../ui/composer-action.js";
import { GlassSurface } from "../ui/glass.js";
import { useHostValue, useMobileClient } from "../ui/mobile-client-context.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import { ScrollEdgeSurface } from "../ui/scroll-edge.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import { operationRequestsOf, type OperationRequestItem } from "./agent-session-model.js";
import { useAgentSessionStop, useSessionThread } from "./agent-session-hooks.js";
import { AppCard } from "./app-card.js";
import { TranscriptHostClientContext } from "./attachment-views.js";
import { bottomBarHeight } from "../shell/bottom-bar.js";
import { ComposerDockLayout } from "./composer-dock.js";
import { SessionTraceView } from "./session-trace.js";
import { TranscriptAppTabsContext } from "./surface-chips.js";

export { useSessionRow, useSessionTask } from "./agent-session-hooks.js";
import type { ThreadHeaderState } from "./thread-pane.js";
import { RequestPageLink } from "./request-page-link.js";
import { QuestionCard } from "./waiting-questions.js";

const selectUser = (snapshot: HostSnapshot) => snapshot.user;

/** How near the end the reader must be for the trace to keep following its newest step. */
const followSlop = 48;

/**
 * A task a connected agent works itself, on the same screen a task of Opensteer's own opens in,
 * with three differences. Its bar names the agent rather than a model (`ThreadHeaderState.agent`).
 * Its body starts at the trace of what the agent did, drawn in a task's own rows, with what it
 * asks inline under the step that asks. Where the composer would be, one thin bar says where it
 * stands, with Stop while it can be stopped: nobody types into another agent's task.
 */
export function AgentSessionPane(props: {
  readonly deploymentId: string;
  /**
   * Points at the top of the pane covered by a floating header, as a conversation takes it.
   * Left out, the screen's own navigation bar decides.
   */
  readonly headerClearance?: number | undefined;
  readonly hostClient: HostClient;
  /** The Request this screen was opened for: the pane is scrolled to it. */
  readonly requestId?: string | null | undefined;
  readonly threadId: string;
  readonly title: string;
  readonly view: SessionTaskView;
  readonly onHeader?: ((header: ThreadHeaderState) => void) | undefined;
  /** How reading its steps went, so a slow read and a failed one each say so. */
  readonly read?: Pick<TaskActivityRead, "failed" | "retry"> | undefined;
}): ReactNode {
  const { hostClient, onHeader, threadId, title, view } = props;
  // The pane runs under the bar's floating title and beside whatever stands at its sides (a
  // notch, iPhone Duo's vertical bar with the bar's controls in it, a reserved region), as a
  // conversation does: its content starts below the one and keeps off the others.
  const gutter = useGutter();
  const insets = useContentInsets();
  const column = useReadingColumn();
  const headerHeight = useHeaderHeight();
  const top = props.headerClearance ?? headerHeight;
  const sides = { paddingLeft: gutter + insets.left, paddingRight: gutter + insets.right };
  const thread = useSessionThread(hostClient, threadId);
  const connectionId = thread?.externalWork?.connection.id ?? null;
  const { connections } = useConnectedAgents(hostClient);
  const distinction = useMemo(
    () =>
      connectionId === null
        ? null
        : (connectedAgentDistinctions(connections ?? []).get(connectionId) ?? null),
    [connectionId, connections],
  );
  // Where the agent works now: the task's own tab, else the tab its latest browser step named.
  const place = useThreadAgentPlace(hostClient, threadId);
  const lastPlace = view.trace?.stretches.at(-1)?.place ?? null;
  const traceTab = lastPlace?.tabId ? TabIdSchema.safeParse(lastPlace.tabId) : null;
  const placeTab =
    view.stop === null
      ? null
      : place !== null
        ? { tabId: place.tabId, title: place.title }
        : traceTab?.success === true && lastPlace !== null
          ? { tabId: traceTab.data, title: lastPlace.name }
          : null;
  const name = phoneSentence(connectedAgentRosterName(view.agent).parts, { quoteNames: false });
  useEffect(() => {
    onHeader?.({
      connectionLabel: null,
      title,
      icon: null,
      color: null,
      isVoice: false,
      task: null,
      agent: {
        initial: view.agent.initial,
        providerId: view.agent.providerId,
        name,
        distinction,
        working: view.status.tone === "working",
        connectionId,
        place: placeTab,
      },
    });
  }, [
    connectionId,
    distinction,
    name,
    onHeader,
    placeTab?.tabId,
    placeTab?.title,
    title,
    view.agent.initial,
    view.agent.providerId,
    view.status.tone,
  ]);
  const transcript = useThreadTranscript(hostClient, threadId);
  const requests = useMemo(
    () => operationRequestsOf({ threads: thread ? [thread] : [] }, threadId, transcript.requests),
    [thread, threadId, transcript.requests],
  );
  const questions = useMemo(() => sessionQuestions(transcript.requests), [transcript.requests]);
  const showTab = useShowTab(props.deploymentId, threadId);
  const appTabs = useMemo(() => ({ show: showTab }), [showTab]);
  // Each direct operation's Request stands under the step it decides; one whose step this
  // trace doesn't hold stands after the trace.
  const stepIds = new Set(
    view.trace?.stretches.flatMap((s) => s.steps.flatMap((t) => t.operationIds)),
  );
  const underStep = (step: SessionTraceStep) =>
    requests
      .filter(({ request }) => {
        const id = request.agentOperation?.operationId;
        return id !== undefined && step.operationIds.includes(id);
      })
      .map((item) => (
        <RequestAnchor key={item.request.id} land={item.request.id === props.requestId}>
          <OperationRequestCard hostClient={hostClient} item={item} />
        </RequestAnchor>
      ));
  const loose = requests.filter(({ request }) => {
    const id = request.agentOperation?.operationId;
    return id === undefined || !stepIds.has(id);
  });
  const live = view.status.tone === "working" || view.status.tone === "asking";
  const scroll = useFollowLatest(live);
  const landing = useLanding(scroll, props.requestId ?? null);
  return (
    <View style={styles.pane} testID="agent-session">
      <ComposerDockLayout
        avoidKeyboard={false}
        dock={<SessionBar hostClient={hostClient} threadId={threadId} view={view} />}
      >
        {(clearance) => (
          <ScrollEdgeSurface enabled={props.headerClearance === undefined}>
            <ScrollView
              automaticallyAdjustsScrollIndicatorInsets={false}
              contentContainerStyle={[
                column,
                sides,
                { paddingBottom: clearance + space[16], paddingTop: top + space[8] },
              ]}
              contentInsetAdjustmentBehavior="never"
              onContentSizeChange={scroll.onContentSizeChange}
              onScroll={scroll.onScroll}
              ref={scroll.ref}
              scrollEventThrottle={100}
              scrollIndicatorInsets={{ bottom: clearance, right: insets.right, top }}
              testID="agent-session-scroll"
            >
              <LandingContext value={landing}>
                <View collapsable={false} ref={scroll.content} style={styles.content}>
                  {view.trace === null ? (
                    <TraceUnread read={props.read} />
                  ) : (
                    <SessionTraceView after={underStep} trace={view.trace} />
                  )}
                  {loose.map((item) => (
                    <RequestAnchor key={item.request.id} land={item.request.id === props.requestId}>
                      <OperationRequestCard hostClient={hostClient} item={item} />
                    </RequestAnchor>
                  ))}
                  {questions.map((request) => (
                    <RequestAnchor key={request.id} land={request.id === props.requestId}>
                      <SessionQuestionCard
                        hostClient={hostClient}
                        deploymentId={props.deploymentId}
                        request={request}
                      />
                    </RequestAnchor>
                  ))}
                  <TranscriptHostClientContext value={hostClient}>
                    <TranscriptAppTabsContext value={appTabs}>
                      {transcript.entries.map((entry) =>
                        entry.kind === "plugin" ? <AppCard entry={entry} key={entry.id} /> : null,
                      )}
                    </TranscriptAppTabsContext>
                  </TranscriptHostClientContext>
                </View>
              </LandingContext>
            </ScrollView>
          </ScrollEdgeSurface>
        )}
      </ComposerDockLayout>
    </View>
  );
}

/**
 * Where the trace would be while its steps are not read: nothing for a quick read, a quiet line
 * once a read is slow, and a failed read said plainly with Try again.
 */
function TraceUnread(props: {
  readonly read: Pick<TaskActivityRead, "failed" | "retry"> | undefined;
}): ReactNode {
  const failed = props.read?.failed === true;
  const loading = useSyncingPlaceholder(props.read !== undefined && !failed, 0);
  if (failed)
    return (
      <View style={styles.unread}>
        <AppText role="secondary" tone="muted">
          {
            presentClientIssue({ code: "read-failed", resource: workWords("work.activityName") })
              .title
          }
        </AppText>
        <Pressable accessibilityRole="button" onPress={props.read!.retry} style={styles.link}>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            role="secondaryMedium"
            tone="ember"
          >
            {agentWords("common.tryAgain")}
          </AppText>
        </Pressable>
      </View>
    );
  if (!loading) return null;
  return (
    <AppText role="secondary" tone="muted">
      {workWords("work.activityLoading")}
    </AppText>
  );
}

interface FollowLatest {
  readonly ref: RefObject<ScrollViewInstance | null>;
  /** The scrolled content's own box, which a card's place is measured from. */
  readonly content: RefObject<HostInstance | null>;
  readonly onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  readonly onContentSizeChange: (width: number, height: number) => void;
  /** Whether the reader has scrolled away, so nothing pulls them back. */
  readonly held: RefObject<boolean>;
}

/**
 * Keeps the newest step in view while the agent works, as a live transcript does, until the
 * reader scrolls up to read back; scrolling back to the end follows again.
 */
function useFollowLatest(live: boolean): FollowLatest {
  const ref = useRef<ScrollViewInstance | null>(null);
  const content = useRef<HostInstance | null>(null);
  const held = useRef(false);
  const liveRef = useRef(live);
  liveRef.current = live;
  return useMemo(
    () => ({
      ref,
      content,
      held,
      onScroll: (event: NativeSyntheticEvent<NativeScrollEvent>) => {
        const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
        held.current = contentOffset.y + layoutMeasurement.height < contentSize.height - followSlop;
      },
      onContentSizeChange: () => {
        if (liveRef.current && !held.current) ref.current?.scrollToEnd({ animated: true });
      },
    }),
    [],
  );
}

type Landing = (node: HostInstance | null) => void;
const LandingContext = createContext<Landing | null>(null);

/**
 * Lands the pane on the Request it was opened for, once, when that Request's card is first laid
 * out: the reader came for the question, not the trace above it.
 */
function useLanding(scroll: FollowLatest, requestId: string | null): Landing | null {
  const landed = useRef<string | null>(null);
  return useMemo(() => {
    if (requestId === null) return null;
    return (node: HostInstance | null) => {
      const content = scroll.content.current;
      if (node === null || content === null || landed.current === requestId) return;
      landed.current = requestId;
      scroll.held.current = true;
      // The content box starts where the bar ends, so its offset is where the card meets the bar.
      node.measureLayout(content, (_x: number, y: number) =>
        scroll.ref.current?.scrollTo({ animated: false, y: Math.max(0, y) }),
      );
    };
  }, [requestId, scroll]);
}

/** A Request's card in the pane, the one the pane lands on when it is the one it was opened for. */
function RequestAnchor(props: { readonly children: ReactNode; readonly land: boolean }): ReactNode {
  const land = use(LandingContext);
  const node = useRef<HostInstance | null>(null);
  return (
    <View
      collapsable={false}
      onLayout={() => {
        if (props.land) land?.(node.current);
      }}
      ref={node}
    >
      {props.children}
    </View>
  );
}

const statusDot: Readonly<
  Record<
    SessionStatus["tone"],
    { readonly tone: "green" | "amber" | "red" | "muted"; readonly live: boolean }
  >
> = {
  working: { tone: "green", live: true },
  asking: { tone: "amber", live: false },
  failed: { tone: "red", live: false },
  quiet: { tone: "muted", live: false },
  ended: { tone: "muted", live: false },
};

/**
 * Where the composer would be: one thin glass bar with where the session stands (a dot and one
 * line), its time, and Stop while it can be stopped. That nobody can write here is said to a
 * screen reader, not drawn as a second line.
 */
export function SessionBar(props: {
  readonly hostClient: HostClient;
  readonly threadId: string;
  readonly view: SessionTaskView;
}): ReactNode {
  const { view } = props;
  const { status } = view;
  const stop = useAgentSessionStop(props.hostClient, props.threadId, view.stop?.sessionId ?? null);
  const dot = statusDot[status.tone];
  // The agent's name is quoted where it stands in Opensteer's own sentence; a step names its
  // place plainly, as its row in the trace does.
  const words = phoneSentence(
    status.parts,
    status.parts === view.statusLineParts ? {} : { quoteNames: false },
  );
  return (
    <View style={styles.barStack} testID="agent-session-footer">
      {stop.line === null ? null : <ActionLine line={stop.line} />}
      <GlassSurface shape="capsule" style={styles.bar}>
        <View
          accessibilityHint={view.noComposer}
          accessibilityLiveRegion="polite"
          accessible
          style={styles.barStatus}
        >
          <StatusDot live={dot.live} size={8} tone={dot.tone} />
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="secondaryMedium"
            style={styles.barWords}
            tone={status.tone === "ended" || status.tone === "quiet" ? "muted" : "default"}
          >
            {words}
          </AppText>
          <SessionTime status={status} />
        </View>
        {view.stop === null ? null : (
          <ComposerAction
            busy={stop.running}
            disabled={false}
            kind="stop"
            label={phoneSentence(view.stop.labelParts)}
            onPress={() => {
              if (view.stop) void stop.run();
            }}
          />
        )}
      </GlassSurface>
    </View>
  );
}

/** The step's running clock while it works or asks, else when it last moved. */
function SessionTime(props: { readonly status: SessionStatus }): ReactNode {
  const { since, at } = props.status;
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (since === null) return;
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 1_000);
    return () => clearInterval(timer);
  }, [since]);
  const text = since !== null ? sessionClock(since, now) : at !== null ? formatTimeAgo(at) : null;
  if (!text) return null;
  return (
    <AppText
      maxFontSizeMultiplier={controlFontScaleLimit}
      numberOfLines={1}
      role="caption"
      style={styles.figures}
      tone="muted"
    >
      {text}
    </AppText>
  );
}

/** The connected agent's own question, on its task and in Now. */
export function SessionQuestionCard({
  hostClient,
  deploymentId,
  request,
}: {
  readonly hostClient: HostClient;
  readonly deploymentId: string;
  readonly request: RequestView;
}): ReactNode {
  const thread = useSessionThread(hostClient, request.originatingThreadId);
  const titleParts = sessionQuestionTitleParts(request, thread);
  const user = useHostValue(hostClient, selectUser, null);
  const canRespond = useHostValue(hostClient, canRespondToRequests, false);
  const { drafts } = useMobileClient();
  const showTab = useShowTab(deploymentId, request.originatingThreadId);
  // A connected agent may ask for something it was not given: its page is one step away.
  const agents = useConnectedAgents(hostClient);
  const share = sessionQuestionShare(request, thread, agents.connections);
  if (user === null) return null;
  const surface = deriveSurface([request], user);
  if (surface === null) return null;
  return (
    <View style={styles.question} testID={`session-question:${request.id}`}>
      <RequestPageLink hostClient={hostClient} onOpen={showTab} request={request} />
      <QuestionCard
        canRespond={canRespond}
        deploymentId={deploymentId}
        drafts={drafts}
        hostClient={hostClient}
        surface={surface}
        title={titleParts ? phoneSentence(titleParts) : undefined}
        userId={user.id}
      />
      {share === null ? null : (
        <Pressable
          accessibilityRole="link"
          onPress={() =>
            // Loaded when used: the card itself needs no navigator to show.
            void import("../navigation-ref.js").then(({ navigationRef }) => {
              if (navigationRef.isReady())
                navigationRef.navigate("ConnectedAgent", {
                  deploymentId,
                  connectionId: share.connectionId,
                });
            })
          }
          style={styles.share}
          testID={`session-question-share:${request.id}`}
        >
          <AppText role="secondaryMedium" tone="ember">
            {phoneSentence(share.labelParts)}
          </AppText>
        </Pressable>
      )}
    </View>
  );
}

const glyphs: Readonly<Record<OperationRow["glyph"], SFSymbolName>> = {
  globe: "globe",
  app: "square.grid.2x2",
  plugin: "puzzlepiece.extension",
  list: "list.bullet",
};
const tones: Readonly<Record<OperationRow["outcome"]["tone"], string>> = {
  ok: color.green,
  bad: color.red,
  warn: color.amber,
  muted: color.muted,
  busy: color.textSoft,
};

/** One operation: what it did, who allowed it, and how it ended, stated plainly. */
export function OperationRowView({
  row,
  showModeAndTime,
}: {
  readonly row: OperationRow;
  readonly showModeAndTime?: boolean;
}): ReactNode {
  const stacked = useStackedLayout();
  const glyph = <Symbol name={glyphs[row.glyph]} size={15} tint={color.textSoft} />;
  const mode = showModeAndTime
    ? accessModeOptions.find((option) => option.mode === row.mode)?.label
    : null;
  const words = (
    <View style={stacked ? undefined : styles.grow}>
      <AppText role="secondary">
        {phoneSentence(row.actionParts ?? [row.action], { quoteNames: false })}
      </AppText>
      <AppText role="caption" tone="muted">
        {[mode, row.allowedBy !== mode ? row.allowedBy : null, row.outcome.label]
          .filter(Boolean)
          .join(" · ")}
      </AppText>
      {showModeAndTime ? (
        <AppText role="caption" tone="muted">
          {formatClockTime(row.at)}
        </AppText>
      ) : null}
      {row.detail === null ? null : (
        <AppText role="caption" tone="muted">
          {row.detail}
        </AppText>
      )}
    </View>
  );
  const chip = (
    <View style={[styles.chip, { borderColor: tones[row.outcome.tone] }]}>
      <AppText role="caption" style={{ color: tones[row.outcome.tone] }}>
        {row.outcome.label}
      </AppText>
    </View>
  );
  // At an accessibility text size the mark and the outcome take the top line and the words the
  // full width under them: beside both, every word of a sentence broke inside itself.
  if (stacked)
    return (
      <View style={styles.operationStacked} testID={`operation:${row.id}`}>
        <View style={styles.operationTop}>
          {glyph}
          {chip}
        </View>
        {words}
      </View>
    );
  return (
    <View style={styles.operation} testID={`operation:${row.id}`}>
      {glyph}
      {words}
      {chip}
    </View>
  );
}

const answerSpec = {
  label: "send your answer",
  done: "sent",
  happened: "your answer was sent",
} as const;

/**
 * The Request a direct operation opened: the Home's question and summary, the agent's own
 * words kept apart and labelled, the exact calls behind one tap, and Allow once or Don't
 * allow. Once settled, only what happened.
 */
export function OperationRequestCard(props: {
  readonly hostClient: HostClient;
  readonly item: OperationRequestItem;
}): ReactNode {
  const { hostClient, item } = props;
  const { request, view } = item;
  const [showCalls, setShowCalls] = useState(false);
  const answer = useScreenAction<string, void>(hostClient, `request:${request.id}`, {
    ...answerSpec,
    execute: async (value) => {
      if (view.answers === null) return;
      await hostClient.dispatch({
        type: "request.respond",
        ...requestDecision(request),
        response: { kind: "form", answers: { [view.answers.fieldId]: [value] } },
        idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
      });
    },
  });
  return (
    <View style={styles.card} testID={`operation-request:${request.id}`}>
      <View style={styles.barRow}>
        <ExternalAgentMark
          initial={view.agent.initial}
          providerId={view.agent.providerId}
          size={20}
        />
        <AppText role="secondaryMedium" tone="muted">
          {phoneSentence([connectedAgentNamePart(view.agent)], { quoteNames: true })}
        </AppText>
      </View>
      <AppText role="bodyMedium">{view.question}</AppText>
      {(view.context ?? view.summary) ? (
        <AppText role="secondary">
          {view.contextParts
            ? phoneSentence(view.contextParts, { quoteNames: false })
            : view.summary}
        </AppText>
      ) : null}
      {view.agentWords === null ? null : (
        <View style={styles.agentWords}>
          <AppText role="caption" tone="muted">
            {phoneSentence(view.agentWords.labelParts)}
          </AppText>
          <AppText role="secondary" style={styles.italic} tone="soft">
            {view.agentWords.text}
          </AppText>
        </View>
      )}
      {view.calls === null ? null : (
        <>
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowCalls((shown) => !shown)}
            style={styles.link}
          >
            <AppText role="secondaryMedium" tone="ember">
              {showCalls ? view.calls.hide : view.calls.show}
            </AppText>
          </Pressable>
          {showCalls ? (
            <AppText role="caption" style={styles.calls}>
              {view.calls.text}
            </AppText>
          ) : null}
        </>
      )}
      {view.answers === null ? (
        <AppText role="secondary" tone="muted">
          {view.settledParts ? phoneSentence(view.settledParts) : null}
        </AppText>
      ) : (
        <>
          <View style={styles.answers}>
            <AnswerButton
              busy={answer.running}
              label={view.answers.deny.label}
              onPress={() => void answer.run(view.answers!.deny.value)}
            />
            <AnswerButton
              busy={answer.running}
              label={view.answers.allow.label}
              onPress={() => void answer.run(view.answers!.allow.value)}
              primary
            />
          </View>
          <AppText role="caption" tone="muted">
            {phoneSentence(view.afterParts)}
          </AppText>
        </>
      )}
      {answer.line === null ? null : <ActionLine line={answer.line} onDismiss={answer.dismiss} />}
    </View>
  );
}

function AnswerButton(props: {
  readonly busy: boolean;
  readonly label: string;
  readonly onPress: () => void;
  readonly primary?: boolean;
}): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{ busy: props.busy, disabled: props.busy }}
      disabled={props.busy}
      onPress={props.onPress}
      style={[styles.answer, props.primary === true && styles.primary]}
    >
      <AppText role="secondaryMedium" tone={props.primary === true ? "default" : "soft"}>
        {props.label}
      </AppText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  agentWords: {
    borderStartColor: color.lineStrong,
    borderStartWidth: 2,
    gap: space[4],
    paddingStart: space[8],
  },
  answer: {
    alignItems: "center",
    borderColor: color.lineControl,
    borderRadius: radius.md,
    borderWidth: 1,
    flex: 1,
    justifyContent: "center",
    minHeight: touchTarget,
  },
  answers: { flexDirection: "row", gap: space[8] },
  // As tall as the composer's resting capsule, so the screen keeps a task's rhythm.
  bar: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[4],
    minHeight: bottomBarHeight,
    paddingEnd: space[2],
    paddingStart: space[16],
  },
  barStack: { gap: space[8] },
  barStatus: { alignItems: "center", flex: 1, flexDirection: "row", gap: space[8], minWidth: 0 },
  barWords: { flexShrink: 1 },
  barRow: { alignItems: "center", flexDirection: "row", gap: space[8] },
  calls: { backgroundColor: color.surfaceCode, fontFamily: "Menlo", padding: space[8] },
  card: {
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.md,
    gap: space[8],
    padding: space[12],
  },
  chip: {
    borderRadius: radius.xs,
    borderWidth: 1,
    paddingHorizontal: space[6],
    paddingVertical: 2,
  },
  content: { gap: space[12] },
  figures: { fontVariant: ["tabular-nums"] },
  grow: { flex: 1, minWidth: 0 },
  italic: { fontStyle: "italic" },
  link: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
  operation: { alignItems: "flex-start", flexDirection: "row", gap: space[8] },
  operationStacked: { gap: space[4] },
  operationTop: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  pane: { flex: 1 },
  question: { gap: space[4] },
  share: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
  primary: { backgroundColor: color.emberWash, borderColor: color.emberLine },
  unread: { gap: space[4] },
});
