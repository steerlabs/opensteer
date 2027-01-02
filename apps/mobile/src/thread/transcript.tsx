import { useSecondClock } from "./second-clock.js";
import {
  cloudComputerDiskWasFull,
  cloudComputerDiskFullCode,
  supportEmail,
} from "@opensteer/control-plane-protocol";
import { useNavigation } from "@react-navigation/native";
import { useCloudDiskSettings, useMessageHistory, useReplyHistory } from "@opensteer/client/react";
import { accessSteps, useAccessReceipt } from "@opensteer/client/react";
import { AccessReceipt, AccessFailure } from "./access-receipt.js";
import { TranscriptRunContext } from "@opensteer/client/react";
import type { HostClient } from "@opensteer/client/host";
import {
  ActiveUsageLimitContext,
  useTranscriptMessage,
  useTranscriptText,
  useUsageLimitSteps,
  type ActiveUsageLimit,
} from "@opensteer/client/react";
import {
  compactionDisclosure,
  compactionLabel,
  executionChangeLabel,
  isTerminalRunEntryStatus,
  providerRetryDetail,
  providerRetryLabel,
} from "@opensteer/client/host";
import { presentMessageDelivery } from "@opensteer/client/feedback";
import {
  useClientConnection,
  useClientConnectionName,
  useMainComputerAway,
} from "@opensteer/client/react";
import {
  assistantByline,
  incomingMessageAction,
  conversationActivities,
  conversationTurn,
  formatClockTime,
  formatDuration,
  hasRunOutcome,
  isRunEngineRetired,
  isRunRestarting,
  isRunTerminationUnproven,
  isUsageLimitRunFailure,
  runInterruptedMessage,
  runInterruptedTitle,
  runOutcomeMessage,
  runOutcomeTitle,
  silentRunLabel,
  incomingMessagePreview,
  messageAuthorName,
  noteAuthor,
  messageFoldLines,
  pluginReceiptOutcome,
  thoughtTitle,
  turnByline,
  turnFolds,
  turnOpen,
  turnState,
  turnTrace,
  turnWords,
  workRows,
  traceWindow,
  turnReplyIds,
  workSummary,
  type ActivityStepHead,
  type AnsweredQuestionEntry,
  isActiveSubagent,
  type AgentCard,
  type AgentGroup,
  type MessageDeliveryAction,
  type MessageEntry,
  type ReasoningEntry,
  type RunEntry,
  type StretchRow,
  type SubagentDetailEntry,
  type ToolEntry,
  type RequestReceiptEntry,
  type ThreadActivityIndicator,
  type TraceItem,
  type TranscriptGroup,
  type TranscriptVoice,
  type Turn,
  type TurnAgents,
  type TurnDeferredWork,
  type WorkEntry,
  type WorkGroup,
  type WorkRow,
  type WorkSummary,
} from "@opensteer/client/host";
import { AttachmentIdSchema, voiceCallSeed } from "@opensteer/core";
import { replyParts, type ReplyPart } from "@opensteer/shared/markdown";
import { visualMediaType } from "@opensteer/shared/transcriptMedia";
import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AsleepActivityLine, asleepToolsOf } from "./asleep-activity-line.js";
import * as Clipboard from "expo-clipboard";
import { Linking, Pressable, StyleSheet, View } from "react-native";
import Animated, { LayoutAnimationConfig } from "react-native-reanimated";
import { CodeLines, Markdown } from "../markdown/markdown.js";
import { color, controlBorderWidth, material, radius, space, touchTarget } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { useScreenAction } from "../ui/client-feedback.js";
import { useSelectedHostClient } from "../ui/mobile-client-context.js";
import { CopyMark } from "../ui/copy-mark.js";
import { appear, bubblePop, bubbleRise, exit } from "../ui/motion.js";
import { useReduceMotion } from "../ui/reduce-motion.js";
import { AppText, TypingDots } from "../ui/primitives.js";
import { AgentGround } from "./agent-ground.js";
import { AnsweredQuestionView } from "./answered-question.js";
import { MessageFold } from "./message-fold.js";
import { Shimmer } from "../ui/shimmer.js";
import { Symbol } from "../ui/symbol.js";
import {
  AgentGroupRow,
  AgentNews,
  AgentRow,
  AgentScopeProvider,
  AgentsLive,
  useRemembered,
  WorkflowRow,
  type AgentScope,
} from "./subagent-rows.js";
import {
  DelegationLine,
  TaskCards,
  TaskScopeContext,
  ThreadMark,
  useAgentScope,
  useTurnAgents,
  type TaskScope,
} from "./task-line.js";
import { AppCard } from "./app-card.js";
import { EngineMark } from "./settings/engine-mark.js";
import { MessageAttachments, TranscriptHostClientContext } from "./attachment-views.js";
import { Bubble, bubble, bubbleEdge } from "./bubble.js";
import { ComputerUseLine, KeptComputerStopLine, useComputerLine } from "./computer-use-line.js";
import { EditedMark } from "./edited-mark.js";
import type { LinkAction } from "./link-context.js";
import { MessageHold, MessageMore, WaitingHold } from "./message-hold.js";
import { risesOnce } from "./message-rise.js";
import {
  deliveryMenu,
  MessageDelivery,
  MessageDeliveryContext,
  rejectedBubble,
} from "./message-delivery.js";
import { ReplyPlaces } from "./reply-places.js";
import { MessagePages, MessagePlaces, TracePlace } from "./surface-chips.js";
import { StepHead, TraceGlyph, TracePacked, TraceRow } from "./trace-row.js";
import { trace } from "./trace-styles.js";
import { WorkGroupRow } from "./work-group.js";
import { BoundedScroll } from "../ui/edge-fade.js";

/**
 * The transcript, one row per group.
 *
 * The reader's messages are bubbles. In a conversation, what another agent or
 * an automation sends its agent reads as one line that opens in place.
 *
 * Prose and compact tool rows share the reading stream. Status is a separate
 * line, and command/output details open in a sheet, because a phone's reading
 * column is no place for a terminal.
 */

export const TranscriptGroupRow = memo(function TranscriptGroupRow(props: {
  /**
   * Reads as a conversation: each turn shows its reply as Opensteer's message
   * and keeps everything else it did in its Activity, opened from that
   * message's menu.
   */
  readonly conversation?: boolean;
  /**
   * In a conversation, the Activity this turn's reply opens: the key from
   * `replyActivityKeys`, or null when the reply did nothing on the way.
   */
  readonly activityKey?: string | null;
  /** Opens a reply's Activity by its key. */
  readonly onOpenActivity?: ((activityKey: string) => void) | undefined;
  /** Given, the reply under way in a conversation opens its Activity. */
  readonly onOpenReplyUnderWay?: (() => void) | undefined;
  /** Given, each reply in a conversation offers to be quoted into the composer. */
  readonly onReply?: ((message: MessageEntry) => void) | undefined;
  /** The next row carries on from this one, so the tail belongs to that row. */
  readonly continued?: boolean;
  readonly group: TranscriptGroup;
  readonly live?: boolean;
  /**
   * The reader's choice for this row, or null for its default. The pane holds
   * it across rows leaving the list's mounted window.
   */
  readonly open: boolean | null;
  /** `inPlace`: what the reader opens grows below its first line, which stays where it is. */
  readonly onToggleOpen: (rowKey: string, open: boolean, inPlace?: boolean) => void;
  readonly reveal?: string | null;
  readonly highlightRequestId: string | null;
  /** Opens one step's detail. */
  readonly onOpenStep: (entryId: string) => void;
  /** Opens another Thread this one points at: a delegation, or an agent's message. */
  readonly onOpenThread: (threadId: string) => void;
  /** The air above this row: a turn's own rows sit closer than two turns do. */
  readonly spacingTop: number;
  /** When this row was said, where a pause has passed in a conversation. */
  readonly time?: string | null;
  readonly viewerUserId: string | null;
  /** The Voice Thread, where the words that open a call stand for the call. */
  readonly voiceThread?: boolean;
}): ReactNode {
  const { group } = props;
  return (
    <View style={{ marginTop: props.spacingTop }}>
      {props.time ? (
        <AppText role="caption" style={styles.time} tone="muted">
          {props.time}
        </AppText>
      ) : null}
      {group.kind === "plugin" ? (
        <AppCard entry={group.entry} />
      ) : group.kind === "turn" ? (
        props.conversation === true ? (
          <ConversationTurn
            activityKey={props.activityKey ?? null}
            continued={props.continued === true}
            live={props.live ?? true}
            onOpenActivity={props.onOpenActivity}
            onOpenReplyUnderWay={props.onOpenReplyUnderWay}
            onReply={props.onReply}
            onOpenThread={props.onOpenThread}
            turn={group.turn}
            turnKey={group.key}
          />
        ) : (
          <TurnView
            reveal={props.reveal ?? null}
            highlightRequestId={props.highlightRequestId}
            onOpenStep={props.onOpenStep}
            onToggle={props.onToggleOpen}
            open={props.open}
            turn={group.turn}
            turnKey={group.key}
            live={props.live ?? true}
          />
        )
      ) : group.kind === "assignment" ? (
        <TaskCards entries={[group.entry]} live={props.live ?? true} />
      ) : group.kind === "delegation" ? (
        <DelegationLine delegation={group.entry} onOpenThread={props.onOpenThread} />
      ) : group.kind === "question" ? (
        <AnsweredQuestionRow
          entry={group.entry}
          open={props.open === true}
          onToggle={() => props.onToggleOpen(group.key, props.open === true, true)}
        />
      ) : props.voiceThread === true &&
        group.entry.messageKind !== "assistant" &&
        group.entry.body === voiceCallSeed ? (
        <CallDivider createdAt={group.entry.createdAt} />
      ) : (
        <Message
          answer={group.answer === true}
          continued={props.continued === true}
          conversation={props.conversation === true}
          joinedRun={props.conversation !== true && group.joinedRun === true}
          onReply={props.onReply}
          onToggle={() => props.onToggleOpen(group.key, props.open === true, true)}
          open={props.open === true}
          message={group.entry}
          onOpenThread={props.onOpenThread}
          viewerUserId={props.viewerUserId}
        />
      )}
    </View>
  );
});

/**
 * The air above a row, given what spoke before it: the gap between two rows is
 * the cheapest way to say whether they belong to one turn or to two.
 */
export function transcriptSpacing(previous: TranscriptVoice | null, next: TranscriptVoice): number {
  if (previous === null) return 0;
  return previous === next ? space[6] : space[24];
}

/* ---- A turn ---- */

function TurnView(props: {
  readonly reveal?: string | null;
  readonly highlightRequestId: string | null;
  readonly onOpenStep: (entryId: string) => void;
  readonly onToggle: (turnKey: string, open: boolean) => void;
  readonly open: boolean | null;
  readonly turn: Turn;
  readonly turnKey: string;
  readonly live?: boolean;
}): ReactNode {
  const { onToggle, turn, turnKey } = props;
  const folds = turnFolds(turn);
  const open = turnOpen(turn, props.open);
  if (
    turn.run?.compaction &&
    (turn.run.compaction.reason === "idle" || turn.run.compaction.reason === "before-send")
  )
    return <CompactionDivider run={turn.run} />;
  return (
    <View style={styles.taskTurn}>
      {!turn.continued && turn.run?.executionChange ? (
        <TurnNotice title={executionChangeLabel(turn.run.executionChange)} tone="quiet" />
      ) : null}
      {turn.run?.compaction ? <CompactionDivider run={turn.run} /> : null}
      {turn.run?.retry?.status === "retrying" ? <ProviderRetryNotice run={turn.run} /> : null}
      <TurnContent
        {...(folds ? { fold: { onToggle: () => onToggle(turnKey, open), open } } : {})}
        reveal={props.reveal ?? null}
        highlightRequestId={props.highlightRequestId}
        onOpenStep={props.onOpenStep}
        // A Run split by a message that joined it shows its pages once, on its latest
        // stretch, and only once it is done: while it works, its stops are in the trace.
        // They trail the reply's actions, so the turn ends in one row.
        {...(turn.continued === true || turnState(turn) !== "settled"
          ? {}
          : {
              used: <ReplyPlaces turn={turn} turnKey={props.turnKey} />,
            })}
        turn={turn}
        live={props.live ?? true}
      />
      {accessSteps(turn.work).map((entry) => (
        <AccessStep key={entry.id} entry={entry} />
      ))}
      <TaskCards entries={turn.assignments} live={props.live ?? true} />
      {turn.run !== null && hasRunOutcome(turn.run) ? <RunOutcome run={turn.run} /> : null}
    </View>
  );
}

function AgentByline({ agent }: { agent: NonNullable<ReturnType<typeof assistantByline>> }) {
  return (
    <View style={styles.byline}>
      <ThreadMark threadId={agent.threadId} />
      <AppText role="secondary" numberOfLines={1} style={styles.agentName}>
        {agent.displayName}
      </AppText>
    </View>
  );
}

/** One status line above the reply opens the steps in place. */
function WorkStatus(props: {
  readonly summary: WorkSummary;
  readonly turn: Turn;
  readonly live?: boolean;
  /** Given, the line is the disclosure for the turn's folded trace. */
  readonly onToggle?: () => void;
  readonly open?: boolean;
}): ReactNode {
  const { summary, turn } = props;
  const line = useComputerLine(turn, props.live !== false);
  const working = props.live !== false && summary.working === true;
  const restarting = summary.state === "live" && isRunRestarting(turn.run);
  const toggle =
    props.onToggle === undefined ? null : { onToggle: props.onToggle, open: props.open === true };
  if (line?.kind === "now")
    return <ComputerUseLine key={line.now.session.sessionId} now={line.now} toggle={toggle} />;
  if (line?.kind === "kept")
    return <KeptComputerStopLine key={line.stop.sessionId} stop={line.stop} toggle={toggle} />;
  const words = (
    <StatusWords
      label={restarting ? "Restarting" : summary.label}
      live={working}
      // A clock that cannot tick says nothing true: out of the Host's reach the line is just "Working".
      since={working && !restarting ? summary.since : undefined}
    />
  );
  if (toggle === null)
    return (
      <View accessibilityLabel="Agent status" style={[trace.row, styles.status]}>
        {words}
      </View>
    );
  return (
    <Pressable
      accessibilityHint={toggle.open ? "Hides this reply's steps" : "Shows this reply's steps"}
      accessibilityRole="button"
      accessibilityState={{ expanded: toggle.open }}
      onPress={toggle.onToggle}
      style={({ pressed }) => [
        trace.row,
        styles.status,
        styles.statusButton,
        pressed && trace.pressed,
      ]}
    >
      {words}
      <Symbol
        name={toggle.open ? "chevron.down" : "chevron.right"}
        size={11}
        tint={color.mutedDim}
      />
    </Pressable>
  );
}

/**
 * The status line's words. Given `since`, they say how long the work has gone
 * on, and only this line redraws as that ticks.
 */
function StatusWords(props: {
  readonly label: string;
  readonly live: boolean;
  readonly since: string | undefined;
}): ReactNode {
  const { label, since } = props;
  const ground = useContext(AgentGround);
  const ticking = props.live && since !== undefined;
  const now = useSecondClock(ticking);
  const start = since === undefined ? Number.NaN : Date.parse(since);
  const elapsed = Math.max(0, now - start);
  // The first second reads "0s", so the line holds its width as the clock starts.
  const text = Number.isNaN(start)
    ? label
    : `${label} · ${elapsed < 1_000 ? "0s" : formatDuration(elapsed)}`;
  return (
    <Shimmer active={props.live && since === undefined} ground={ground}>
      <AppText
        {...(props.live ? { accessibilityLabel: label } : {})}
        numberOfLines={1}
        role="secondary"
        style={[trace.label, trace.figures, props.live && { color: color.text }]}
      >
        {text}
      </AppText>
    </Shimmer>
  );
}

/**
 * Which Activity each turn of a conversation opens, by the turn's key. A
 * message that joins a Run splits it into turns, and only the last carries the
 * reply; every one of them opens that reply's Activity. A reply that did
 * nothing on the way has no Activity to open, and no turn of it is listed.
 */
export function replyActivityKeys(groups: readonly TranscriptGroup[]): ReadonlyMap<string, string> {
  const keys = new Map<string, string>();
  for (const activity of conversationActivities(groups)) {
    if (
      activity.steps.length === 0 &&
      !(activity.turn.run?.status === "completed" && activity.turn.run.replyMessageId === null)
    )
      continue;
    for (const key of activity.keys) keys.set(key, activity.key);
  }
  return keys;
}

/**
 * One turn of a conversation. Opensteer's reply is its message, after what a
 * chat said on the way, and until there is one something holds its place:
 * Opensteer typing, or its work on the reader's Mac with the Stop for it.
 * Everything else the turn did is its Activity, opened from the typing or the
 * reply's menu, so the conversation reads as what was said.
 */
function ConversationTurn(props: {
  readonly onOpenThread: (threadId: string) => void;
  readonly activityKey: string | null;
  readonly continued: boolean;
  readonly live: boolean;
  readonly onOpenActivity: ((activityKey: string) => void) | undefined;
  readonly onOpenReplyUnderWay: (() => void) | undefined;
  readonly onReply: ((message: MessageEntry) => void) | undefined;
  readonly turn: Turn;
  readonly turnKey: string;
}): ReactNode {
  const { activityKey, onOpenActivity, turn } = props;
  const view = useMemo(() => conversationTurn(turn), [turn]);
  // The line the pane drew this row for: a quiet stretch has nothing else to show.
  const line = useComputerLine(turn, props.live);
  const composing = view.composing && line === null;
  const said = view.reply ? [...view.answers, view.reply] : view.answers;
  // Words arrive only if their typing was on screen: those already there when
  // the Thread opened, or that scrolling brought back, just stand there.
  const typed = useRef(false);
  if (composing) typed.current = true;
  const [stood] = useState(() => new Set(said.map(({ id }) => id)));
  if (
    turn.run?.compaction &&
    (turn.run.compaction.reason === "idle" || turn.run.compaction.reason === "before-send")
  )
    return <CompactionDivider run={turn.run} />;
  const onActivity =
    activityKey === null || onOpenActivity === undefined
      ? undefined
      : () => onOpenActivity(activityKey);
  const outcome =
    turn.run !== null &&
    (view.unprompted ? turn.run.status === "failed" : hasRunOutcome(turn.run)) ? (
      turn.run.status === "completed" && turn.run.replyMessageId === null ? (
        <Pressable accessibilityRole="button" onPress={onActivity}>
          <AppText role="caption" tone="muted" style={{ fontSize: 12.5 }}>
            {silentRunLabel(turn.run)}
          </AppText>
        </Pressable>
      ) : (
        <RunOutcome conversation run={turn.run} />
      )
    ) : null;
  return (
    <View style={styles.turn}>
      {!turn.continued && turn.run?.executionChange ? (
        <TurnNotice title={executionChangeLabel(turn.run.executionChange)} tone="quiet" />
      ) : null}
      {turn.run?.compaction ? <CompactionDivider run={turn.run} /> : null}
      {turn.run?.retry?.status === "retrying" ? <ProviderRetryNotice run={turn.run} /> : null}
      {line?.kind === "now" ? (
        <ComputerUseLine key={line.now.session.sessionId} now={line.now} />
      ) : line?.kind === "kept" ? (
        <KeptComputerStopLine key={line.stop.sessionId} stop={line.stop} />
      ) : null}
      {turn.source ? <TurnSource source={turn.source} onOpenThread={props.onOpenThread} /> : null}
      <ConversationAgents live={props.live} turn={turn} />
      <View style={styles.replyColumn}>
        {said.map((message, index) => (
          <ReplyBubble
            arrived={typed.current && !stood.has(message.id)}
            continued={props.continued || composing || index < said.length - 1}
            key={message.id}
            message={message}
            onActivity={onActivity}
            onReply={props.onReply}
            showSurfaces={message === view.reply}
            turn={turn}
            turnKey={message === view.reply ? props.turnKey : null}
          />
        ))}
        {view.reply !== null ? null : composing ? (
          <Typing
            // Until it has done anything on the way there is nothing to open.
            onPress={activityKey === null ? undefined : props.onOpenReplyUnderWay}
            still={!props.live}
          />
        ) : view.startHold !== null ? (
          <WorkingIndicator
            indicator={{ kind: "status", label: view.startHold }}
            live={props.live}
          />
        ) : null}
      </View>
      {composing && isRunRestarting(turn.run) ? (
        <Animated.View accessibilityLiveRegion="polite" entering={appear}>
          <AppText role="caption" tone="muted">
            Restarting
          </AppText>
        </Animated.View>
      ) : null}
      {accessSteps(turn.work).map((entry) => (
        <AccessStep key={entry.id} entry={entry} />
      ))}
      <TaskCards entries={turn.assignments} live={props.live} />
      {/* A turn that ended without a reply says how, and its Activity opens
          from that line, as a reply's opens from holding it. */}
      {outcome !== null && view.reply === null && onActivity !== undefined ? (
        <View style={styles.outcomeRow}>
          <View style={styles.outcome}>{outcome}</View>
          <Pressable
            accessibilityLabel="Run details"
            accessibilityRole="button"
            hitSlop={space[12]}
            onPress={onActivity}
            style={styles.outcomeOpen}
          >
            <Symbol name="chevron.right" size={11} tint={color.muted} />
          </Pressable>
        </View>
      ) : (
        outcome
      )}
    </View>
  );
}

/**
 * Opensteer's reply, as the stack of bubbles it reads as: its words, and each
 * block of code on its own. Nothing sits on a bubble; holding one is
 * what offers what can be done with it. Under them, the pages and apps its Run used.
 */
function ReplyBubble(props: {
  readonly arrived?: boolean;
  readonly continued: boolean;
  readonly showSurfaces?: boolean;
  readonly turn?: Turn;
  readonly turnKey: string | null;
  readonly message: MessageEntry;
  readonly onActivity?: (() => void) | undefined;
  readonly onReply: ((message: MessageEntry) => void) | undefined;
}): ReactNode {
  const scope = useContext(TaskScopeContext);
  const client = useContext(TranscriptHostClientContext);
  const message = useTranscriptMessage(
    scope?.hostClient ?? null,
    scope?.threadId ?? null,
    props.message,
    true,
  );
  const { onReply } = props;
  const finished =
    props.showSurfaces !== false &&
    (props.turn === undefined || turnState(props.turn) === "settled");
  const { source, onFork } = useReplyHistory(message, finished ? props.turn?.run : null);
  const visual = carriesVisual(client, message);
  const words = visual ? "" : message.body;
  const parts = useMemo(() => replyParts(words), [words]);
  const reply = useMemo(
    () => (onReply === undefined ? undefined : () => onReply(message)),
    [message, onReply],
  );
  return (
    <TranscriptRunContext.Provider value={message.runId ?? null}>
      <Animated.View
        {...(props.arrived === true ? { entering: bubblePop } : {})}
        style={styles.replyColumn}
      >
        {parts.map((part, index) => (
          <ReplyPartRow
            key={index}
            onActivity={props.onActivity}
            onFork={onFork}
            onReply={reply}
            part={part}
            reportId={message.id}
            streaming={message.streaming === true && index === parts.length - 1}
            tail={!props.continued && index === parts.length - 1}
            whole={parts.length > 1 ? message.body : undefined}
          />
        ))}
        {!visual && parts.length === 0 ? (
          // With no words to hold, the files are what offers Reply, Run Details and Report.
          <MessageHold
            onActivity={props.onActivity}
            onFork={onFork}
            onReply={reply}
            previewRadius={radius.md}
            reportId={message.id}
            text=""
          >
            <MessageAttachments attachments={message.attachments ?? []} />
          </MessageHold>
        ) : (
          <MessageAttachments
            attachments={message.attachments ?? []}
            {...(visual ? { title: message.body } : {})}
          />
        )}
        <MessagePages pages={message.pages ?? []} />
        <MessagePlaces places={message.places ?? []} />
        {visual || onFork ? (
          <View style={styles.marks}>
            <MessageMore
              onActivity={props.onActivity}
              onFork={onFork}
              onReply={reply}
              reportId={message.id}
              text={words}
            />
          </View>
        ) : null}
        {source ? <ForkSource source={source} /> : null}
        {/* The record of a finished reply; while its Run works, the conversation's header follows it. */}
        {finished ? (
          <ReplyPlaces
            turn={props.turn ?? { runId: message.runId, work: [] }}
            turnKey={props.turnKey}
          />
        ) : null}
      </Animated.View>
    </TranscriptRunContext.Provider>
  );
}

/** Words that lay out as lines of a paragraph, so a bubble can size itself by the longest. */
const notOnlyParagraphs = /^\s*(?:[-*+]\s|\d{1,9}[.)]\s|#{1,6}\s|>|\|)/mu;

function ReplyPartRow(props: {
  readonly onFork: (() => void) | undefined;
  readonly onActivity: (() => void) | undefined;
  readonly onReply: (() => void) | undefined;
  readonly part: ReplyPart;
  readonly reportId: string;
  /** The reply is still arriving and this is its last part. */
  readonly streaming: boolean;
  readonly tail: boolean;
  readonly whole: string | undefined;
}): ReactNode {
  const { part } = props;
  const wide = part.kind === "code" || (part.kind === "prose" && part.wide);
  const fits = !wide && !notOnlyParagraphs.test(part.text);
  return (
    <View style={styles.partRow}>
      <MessageHold
        code={part.kind === "code"}
        onFork={props.onFork}
        onActivity={props.onActivity}
        onReply={props.onReply}
        previewRadius={bubble.radius}
        reportId={props.reportId}
        style={wide ? styles.wideHold : styles.bubbleHold}
        text={part.text}
        whole={props.whole}
      >
        <Bubble
          fill={part.kind === "code" ? color.surfaceElevated : color.bubbleTheirs}
          fit={fits ? part.text : null}
          style={part.kind === "code" ? styles.codeBubble : undefined}
          tail={props.tail}
        >
          {part.kind === "code" ? (
            <CodeLines selectable={false} text={part.text} />
          ) : (
            <Markdown look="bubble" streaming={props.streaming} text={part.text} />
          )}
        </Bubble>
      </MessageHold>
      {part.kind === "prose" ? null : (
        <CopyMark accessibilityLabel="Copy code" style={styles.partCopy} text={part.text} />
      )}
    </View>
  );
}

/**
 * Opensteer composing, in the shape its reply will take. Given `onPress`, it
 * opens that reply's Activity, where the reader is already looking; until the
 * reply has done anything on the way there is nothing to open.
 */
function Typing(props: {
  readonly onPress?: (() => void) | undefined;
  readonly still?: boolean;
}): ReactNode {
  return (
    <Animated.View
      accessibilityLabel="Opensteer is replying"
      accessibilityLiveRegion="polite"
      entering={bubblePop}
      style={styles.typingRow}
    >
      {props.onPress === undefined ? (
        <View style={styles.typing}>
          <TypingShape still={props.still === true} />
        </View>
      ) : (
        <Pressable
          accessibilityHint="Opens Run details"
          accessibilityLabel="Show what Opensteer is doing"
          accessibilityRole="button"
          hitSlop={4}
          onPress={props.onPress}
          style={({ pressed }) => [styles.typing, pressed && styles.typingPressed]}
        >
          <TypingShape still={props.still === true} />
        </Pressable>
      )}
    </Animated.View>
  );
}

/** Its dots, and the two small circles Messages trails from a bubble still being written. */
function TypingShape(props: { readonly still: boolean }): ReactNode {
  return (
    <>
      <TypingDots still={props.still} />
      <View style={[styles.typingTrail, styles.typingTrailNear]} />
      <View style={[styles.typingTrail, styles.typingTrailFar]} />
    </>
  );
}

/**
 * Everything a reply did on the way to it, in the order it happened, drawn
 * with the rows a task's transcript uses: the body of its Activity.
 */
export function ConversationSteps(props: {
  readonly entries: readonly WorkEntry[];
  readonly reveal?: string | null;
  readonly highlightRequestId: string | null;
  readonly live: boolean;
  readonly onOpenStep: (entryId: string) => void;
  readonly turn: Turn;
}): ReactNode {
  return (
    <View style={styles.steps}>
      <TurnContent
        entries={props.entries}
        reveal={props.reveal ?? null}
        highlightRequestId={props.highlightRequestId}
        live={props.live}
        onOpenStep={props.onOpenStep}
        status={false}
        turn={props.turn}
      />
    </View>
  );
}

interface TurnContentProps {
  /** What of the turn to draw; all of its work unless a conversation keeps its reply apart. */
  readonly entries?: readonly WorkEntry[];
  /** Given, the turn's steps fold behind its status line, which opens and closes them (`turnFolds`). */
  readonly fold?: { readonly onToggle: () => void; readonly open: boolean };
  readonly reveal?: string | null;
  readonly highlightRequestId: string | null;
  readonly onOpenStep: (entryId: string) => void;
  /** Conversation activity already has its own heading. */
  readonly status?: boolean;
  /**
   * What the finished reply used (`ReplyPlaces`): drawn on its last
   * word's actions line, after the actions, or after the rows when the turn
   * ended without words.
   */
  readonly used?: ReactNode;
  readonly turn: Turn;
  readonly live: boolean;
}

/** A turn's rows, its helpers among them, where the pane holds the Host they are read from. */
function TurnContent(props: TurnContentProps): ReactNode {
  const scope = useContext(TaskScopeContext);
  const agentScope = useAgentScope();
  return scope === null || agentScope === null ? (
    <TurnRows {...props} agents={null} agentScope={null} focused={false} />
  ) : (
    <TurnContentWithAgents {...props} agentScope={agentScope} scope={scope} />
  );
}

function TurnContentWithAgents(
  props: TurnContentProps & { readonly agentScope: AgentScope; readonly scope: TaskScope },
): ReactNode {
  const { entries, turn } = props;
  const drawn = useMemo(
    () => (entries === undefined ? turn : { ...turn, work: entries }),
    [entries, turn],
  );
  const agents = useTurnAgents(props.scope, drawn, props.fold?.open === false);
  return <TurnRows {...props} agents={agents} focused={props.scope.focused} />;
}

/** A helper's card or group, standing in the trace where its first card started. */
type AgentTraceRow =
  | { readonly kind: "agents"; readonly key: string; readonly group: AgentGroup }
  | { readonly kind: "workflow"; readonly key: string; readonly card: AgentCard };

function useDeferredWorkLoading(
  hostClient: HostClient | null,
  threadId: string | null,
  deferredWork: readonly TurnDeferredWork[] | undefined,
  enabled: boolean,
) {
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  const [attempt, setAttempt] = useState(0);
  const anchorIds = useMemo(
    () => (deferredWork ?? []).map((entry) => entry.itemId),
    [deferredWork],
  );
  const anchorKey = anchorIds.join("\0");
  useEffect(() => {
    if (!enabled || !hostClient || !threadId || anchorIds.length === 0) {
      setState("idle");
      return;
    }
    let cancelled = false;
    setState("loading");
    void Promise.all(anchorIds.map((anchorId) => hostClient.loadDeferredWork(threadId, anchorId)))
      .then((results) => {
        if (!cancelled) setState(results.every(Boolean) ? "idle" : "error");
      })
      .catch(() => {
        if (!cancelled) setState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [anchorKey, attempt, enabled, hostClient, threadId]);
  return {
    loading: state === "loading" && anchorIds.length > 0,
    error: state === "error" && anchorIds.length > 0,
    retry: () => setAttempt((count) => count + 1),
  };
}

function TurnRows(
  props: TurnContentProps & {
    readonly agents: TurnAgents | null;
    readonly agentScope: AgentScope | null;
    readonly focused: boolean;
  },
): ReactNode {
  const { agents, agentScope, fold, highlightRequestId, onOpenStep, turn } = props;
  const scope = useContext(TaskScopeContext);
  const [showAll, setShowAll] = useState(false);
  const active = turnState(turn) !== "settled";
  const status = props.status !== false;
  const summary = useMemo(() => (status ? workSummary(turn) : null), [status, turn]);
  const agent = status ? turnByline(turn, scope?.threadId ?? null) : null;
  const byline = agent ? <AgentByline agent={agent} /> : null;
  // Closed, only the last word stays mounted, keeping long transcripts light to scroll;
  // helpers still at work stand outside the fold instead.
  const closed = fold?.open === false;
  const deferred = useDeferredWorkLoading(
    scope?.hostClient ?? null,
    scope?.threadId ?? null,
    turn.deferredWork,
    !closed,
  );
  // Rebuilt whenever the turn changes, which a helper's progress does each
  // second; a row or group standing on the same entries is handed back as the
  // same object, so only what changed draws again.
  const held = useRef<HeldTrace>(emptyHeld);
  const items = useMemo(() => {
    const work = closed
      ? turnWords(turn).filter((entry) => entry.kind !== "node" || entry.nodeKind === "task")
      : (props.entries ?? turn.work);
    const next = newHeld(active);
    const rows = holdRows(held.current, workRows(work, { active }), next);
    // The turn says what of its trace is live; folded, it is its last word alone.
    const drawn = holdGroups(
      held.current,
      closed ? turnTrace(rows, null) : turnTrace(rows, turn),
      next,
    );
    held.current = next;
    return drawn;
  }, [active, closed, props.entries, turn]);
  const replyId = status && !active ? turn.answerId : undefined;
  const replyIds = useMemo(
    () => (status && !active ? turnReplyIds(turn) : undefined),
    [active, status, turn],
  );
  const shown = useMemo(
    () =>
      traceWindow(items, {
        showAll: closed || showAll,
        keep: props.reveal ?? null,
        replyIds,
      }),
    [closed, items, props.reveal, replyIds, showAll],
  );
  const drawnItems = useMemo(() => withAgentsInTrace(shown.items, agents), [agents, shown.items]);
  const cards = useMemo(
    () =>
      agents?.rows.flatMap((row) =>
        row.kind === "agents"
          ? row.group.cards
          : row.kind === "workflow"
            ? [row.card, ...(row.card.workflow?.phases.flatMap(({ members }) => members) ?? [])]
            : [],
      ) ?? [],
    [agents],
  );
  const live = props.live;
  const renderRow = useCallback(
    (row: StretchRow) => (
      <WorkRowView
        active={active}
        highlightRequestId={highlightRequestId}
        live={live}
        onOpenStep={onOpenStep}
        row={row}
      />
    ),
    [active, highlightRequestId, live, onOpenStep],
  );
  const usedInReply =
    props.used !== undefined &&
    replyId !== undefined &&
    drawnItems.some((item) => item.kind === "row" && item.row.entry.id === replyId);
  const line =
    summary === null ? null : (
      <WorkStatus
        summary={summary}
        turn={turn}
        live={props.live}
        {...(fold === undefined ? {} : fold)}
      />
    );
  return (
    <AgentRowsScope live={props.live} scope={agentScope}>
      {active ? null : byline}
      {active && byline ? (
        <View style={styles.speaker}>
          {byline}
          {line}
        </View>
      ) : (
        line
      )}
      {agentScope === null ? null : <AgentNews cards={cards} focused={props.focused} />}
      {closed && agents?.keptOutside && agentScope !== null ? (
        <AgentGroupRow group={agents.keptOutside} />
      ) : null}
      {!closed && deferred.loading ? (
        <AppText role="caption" tone="muted">
          Loading steps…
        </AppText>
      ) : !closed && deferred.error ? (
        <Pressable accessibilityRole="button" onPress={deferred.retry}>
          <AppText role="caption" tone="muted">
            Couldn’t load steps · Tap to retry
          </AppText>
        </Pressable>
      ) : null}
      {shown.hidden > 0 ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => setShowAll(true)}
          style={styles.earlier}
        >
          <AppText role="secondary" style={trace.label}>
            Show earlier work
          </AppText>
        </Pressable>
      ) : null}
      {/* Steps ease in and out after the turn is first drawn. Notes stay
          unanimated when a streamed message receives its durable id. */}
      <LayoutAnimationConfig skipEntering>
        {drawnItems.map((item) => {
          switch (item.kind) {
            case "agents":
              return agentScope === null ? null : (
                <AgentGroupRow group={item.group} key={item.key} />
              );
            case "workflow":
              return agentScope === null ? null : <WorkflowRow card={item.card} key={item.key} />;
            case "group":
              return (
                <Animated.View entering={appear} exiting={exit} key={item.key}>
                  <WorkGroupRow
                    group={item.group}
                    live={props.live}
                    renderRow={renderRow}
                    reveal={props.reveal ?? null}
                  />
                </Animated.View>
              );
            case "thinking":
              return (
                <Animated.View entering={appear} exiting={exit} key={item.key}>
                  <ThinkingRow label={item.label} live={props.live} />
                </Animated.View>
              );
            case "row": {
              const { row } = item;
              const content = (
                <WorkRowView
                  active={active}
                  answer={row.entry.id === replyId}
                  run={turn.run}
                  {...(usedInReply && row.entry.id === replyId ? { used: props.used } : {})}
                  highlightRequestId={highlightRequestId}
                  live={props.live}
                  onOpenStep={onOpenStep}
                  row={row}
                  key={item.key}
                />
              );
              // A row and the group it settled from share the item's key and this
              // wrapper, so a live stretch of one step settling into its row stays put.
              return row.kind === "note" ? (
                content
              ) : (
                <Animated.View entering={appear} exiting={exit} key={item.key}>
                  {content}
                </Animated.View>
              );
            }
          }
        })}
      </LayoutAnimationConfig>
      {usedInReply ? null : props.used}
    </AgentRowsScope>
  );
}

/** Where helper rows open and whether their time still moves, for the rows inside. */
function AgentRowsScope(props: {
  readonly children: ReactNode;
  readonly live: boolean;
  readonly scope: AgentScope | null;
}): ReactNode {
  if (props.scope === null) return props.children;
  return (
    <AgentsLive value={props.live}>
      <AgentScopeProvider value={props.scope}>{props.children}</AgentScopeProvider>
    </AgentsLive>
  );
}

/**
 * The rows and groups a trace drew last time, by key, to hand back unchanged,
 * and whether that trace was live: a row reads its entry differently once its
 * trace is not, so none is handed across that change.
 */
interface HeldTrace {
  readonly active: boolean;
  readonly groups: Map<string, WorkGroup>;
  readonly rows: Map<string, WorkRow>;
}

const emptyHeld: HeldTrace = { active: true, groups: new Map(), rows: new Map() };

function newHeld(active: boolean): HeldTrace {
  return { active, groups: new Map(), rows: new Map() };
}

/** A row stands on one entry; while that entry is the same object, so is everything drawn from it. */
function sameWorkRow(left: WorkRow, right: WorkRow): boolean {
  return left.kind === right.kind && left.entry === right.entry;
}

function holdRows(prior: HeldTrace, rows: readonly WorkRow[], next: HeldTrace): WorkRow[] {
  return rows.map((row) => {
    const held = prior.active === next.active ? prior.rows.get(row.key) : undefined;
    const kept = held !== undefined && sameWorkRow(held, row) ? held : row;
    next.rows.set(kept.key, kept);
    return kept;
  });
}

/**
 * A group is drawn from its rows and, while it is under way, what it is doing
 * now, so one standing on the same rows and saying the same of itself is the
 * same group. What it is doing can change with no row changing: once the
 * subagents it waits on finish, "Waiting on 2 subagents" becomes "Thinking".
 */
function holdGroups(prior: HeldTrace, items: readonly TraceItem[], next: HeldTrace): TraceItem[] {
  return items.map((item) => {
    if (item.kind !== "group") return item;
    const held = prior.groups.get(item.key);
    const same =
      held !== undefined &&
      sameLive(held.live, item.group.live) &&
      held.rows.length === item.group.rows.length &&
      held.rows.every((row, index) => row === item.group.rows[index]);
    const group = same ? held : item.group;
    next.groups.set(item.key, group);
    return same ? { ...item, group } : item;
  });
}

/** Whether a group under way says the same of what it is doing now: its head, and its thought's line. */
function sameLive(left: WorkGroup["live"], right: WorkGroup["live"]): boolean {
  if (left === null || right === null) return left === right;
  return (
    left.thought === right.thought &&
    left.head.label === right.head.label &&
    left.head.detail === right.head.detail &&
    left.head.detailKind === right.head.detailKind &&
    left.head.icon === right.head.icon &&
    left.head.tone === right.head.tone
  );
}

type DrawnTraceItem = TraceItem | AgentTraceRow;

/**
 * Places each run of helper cards at the spot its first visible card started;
 * everything else in the trace stands as it is.
 */
function withAgentsInTrace(
  items: readonly TraceItem[],
  agents: TurnAgents | null,
): readonly DrawnTraceItem[] {
  const homes = new Map<string, AgentTraceRow>();
  for (const row of agents?.rows ?? []) {
    if (row.kind === "agents")
      for (const card of row.group.cards)
        homes.set(card.key, { group: row.group, key: `agents:${row.group.key}`, kind: "agents" });
    else if (row.kind === "workflow")
      homes.set(row.card.key, {
        card: row.card,
        key: `workflow:${row.card.key}`,
        kind: "workflow",
      });
  }
  const drawn = new Set<string>();
  return items.flatMap((item): DrawnTraceItem[] => {
    if (item.kind !== "row" || item.row.kind !== "subagent") return [item];
    const home = homes.get(`node:${item.row.entry.nodeId}`);
    if (home === undefined || drawn.has(home.key)) return [];
    drawn.add(home.key);
    return [home];
  });
}

/**
 * A conversation draws no trace, so a turn's subagents stand above its typing or its
 * reply, where they would otherwise never be seen. Settled, a group folds to
 * its one line; the reply is the summary.
 */
function ConversationAgents(props: { readonly live: boolean; readonly turn: Turn }): ReactNode {
  const scope = useContext(TaskScopeContext);
  const agentScope = useAgentScope();
  if (scope === null || agentScope === null) return null;
  return (
    <HeldConversationAgents
      agentScope={agentScope}
      live={props.live}
      scope={scope}
      turn={props.turn}
    />
  );
}

function HeldConversationAgents(props: {
  readonly agentScope: AgentScope;
  readonly live: boolean;
  readonly scope: TaskScope;
  readonly turn: Turn;
}): ReactNode {
  const agents = useTurnAgents(props.scope, props.turn, false);
  if (agents === null) return null;
  return (
    <View style={styles.chatAgents}>
      <AgentNews
        cards={agents.rows.flatMap((row) =>
          row.kind === "agents" ? row.group.cards : row.kind === "workflow" ? [row.card] : [],
        )}
        focused={props.scope.focused}
      />
      <AgentRowsScope live={props.live} scope={props.agentScope}>
        {agents.rows.map((row) =>
          row.kind === "agents" ? (
            <AgentGroupRow group={row.group} key={row.group.key} />
          ) : row.kind === "workflow" ? (
            <WorkflowRow card={row.card} key={row.card.key} />
          ) : null,
        )}
      </AgentRowsScope>
    </View>
  );
}

/**
 * Where an opened thought reads its whole text from: the conversation on
 * screen, or, in a subagent's own steps, that subagent.
 */
interface ThoughtSource {
  readonly client: HostClient | undefined;
  readonly threadId: string | undefined;
  readonly nodeId: string | undefined;
  readonly generation: number | undefined;
}

const ThoughtSourceContext = createContext<ThoughtSource | null>(null);

/** A subagent's own steps: what it wrote, a helper it started, or its trace between them. */
type SubagentPart =
  | TraceItem
  | {
      readonly entry: Extract<SubagentDetailEntry, { kind: "message" }>;
      readonly key: string;
      readonly kind: "message";
    }
  | { readonly card: AgentCard; readonly key: string; readonly kind: "agent" };

/**
 * A subagent's own steps, drawn as a turn's trace is: what it said as prose,
 * the subagents it started as their cards, and between them its thoughts and
 * tool calls as rows and groups, the stretch under way live while it works.
 * Only its end can be under way: while it works, that is its live stretch, or
 * the Thinking line, which says so when it waits on the subagents it started.
 * With no steps yet it draws nothing; the screen's own line says what it is doing.
 */
export function SubagentSteps(props: {
  readonly active: boolean;
  readonly agentScope: AgentScope;
  readonly live: boolean;
  readonly threadId?: string | undefined;
  readonly nodeId?: string | undefined;
  readonly generation?: number | undefined;
  readonly entries: readonly SubagentDetailEntry[];
  readonly onOpenStep: (entryId: string) => void;
}): ReactNode {
  const { active, onOpenStep } = props;
  const held = useRef<HeldTrace>(emptyHeld);
  const parts = useMemo(() => {
    const next = newHeld(active);
    const drawn: SubagentPart[] = [];
    if (props.entries.length === 0) {
      held.current = next;
      return drawn;
    }
    let work: (ReasoningEntry | ToolEntry)[] = [];
    // The subagents it started that still run stand beside its trace, as cards.
    const waitingOn = props.entries.filter(
      (entry) => entry.kind === "agent" && isActiveSubagent(entry.card),
    ).length;
    // Only the trace's end can be under way; one that ends on what the
    // subagent wrote or started ends on its Thinking line while it works.
    const flush = (end: boolean) => {
      const rows = holdRows(held.current, workRows(work, { active }), next);
      drawn.push(
        ...holdGroups(
          held.current,
          turnTrace(rows, null, { active: active && end, waitingOn: end ? waitingOn : 0 }),
          next,
        ),
      );
      work = [];
    };
    for (const entry of props.entries) {
      if (entry.kind === "reasoning" || entry.kind === "tool") {
        work.push(entry);
        continue;
      }
      flush(false);
      drawn.push(
        entry.kind === "message"
          ? { entry, key: `message:${entry.id}`, kind: "message" }
          : { card: entry.card, key: `agent:${entry.card.key}`, kind: "agent" },
      );
    }
    flush(true);
    held.current = next;
    return drawn;
  }, [active, props.entries]);
  const source = useMemo(
    () => ({
      client: props.agentScope.hostClient,
      generation: props.generation,
      nodeId: props.nodeId,
      threadId: props.threadId,
    }),
    [props.agentScope.hostClient, props.generation, props.nodeId, props.threadId],
  );
  const live = props.live;
  const renderRow = useCallback(
    (row: StretchRow) => (
      <WorkRowView
        active={active}
        highlightRequestId={null}
        live={live}
        onOpenStep={onOpenStep}
        row={row}
      />
    ),
    [active, live, onOpenStep],
  );
  return (
    <ThoughtSourceContext value={source}>
      <AgentRowsScope live={props.live} scope={props.agentScope}>
        <LayoutAnimationConfig skipEntering>
          {parts.map((part) => {
            switch (part.kind) {
              case "message":
                return (
                  <NodeMessage
                    key={part.key}
                    entry={part.entry}
                    client={props.agentScope.hostClient}
                    threadId={props.threadId}
                    nodeId={props.nodeId}
                    generation={props.generation}
                  />
                );
              case "agent":
                return part.card.workflow ? (
                  <WorkflowRow card={part.card} key={part.key} />
                ) : (
                  <AgentRow card={part.card} key={part.key} noun />
                );
              case "group":
                return (
                  <Animated.View entering={appear} exiting={exit} key={part.key}>
                    <WorkGroupRow
                      group={part.group}
                      live={props.live}
                      renderRow={renderRow}
                      reveal={null}
                    />
                  </Animated.View>
                );
              case "thinking":
                return (
                  <Animated.View entering={appear} exiting={exit} key={part.key}>
                    <ThinkingRow label={part.label} live={props.live} />
                  </Animated.View>
                );
              case "row":
                return (
                  <Animated.View entering={appear} exiting={exit} key={part.key}>
                    <WorkRowView
                      active={active}
                      highlightRequestId={null}
                      live={props.live}
                      onOpenStep={onOpenStep}
                      row={part.row}
                    />
                  </Animated.View>
                );
            }
          })}
        </LayoutAnimationConfig>
      </AgentRowsScope>
    </ThoughtSourceContext>
  );
}

/** One row of a turn's work; a helper's progress redraws its own row, never these. */
const WorkRowView = memo(function WorkRowView(props: {
  readonly run?: RunEntry | null | undefined;
  readonly active: boolean;
  readonly answer?: boolean;
  readonly highlightRequestId: string | null;
  /** Whether what is under way still moves: the Host is in reach. */
  readonly live: boolean;
  readonly onOpenStep: (entryId: string) => void;
  readonly row: WorkRow;
  /** For the turn's last word: what the reply used, trailing its actions. */
  readonly used?: ReactNode;
}): ReactNode {
  const { row } = props;
  switch (row.kind) {
    case "note":
      return (
        <AssistantMessage
          answer={props.answer === true}
          run={props.run}
          message={row.entry}
          {...(props.used === undefined ? {} : { used: props.used })}
        />
      );
    case "reasoning":
      return (
        <ThoughtRow active={props.active} head={row.head} reasoning={row.entry} rowKey={row.key} />
      );
    // A subagent is drawn as its card, by the turn; a background task is one step.
    case "subagent":
      return null;
    case "task":
      return <StepHead head={row.head} />;
    case "step":
      return (
        <StepRow
          highlightRequestId={props.highlightRequestId}
          live={props.live}
          onOpenStep={props.onOpenStep}
          row={row}
        />
      );
    case "place":
      return <TracePlace entry={row.entry} />;
  }
});

/**
 * One tool call, or the receipt of a Request the agent made. A call opens its
 * own screen; a receipt has nothing more to show and says all of itself here.
 * A call still running beside the live row, as parallel calls in an opened
 * group are, shimmers as that row does while the Host is in reach.
 */
function StepRow(props: {
  readonly highlightRequestId: string | null;
  readonly live: boolean;
  readonly onOpenStep: (entryId: string) => void;
  readonly row: Extract<WorkRow, { kind: "step" }>;
}): ReactNode {
  const { entry, head } = props.row;
  if (entry.kind === "request")
    return (
      <TraceRow
        detail={pluginReceiptOutcome(entry)}
        highlighted={entry.requestId === props.highlightRequestId}
        label={head.label}
        lines={2}
        mark={<TraceGlyph icon={head.icon} />}
      />
    );
  const asleep = asleepToolsOf([entry]).length > 0;
  return (
    <View>
      <StepHead
        head={head}
        onPress={() => props.onOpenStep(entry.id)}
        {...(head.tone === "running" ? { live: props.live } : {})}
      />
      {asleep ? <AsleepActivityLine tool={entry} /> : null}
    </View>
  );
}

/**
 * The line a live trace ends on while it does nothing it can show: thinking,
 * or waiting on its subagents.
 */
function ThinkingRow(props: { readonly label: string; readonly live: boolean }): ReactNode {
  return (
    <TraceRow lifted label={props.label} live={props.live} mark={<TraceGlyph icon="asterisk" />} />
  );
}

/** What a subagent wrote, as prose, read whole from it when its preview was cut. */
function NodeMessage(props: {
  entry: Extract<SubagentDetailEntry, { kind: "message" }>;
  client?: HostClient | undefined;
  threadId?: string | undefined;
  nodeId?: string | undefined;
  generation?: number | undefined;
}) {
  const { entry, client, threadId, nodeId, generation } = props;
  const text = useTranscriptText({
    client,
    threadId,
    nodeId,
    generation,
    itemId: entry.id,
    revision: entry.itemRevision,
    expanded: entry.previewTruncated === true,
    preview: entry.text,
  });
  return (
    <View style={styles.assistant}>
      <Markdown streaming={text.streaming} text={text.text} />
    </View>
  );
}

/**
 * A thought: its row says the thought, in one line. Opened, the row says
 * "Thinking" or how long it thought, and the whole thought reads as Markdown
 * under it, at the trace's size. Standing alone it reads in a bounded box that
 * follows it while it arrives; inside an opened group it runs at its full
 * length, since the group's list is the one that scrolls (a scroller inside a
 * scroller cannot hand the drag on). Every thought starts closed, so a long
 * chain of thought never floods the reading column, and the pane remembers
 * one the reader opened, by its row's key.
 */
function ThoughtRow(props: {
  readonly active: boolean;
  readonly head: ActivityStepHead;
  readonly reasoning: ReasoningEntry;
  readonly rowKey: string;
}): ReactNode {
  const { reasoning } = props;
  const [open, setOpen] = useRemembered(`thought:${props.rowKey}`, false);
  const inGroup = useContext(TracePacked);
  const scope = useContext(TaskScopeContext);
  const source = useContext(ThoughtSourceContext);
  const text = useTranscriptText({
    client: source?.client ?? scope?.hostClient,
    threadId: source?.threadId ?? scope?.threadId,
    nodeId: source?.nodeId,
    generation: source?.generation,
    itemId: reasoning.itemId,
    revision: reasoning.itemRevision,
    expanded: open && reasoning.previewTruncated === true,
    preview: reasoning.text,
  });
  const streaming = props.active && reasoning.state === "streaming";
  const ground = useContext(AgentGround);
  return (
    <View>
      <TraceRow
        accessibilityHint={open ? "Hides this thought" : "Shows this thought"}
        chevron={open ? "down" : "right"}
        duration={open ? null : props.head.duration}
        expanded={open}
        label={open ? thoughtTitle(reasoning, { active: props.active }) : props.head.label}
        mark={<TraceGlyph icon="asterisk" />}
        onPress={() => setOpen(!open)}
      />
      {open ? (
        <Animated.View entering={appear} exiting={exit} style={trace.nested}>
          {inGroup ? (
            <View style={styles.thoughtScroll}>
              <Markdown look="trace" streaming={streaming} text={text.text} />
            </View>
          ) : (
            <BoundedScroll
              contentContainerStyle={styles.thoughtScroll}
              fadeTint={ground}
              followLive={streaming}
              maxHeight={260}
            >
              <Markdown look="trace" streaming={streaming} text={text.text} />
            </BoundedScroll>
          )}
        </Animated.View>
      ) : null}
    </View>
  );
}

/* ---- Messages ---- */

/** A visual's message is its title, so the page stands alone when the client can show it. */
function carriesVisual(client: HostClient | null, message: MessageEntry): boolean {
  return (
    client?.getSnapshot().transcriptMediaAvailable === true &&
    message.attachments?.some(
      (part) =>
        part.mediaType === visualMediaType && AttachmentIdSchema.safeParse(part.artifactId).success,
    ) === true
  );
}

function AssistantMessage(props: {
  readonly run?: RunEntry | null | undefined;
  /** The turn's finished last word, which is what a person came to copy. */
  readonly answer: boolean;
  readonly message: MessageEntry;
  /** What the finished reply used, trailing its actions. */
  readonly used?: ReactNode;
}): ReactNode {
  const scope = useContext(TaskScopeContext);
  const client = useContext(TranscriptHostClientContext);
  const message = useTranscriptMessage(
    scope?.hostClient ?? null,
    scope?.threadId ?? null,
    props.message,
    true,
  );
  const body = carriesVisual(client, message) ? "" : message.body;
  const streaming = message.streaming === true;
  // Reopening a live task can give us only the tail. Without the opening fence a
  // closer can start a new block, so its Copy would include the wrong lines.
  const excerpt =
    streaming &&
    message.itemId !== undefined &&
    scope?.hostClient.getThreadItemText(scope.threadId)?.get(message.itemId)?.incomplete === true;
  const { source, onFork } = useReplyHistory(message, props.run);
  return (
    // No bubble, and the full measure: an agent's turn is long markdown with
    // headings, lists and code in it, and a bubble around that is a column
    // narrowed for nothing. The side it sits on is what says who wrote it. Its
    // words stay selectable, so holding them selects and its marks sit under it.
    <TranscriptRunContext.Provider value={message.runId ?? null}>
      <View style={styles.assistant}>
        {body ? <Markdown excerpt={excerpt} streaming={streaming} text={body} /> : null}
        <MessagePages pages={message.pages ?? []} />
        <MessagePlaces places={message.places ?? []} />
        <MessageAttachments attachments={message.attachments ?? []} title={message.body} />
        {/* Only the turn's finished last word carries actions: a
          narration line mid-trace is part of the work, and a row of marks under each one
          reads as stray glyphs in the middle of the output. What the reply used trails
          those actions on the same line, so the reply ends in one quiet row. */}
        {streaming || !props.answer ? (
          props.used === undefined ? null : (
            <View style={styles.replyUsed}>{props.used}</View>
          )
        ) : (
          <View style={styles.marks}>
            {body.trim() ? (
              <CopyMark accessibilityLabel="Copy reply" style={styles.mark} text={body} />
            ) : null}
            <View style={body ? styles.markAfter : null}>
              <MessageMore onFork={onFork} reportId={props.message.id} text={body} />
            </View>
            {props.used === undefined ? null : <View style={styles.markUsed}>{props.used}</View>}
          </View>
        )}
        {source ? <ForkSource source={source} /> : null}
      </View>
    </TranscriptRunContext.Provider>
  );
}

/** Where a call began on the Voice Thread. It marks time; there is nothing here to read. */
function CallDivider(props: { readonly createdAt: string }): ReactNode {
  const time = formatClockTime(props.createdAt);
  return (
    <View
      accessibilityLabel={`${voiceCallSeed} at ${time}`}
      accessibilityRole="text"
      accessible
      style={styles.call}
    >
      <View style={styles.callRule} />
      <AppText role="caption" tone="muted">
        {voiceCallSeed} · {time}
      </AppText>
      <View style={styles.callRule} />
    </View>
  );
}

export function Message(props: {
  readonly answer?: boolean;
  readonly continued?: boolean;
  readonly queued?: boolean;
  /**
   * A waiting bubble's own menu, held, and what a tap on it does; the list of
   * waiting messages draws the rest of each one's controls around it.
   */
  readonly hold?: {
    readonly actions: readonly LinkAction[];
    readonly onAction: (id: string) => void;
    readonly onPress?: (() => void) | undefined;
  };
  readonly joinedRun?: boolean;
  readonly conversation: boolean;
  readonly onReply: ((message: MessageEntry) => void) | undefined;
  readonly message: MessageEntry;
  /** Whether the reader opened the folded words, which the pane keeps across scrolling. */
  readonly open: boolean;
  readonly onToggle: () => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly viewerUserId: string | null;
}): ReactNode {
  const { open } = props;
  const scope = useContext(TaskScopeContext);
  const message = useTranscriptMessage(
    scope?.hostClient ?? null,
    scope?.threadId ?? null,
    props.message,
    open && props.message.messageKind !== "assistant",
  );
  const preview = useMemo(() => incomingMessagePreview(message), [message]);
  const body = preview.truncated && !open ? preview.text : message.body;
  // What the reader sends rises once, as it is written down here; the Host's
  // copy that later takes its place is already where the eye left it.
  // With animations disabled, a quick outbox acknowledgement on Android
  // can leave a custom entering animation at its initial zero opacity.
  const reduceMotion = useReduceMotion();
  const [arrived] = useState(
    () =>
      props.queued !== true &&
      risesOnce(message.id, message.localDelivery !== undefined) &&
      !reduceMotion,
  );
  if (message.messageKind === "assistant") {
    const agent = assistantByline(message.author, scope?.threadId ?? null);
    return props.conversation ? (
      <ReplyBubble
        continued={props.continued === true}
        message={message}
        onReply={props.onReply}
        turnKey={null}
      />
    ) : (
      <>
        {agent ? <AgentByline agent={agent} /> : null}
        <AssistantMessage answer={props.answer ?? !message.direct} message={message} />
      </>
    );
  }

  const author = message.author;
  const noted = noteAuthor(message, scope?.log === true);
  if (noted) {
    return (
      <MessageNote author={noted} message={message} onToggle={props.onToggle} open={props.open} />
    );
  }
  const mine = author.kind === "human" && author.userId === props.viewerUserId;
  const update = props.conversation && !mine;
  const delivery = message.localDelivery ?? null;

  const fold = (
    <MessageFold
      lines={messageFoldLines(message, props.viewerUserId)}
      more={preview.truncated || props.message.previewTruncated === true}
      onToggle={props.onToggle}
      open={open}
    >
      {/* A person's words are Markdown too, read as a person writes it: their
          line breaks stand, and the links they wrote are chips. */}
      {author.kind === "human" ? (
        <Markdown
          look={mine && !props.queued ? "bubble" : "reading"}
          profile="person"
          text={message.body}
        />
      ) : (
        <Markdown text={body} />
      )}
    </MessageFold>
  );

  // Only the last of a conversation's run points at the reader; a task's bubble always does.
  const corner = props.continued !== true;

  return (
    <Animated.View
      {...(mine && arrived ? { entering: bubbleRise } : {})}
      style={update ? styles.updateColumn : mine ? styles.mineColumn : styles.inputColumn}
    >
      {props.joinedRun ? (
        <View
          accessible
          accessibilityLabel="Steered into the running turn"
          style={styles.steerMarker}
        >
          <Symbol name="arrow.turn.down.right" size={12} tint={color.muted} />
          <AppText role="caption" tone="muted">
            Steer
          </AppText>
        </View>
      ) : null}
      {mine ? null : (
        <Attribution
          action={incomingMessageAction(message)}
          mark={
            author.kind === "agent" ? (
              <ThreadMark threadId={author.threadId} />
            ) : author.kind === "trigger" || author.kind === "watch" ? (
              <Symbol name="bolt" size={13} tint={color.muted} />
            ) : null
          }
          name={messageAuthorName(author)}
          {...(author.kind === "agent"
            ? { onOpen: () => props.onOpenThread(author.threadId) }
            : {})}
        />
      )}
      {mine ? (
        // One tree from Waiting to delivered: what it is a change of state in, never a remount.
        <OwnMessage
          corner={corner}
          entry={message}
          waiting={props.hold}
          bubble={
            message.body ? (
              <Bubble
                // Lists, headings and code take the bubble's whole measure, as a reply's do.
                fit={bubbleFit(message.body)}
                style={[
                  props.queued
                    ? styles.ownQueued
                    : delivery?.phase === "rejected"
                      ? styles.ownRejected
                      : styles.ownBubble,
                  corner && styles.bubbleCorner,
                ]}
              >
                {fold}
              </Bubble>
            ) : null
          }
        />
      ) : (
        <>
          <MessagePages pages={message.pages ?? []} />
          <MessagePlaces places={message.places ?? []} />
          <MessageAttachments attachments={message.attachments ?? []} />
        </>
      )}
      {mine || !message.body ? null : props.hold === undefined ? (
        <View
          style={
            update
              ? styles.updateBody
              : [styles.bubble, props.queued ? styles.bubbleQueued : styles.bubbleInput]
          }
        >
          {fold}
        </View>
      ) : (
        <WaitingHold
          actions={props.hold.actions}
          onAction={props.hold.onAction}
          onPress={props.hold.onPress}
          previewBottomEndRadius={radius.xs}
          previewRadius={radius.xl}
          style={styles.held}
        >
          <View style={[styles.bubble, styles.bubbleQueued]}>{fold}</View>
        </WaitingHold>
      )}
      {message.edit && !props.queued ? <EditedMark messageId={message.id} /> : null}
      {message.delivery ? (
        <View accessibilityRole="alert" style={styles.failure}>
          <AppText role="secondaryMedium" tone="danger">
            {message.delivery.reason}
          </AppText>
        </View>
      ) : null}
    </Animated.View>
  );
}

/** A bubble fits its words unless they hold lists, headings or code, which take its whole measure. */
function bubbleFit(body: string): string | null {
  return notOnlyParagraphs.test(body) || /^ {0,3}(?:`{3}|~{3})/mu.test(body) ? null : body;
}

function ForkSource({ source }: { source: { title: string; open: () => void } }) {
  return (
    <Pressable accessibilityRole="button" onPress={source.open}>
      <AppText role="secondary">Forked from {source.title}</AppText>
    </Pressable>
  );
}

/**
 * The reader's own message, still on this phone or delivered, in one tree, so
 * delivery is a change of state in place. Its status stands under it, and
 * Edit, Delete, Don't send or Send again where it may be taken back: on a long
 * press of its words and, for a refusal or files alone, under it. So are Edit
 * from here and Fork from here once it is delivered.
 */
function OwnMessage(props: {
  readonly bubble: ReactNode;
  /** Whether the bubble points at the reader with its corner, which a held preview follows. */
  readonly corner: boolean;
  readonly entry: MessageEntry;
  readonly waiting?: React.ComponentProps<typeof Message>["hold"];
}) {
  const controls = useContext(MessageDeliveryContext);
  const connection = useSelectedHostClient()?.connection ?? null;
  const computer = useClientConnectionName(connection);
  const away = useMainComputerAway(connection);
  const waking = useClientConnection(props.entry.localDelivery ? connection : null)?.homeWake;
  const { entry } = props;
  const history = useMessageHistory(entry);
  const { onEdit, onFork } = useMemo(() => {
    const fork = history?.fork;
    return {
      onEdit: history ? () => history.edit(entry) : undefined,
      onFork: fork ? () => fork(entry.id) : undefined,
    };
  }, [entry, history]);
  const delivery = entry.localDelivery;
  const key = entry.clientSendKey ?? entry.id;
  const since = useMemo(() => Date.parse(entry.createdAt), [entry.createdAt]);
  const unconfirmed = delivery?.issue?.code === "unconfirmed";
  const menu = useMemo(
    () =>
      delivery === undefined || controls === null
        ? []
        : deliveryMenu(delivery.phase, delivery.attempted, unconfirmed),
    [controls, delivery, unconfirmed],
  );
  const hold = useMemo(
    () =>
      menu.length === 0 || controls === null
        ? null
        : {
            actions: menu,
            onAction: (id: string) => {
              const action = menu.find((item) => item.id === id)?.id;
              if (action !== undefined) controls.act(key, action);
            },
          },
    [controls, key, menu],
  );
  return (
    <MessageDelivery
      attempted={delivery?.attempted ?? true}
      inline={props.bubble === null}
      note={controls?.note(key) ?? null}
      onAction={
        controls === null || delivery === undefined
          ? undefined
          : (action: MessageDeliveryAction) => controls.act(key, action)
      }
      phase={delivery?.phase ?? "delivered"}
      rejection={
        delivery?.phase === "rejected" ? presentMessageDelivery(delivery.issue, computer) : null
      }
      showStatus={controls?.statusShown(key) ?? true}
      since={Number.isNaN(since) ? Date.now() : since}
      style={styles.ownStack}
      unconfirmed={unconfirmed}
      waiting={
        waking
          ? "Queued · Keep Opensteer open to send now, or it will send next time you open it."
          : away?.waiting
      }
    >
      <MessagePages pages={entry.pages ?? []} />
      <MessagePlaces places={entry.places ?? []} />
      <MessageAttachments attachments={entry.attachments ?? []} local={delivery !== undefined} />
      {props.bubble === null ? null : props.waiting ? (
        <WaitingHold
          actions={delivery ? (hold?.actions ?? []) : props.waiting.actions}
          onAction={delivery ? (hold?.onAction ?? ignoreDeliveryAction) : props.waiting.onAction}
          onPress={props.waiting.onPress}
          previewBottomEndRadius={radius.xs}
          previewRadius={bubble.radius}
        >
          {props.bubble}
        </WaitingHold>
      ) : (
        <MessageHold
          delivery={hold}
          onEdit={onEdit}
          onFork={onFork}
          previewBottomEndRadius={props.corner ? radius.xs : undefined}
          previewRadius={bubble.radius}
          text={entry.body}
        >
          {props.bubble}
        </MessageHold>
      )}
      {props.bubble === null && !props.waiting && onEdit ? (
        <MessageMore onEdit={onEdit} onFork={onFork} text="" />
      ) : null}
    </MessageDelivery>
  );
}

const ignoreDeliveryAction = () => {};

function AccessStep({
  entry,
  children,
}: {
  entry: RequestReceiptEntry | ToolEntry;
  children?: ReactNode;
}) {
  const scope = useContext(TaskScopeContext);
  const client = scope?.hostClient ?? null;
  const threadId = scope?.threadId ?? null;
  const card = useAccessReceipt(
    client,
    threadId,
    threadId && entry.kind === "request" && entry.requestKind === "person.question"
      ? entry.requestId
      : null,
  );
  const deploymentId = client?.getSnapshot().deploymentId;
  if (card?.result && deploymentId)
    return <AccessReceipt card={card} deploymentId={deploymentId} />;
  if (entry.kind === "tool" && entry.state === "failed")
    return <AccessFailure client={client} threadId={threadId} tool={entry} />;
  return children;
}

function AnsweredQuestionRow(props: {
  readonly entry: AnsweredQuestionEntry;
  readonly open: boolean;
  readonly onToggle: () => void;
}): ReactNode {
  const { entry } = props;
  const scope = useContext(TaskScopeContext);
  return (
    <AccessStep entry={entry}>
      <AnsweredQuestionView
        answeredAt={entry.createdAt}
        onToggle={props.onToggle}
        open={props.open}
        question={entry.question}
        source={{
          client: scope?.hostClient ?? null,
          threadId: scope?.threadId ?? null,
          requestId: entry.requestId,
        }}
        title={entry.title}
      />
    </AccessStep>
  );
}

const sourceSymbol = (author: MessageEntry["author"]) =>
  author.kind === "trigger" || author.kind === "watch" ? "bolt" : "bubble.left";

/** Why Opensteer spoke unprompted: what woke the turn, above its reply. */
function TurnSource(props: {
  readonly source: NonNullable<Turn["source"]>;
  readonly onOpenThread: (threadId: string) => void;
}): ReactNode {
  const { author, task, createdAt } = props.source;
  const name = task?.workerThread.title ?? messageAuthorName(author);
  const threadId = task?.workerThread.id ?? (author.kind === "agent" ? author.threadId : null);
  const content = (
    <View style={styles.updateLineHead}>
      <Symbol name={sourceSymbol(author)} size={14} tint={color.muted} />
      <AppText role="caption" tone="muted" style={{ fontSize: 12 }}>
        {name} · {formatClockTime(createdAt)}
        {threadId ? " ›" : ""}
      </AppText>
    </View>
  );
  // Automations have no page on mobile, so they are named and left at that.
  return threadId ? (
    <Pressable accessibilityRole="link" onPress={() => props.onOpenThread(threadId)}>
      {content}
    </Pressable>
  ) : (
    content
  );
}

/** What has a `noteAuthor`: one line naming who it is from, opening in place to what was said. */
function MessageNote(props: {
  readonly author: Exclude<MessageEntry["author"], { readonly kind: "human" }>;
  readonly message: MessageEntry;
  /** Whether the reader opened it, which the pane keeps across scrolling. */
  readonly open: boolean;
  readonly onToggle: () => void;
}): ReactNode {
  const { author, message, open } = props;
  const said = incomingMessageAction(message);
  const name = messageAuthorName(author);
  return (
    <View style={styles.updateLine}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        onPress={props.onToggle}
        style={({ pressed }) => [trace.row, styles.statusButton, pressed && trace.pressed]}
      >
        <Symbol name={sourceSymbol(author)} size={13} tint={color.muted} />
        <AppText numberOfLines={1} role="caption" style={styles.updateLineSource} tone="soft">
          {name}
        </AppText>
        {said === null ? null : (
          <AppText role="caption" tone="muted">
            {said}
          </AppText>
        )}
        <AppText role="caption" style={trace.figures} tone="muted">
          {formatClockTime(message.createdAt)}
        </AppText>
        <Symbol name={open ? "chevron.down" : "chevron.right"} size={11} tint={color.muted} />
      </Pressable>
      {message.delivery ? (
        <View accessibilityRole="alert" style={styles.failure}>
          <AppText role="secondaryMedium" tone="danger">
            {message.delivery.reason}
          </AppText>
        </View>
      ) : null}
      {open ? (
        <View style={styles.updateLineBody}>
          <MessageAttachments attachments={message.attachments ?? []} />
          {message.body ? <Markdown text={message.body} /> : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * Who sent an input this reader did not, by the mark and name the task list
 * gives it, and — when it was another Thread's agent — the way to that
 * Thread. A trigger's own page is a computer-sized screen this app does not
 * have, so a trigger is named and not linked.
 */
function Attribution(props: {
  readonly action: string | null;
  readonly mark: ReactNode;
  readonly name: string;
  readonly onOpen?: () => void;
}): ReactNode {
  const content = (
    <>
      {props.mark}
      <AppText
        numberOfLines={1}
        role="caption"
        style={{ flexShrink: 1 }}
        tone={props.onOpen === undefined ? "muted" : "emberDim"}
      >
        {props.name}
      </AppText>
      {props.action === null ? null : (
        <AppText role="caption" style={{ flexShrink: 0 }} tone="muted">
          {props.action}
        </AppText>
      )}
    </>
  );
  if (props.onOpen === undefined) return <View style={styles.attribution}>{content}</View>;
  return (
    <Pressable
      accessibilityHint="Opens the thread this came from"
      accessibilityRole="button"
      hitSlop={space[8]}
      onPress={props.onOpen}
      style={styles.inputFrom}
    >
      {content}
    </Pressable>
  );
}

/* ---- Run outcomes ---- */

/** The limit the Thread waits on, where it stopped the work: when it resets, and what can be done. */
function UsageLimitOutcome({ limit }: { readonly limit: ActiveUsageLimit }): ReactNode {
  const client = useContext(TranscriptHostClientContext);
  const scope = useContext(TaskScopeContext);
  const { driverKind, timing, title } = limit.model;
  const steps = useUsageLimitSteps({
    client,
    copy: (text) => Clipboard.setStringAsync(text).catch(() => false),
    limit,
    open: (url) => Linking.openURL(url),
    threadId: scope?.threadId ?? null,
  });
  return (
    <TurnNotice
      role="summary"
      title={
        <View style={styles.limitTitle}>
          {driverKind === null ? (
            <Symbol name="clock" size={14} tint={color.textSoft} />
          ) : (
            <EngineMark driverKind={driverKind} />
          )}
          <AppText role="secondaryMedium" style={styles.limitTitleText} tone="soft">
            {title}
          </AppText>
        </View>
      }
      tone="quiet"
    >
      {[timing, steps.detail].map((line, index) =>
        line === null ? null : (
          <AppText key={index} role="secondary" tone="muted">
            {line}
          </AppText>
        ),
      )}
      {steps.actions.length === 0 ? null : (
        <View style={styles.limitActions}>
          {steps.actions.map(({ disabled, kind, label, primary }) => (
            <Pressable
              accessibilityRole={kind === "manage-usage" ? "link" : "button"}
              accessibilityState={{ busy: steps.busy, disabled: disabled || steps.busy }}
              disabled={disabled || steps.busy}
              key={kind}
              onPress={() => void steps.take(kind)}
              style={[styles.noticeAction, kind === "manage-usage" && styles.limitActionLink]}
            >
              <AppText role="secondaryMedium" tone={primary ? "default" : "muted"}>
                {label}
              </AppText>
              {kind === "manage-usage" ? (
                <Symbol name="arrow.up.right" size={12} tint={color.muted} />
              ) : null}
            </Pressable>
          ))}
        </View>
      )}
      {steps.error === null ? null : (
        <AppText role="caption" tone="danger">
          {steps.error}
        </AppText>
      )}
    </TurnNotice>
  );
}

function CloudDiskHelp({ run }: { run: RunEntry }): ReactNode {
  const scope = useContext(TaskScopeContext);
  const settings = useCloudDiskSettings(scope?.hostClient ?? null, scope?.threadId ?? null, run);
  const navigation = useNavigation();
  const [mailUnavailable, setMailUnavailable] = useState(false);
  return (
    <View>
      {settings && (
        <Pressable accessibilityRole="link" onPress={() => navigation.navigate("CloudComputer")}>
          <AppText role="secondaryMedium" tone="default">
            Cloud Computer settings
          </AppText>
        </Pressable>
      )}
      <Pressable
        accessibilityRole="link"
        onPress={() => {
          void Linking.openURL(`mailto:${supportEmail}`).catch(() => setMailUnavailable(true));
        }}
      >
        <AppText role="secondaryMedium" tone="default">
          Email support
        </AppText>
      </Pressable>
      {mailUnavailable ? (
        <AppText role="caption" tone="muted">
          Copy the address above to write to us.
        </AppText>
      ) : null}
    </View>
  );
}

function RunOutcome(props: {
  /** A conversation says what happened to the reply, not to a run. */
  readonly conversation?: boolean;
  readonly run: RunEntry;
}): ReactNode {
  const { run } = props;
  const client = useContext(TranscriptHostClientContext);
  const scope = useContext(TaskScopeContext);
  const activeLimit = useContext(ActiveUsageLimitContext);
  const [rechecking, setRechecking] = useState(false);
  const [recheckNote, setRecheckNote] = useState<string | null>(null);
  if (run.status === "failed") {
    const usageLimit = isUsageLimitRunFailure(run);
    if (usageLimit && activeLimit?.model.runId === (run.runId ?? run.id))
      return <UsageLimitOutcome limit={activeLimit} />;
    const message = runOutcomeMessage(run);
    const unproven = isRunTerminationUnproven(run);
    const quiet = usageLimit || unproven;
    const threadId = scope?.threadId ?? null;
    return (
      <TurnNotice
        role={quiet ? "summary" : "alert"}
        title={runOutcomeTitle(run, { conversation: props.conversation === true, mobile: true })}
        tone={quiet ? "quiet" : "danger"}
      >
        {message === null ? null : (
          <AppText role="secondary" selectable tone="soft">
            {message}
          </AppText>
        )}
        {run.error?.code === cloudComputerDiskFullCode && message === cloudComputerDiskWasFull ? (
          <CloudDiskHelp run={run} />
        ) : null}
        {unproven && client !== null && threadId !== null ? (
          <View>
            <Pressable
              accessibilityRole="button"
              disabled={rechecking}
              onPress={() => {
                setRechecking(true);
                setRecheckNote(null);
                void client
                  .recheckThreadStop(threadId)
                  .then(({ proven }) => {
                    setRecheckNote(
                      proven
                        ? "Confirmed stopped."
                        : "Still couldn’t confirm this stopped. Something may still be running on that device.",
                    );
                  })
                  .catch(() => {
                    setRecheckNote("Couldn’t check right now. Try again in a moment.");
                  })
                  .finally(() => setRechecking(false));
              }}
            >
              <AppText role="secondaryMedium" tone="default">
                {rechecking ? "Checking…" : "Try again"}
              </AppText>
            </Pressable>
            {recheckNote === null ? null : (
              <AppText role="caption" tone="muted">
                {recheckNote}
              </AppText>
            )}
          </View>
        ) : null}
        {run.error?.retryable === true && !unproven && !usageLimit ? (
          <AppText role="caption" tone="muted">
            This looks temporary. Sending again may work.
          </AppText>
        ) : null}
      </TurnNotice>
    );
  }
  if (run.status === "interrupted") {
    const retired = isRunEngineRetired(run);
    const message = runInterruptedMessage(run);
    if (retired && message !== null) {
      return (
        <TurnNotice
          role="summary"
          title={runInterruptedTitle(run, {
            conversation: props.conversation === true,
            mobile: true,
          })}
          tone="quiet"
        >
          <AppText role="secondary" selectable tone="soft">
            {message}
          </AppText>
        </TurnNotice>
      );
    }
    const confirmedLabel = run.stopConfirmedAt
      ? ` Confirmed stopped at ${formatClockTime(run.stopConfirmedAt)}.`
      : "";
    return (
      <TurnNotice
        title={`${runInterruptedTitle(run, { conversation: props.conversation === true, mobile: true })}${confirmedLabel}`}
        tone="quiet"
      />
    );
  }
  if (run.status === "completed" && run.replyMessageId === null) {
    if (props.conversation !== true) return null;
    return (
      <AppText role="secondary" tone="muted">
        {silentRunLabel(run)}
      </AppText>
    );
  }
  return null;
}

/**
 * What a turn says under its work when the Run did not simply end: it failed,
 * it stopped, it is retrying, it summarized the conversation. One shape for
 * all of them; only a failed Run is red.
 */
function TurnNotice(props: {
  readonly children?: ReactNode;
  readonly role?: "alert" | "summary";
  readonly title: ReactNode;
  readonly tone: "danger" | "quiet";
}): ReactNode {
  const danger = props.tone === "danger";
  return (
    <View
      {...(props.role === undefined ? {} : { accessibilityRole: props.role })}
      style={[styles.notice, danger && styles.noticeDanger]}
    >
      {typeof props.title === "string" ? (
        <AppText role="secondaryMedium" tone={danger ? "danger" : "soft"}>
          {props.title}
        </AppText>
      ) : (
        props.title
      )}
      {props.children}
    </View>
  );
}

/**
 * A Thread at work before its Run has said anything: the message was taken,
 * and the Run that answers it has not reported in yet.
 */
export function WorkingIndicator({
  indicator,
  live = true,
}: {
  readonly indicator: ThreadActivityIndicator;
  readonly live?: boolean;
}): ReactNode {
  // Through an outage the words stay and only the motion stops: it is no longer seen happening.
  // No turn has begun, so there is no Activity to open yet.
  if (indicator.kind === "typing") return <Typing still={!live} />;
  // Its words alone say it, shimmering as the status line's do; no dot beside them.
  return (
    <Animated.View accessibilityLiveRegion="polite" entering={appear} style={styles.working}>
      <StatusWords label={indicator.label} live={live} since={undefined} />
    </Animated.View>
  );
}

/** A notice's own controls reach a full touch target past their words. */
const noticeSlop = { bottom: space[12], top: space[12] } as const;

/** How far a reply mark's 16-point glyph sits inside its touch target. */
const markEdge = (touchTarget - 16) / 2;

const styles = StyleSheet.create({
  call: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    paddingVertical: space[8],
  },
  callRule: { backgroundColor: color.line, flex: 1, height: 1 },
  assistant: { gap: space[2] },
  /**
   * Under a reply, level with its words: each mark keeps a full touch target, and the
   * row's negative margins pull the glyphs back to the text's edge and close the gap
   * a 44-point box would otherwise leave between them and the words above.
   */
  marks: {
    alignItems: "center",
    flexDirection: "row",
    marginBottom: -space[12],
    marginLeft: -markEdge,
    marginTop: -space[6],
  },
  mark: { alignItems: "center", height: touchTarget, justifyContent: "center", width: touchTarget },
  /**
   * Reply actions sit 32 points apart, centre to centre (a 28-point button and
   * a 4-point gap). Each mark here keeps a full 44-point target, so the next one tucks
   * 12 points under the last to land the glyphs at that same pitch.
   */
  markAfter: { marginLeft: -(touchTarget - 32) },
  /** What the reply used trails the last glyph by what separates the glyphs themselves. */
  markUsed: { flexShrink: 1 },
  replyUsed: { marginTop: space[6] },
  replyColumn: { gap: bubble.gap },
  partRow: { alignItems: "flex-end", flexDirection: "row", gap: space[8] },
  /** Words take their share of the column; what needs its width takes it, less the mark. */
  bubbleHold: { flexShrink: 1, maxWidth: bubble.theirsMaxWidth },
  wideHold: { flex: 1 },
  codeBubble: { paddingHorizontal: 0, paddingVertical: 0 },
  partCopy: {
    alignItems: "center",
    height: 24,
    justifyContent: "center",
    marginBottom: 8,
    width: 22,
  },
  /** Between the trace's items, which a note, a card or a stretch's edge always parts. */
  steps: { gap: space[6] },
  chatAgents: { alignSelf: "stretch" },
  /** A turn's outcome and the way to its Activity, on one line. */
  outcomeRow: {
    alignItems: "center",
    alignSelf: "flex-start",
    flexDirection: "row",
    gap: space[6],
  },
  outcome: { flexShrink: 1, gap: space[4] },
  outcomeOpen: { alignItems: "center", height: 24, justifyContent: "center", width: 20 },
  typing: {
    alignItems: "center",
    alignSelf: "flex-start",
    backgroundColor: color.bubbleTheirs,
    borderCurve: "continuous",
    borderRadius: bubble.radius,
    height: 40,
    justifyContent: "center",
    paddingHorizontal: space[16],
  },
  typingPressed: { backgroundColor: color.surfacePressed },
  typingRow: { alignSelf: "flex-start", flexDirection: "row", transformOrigin: "left bottom" },
  typingTrail: { backgroundColor: color.bubbleTheirs, borderRadius: 7, position: "absolute" },
  typingTrailNear: { bottom: -1, height: 13, left: -1, width: 13 },
  typingTrailFar: { bottom: -6, height: 6, left: -6, width: 6 },
  time: { paddingBottom: bubble.groupGap - space[4], paddingTop: space[6], textAlign: "center" },

  attribution: { alignItems: "center", flexDirection: "row", flexWrap: "wrap", gap: space[6] },
  bubble: {
    alignSelf: "flex-end",
    // The web's asymmetric corner: the one square-ish corner points back at
    // the sender, which is what makes a right-hand bubble read as "from me"
    // rather than as a box that happens to be right-aligned. It is an end
    // corner rather than a right one, so a right-to-left layout flips it.
    borderRadius: radius.xl,
    borderBottomEndRadius: radius.xs,
    maxWidth: "100%",
    paddingHorizontal: space[16] - 1,
    paddingVertical: space[12] - 1,
  },
  bubbleCorner: { borderBottomEndRadius: radius.xs },
  held: { alignSelf: "flex-end", maxWidth: "100%" },
  bubbleQueued: {
    backgroundColor: "transparent",
    borderColor: color.lineStrong,
    borderStyle: "dashed",
    borderWidth: 1.5,
  },
  /** The reader's own bubble, sent, waiting for a Run and refused: one outline, three edges. */
  ownBubble: { ...material.bubble, ...bubbleEdge(controlBorderWidth) },
  ownQueued: { borderColor: color.emberLine, borderStyle: "dashed", ...bubbleEdge(1.5) },
  ownRejected: { ...rejectedBubble, ...bubbleEdge(controlBorderWidth) },
  steerMarker: { flexDirection: "row", alignItems: "center", gap: space[4] },
  bubbleInput: { ...material.plate },
  failure: {
    backgroundColor: color.redWash,
    borderColor: color.redLine,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: space[4],
    padding: space[12],
  },
  inputColumn: {
    alignItems: "flex-end",
    alignSelf: "flex-end",
    gap: space[4],
    maxWidth: bubble.mineMaxWidth,
  },
  mineColumn: {
    alignItems: "flex-end",
    alignSelf: "flex-end",
    gap: space[4],
    maxWidth: bubble.mineMaxWidth,
  },
  ownStack: { alignItems: "flex-end", gap: space[4] },
  updateColumn: {
    alignItems: "flex-start",
    alignSelf: "stretch",
    borderLeftColor: color.emberLine,
    borderLeftWidth: 2,
    gap: space[4],
    paddingLeft: space[12],
  },
  updateBody: { alignSelf: "stretch" },
  /** It leads into the work it began: the air inside its touch target is not added to the gap. */
  updateLine: { alignSelf: "stretch", gap: space[2], marginBottom: -space[12] },
  updateLineBody: {
    borderLeftColor: color.lineStrong,
    borderLeftWidth: 1,
    gap: space[4],
    marginLeft: space[6],
    paddingLeft: space[14],
  },
  updateLineHead: { alignItems: "center", flexDirection: "row", gap: space[6] },
  updateLineSource: { flexShrink: 1 },
  inputFrom: { alignItems: "center", flexDirection: "row", gap: space[6], minHeight: touchTarget },
  thoughtScroll: { paddingBottom: space[4], paddingTop: 2 },
  /** A task's turn: the air between a stretch of work and the prose around it. */
  taskTurn: { gap: space[6] },
  /** A conversation's turn: its reply and what stands with it, close as one message. */
  turn: { gap: space[2] },
  working: { alignItems: "center", flexDirection: "row", gap: space[8], minHeight: touchTarget },
  /** The "Show earlier work" control: a row's words, a full touch target tall. */
  earlier: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
  byline: { flexDirection: "row", alignItems: "center", gap: space[6], minWidth: 0, flexShrink: 1 },
  agentName: {
    flexShrink: 1,
    color: color.textSoft,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "500",
  },
  speaker: { alignItems: "center", flexDirection: "row", flexWrap: "wrap", columnGap: space[8] },
  status: {
    alignSelf: "stretch",
    gap: space[4],
    minWidth: 0,
    maxWidth: "100%",
    paddingHorizontal: 0,
  },
  /** A line of the trace that stands on its own and is pressed. */
  statusButton: { minHeight: touchTarget },
  /** A thought's own words, in the trace's quieter ink: the work, not the reply. */
  notice: {
    borderColor: color.line,
    borderRadius: radius.md,
    borderWidth: StyleSheet.hairlineWidth,
    gap: space[4],
    paddingHorizontal: space[12],
    paddingVertical: space[10],
  },
  noticeDanger: { backgroundColor: color.redWash, borderColor: color.redLine },
  noticeAction: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
  limitTitle: { alignItems: "center", flexDirection: "row", gap: space[6] },
  limitTitleText: { flexShrink: 1 },
  limitActions: { columnGap: space[16], flexDirection: "row", flexWrap: "wrap" },
  limitActionLink: { alignItems: "center", flexDirection: "row", gap: space[4] },
});

function CompactionDivider({ run }: { readonly run: RunEntry }): ReactNode {
  const scope = useContext(TaskScopeContext);
  const [open, setOpen] = useState(false);
  const stop = useScreenAction(scope?.hostClient ?? null, `stop-summary:${run.id}`, {
    label: "stop summarizing",
    done: "stopped",
    happened: "summarizing stopped",
    execute: () => (scope ? scope.hostClient.stopRun(scope.threadId) : Promise.resolve()),
  });
  if (!run.compaction) return null;
  return (
    <TurnNotice
      title={
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          accessibilityHint={compactionDisclosure}
          hitSlop={noticeSlop}
          onPress={() => setOpen(!open)}
        >
          <AppText role="secondaryMedium" tone="soft">
            {compactionLabel(run.compaction)}
          </AppText>
        </Pressable>
      }
      tone="quiet"
    >
      {open ? (
        <AppText role="caption" tone="muted">
          {compactionDisclosure}
        </AppText>
      ) : null}
      {run.compaction.status === "running" && scope ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Stop summarizing conversation"
          disabled={stop.running}
          onPress={() => void stop.run(undefined)}
          style={styles.noticeAction}
        >
          <AppText role="secondaryMedium">Stop</AppText>
        </Pressable>
      ) : null}
      {stop.line === null || run.compaction.status !== "running" ? null : (
        <ActionLine line={stop.line} onDismiss={stop.dismiss} />
      )}
    </TurnNotice>
  );
}

function ProviderRetryNotice({ run }: { readonly run: RunEntry }): ReactNode {
  const scope = useContext(TaskScopeContext);
  const stop = useScreenAction(scope?.hostClient ?? null, `stop-retry:${run.id}`, {
    label: "stop this run",
    done: "stopped",
    happened: "this run stopped",
    execute: () =>
      scope ? scope.hostClient.stopRun(scope.threadId, run.runId ?? undefined) : Promise.resolve(),
  });
  const retry = run.retry;
  if (!retry || retry.status !== "retrying") return null;
  const active = !isTerminalRunEntryStatus(run.status);
  return (
    <TurnNotice
      title={
        <View accessibilityLiveRegion="polite">
          <AppText role="secondaryMedium" tone="soft">
            {providerRetryLabel(retry)} — {providerRetryDetail(retry)}
          </AppText>
        </View>
      }
      tone="quiet"
    >
      {active && scope ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Stop retrying run"
          disabled={stop.running}
          onPress={() => void stop.run(undefined)}
          style={styles.noticeAction}
        >
          <AppText role="secondaryMedium">Stop</AppText>
        </Pressable>
      ) : null}
      {stop.line === null || !active ? null : (
        <ActionLine line={stop.line} onDismiss={stop.dismiss} />
      )}
    </TurnNotice>
  );
}
