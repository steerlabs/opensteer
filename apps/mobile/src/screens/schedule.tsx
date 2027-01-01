import type { ActionOutcome } from "@opensteer/client/actions";
import {
  agentRequestQuestion,
  automationPauseNotice,
  automationRunTime,
  describeEvent,
  describeRepeating,
  formatFullMoment,
  formatMoment,
  inactiveWatchDescription,
  mutationIdempotencyKey,
  placeAutomation,
  reminderNeedsRepair,
  reminderTimeHelp,
  reminderTimePassed,
  schedulesClient,
  showRunNow,
  runControl,
  threadInDirectory,
  watchState,
  watchStopUnconfirmed,
  type HostClient,
  type HostSnapshot,
  type ScheduleDetail,
} from "@opensteer/client/host";
import { feedbackActions } from "@opensteer/client/feedback";
import {
  useAsksWithoutRow,
  useHostSelector,
  useMinuteClock,
  useSchedule,
} from "@opensteer/client/react";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  StackActions,
  useIsFocused,
  useNavigation,
  type StaticScreenProps,
} from "@react-navigation/native";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import {
  color,
  controlFontScaleLimit,
  material,
  radius,
  space,
  touchTarget,
  type,
} from "../theme.js";
import { useAppForeground } from "../ui/foreground.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { actionLine, useScreenAction } from "../ui/client-feedback.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import { Screen, useListContentInsets } from "../ui/screen.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { AnchorMark, ScheduleGroupHead } from "./automation-parts.js";
import { HostPage } from "./host-page.js";
import { scheduleLoading, ScheduleProblem, useShownSchedule } from "./schedules.js";

/**
 * The `Schedule` route: one schedule, by the id the Host gave it. Anything
 * that lists a schedule — Automations, all of them or one conversation's —
 * opens it by pushing this route with these params.
 */
export type ScheduleDestination = {
  readonly deploymentId: string;
  readonly triggerId: string;
};

export type ScheduleScreenProps = StaticScreenProps<ScheduleDestination>;

/**
 * One schedule: whether it is on, the thread it runs in, when it runs, and
 * what each recent run did. Pause, Resume and Run now are asked of the Host
 * and settle only on what the Host then says, never on the tap alone.
 */
export function ScheduleScreen(props: ScheduleScreenProps): ReactNode {
  const { deploymentId, triggerId } = props.route.params;
  const hostClient = useAttachedHost(deploymentId);
  if (hostClient === null) return <DeploymentGate deploymentId={deploymentId} />;
  return (
    <ScheduleForHost deploymentId={deploymentId} hostClient={hostClient} triggerId={triggerId} />
  );
}

const selectReader = (snapshot: HostSnapshot) =>
  snapshot.session === "authenticated" ? (snapshot.user?.id ?? null) : null;

function ScheduleForHost(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly triggerId: string;
}): ReactNode {
  const { deploymentId, hostClient } = props;
  const reader = useHostSelector(hostClient, selectReader);
  if (reader === null) {
    return (
      <HostPage
        deploymentId={deploymentId}
        host={hostClient}
        loading={scheduleLoading}
        read={false}
      >
        {scheduleLoading}
      </HostPage>
    );
  }
  return <ScheduleView key={`${reader}:${props.triggerId}`} {...props} />;
}

/** Where in a conversation to open it. */
type ThreadPlace = { readonly messageId: string } | { readonly requestId: string } | {};

type ScheduleAction = "pause" | "resume" | "run";
const scheduleDone: Record<ScheduleAction, string> = {
  pause: "paused",
  resume: "resumed",
  run: "queued",
};
const scheduleHappened: Record<ScheduleAction, string> = {
  pause: "this schedule was paused",
  resume: "this schedule was resumed",
  run: "the run was queued",
};

function ScheduleView(props: {
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly triggerId: string;
}): ReactNode {
  const { deploymentId, hostClient, triggerId } = props;
  const navigation = useNavigation();
  const insets = useListContentInsets(space[32]);
  const focused = useIsFocused();
  const foreground = useAppForeground();
  const state = useSchedule(hostClient, triggerId, focused && foreground);
  const detail = useShownSchedule(state);
  const now = useMinuteClock(focused && foreground);
  const [pending, setPending] = useState<ScheduleAction | null>(null);
  const [answer, setAnswer] = useState<{
    readonly action: ScheduleAction;
    readonly runKey: string | undefined;
    readonly outcome: ActionOutcome<unknown>;
  } | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const submit = useCallback(
    (action: ScheduleAction, checkKey?: string) => {
      const schedules = schedulesClient(hostClient);
      const runKey =
        action === "run" ? (checkKey ?? schedules.prepareRun(triggerId).key) : undefined;
      setPending(action);
      setAnswer(null);
      void schedules
        .act(triggerId, action, runKey)
        .then((outcome) => setAnswer({ action, outcome, runKey }))
        .finally(() => setPending(null));
    },
    [hostClient, triggerId],
  );

  const name = detail?.item.name ?? "";
  useLayoutEffect(() => {
    navigation.setOptions({ title: name });
  }, [name, navigation]);

  const schedule = schedulesClient(hostClient).detail(triggerId);
  const reload = useCallback(() => schedule.refresh().catch(() => undefined), [schedule]);
  const pull = useCallback(() => {
    setRefreshing(true);
    void reload().finally(() => setRefreshing(false));
  }, [reload]);

  const act = useCallback(
    (action: ScheduleAction) => submit(action, answer?.runKey),
    [answer, submit],
  );
  const line = useMemo(() => {
    if (answer === null || answer.outcome.kind === "confirmed") return null;
    const issue = answer.outcome.issue && {
      ...answer.outcome.issue,
      done: scheduleDone[answer.action],
      happened: scheduleHappened[answer.action],
    };
    const check = () => {
      // Only Run now has a receipt. For Pause and Resume the current status is what matters.
      if (answer.action === "run") return act("run");
      void reload().then(() => {
        const latest = schedule.getSnapshot();
        if (latest.status === "ready" && !latest.stale)
          setAnswer((current) => (current === answer ? null : current));
      });
    };
    return actionLine({ outcome: { ...answer.outcome, issue }, issue }, { check }, answer.action);
  }, [act, answer, reload, schedule]);

  /**
   * A conversation directly under this screen is returned to rather than
   * opened a second time; anything else is pushed, so Back comes here.
   */
  const openThread = useCallback(
    (threadId: string, at: ThreadPlace = {}) => {
      const stack = navigation.getState();
      const under = stack === undefined ? undefined : stack.routes[stack.index - 1];
      const params = { deploymentId, threadId, ...at };
      if (
        under?.name === "Thread" &&
        isRecord(under.params) &&
        under.params["deploymentId"] === deploymentId &&
        under.params["threadId"] === threadId
      ) {
        navigation.dispatch(StackActions.popTo("Thread", params));
        return;
      }
      navigation.dispatch(StackActions.push("Thread", params));
    },
    [deploymentId, navigation],
  );

  return (
    <HostPage
      deploymentId={deploymentId}
      host={hostClient}
      loading={scheduleLoading}
      read={detail !== null}
    >
      <Screen edgeToEdge>
        <ScrollView
          contentContainerStyle={[styles.content, insets]}
          contentInsetAdjustmentBehavior="automatic"
          refreshControl={
            <RefreshControl
              // Android's spinner, on the app's raised ground in its accent. iOS reads only the tint.
              colors={[color.ember]}
              onRefresh={pull}
              progressBackgroundColor={color.surfaceRaised}
              refreshing={refreshing}
              tintColor={color.muted}
            />
          }
        >
          {detail === null ? (
            <ScheduleProblem onRetry={() => void reload()} state={state} />
          ) : (
            <>
              {state.issue === null ? null : (
                <ScheduleProblem onRetry={() => void reload()} state={state} />
              )}
              <ScheduleBody
                detail={detail}
                line={line}
                now={now}
                onDismissLine={() => setAnswer(null)}
                hostClient={hostClient}
                onAct={submit}
                onOpenThread={openThread}
                pending={pending}
              />
            </>
          )}
        </ScrollView>
      </Screen>
    </HostPage>
  );
}

function ScheduleBody(props: {
  readonly detail: ScheduleDetail;
  readonly now: number;
  readonly line: ActionLineValue | null;
  readonly onDismissLine: () => void;
  readonly hostClient: HostClient;
  readonly onAct: (action: ScheduleAction) => void;
  readonly onOpenThread: (threadId: string, at?: ThreadPlace) => void;
  readonly pending: ScheduleAction | null;
}): ReactNode {
  const { detail, now, pending } = props;
  const { item, definition } = detail;
  const source = definition.revision.source;
  const changeable = item.status !== "archived";
  const problem = changeable ? placeAutomation(item, now).problem : null;
  const watch =
    item.status === "active" && item.watch
      ? watchState(item.watch.observed, item.watch.contactLostAt, now)
      : null;
  const activeWatchText = problem ? null : watch?.text;
  const status = [
    item.statusWord,
    activeWatchText,
    definition.createdByThreadTitle === null
      ? null
      : `created by ${definition.createdByThreadTitle}`,
  ]
    .filter((part) => part !== null && part !== undefined)
    .join(" · ");
  const needsRepair = reminderNeedsRepair(definition);
  const timeHelp = needsRepair ? null : reminderTimeHelp(item, now, "mobile");
  const lastError =
    watch?.tone === "warn" || (!changeable && watchStopUnconfirmed(definition.activation))
      ? item.watch?.lastError
      : null;
  const canResume = item.status === "paused" && !needsRepair && !reminderTimePassed(source, now);
  const canRun = showRunNow(source, item.pauseReason);
  const occupied = definition.occurrences.some(
    ({ status }) => status === "running" || status === "pending",
  );
  const pauseNotice = automationPauseNotice({ ...item, source });
  const cancel = useScreenAction<ScheduleDetail["occurrences"][number]["occurrence"], void>(
    props.hostClient,
    `trigger-cancel:${item.id}`,
    {
      label: "end this run",
      done: "requested",
      happened: "this run changed",
      execute: async (occurrence) => {
        await schedulesClient(props.hostClient).endRun(occurrence);
      },
    },
  );
  // What it asks in a task of its own, which no row of the task list says.
  const asks = useAsksWithoutRow(props.hostClient).filter(
    ({ request }) => request.originatingThreadId === item.anchor.threadId,
  );
  const reachable = useReachableThreads(props.hostClient, detail);

  return (
    <View style={styles.body}>
      <View accessible accessibilityLabel={status} style={styles.status}>
        <StatusDot
          live={activeWatchText === "Watching"}
          tone={
            problem || lastError || timeHelp
              ? "amber"
              : item.status === "active"
                ? "green"
                : item.pauseReason === null
                  ? "muted"
                  : "amber"
          }
        />
        <AppText role="secondary" style={styles.statusWords} tone="muted">
          {status}
        </AppText>
      </View>
      {problem === null ? null : (
        <AppText role="secondary" style={styles.problem}>
          {problem}
          {timeHelp ? ` ${timeHelp}` : null}
        </AppText>
      )}

      {lastError ? (
        <AppText role="secondary" style={styles.problem}>
          {changeable ? lastError : `Last error · ${lastError}`}
        </AppText>
      ) : null}

      {asks.map(({ request }) => (
        <Pressable
          accessibilityHint="Opens the question"
          accessibilityLabel={`${agentRequestQuestion(request)}. ${feedbackActions.answer}`}
          accessibilityRole="button"
          key={request.id}
          onPress={() => props.onOpenThread(item.anchor.threadId, { requestId: request.id })}
          style={({ pressed }) => [styles.plate, styles.anchor, pressed && styles.pressed]}
          testID="schedule-ask"
        >
          <Symbol name="questionmark.circle" size={22} tint={color.amber} />
          <AppText role="bodyMedium" style={styles.words}>
            {agentRequestQuestion(request)}
          </AppText>
          <AppText role="secondaryMedium" tone="ember">
            {feedbackActions.answer}
          </AppText>
        </Pressable>
      ))}

      <Pressable
        accessibilityHint={item.anchor.visible ? "Opens the thread" : undefined}
        accessibilityLabel={`Runs in ${item.anchor.title}`}
        accessibilityRole={item.anchor.visible ? "button" : "text"}
        accessibilityState={{ disabled: !item.anchor.visible }}
        disabled={!item.anchor.visible}
        onPress={() => props.onOpenThread(item.anchor.threadId)}
        style={({ pressed }) => [styles.plate, styles.anchor, pressed && styles.pressed]}
      >
        <AnchorMark anchor={item.anchor} size={22} />
        <View style={styles.words}>
          <AppText numberOfLines={2} role="bodyMedium">
            Runs in {item.anchor.title}
          </AppText>
          {item.anchor.visible ? null : (
            <AppText role="caption" tone="muted">
              That task isn’t available to you
            </AppText>
          )}
        </View>
        {item.anchor.visible ? (
          <Symbol name="chevron.right" size={13} tint={color.mutedDim} />
        ) : null}
      </Pressable>

      <View style={styles.plate}>
        <Fact
          label="When"
          value={
            source.kind === "schedule"
              ? source.schedule.kind === "cron"
                ? describeRepeating(source.schedule, "detail")
                : formatFullMoment(source.schedule.at)
              : source.kind === "watch" && item.status !== "active"
                ? inactiveWatchDescription(definition.activation)
                : describeEvent(source.kind, null)
          }
        />
        {source.kind === "schedule" && source.schedule.kind === "cron" ? (
          <Fact label="Time zone" separated value={source.schedule.timezone} />
        ) : null}
        {item.nextFireAt === null ? null : (
          <Fact label="Next run" separated value={formatMoment(item.nextFireAt, now)} />
        )}
      </View>

      {changeable && (item.status === "active" || canResume || props.line !== null) ? (
        <View style={styles.actionsBlock}>
          <View style={styles.actions}>
            {canResume ? (
              <ActionButton
                busy={pending === "resume"}
                disabled={pending !== null && pending !== "resume"}
                icon="play"
                label="Resume"
                onPress={() => props.onAct("resume")}
              />
            ) : item.status === "active" ? (
              <ActionButton
                busy={pending === "pause"}
                disabled={pending !== null && pending !== "pause"}
                hint={pauseNotice}
                icon="pause"
                label="Pause"
                onPress={() => props.onAct("pause")}
              />
            ) : null}
            {canRun ? (
              <ActionButton
                busy={pending === "run"}
                disabled={occupied || (pending !== null && pending !== "run")}
                icon="play"
                label="Run now"
                onPress={() => props.onAct("run")}
              />
            ) : null}
          </View>
          {pauseNotice ? (
            <AppText role="caption" tone="muted">
              {pauseNotice}
            </AppText>
          ) : null}
          {props.line === null ? null : (
            <ActionLine
              line={props.line}
              onDismiss={props.line.tone === "danger" ? props.onDismissLine : undefined}
            />
          )}
        </View>
      ) : null}

      <AutomationSecretsCard
        changeable={changeable}
        hostClient={props.hostClient}
        names={definition.secretNames ?? []}
        triggerId={item.id}
        unreadable={definition.secretsUnreadable === true}
      />
      {item.kind !== "watch" ? (
        <View style={styles.runs}>
          <ScheduleGroupHead title="Recent runs" />
          {cancel.line ? <ActionLine line={cancel.line} onDismiss={cancel.dismiss} /> : null}
          {detail.occurrences.length === 0 ? (
            <AppText role="secondary" style={styles.none} tone="muted">
              It hasn’t run yet.
            </AppText>
          ) : (
            <View>
              {detail.occurrences.map((run, index) => (
                <RunRow
                  busy={cancel.running}
                  onCancel={changeable ? () => void cancel.run(run.occurrence) : null}
                  first={index === 0}
                  key={run.occurrence.id}
                  last={index === detail.occurrences.length - 1}
                  now={now}
                  onOpen={(threadId, messageId) =>
                    props.onOpenThread(threadId, messageId === undefined ? {} : { messageId })
                  }
                  reachable={reachable}
                  run={run}
                />
              ))}
            </View>
          )}
          {definition.downstreamRunsTruncated ? (
            <AppText role="caption" style={styles.note} tone="muted">
              Replies to older runs aren’t listed.
            </AppText>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

/**
 * The reply threads this reader can open: those the Host lists for them. A reply elsewhere is still told, just not offered as a way in.
 */
function useReachableThreads(hostClient: HostClient, detail: ScheduleDetail): string {
  const ids = useMemo(
    () => [
      ...new Set(
        detail.occurrences.flatMap(({ replies }) => replies.map(({ run }) => run.threadId)),
      ),
    ],
    [detail],
  );
  return useHostSelector(
    hostClient,
    useCallback(
      (snapshot: HostSnapshot) =>
        ids.filter((id) => threadInDirectory(id, snapshot) !== null).join("\n"),
      [ids],
    ),
  );
}

function Fact(props: {
  readonly label: string;
  readonly separated?: boolean;
  readonly value: string;
}): ReactNode {
  return (
    <View
      accessible
      accessibilityLabel={`${props.label}, ${props.value}`}
      style={[styles.fact, props.separated === true && styles.separated]}
    >
      <AppText role="secondary" tone="muted">
        {props.label}
      </AppText>
      <AppText role="secondary" style={styles.factValue}>
        {props.value}
      </AppText>
    </View>
  );
}

/** One of the schedule's two acts: it shows its own wait, and is the only one live while it does. */
function ActionButton(props: {
  readonly busy: boolean;
  readonly disabled: boolean;
  readonly hint?: string | undefined;
  readonly icon: SFSymbolName;
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  const off = props.disabled || props.busy;
  return (
    <Pressable
      accessibilityHint={props.hint}
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{ busy: props.busy, disabled: off }}
      disabled={off}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.action,
        pressed && styles.actionPressed,
        props.disabled && styles.actionDisabled,
      ]}
    >
      {props.busy ? (
        <ActivityIndicator color={color.ember} size="small" />
      ) : (
        <Symbol name={props.icon} size={14} tint={color.text} weight="semibold" />
      )}
      <Text
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        style={[type.secondaryMedium, styles.actionLabel]}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

const runGlyph: Record<
  ScheduleDetail["occurrences"][number]["occurrence"]["status"],
  { readonly name: SFSymbolName; readonly tint: string }
> = {
  canceled: { name: "stop.circle", tint: color.muted },
  failed: { name: "xmark", tint: color.red },
  pending: { name: "clock", tint: color.muted },
  running: { name: "circle.dotted", tint: color.ember },
  succeeded: { name: "checkmark", tint: color.green },
  unknown: { name: "questionmark.circle", tint: color.amber },
};

const RunRow = memo(function RunRow(props: {
  readonly busy: boolean;
  readonly onCancel: (() => void) | null;
  readonly first: boolean;
  readonly last: boolean;
  readonly now: number;
  readonly onOpen: (threadId: string, messageId?: string) => void;
  /** Newline-joined ids of the reply threads this reader can open. */
  readonly reachable: string;
  readonly run: ScheduleDetail["occurrences"][number];
}): ReactNode {
  const { occurrence, outcome, error, output, replies } = props.run;
  const outputNotice = occurrence.outputPrunedAt ? output : null;
  const multiple = replies.length > 1;
  const reply = multiple ? undefined : replies[0];
  const reachable = props.reachable.split("\n");
  const openable = reply !== undefined && reachable.includes(reply.run.threadId);
  const { when, due } = automationRunTime(occurrence, props.now);
  const glyph = runGlyph[occurrence.status];
  const control = runControl(occurrence);
  return (
    <>
      <Pressable
        accessibilityHint={openable ? "Opens the reply" : undefined}
        accessibilityLabel={[when, due, outcome, error, outputNotice]
          .filter((part) => part !== null)
          .join(". ")}
        accessibilityRole={openable ? "button" : "text"}
        accessibilityState={{ disabled: !openable }}
        disabled={!openable}
        onPress={() => {
          if (reply !== undefined) props.onOpen(reply.run.threadId, reply.run.seedInputId);
        }}
        style={({ pressed }) => [
          styles.run,
          props.first && styles.rowFirst,
          props.last && !multiple && styles.rowLast,
          !props.first && styles.separated,
          pressed && styles.pressed,
        ]}
      >
        <View style={styles.runGlyph}>
          <Symbol name={glyph.name} size={15} tint={glyph.tint} weight="semibold" />
        </View>
        <View style={styles.words}>
          <AppText numberOfLines={2} role="secondaryMedium">
            {when} · {outcome}
          </AppText>
          {due ? (
            <AppText role="caption" tone="muted">
              {due}
            </AppText>
          ) : null}
          {error === null ? null : (
            <AppText numberOfLines={3} role="caption" tone="muted">
              {error}
            </AppText>
          )}
          {outputNotice === null ? null : (
            <AppText numberOfLines={3} role="caption" tone="muted">
              {outputNotice}
            </AppText>
          )}
        </View>
        {openable ? <Symbol name="chevron.right" size={13} tint={color.mutedDim} /> : null}
      </Pressable>
      {multiple
        ? replies.map(({ run, outcome: taskOutcome }, index) => {
            const available = reachable.includes(run.threadId);
            return (
              <Pressable
                key={run.id}
                accessibilityHint={available ? "Opens the task" : undefined}
                accessibilityLabel={taskOutcome}
                accessibilityRole={available ? "button" : "text"}
                accessibilityState={{ disabled: !available }}
                disabled={!available}
                onPress={() => props.onOpen(run.threadId, run.seedInputId)}
                style={({ pressed }) => [
                  styles.run,
                  styles.reply,
                  props.last && index === replies.length - 1 && styles.rowLast,
                  pressed && styles.pressed,
                ]}
              >
                <AppText role="secondary" style={styles.words}>
                  {taskOutcome}
                </AppText>
                {available ? <Symbol name="chevron.right" size={13} tint={color.mutedDim} /> : null}
              </Pressable>
            );
          })
        : null}
      {control && props.onCancel ? (
        <ActionButton
          busy={props.busy}
          disabled={false}
          label={control}
          icon="stop.circle"
          onPress={props.onCancel}
        />
      ) : null}
    </>
  );
});

const styles = StyleSheet.create({
  action: {
    ...material.control,
    alignItems: "center",
    borderRadius: radius.full,
    flex: 1,
    flexDirection: "row",
    gap: space[8],
    justifyContent: "center",
    minHeight: touchTarget,
    paddingHorizontal: space[16],
  },
  actionDisabled: { opacity: 0.45 },
  actionLabel: { color: color.text },
  actionPressed: { ...material.platePressed },
  actions: { flexDirection: "row", gap: space[12] },
  actionsBlock: { gap: space[8] },
  anchor: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[16],
    paddingHorizontal: space[14],
    paddingVertical: space[10],
  },
  body: { gap: space[16] },
  content: { paddingTop: space[8] },
  fact: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space[12],
    justifyContent: "space-between",
    minHeight: touchTarget,
    paddingHorizontal: space[14],
    paddingVertical: space[10],
  },
  factValue: { color: color.text, flexShrink: 1, textAlign: "right" },
  none: { paddingHorizontal: space[4] },
  note: { paddingHorizontal: space[4], paddingTop: space[8] },
  plate: { backgroundColor: color.surface, borderRadius: radius.md, overflow: "hidden" },
  pressed: { backgroundColor: color.surfacePressed },
  problem: { color: color.amber, marginTop: -space[8] },
  reply: { minHeight: touchTarget, paddingLeft: space[14] + 20 + space[12] },
  rowFirst: { borderTopLeftRadius: radius.md, borderTopRightRadius: radius.md },
  rowLast: { borderBottomLeftRadius: radius.md, borderBottomRightRadius: radius.md },
  runs: { marginTop: -space[16] },
  run: {
    alignItems: "center",
    backgroundColor: color.surface,
    flexDirection: "row",
    gap: space[12],
    minHeight: touchTarget + space[12],
    paddingHorizontal: space[14],
    paddingVertical: space[10],
  },
  runGlyph: { alignItems: "center", width: 20 },
  secretActions: { flexDirection: "row", gap: space[8] },
  secretBtn: {
    ...material.control,
    borderRadius: radius.sm,
    justifyContent: "center",
    minHeight: 32,
    paddingHorizontal: space[10],
  },
  secretError: { color: color.red },
  secretForm: { gap: space[10], padding: space[14] },
  secretHead: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  secretInput: {
    backgroundColor: color.background,
    borderColor: color.line,
    borderRadius: radius.sm,
    borderWidth: StyleSheet.hairlineWidth,
    color: color.text,
    minHeight: touchTarget,
    paddingHorizontal: space[12],
  },
  secretRow: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[10],
    justifyContent: "space-between",
    minHeight: touchTarget,
    paddingHorizontal: space[14],
    paddingVertical: space[8],
  },
  secretSection: { gap: space[8] },
  separated: { borderColor: color.line, borderTopWidth: StyleSheet.hairlineWidth },
  status: { alignItems: "center", flexDirection: "row", gap: space[8] },
  statusWords: { flexShrink: 1 },
  words: { flex: 1, gap: space[2], minWidth: 0 },
});

/** Write-only secrets for one automation: names are listed; values are never shown again. */
function AutomationSecretsCard(props: {
  readonly changeable: boolean;
  readonly hostClient: HostClient;
  readonly names: readonly string[];
  readonly triggerId: string;
  readonly unreadable: boolean;
}): ReactNode {
  const [editing, setEditing] = useState<{
    readonly mode: "add" | "replace";
    readonly name: string;
  } | null>(null);
  const [confirmingRemove, setConfirmingRemove] = useState<string | null>(null);
  const [confirmingClearAll, setConfirmingClearAll] = useState(false);
  const [unreadableDetected, setUnreadableDetected] = useState(false);
  const [nameInput, setNameInput] = useState("");
  const [valueInput, setValueInput] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  // Keep the typed value ONLY in a transient local ref cleared immediately before dispatch and on
  // unmount, never in `useScreenAction`'s retained input (R7).
  const pendingValueRef = useRef<string | null>(null);
  useEffect(
    () => () => {
      pendingValueRef.current = null;
    },
    [],
  );

  const isUnreadable = props.unreadable || unreadableDetected;

  const refreshSecretDetail = async () => {
    const resource = schedulesClient(props.hostClient).detail(props.triggerId);
    await resource.refresh();
    const shown = resource.getSnapshot();
    if (shown.status !== "ready") return null;
    return {
      names: shown.data.definition.secretNames ?? [],
      unreadable: shown.data.definition.secretsUnreadable === true,
    };
  };

  const saveAction = useScreenAction<
    { readonly mode: "add" | "replace"; readonly name: string },
    void
  >(props.hostClient, `trigger-secrets-save:${props.triggerId}`, {
    label: "save this secret",
    done: "saved",
    happened: "the secret was saved",
    execute: async ({ name }) => {
      const value = pendingValueRef.current;
      pendingValueRef.current = null;
      if (value === null) return;
      try {
        await props.hostClient.dispatch({
          idempotencyKey: mutationIdempotencyKey(`trigger-secrets:${props.triggerId}`),
          set: { [name]: value },
          triggerId: props.triggerId,
          type: "trigger.secrets.set",
        });
      } catch (error) {
        if (
          typeof error === "object" &&
          error !== null &&
          "reason" in error &&
          (error as { readonly reason?: unknown }).reason === "automation-secrets-unreadable"
        ) {
          setUnreadableDetected(true);
          setEditing(null);
        }
        throw error;
      }
      setEditing(null);
      setNameInput("");
      setValueInput("");
      setValidationError(null);
      // A refresh error after a committed write must never turn the write into an unconfirmed or failed action (R7).
      try {
        await schedulesClient(props.hostClient).detail(props.triggerId).refresh();
      } catch {
        // Detail will refresh on next focus or pull.
      }
    },
    reconcile: async ({ mode, name }) => {
      try {
        const fresh = await refreshSecretDetail();
        if (!fresh) return null;
        if (fresh.unreadable) {
          setUnreadableDetected(true);
          return null;
        }
        // For a replacement, the name already existed before the save so `secretNames` gives no
        // evidence whether the old or new value is stored; preserve uncertainty so the person can save again (R7).
        if (mode === "replace") return null;
        if (fresh.names.includes(name)) {
          setEditing(null);
          setNameInput("");
          setValueInput("");
          return { kind: "confirmed", value: undefined };
        }
        // Rule 4: absence of the name is not evidence that the save did not happen (the lost
        // request may still be running at the Home); stay unknown rather than saying "Not saved."
        return null;
      } catch {
        return null;
      }
    },
  });
  const removeAction = useScreenAction<string, void>(
    props.hostClient,
    `trigger-secrets-remove:${props.triggerId}`,
    {
      label: "remove this secret",
      done: "removed",
      happened: "the secret was removed",
      execute: async (name) => {
        try {
          await props.hostClient.dispatch({
            idempotencyKey: mutationIdempotencyKey(`trigger-secrets:${props.triggerId}`),
            remove: [name],
            triggerId: props.triggerId,
            type: "trigger.secrets.set",
          });
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "reason" in error &&
            (error as { readonly reason?: unknown }).reason === "automation-secrets-unreadable"
          ) {
            setUnreadableDetected(true);
            setConfirmingRemove(null);
          }
          throw error;
        }
        setConfirmingRemove(null);
        try {
          await schedulesClient(props.hostClient).detail(props.triggerId).refresh();
        } catch {
          // Detail will refresh on next focus or pull.
        }
      },
      reconcile: async (name) => {
        try {
          const fresh = await refreshSecretDetail();
          if (!fresh) return null;
          if (!fresh.names.includes(name)) {
            setConfirmingRemove(null);
            return { kind: "confirmed", value: undefined };
          }
          return null;
        } catch {
          return null;
        }
      },
    },
  );
  const clearAllAction = useScreenAction<void, void>(
    props.hostClient,
    `trigger-secrets-clear:${props.triggerId}`,
    {
      label: "clear all secrets",
      done: "cleared",
      happened: "the secrets were cleared",
      execute: async () => {
        await props.hostClient.dispatch({
          clearAll: true,
          idempotencyKey: mutationIdempotencyKey(`trigger-secrets:${props.triggerId}`),
          triggerId: props.triggerId,
          type: "trigger.secrets.set",
        });
        setConfirmingClearAll(false);
        setUnreadableDetected(false);
        try {
          await schedulesClient(props.hostClient).detail(props.triggerId).refresh();
        } catch {
          // Detail will refresh on next focus or pull.
        }
      },
      reconcile: async () => {
        try {
          const fresh = await refreshSecretDetail();
          if (!fresh) return null;
          if (!fresh.unreadable && fresh.names.length === 0) {
            setConfirmingClearAll(false);
            setUnreadableDetected(false);
            return { kind: "confirmed", value: undefined };
          }
          return null;
        } catch {
          return null;
        }
      },
    },
  );
  const busy = saveAction.running || removeAction.running || clearAllAction.running;

  const openAdd = () => {
    setConfirmingRemove(null);
    setConfirmingClearAll(false);
    setEditing({ mode: "add", name: "" });
    setNameInput("");
    setValueInput("");
    setValidationError(null);
  };
  const openReplace = (name: string) => {
    setConfirmingRemove(null);
    setConfirmingClearAll(false);
    setEditing({ mode: "replace", name });
    setNameInput(name);
    setValueInput("");
    setValidationError(null);
  };
  const close = () => {
    pendingValueRef.current = null;
    setEditing(null);
    setNameInput("");
    setValueInput("");
    setValidationError(null);
  };

  const trimmedAddName = editing?.mode === "add" ? nameInput.trim() : "";
  const existingMatch =
    trimmedAddName.length > 0
      ? (props.names.find((existing) => existing.toLowerCase() === trimmedAddName.toLowerCase()) ??
        null)
      : null;

  const save = () => {
    if (!editing || busy || isUnreadable) return;
    const targetName = editing.mode === "add" ? nameInput.trim() : editing.name;
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/u.test(targetName)) {
      setValidationError(
        "Use 1 to 64 letters, digits, or underscores starting with a letter or underscore.",
      );
      return;
    }
    if (valueInput.length === 0) {
      setValidationError("Enter a value.");
      return;
    }
    const effectiveMode: "add" | "replace" =
      editing.mode === "add" && props.names.includes(targetName) ? "replace" : editing.mode;
    pendingValueRef.current = valueInput;
    setValueInput("");
    setValidationError(null);
    void saveAction.run({ mode: effectiveMode, name: targetName });
  };

  const remove = (name: string) => {
    if (busy || isUnreadable) return;
    setValidationError(null);
    void removeAction.run(name);
  };

  const clearAll = () => {
    if (busy) return;
    setValidationError(null);
    void clearAllAction.run(undefined);
  };

  return (
    <View style={styles.secretSection}>
      <View style={styles.secretHead}>
        <ScheduleGroupHead title="Secrets" />
        {props.changeable && editing === null && !isUnreadable ? (
          <Pressable
            accessibilityLabel="Add"
            accessibilityRole="button"
            disabled={busy}
            onPress={openAdd}
            style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
          >
            <AppText role="secondaryMedium">Add</AppText>
          </Pressable>
        ) : null}
      </View>
      <AppText role="caption" tone="muted">
        Values are added to the script’s environment as OPENSTEER_SECRET_&lt;NAME&gt; and aren’t
        shown again. The script, and any agent that can change it, can read them there. A script
        that prints a secret puts it in its run’s record, where agents that can read this automation
        can see it.
      </AppText>
      {isUnreadable ? (
        <View style={styles.plate}>
          <View style={styles.secretRow}>
            <AppText role="secondary" style={styles.words} tone="muted">
              These secrets can no longer be read. Clear all secrets before saving new ones.
            </AppText>
            <View style={styles.secretActions}>
              {confirmingClearAll ? (
                <>
                  <Pressable
                    accessibilityLabel="Cancel clear all"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={() => setConfirmingClearAll(false)}
                    style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
                  >
                    <AppText role="secondary">Cancel</AppText>
                  </Pressable>
                  <Pressable
                    accessibilityLabel="Confirm clear all"
                    accessibilityRole="button"
                    disabled={busy}
                    onPress={clearAll}
                    style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
                  >
                    <AppText role="secondaryMedium" style={styles.secretError}>
                      Confirm clear all
                    </AppText>
                  </Pressable>
                </>
              ) : (
                <Pressable
                  accessibilityLabel="Clear all secrets"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={() => setConfirmingClearAll(true)}
                  style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
                >
                  <AppText role="secondaryMedium" style={styles.secretError}>
                    Clear all secrets
                  </AppText>
                </Pressable>
              )}
            </View>
          </View>
        </View>
      ) : (
        <>
          {editing !== null ? (
            <View style={[styles.plate, styles.secretForm]}>
              {editing.mode === "add" ? (
                <>
                  <TextInput
                    accessibilityLabel="Secret name"
                    autoCapitalize="none"
                    autoCorrect={false}
                    onChangeText={setNameInput}
                    placeholder="API_TOKEN"
                    placeholderTextColor={color.mutedDim}
                    style={styles.secretInput}
                    value={nameInput}
                  />
                  {existingMatch !== null ? (
                    <AppText role="caption" tone="muted">
                      {existingMatch === trimmedAddName
                        ? `Saving replaces the existing ${existingMatch} secret.`
                        : `Conflicts with existing ${existingMatch} (names are case-insensitive).`}
                    </AppText>
                  ) : null}
                </>
              ) : (
                <AppText role="secondaryMedium">Replacing {editing.name}</AppText>
              )}
              <TextInput
                accessibilityLabel={editing.mode === "add" ? "Secret value" : "New value"}
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={setValueInput}
                placeholder="Secret value"
                placeholderTextColor={color.mutedDim}
                secureTextEntry
                style={styles.secretInput}
                value={valueInput}
              />
              <View style={styles.secretActions}>
                <Pressable
                  accessibilityLabel="Cancel"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={close}
                  style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
                >
                  <AppText role="secondary">Cancel</AppText>
                </Pressable>
                <Pressable
                  accessibilityLabel="Save"
                  accessibilityRole="button"
                  disabled={busy}
                  onPress={save}
                  style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
                >
                  <AppText role="secondaryMedium">{busy ? "Saving…" : "Save"}</AppText>
                </Pressable>
              </View>
            </View>
          ) : null}
          {validationError !== null ? (
            <AppText role="caption" style={styles.secretError}>
              {validationError}
            </AppText>
          ) : null}
          {saveAction.line !== null ? (
            <ActionLine line={saveAction.line} onDismiss={saveAction.dismiss} />
          ) : removeAction.line !== null ? (
            <ActionLine line={removeAction.line} onDismiss={removeAction.dismiss} />
          ) : clearAllAction.line !== null ? (
            <ActionLine line={clearAllAction.line} onDismiss={clearAllAction.dismiss} />
          ) : null}
          <View style={styles.plate}>
            {props.names.length === 0 ? (
              <View style={styles.secretRow}>
                <AppText role="secondary" tone="muted">
                  No secrets yet.
                </AppText>
              </View>
            ) : (
              props.names.map((name, index) => (
                <View key={name} style={[styles.secretRow, index > 0 && styles.separated]}>
                  <AppText numberOfLines={1} role="secondaryMedium" style={styles.words}>
                    {name}
                  </AppText>
                  <View style={styles.secretActions}>
                    {confirmingRemove === name ? (
                      <>
                        <Pressable
                          accessibilityLabel={`Cancel remove ${name}`}
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => setConfirmingRemove(null)}
                          style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
                        >
                          <AppText role="secondary">Cancel</AppText>
                        </Pressable>
                        <Pressable
                          accessibilityLabel="Confirm remove"
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => remove(name)}
                          style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
                        >
                          <AppText role="secondaryMedium" style={styles.secretError}>
                            Confirm remove
                          </AppText>
                        </Pressable>
                      </>
                    ) : (
                      <>
                        {props.changeable ? (
                          <Pressable
                            accessibilityLabel={`Replace ${name}`}
                            accessibilityRole="button"
                            disabled={busy}
                            onPress={() => openReplace(name)}
                            style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
                          >
                            <AppText role="secondary">Replace</AppText>
                          </Pressable>
                        ) : null}
                        <Pressable
                          accessibilityLabel={`Remove ${name}`}
                          accessibilityRole="button"
                          disabled={busy}
                          onPress={() => {
                            close();
                            setConfirmingRemove(name);
                          }}
                          style={({ pressed }) => [styles.secretBtn, pressed && styles.pressed]}
                        >
                          <AppText role="secondary">Remove</AppText>
                        </Pressable>
                      </>
                    )}
                  </View>
                </View>
              ))
            )}
          </View>
        </>
      )}
    </View>
  );
}
