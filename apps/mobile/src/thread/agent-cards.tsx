import { useAnswerDelay, type useAgentView } from "@opensteer/client/react";
import { answerEvents } from "./answer-place.js";
import { useScreenShowing } from "./screen-showing.js";
import { useSecondClock } from "./second-clock.js";
import {
  connectedAgentRosterName,
  agentQuestionShare,
  agentQuestionTitleParts,
  agentWords,
  canRespondToRequests,
  connectedAgentDistinctions,
  deriveSurface,
  agentDockTime,
  holdingControl,
  type AgentHolding,
  mutationIdempotencyKey,
  operationRequestView,
  phoneSentence,
  requestAgentId,
  requestDecision,
  agentActionParts,
  workClock,
  type AgentDock,
  type AgentStatusTone,
  type HostClient,
  type HostSnapshot,
  type OperationRequestView,
  type RequestView,
} from "@opensteer/client/host";
import type { AgentConnection } from "@opensteer/protocol";
import { useState, type ReactNode } from "react";
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import { ExternalAgentMark } from "../screens/external-agent-mark.js";
import { bottomBarHeight } from "../shell/bottom-bar.js";
import { Symbol } from "../ui/symbol.js";
import { closeTabs, tabActionKey, tabActionSpecs } from "../tabs/tab-actions.js";
import { useShowTab } from "../tabs/viewer-open.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { useTouchKey } from "../ui/arrival-guard.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { useScreenAction } from "../ui/client-feedback.js";
import { GlassSurface } from "../ui/glass.js";
import { useHostValue, useMobileClient } from "../ui/mobile-client-context.js";
import { AppText, StatusDot } from "../ui/primitives.js";
import { useStackedLayout } from "../ui/stacked-layout.js";
import { RequestPageLink } from "./request-page-link.js";
import { QuestionCard } from "./waiting-questions.js";

const selectUser = (snapshot: HostSnapshot) => snapshot.user;

/** One direct operation's Request, with what the card shows of it. */
export interface OperationRequestItem {
  readonly request: RequestView;
  readonly view: OperationRequestView;
}

/**
 * One thing a connected agent asks, in its view: a direct operation's Allow once or Don't allow
 * on the operation's own card; anything else (its own question, access it wants) on the card
 * the same Request has everywhere, under the agent's name.
 */
export function AgentAsk(props: {
  readonly connections: readonly AgentConnection[] | null;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly request: RequestView;
}): ReactNode {
  const { connections, request } = props;
  const connectionId = requestAgentId(request);
  const connection = connections?.find(({ id }) => id === connectionId) ?? null;
  const view = operationRequestView({
    distinction: connectionId
      ? connectedAgentDistinctions(connections ?? []).get(connectionId)
      : undefined,
    request,
    connection,
  });
  return (
    <View testID={`agent-ask:${request.id}`}>
      {view === null ? (
        <AgentQuestionCard
          connection={connection}
          connections={connections}
          deploymentId={props.deploymentId}
          hostClient={props.hostClient}
          request={request}
        />
      ) : (
        <OperationRequestCard hostClient={props.hostClient} item={{ request, view }} />
      )}
    </View>
  );
}

/** A connected agent's own question, or any other ask of its but an operation's. */
export function AgentQuestionCard(props: {
  readonly connection: AgentConnection | null;
  readonly connections: readonly AgentConnection[] | null;
  readonly deploymentId: string;
  readonly hostClient: HostClient;
  readonly request: RequestView;
}): ReactNode {
  const { deploymentId, hostClient, request } = props;
  const titleParts = agentQuestionTitleParts(request, props.connection);
  const user = useHostValue(hostClient, selectUser, null);
  const canRespond = useHostValue(hostClient, canRespondToRequests, false);
  const { drafts } = useMobileClient();
  const showTab = useShowTab(deploymentId);
  // A connected agent may ask for something it was not given: its page is one step away.
  const share = agentQuestionShare(request, props.connections);
  if (user === null) return null;
  const surface = deriveSurface([request], user);
  if (surface === null) return null;
  return (
    <View style={styles.question} testID={`agent-question:${request.id}`}>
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
          style={styles.link}
          testID={`agent-question-share:${request.id}`}
        >
          <AppText role="secondaryMedium" tone="ember">
            {phoneSentence(share.labelParts)}
          </AppText>
        </Pressable>
      )}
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
  const delay = useAnswerDelay(request, useScreenShowing());
  const [showCalls, setShowCalls] = useState(false);
  const answer = useScreenAction<string, void>(hostClient, `request:${request.id}`, {
    ...answerSpec,
    execute: async (value) => {
      const reviewed = delay.read();
      if (!reviewed || view.answers === null) return;
      await hostClient.dispatch({
        type: "request.respond",
        ...requestDecision(reviewed),
        response: { kind: "form", answers: { [view.answers.fieldId]: [value] } },
        idempotencyKey: mutationIdempotencyKey(`request:${request.id}`),
      });
    },
  });
  const respond = (value: string) => {
    if (delay.ready()) void answer.run(value);
  };
  return (
    <View style={styles.card} testID={`operation-request:${request.id}`}>
      <View style={styles.row}>
        <ExternalAgentMark
          initial={view.agent.initial}
          providerId={view.agent.providerId}
          size={20}
        />
        <AppText role="secondaryMedium" tone="muted">
          {phoneSentence(view.by, { quoteNames: true })}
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
          <View {...answerEvents(delay)} style={styles.answers}>
            <AnswerButton
              busy={answer.running}
              label={view.answers.deny.label}
              onPress={() => respond(view.answers!.deny.value)}
            />
            <AnswerButton
              busy={answer.running}
              label={view.answers.allow.label}
              onPress={() => respond(view.answers!.allow.value)}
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

const statusDot: Readonly<
  Record<
    AgentStatusTone,
    { readonly tone: "green" | "amber" | "red" | "muted"; readonly live: boolean }
  >
> = {
  working: { tone: "green", live: true },
  asking: { tone: "amber", live: false },
  quiet: { tone: "muted", live: false },
  ended: { tone: "muted", live: false },
};

/**
 * Where a composer would be: one thin glass bar with how the agent stands (a dot and one line),
 * its time, Watch while its work holds a place this phone can show, and Stop whenever it is
 * connected and not stopped, Resume while stopped (`agentDock`). That nobody types here is said
 * to a screen reader, not drawn.
 */
export function AgentDockBar(props: {
  readonly busy: boolean;
  readonly touched: boolean;
  readonly dock: AgentDock;
  readonly disclosure: ReturnType<typeof useAgentView>["disclosure"];
  readonly distinction: string | null;
  readonly issue: ActionLineValue | null;
  readonly minute: number;
  readonly onControl: () => void;
  readonly onWatch: (() => void) | null;
}): ReactNode {
  const { dock, disclosure } = props;
  const stacked = useStackedLayout();
  const { width } = useWindowDimensions();
  const { status, control } = dock;
  const controlKey = useTouchKey(control?.kind, props.touched);
  const dot = statusDot[status.tone];
  const split = status.parts.length > 0 && !!control && (stacked || width < 560);
  const distinction = props.distinction ?? undefined;
  const toggle = disclosure && (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: disclosure.expanded }}
      accessibilityLabel={disclosure.label}
      onPress={disclosure.toggle}
      testID="agent-holdings-toggle"
      style={styles.toggle}
    >
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="secondaryMedium"
        style={styles.barWords}
      >
        {disclosure.label}
      </AppText>
      <Symbol
        name={disclosure.expanded ? "chevron.down" : "chevron.up"}
        size={11}
        tint={color.textSoft}
      />
    </Pressable>
  );
  return (
    <View style={styles.barStack} testID="agent-dock">
      {props.issue === null ? null : <ActionLine line={props.issue} />}
      <GlassSurface shape={split ? "rounded" : "capsule"} style={styles.bar}>
        <View
          accessibilityHint={dock.noComposer}
          accessibilityLiveRegion="polite"
          accessible
          style={[styles.barStatus, split && styles.fullStatus]}
          testID="agent-dock-status"
        >
          <StatusDot live={dot.live} size={8} tone={dot.tone} />
          {status.parts.length ? (
            <AppText
              maxFontSizeMultiplier={controlFontScaleLimit}
              {...(dock.state === "stopped" ? {} : { numberOfLines: 1 })}
              role="secondaryMedium"
              style={styles.barWords}
              tone={status.tone === "ended" || status.tone === "quiet" ? "muted" : "default"}
            >
              {phoneSentence(status.parts, status.plainNames ? { quoteNames: false } : {})}
              {status.place && (
                <AppText
                  inline
                  style={{ color: color.muted }}
                >{` ${phoneSentence(status.place, { quoteNames: false })}`}</AppText>
              )}
            </AppText>
          ) : null}
          {status.more && (
            <AppText role="caption" tone="muted">
              {status.more}
            </AppText>
          )}
          {!split && <AgentTime status={status} minute={props.minute} />}
        </View>
        {toggle}
        {props.onWatch === null ? null : (
          <DockButton
            label={phoneSentence(agentActionParts("work.watchPhone", dock.agent, distinction))}
            onPress={props.onWatch}
            testID="agent-dock-watch"
            word={agentWords("agent.watch")}
          />
        )}
        {control === null ? null : (
          <DockButton
            key={controlKey}
            busy={props.busy}
            hint={control.detail}
            label={phoneSentence(
              agentActionParts(
                control.kind === "stop" ? "work.stop" : "work.resume",
                dock.agent,
                distinction,
              ),
            )}
            onPress={props.onControl}
            testID={`agent-dock-${control.kind}`}
            tone={control.kind === "stop" ? "danger" : "ember"}
            word={control.word}
            name={
              stacked || width < 350
                ? ""
                : phoneSentence(connectedAgentRosterName(dock.agent).parts, { quoteNames: false })
            }
          />
        )}
      </GlassSurface>
    </View>
  );
}

function DockButton(props: {
  readonly busy?: boolean;
  readonly hint?: string;
  readonly label: string;
  readonly onPress: () => void;
  readonly testID: string;
  readonly tone?: "danger" | "ember";
  readonly word: string;
  readonly name?: string;
}): ReactNode {
  const busy = props.busy === true;
  return (
    <Pressable
      accessibilityHint={props.hint}
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{ busy, disabled: busy }}
      disabled={busy}
      onPress={props.onPress}
      style={({ pressed }) => [
        styles.dockButton,
        !!props.name && styles.namedButton,
        pressed && styles.dockButtonPressed,
      ]}
      testID={props.testID}
    >
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        role="secondaryMedium"
        tone={busy ? "muted" : props.tone === "danger" ? "danger" : props.tone ? "ember" : "soft"}
      >
        {props.word}
      </AppText>
      {props.name ? (
        <AppText
          numberOfLines={1}
          style={styles.barWords}
          maxFontSizeMultiplier={controlFontScaleLimit}
          role="secondaryMedium"
          tone={busy ? "muted" : props.tone === "danger" ? "danger" : "ember"}
        >{` ${props.name}`}</AppText>
      ) : null}
    </Pressable>
  );
}

export function AgentHoldingRow({
  host,
  holding,
  onOpen,
}: {
  host: HostClient;
  holding: AgentHolding;
  onOpen: () => void;
}) {
  const tab = holding.kind === "tab";
  const action = useScreenAction(
    host,
    tab ? tabActionKey("close", holding.id) : `agent-stop-task:${holding.id}`,
    tab
      ? tabActionSpecs.close
      : {
          label: "stop this task",
          done: "stopped",
          happened: "this task stopped",
          execute: (run: () => Promise<unknown>) => run(),
        },
  );
  const word = holdingControl(holding);
  return (
    <>
      <View style={styles.held}>
        <Pressable accessibilityRole="button" onPress={onOpen} style={styles.heldName}>
          <AppText role="secondaryMedium" numberOfLines={1}>
            {holding.name}
          </AppText>
        </Pressable>
        <DockButton
          busy={action.running}
          label={phoneSentence([word + " ", { name: holding.name }])}
          onPress={() =>
            void action.run(() => (tab ? closeTabs(host, [holding.id]) : host.stopTask(holding.id)))
          }
          testID={`agent-holding-${holding.id}`}
          word={word}
        />
      </View>
      {action.line && <ActionLine line={action.line} />}
    </>
  );
}

/** The step's running clock while it works or asks, else when it last moved. */
function AgentTime(props: {
  readonly status: AgentDock["status"];
  readonly minute: number;
}): ReactNode {
  const { since } = props.status;
  const now = new Date(useSecondClock(since !== null));
  const text =
    since !== null ? workClock(since, now) : agentDockTime(props.status, new Date(props.minute));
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
    flexWrap: "wrap",
    justifyContent: "flex-end",
    alignItems: "center",
    flexDirection: "row",
    gap: space[4],
    minHeight: bottomBarHeight,
    paddingEnd: space[4],
    paddingStart: space[16],
  },
  barStack: { gap: space[8] },
  fullStatus: { flex: 0, flexBasis: "100%", paddingTop: space[8], paddingEnd: space[12] },
  barStatus: {
    alignItems: "center",
    flex: 1,
    flexDirection: "row",
    gap: space[8],
    minWidth: 8,
    overflow: "hidden",
  },
  toggle: {
    marginEnd: "auto",
    flexDirection: "row",
    minHeight: touchTarget,
    alignItems: "center",
    gap: space[4],
    flexShrink: 1,
  },
  held: { flexDirection: "row", alignItems: "center", gap: space[8] },
  heldName: { flex: 1, minHeight: touchTarget, justifyContent: "center" },
  barWords: { flexShrink: 1 },
  calls: { backgroundColor: color.surfaceCode, fontFamily: "Menlo", padding: space[8] },
  card: {
    backgroundColor: color.surfaceRaised,
    borderRadius: radius.md,
    gap: space[8],
    padding: space[12],
  },
  namedButton: { maxWidth: "50%" },
  dockButton: {
    flexDirection: "row",
    flexShrink: 0,
    alignItems: "center",
    borderRadius: radius.full,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingHorizontal: space[12],
  },
  dockButtonPressed: { backgroundColor: color.surfaceRaised },
  figures: { fontVariant: ["tabular-nums"] },
  italic: { fontStyle: "italic" },
  link: { alignSelf: "flex-start", justifyContent: "center", minHeight: touchTarget },
  primary: { backgroundColor: color.emberWash, borderColor: color.emberLine },
  question: { gap: space[4] },
  row: { alignItems: "center", flexDirection: "row", gap: space[8] },
});
