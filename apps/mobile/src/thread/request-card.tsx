import type { HostClient, HostSnapshot, SurfaceModel } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import {
  requestAgentProposedLabel,
  requestOrigin,
  requestTitleText,
  type Request,
} from "@opensteer/core";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import { useChromeInspection } from "../browser/chrome-sign-in-parts.js";
import { navigationRef, pushSubagent } from "../navigation-ref.js";
import { color, space, touchTarget, type } from "../theme.js";
import { AppText, monoFontFamily, StatusDot } from "../ui/primitives.js";
import { AddressSentence } from "../ui/address-text.js";
import { ActionLine } from "../ui/action-line.js";
import { Symbol } from "../ui/symbol.js";
import { AnswerPill, AnswerRow } from "./answer-pill.js";
import { AskerByline, useRequestAsker } from "./asker-byline.js";
import { NativeMenu } from "./composer-menu.js";
import { requestTitle } from "./docked-requests.js";
import { IntegrationConnectCard } from "./integration-connect-sheet.js";
import {
  approvalMenuOptions,
  confirmHighRisk,
  requestCardAnswers,
  requestCardHeading,
  requestOptionLabel,
  threadTakesDenialReason,
  type CardChoice,
  type RequestCardAnswers,
} from "./request-answers.js";
import { signInAvailability, signInSummaryLine } from "./request-sign-in-status.js";
import {
  RequestHeader,
  pagerBesideTitle,
  TitlePager,
  RequestKindMark,
  RequestNote,
  RequestPager,
  requestSymbol,
  requestTone,
  RequestTray,
  trayFill,
  trayInset,
  trayTitle,
} from "./request-tray.js";
import type { ThreadMutationGate } from "./thread-mutation-gate.js";
import { useRequestResponse } from "./use-request-response.js";
import { askRoute } from "../screens/open-ask.js";

/**
 * A card that has just arrived ignores taps for this long. It appears directly
 * above the composer, under a thumb on its way to something else, and an answer
 * sent by accident cannot be taken back.
 */
export const arrivalGuardMs = 450;

/** A title and three lines of detail at the default size: more isn't read at a glance. */
const inlineBodyHeight = trayTitle.lineHeight * 2 + type.secondary.lineHeight * 3;

export interface RequestCardProps {
  /** False while the Host is unreachable: a decision is never queued. */
  readonly canRespond: boolean;
  /** Rechecks Composer state at the tap boundary, before dispatch. */
  readonly canStartResponse: () => boolean;
  readonly deploymentId: string;
  readonly disabledReason: string | null;
  /** The composer's top drawer, tucked under it; false where no composer stands. */
  readonly docked?: boolean;
  /** This is the Request a link or a notification arrived pointing at. */
  readonly highlighted: boolean;
  readonly hostClient: HostClient;
  readonly mutationGate: ThreadMutationGate;
  /** Opens a sheet the card itself draws: the bar holds its shape while it is up. */
  readonly onPresent: () => void;
  readonly onSettle: () => void;
  /** Lists what else is waiting. Voice says that in its own words. */
  readonly showQueue?: boolean;
  /** Names the subagent that asked; off in that subagent's own view, which already is it. */
  readonly asker?: boolean;
  /** The task that is asking, at the head of the tray, where no subagent asked. */
  readonly lead?: ReactNode;
  readonly surface: SurfaceModel;
}

/**
 * What Opensteer is waiting on, in the composer's top drawer (`RequestTray`):
 * who asks and the way through the others waiting on one quiet line, then the
 * title, its detail, and the answers. Anything small enough is answered right
 * here; everything else opens the Request's sheet.
 *
 * A person only approves what they can see: Allow stands on the card only while
 * the whole request fits on it. Past that the card clips, and its answer is to
 * read the rest.
 */
export function RequestCard(props: RequestCardProps): ReactNode {
  if (props.surface.request.payload.kind === "integration.access") {
    return <ConnectCard {...props} />;
  }
  return <AnswerCard {...props} />;
}

function ConnectCard(props: RequestCardProps): ReactNode {
  const { request } = props.surface;
  const open = useRef(false);
  const settle = useRef(props.onSettle);
  settle.current = props.onSettle;
  // Keyed by Request, so this unmounts when it is answered with its sheet up.
  useEffect(
    () => () => {
      if (open.current) settle.current();
    },
    [],
  );
  return (
    <RequestTray
      docked={props.docked === true}
      highlighted={props.highlighted}
      style={styles.connect}
    >
      <IntegrationConnectCard
        hostClient={props.hostClient}
        request={request}
        disabled={props.surface.denied !== null || request.status !== "pending"}
        disabledReason={props.disabledReason ?? props.surface.denied}
        canStartResponse={props.canStartResponse}
        mutationGate={props.mutationGate}
        onPresent={() => {
          props.onPresent();
          open.current = true;
        }}
        onClose={() => {
          if (open.current) {
            open.current = false;
            settle.current();
          }
        }}
        onResponded={() => {}}
      />
    </RequestTray>
  );
}

function AnswerCard(props: RequestCardProps): ReactNode {
  const { deploymentId, surface } = props;
  const { request } = surface;
  const { presentation } = request;
  const { fontScale } = useWindowDimensions();
  const responder = useRequestResponse({
    canRespond: props.canRespond,
    canStartResponse: props.canStartResponse,
    gate: props.mutationGate,
    hostClient: props.hostClient,
    surface,
  });
  const { session } = responder;
  const answers = requestCardAnswers(request, surface.denied !== null);
  const title = requestTitle(request);
  const { context, question } = requestCardHeading(request, title);
  const proposed = presentation.agentProposed === true;
  const asked = useRequestAsker(props.hostClient, request);
  const asker = props.asker === false ? null : asked;
  const waiting = useWaitingPager(props.hostClient, deploymentId, request.id);
  const pager = props.showQueue === false ? null : waiting;
  const lead =
    asker === null ? (
      (props.lead ?? null)
    ) : (
      <AskerByline
        asker={asker}
        hostClient={props.hostClient}
        onOpen={() =>
          pushSubagent({ deploymentId, nodeId: asker.nodeId, threadId: asker.threadId })
        }
      />
    );
  // With no one to name, the pager has the title's line, not a line to itself.
  const besideTitle = pager !== null && pagerBesideTitle(lead !== null, fontScale);
  const headed = lead !== null || (pager !== null && !besideTitle);
  const tone = requestTone(request);
  const kind = headed ? null : requestSymbol(request);

  // Nothing about a card that hasn't been measured yet says it fits, so its
  // first frame can only under-offer. It is fading in during that frame.
  const limit = inlineBodyHeight * fontScale;
  const [bodyHeight, setBodyHeight] = useState<number | null>(null);
  const fits = bodyHeight !== null && bodyHeight <= limit;
  const overflows = bodyHeight !== null && !fits;

  useEffect(() => {
    void AccessibilityInfo.announceForAccessibility(
      `Waiting for your answer. ${requestTitleText(presentation)}`,
    );
  }, [request.id, presentation]);

  const arrivedAt = useRef(Date.now());
  const settled = (): boolean => Date.now() - arrivedAt.current >= arrivalGuardMs;

  const signIn = request.payload.kind === "browser.sign-in" ? request.payload : null;
  const live = useChromeInspection(
    props.hostClient,
    signIn?.site ?? "",
    signIn !== null && surface.denied === null && props.canRespond && !session.sheetOpen,
  );
  const signInLine =
    signIn === null || surface.denied !== null
      ? null
      : signInSummaryLine(
          signInAvailability(live.inspection),
          session.allowed !== null,
          signIn.site,
        );

  const openSheet = (
    options: { readonly full?: boolean; readonly reason?: boolean } = {},
  ): void => {
    if (!navigationRef.isReady()) return;
    const origin = requestOrigin(request);
    navigationRef.navigate("RequestSheet", {
      deploymentId,
      requestId: request.id,
      ...(origin.kind === "task" ? { threadId: origin.threadId } : {}),
      ...options,
    });
  };

  // While this card's own answer is in flight the busy control already says so.
  const reason = session.pendingId === null ? props.disabledReason : null;
  const locked = session.pendingId !== null;

  const send = (choice: CardChoice): void => {
    if (!settled()) return;
    void responder.submit({ kind: "choice", optionId: choice.id }, choice.id);
  };

  return (
    <RequestTray docked={props.docked === true} highlighted={props.highlighted} tone={tone}>
      {headed ? <RequestHeader lead={lead} pager={pager} /> : null}
      <View style={[styles.clip, { maxHeight: limit }]}>
        <View
          onLayout={(event) => setBodyHeight(Math.ceil(event.nativeEvent.layout.height))}
          style={styles.body}
        >
          <View style={styles.head}>
            {kind === null ? null : <RequestKindMark name={kind} tone={tone} />}
            <AppText
              {...(asker === null
                ? {}
                : { accessibilityLabel: `${asker.title} asks: ${question}` })}
              role="secondary"
              style={styles.question}
            >
              {question}
            </AppText>
            {besideTitle ? <TitlePager>{pager}</TitlePager> : null}
          </View>
          {context === null ? null : (
            <AppText role="secondary" tone="soft">
              {context}
            </AppText>
          )}
          {proposed ? (
            <AppText role="caption" tone="muted">
              {requestAgentProposedLabel}
            </AppText>
          ) : null}
          {signInLine === null ? null : (
            <View style={styles.signInLine}>
              <StatusDot live={signInLine.live} tone={signInLine.tone} />
              <AddressSentence
                parts={signInLine.text}
                role="secondary"
                style={styles.shrink}
                tone="soft"
              />
            </View>
          )}
          {presentation.detail === undefined ||
          presentation.detail === "" ||
          request.payload.kind === "browser.password-sign-in" ? null : (
            <AppText
              role={request.kind === "harness.approval" ? "caption" : "secondary"}
              style={request.kind === "harness.approval" ? styles.mono : styles.detail}
            >
              {presentation.detail}
            </AppText>
          )}
        </View>
        {overflows ? (
          <View
            pointerEvents="none"
            style={[
              styles.fade,
              {
                backgroundImage: `linear-gradient(${fadeClear}, ${trayFill(tone, props.highlighted)})`,
              },
            ]}
          />
        ) : null}
      </View>
      {reason === null ? null : (
        <View style={styles.status}>
          <AppText role="caption" tone="muted">
            {reason}
          </AppText>
        </View>
      )}
      <CardAnswers
        answers={answers}
        denied={surface.denied}
        fits={fits}
        locked={locked}
        measured={bodyHeight !== null}
        onReview={openSheet}
        onSend={send}
        overflows={overflows}
        pendingId={session.pendingId}
        request={request}
        settled={settled}
        takesReason={
          answers.kind === "approve" &&
          answers.takesReason &&
          // A Thread's engine doesn't change while it waits on a person.
          threadTakesDenialReason(props.hostClient.getSnapshot(), request.originatingThreadId)
        }
      />
      {session.failure === null ? null : (
        <View style={styles.failure}>
          <ActionLine line={session.failure} />
        </View>
      )}
    </RequestTray>
  );
}

function CardAnswers(props: {
  readonly answers: RequestCardAnswers;
  readonly denied: SurfaceModel["denied"];
  readonly fits: boolean;
  readonly locked: boolean;
  readonly measured: boolean;
  readonly onReview: (options?: { readonly full?: boolean; readonly reason?: boolean }) => void;
  readonly onSend: (choice: CardChoice) => void;
  readonly overflows: boolean;
  readonly pendingId: string | null;
  readonly request: Request;
  readonly settled: () => boolean;
  readonly takesReason: boolean;
}): ReactNode {
  const { answers, locked, onReview, onSend, overflows, pendingId, request, settled } = props;
  if (answers.kind === "none") {
    return (
      <View style={styles.waiting}>
        {props.denied === null ? (
          <RequestNote icon="laptopcomputer">Answer this on a computer.</RequestNote>
        ) : (
          <RequestNote>
            {props.denied === "administrator"
              ? "Only a Host administrator can complete this."
              : "Only the person who started this task can answer."}
          </RequestNote>
        )}
        {overflows ? (
          <View style={styles.answers}>
            <AnswerRow>
              <AnswerPill label="View" onPress={() => onReview()} tone="secondary" />
            </AnswerRow>
          </View>
        ) : null}
      </View>
    );
  }
  if (answers.kind === "approve") {
    const more = approvalMenuOptions({
      answers,
      detail: request.presentation.detail ?? null,
      onAnswer: onSend,
      onSayWhy: () => onReview({ reason: true }),
      readable: props.fits,
      request,
      takesReason: props.takesReason,
      title: requestTitle(request),
    });
    const allowLabel = requestOptionLabel(request, answers.allow);
    return (
      <View style={styles.answers}>
        <AnswerRow
          leading={
            more.length === 0 ? undefined : (
              <NativeMenu
                accessibilityLabel="More answers"
                options={more}
                triggerStyle={styles.moreGlyph}
              >
                <View style={[styles.moreGlyph, locked && styles.dimmed]}>
                  <Symbol name="ellipsis" size={17} tint={color.textSoft} />
                </View>
              </NativeMenu>
            )
          }
        >
          <AnswerPill
            busy={pendingId === answers.decline.id}
            disabled={locked}
            label={requestOptionLabel(request, answers.decline)}
            onPress={() => onSend(answers.decline)}
            tone="secondary"
          />
          {props.fits || !props.measured ? (
            <AnswerPill
              busy={pendingId === answers.allow.id}
              disabled={locked || !props.measured}
              label={answers.highRisk ? `${allowLabel}…` : allowLabel}
              onPress={() => {
                if (answers.highRisk) {
                  if (settled()) {
                    confirmHighRisk(
                      requestTitle(request),
                      request.presentation.detail ?? null,
                      () => onSend(answers.allow),
                    );
                  }
                } else onSend(answers.allow);
              }}
              tone={answers.highRisk ? "danger" : "primary"}
            />
          ) : (
            <AnswerPill label="Review" onPress={() => onReview({ full: true })} tone="primary" />
          )}
        </AnswerRow>
      </View>
    );
  }
  if (answers.kind === "choose" && !overflows) {
    if (answers.look === "pills") {
      return (
        <View style={styles.pills}>
          {answers.options.map((option) => (
            <AnswerPill
              busy={pendingId === option.id}
              disabled={locked || !props.measured}
              key={option.id}
              label={option.label}
              onPress={() => onSend(option)}
              tone="secondary"
            />
          ))}
        </View>
      );
    }
    return (
      <View style={styles.rows}>
        {answers.options.map((option) => (
          <Pressable
            accessibilityHint="Sends this answer"
            accessibilityLabel={[option.label, option.description].filter(Boolean).join(", ")}
            accessibilityRole="button"
            accessibilityState={{
              busy: pendingId === option.id,
              disabled: locked || !props.measured,
            }}
            disabled={locked || !props.measured}
            key={option.id}
            onPress={() => onSend(option)}
            style={({ pressed }) => [styles.row, pressed && styles.rowPressed]}
          >
            <View style={styles.rowText}>
              <AppText role="secondary">{option.label}</AppText>
              {option.description === undefined || option.description === "" ? null : (
                <AppText role="caption" tone="muted">
                  {option.description}
                </AppText>
              )}
            </View>
            {pendingId === option.id ? (
              <ActivityIndicator color={color.ember} size="small" />
            ) : null}
          </Pressable>
        ))}
      </View>
    );
  }
  return (
    <View style={styles.answers}>
      <AnswerRow>
        <AnswerPill
          label={answers.kind === "sheet" ? answers.label : "Answer"}
          onPress={() => onReview()}
          tone="primary"
        />
      </AnswerRow>
    </View>
  );
}

/**
 * The way through everything else waiting on the reader: "1/2" between a way
 * back and a way on, or nothing when this is the only one. Each goes to where
 * it is answered with the Request named, which is what a notification does: a
 * task's composer puts that Request in its tray, an agent's view at its foot.
 */
export function useWaitingPager(
  hostClient: HostClient,
  deploymentId: string,
  requestId: string,
): ReactNode {
  const waiting = useHostSelector(hostClient, selectWaiting);
  const others = waiting.filter(({ request }) => request.id !== requestId);
  if (others.length === 0) return null;
  // This one's place among them; one not (yet) listed leads them.
  const index = Math.max(
    0,
    waiting.findIndex(({ request }) => request.id === requestId),
  );
  return (
    <RequestPager
      index={index}
      onOpen={(next) => {
        // Past this one, the others are one place further on.
        const target = others[next > index ? next - 1 : next];
        if (target === undefined || !navigationRef.isReady()) return;
        // A task's ask in its task, a connected agent's in its view, the Home's own in its sheet.
        const route = askRoute(deploymentId, target.request);
        if (route.name === "Thread") navigationRef.navigate("Thread", route.params);
        else if (route.name === "AgentView") navigationRef.navigate("AgentView", route.params);
        else navigationRef.navigate("RequestSheet", route.params);
      }}
      total={others.length + 1}
    />
  );
}

const selectWaiting = (snapshot: HostSnapshot) => snapshot.waitingRequests;

/** An answer's pill stands in a 44-point target: the air above and below it inside the target. */
const pillAir = (touchTarget - 34) / 2;

/** Where the fade over a clipped body starts: the tray's ground, clear. */
const fadeClear = "rgba(23, 23, 23, 0)";

const styles = StyleSheet.create({
  // The leading glyph's mark and the first pill stand on the title's edge.
  answers: {
    marginBottom: -pillAir,
    marginTop: space[6],
    paddingLeft: trayInset - (touchTarget - 17) / 2,
    paddingRight: trayInset,
  },
  body: { gap: space[4], paddingHorizontal: trayInset },
  clip: { overflow: "hidden" },
  connect: { paddingHorizontal: space[12] },
  detail: { color: color.textSoft },
  dimmed: { opacity: 0.45 },
  fade: { bottom: 0, height: 28, left: 0, position: "absolute", right: 0 },
  // Under the answers that asked, at their edge.
  failure: { alignItems: "flex-end", paddingHorizontal: trayInset, paddingTop: space[4] },
  head: { alignItems: "flex-start", flexDirection: "row", gap: space[8] },
  mono: { color: color.textSoft, fontFamily: monoFontFamily },
  moreGlyph: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  pills: {
    columnGap: space[6],
    flexDirection: "row",
    flexWrap: "wrap",
    marginBottom: -pillAir,
    marginTop: space[6],
    paddingHorizontal: trayInset,
  },
  question: { ...trayTitle, color: color.text, flex: 1 },
  row: {
    alignItems: "center",
    borderTopColor: color.line,
    borderTopWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
    paddingHorizontal: trayInset,
    paddingVertical: space[8],
  },
  rowPressed: { backgroundColor: "rgba(255, 255, 255, 0.05)" },
  rowText: { flex: 1, gap: 1, minWidth: 0 },
  rows: { marginTop: space[10] },
  shrink: { flexShrink: 1 },
  signInLine: { alignItems: "center", flexDirection: "row", gap: space[8] },
  status: { gap: space[2], paddingHorizontal: trayInset, paddingTop: space[6] },
  waiting: { gap: space[2], paddingTop: space[8] },
});
