import { accessCopy } from "@opensteer/client/access";
import { useCommandReview } from "@opensteer/client/react";
import { AccessReceipt } from "./access-receipt.js";
import {
  chatLinkAction,
  commandCardLines,
  type CommandCardLine,
  commandRequestWords,
  requestedSignIn,
  signInUnavailable,
  threadPlacementOptions,
  type CommandRequestView,
  type HostClient,
  type PersonalCommandAction,
  type RequestView,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { useMemo, useState, type ReactNode } from "react";
import {
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type ScrollViewProps,
} from "react-native";
import { color, controlFontScaleLimit, space } from "../theme.js";
import { useInterfaceSetting } from "../screens/settings-interface.js";
import {
  placementSignIn,
  useAccountSignIn,
  type AccountSignInOutcome,
  type OpenAccountSignIn,
} from "../screens/use-account-sign-in.js";
import { useShowTab } from "../tabs/viewer-open.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { refusal as homeRefusal, useScreenAction } from "../ui/client-feedback.js";
import { AppText, monoFontFamily } from "../ui/primitives.js";
import { AnswerPill, AnswerRow } from "./answer-pill.js";
import {
  RequestHeader,
  RequestTray,
  trayInset,
  trayListHeight,
  trayTitle,
} from "./request-tray.js";

/** Where each screen that performs a command is, in this app: a page of the Home, pushed. */
const commandScreenRoutes: Readonly<Record<string, string>> = {
  "account-link": "SettingsAccount",
  "add-device": "SettingsDevices",
  "ai-engines": "SettingsAI",
  automation: "Schedules",
  "browser-profiles": "BrowserProfiles",
  chrome: "Chrome",
  "connected-agent": "SettingsExternalAgents",
  "device-access": "SettingsDevices",
  "device-apps": "SettingsDevices",
  "general-settings": "SettingsGeneral",
  messaging: "SettingsMessaging",
  plugin: "SettingsPlugins",
  "remote-access": "SettingsAccount",
};

/**
 * A command an agent proposed, all of it, as web shows it: the Home's sentence, who asked, the
 * change in the Home's words, every argument those do not say whole with what the Home knows
 * beside it, the agent's words kept as its own, then Not now or Allow. The sentence and the
 * buttons stay in view while the rest scrolls inside the card; Allow waits until all of it was
 * seen and for a moment after the card appears. After Allow it says what the command came to.
 */
export function CommandRequestCard(props: {
  readonly hostClient: HostClient;
  readonly deploymentId: string;
  readonly onSignIn?: OpenAccountSignIn | undefined;
  readonly request: RequestView;
  readonly view: CommandRequestView;
  readonly disabled: boolean;
  /** The composer's top drawer, tucked under it; false where no composer stands. */
  readonly docked?: boolean;
  readonly highlighted?: boolean;
  /** The task that is asking, at the head of the tray. */
  readonly lead?: ReactNode;
  /** How high the card may be over a composer. Left out, a page that scrolls holds it. */
  readonly room?: number;
}): ReactNode {
  const { hostClient, request, room } = props;
  const environments = useHostSelector(hostClient, (snapshot) => snapshot.environments);
  const harnesses = useHostSelector(hostClient, (snapshot) => snapshot.harnesses);
  const placements = useMemo(
    () => threadPlacementOptions(environments, harnesses),
    [environments, harnesses],
  );
  const review = useCommandReview(hostClient, request, props.view);
  const { identity, access, loading, offline, armed, view } = review;
  // Each revision has a scroll surface of its own, which starts at its top and is measured anew: a
  // short one is seen at once, a long one must be scrolled, also where the one before was seen.
  const [scroll, setScroll] = useState({ of: "", box: 0, content: 0, offset: 0, seen: false });
  const measured = (next: Partial<Pick<typeof scroll, "box" | "content" | "offset">>) =>
    setScroll((now) => {
      const same = now.of === identity ? now : { box: 0, content: 0, offset: 0, seen: false };
      const { box, content, offset, seen } = { ...same, ...next };
      const atEnd = box > 0 && content > 0 && offset + box >= content - 2;
      return { of: identity, box, content, offset, seen: seen || atEnd };
    });
  // The last step of a scroll can come sooner than the next event is due, and then has none; where
  // it came to rest is said as the finger lifts and as the glide ends.
  const scrolled = (event: {
    readonly nativeEvent: { readonly contentOffset: { readonly y: number } };
  }) => measured({ offset: event.nativeEvent.contentOffset.y });
  const seen = scroll.of === identity && scroll.seen;
  const list = {
    bounces: false,
    onContentSizeChange: (_: number, content: number) => measured({ content }),
    onLayout: (event: { readonly nativeEvent: { readonly layout: { readonly height: number } } }) =>
      measured({ box: event.nativeEvent.layout.height }),
    onScroll: scrolled,
    onScrollEndDrag: scrolled,
    onMomentumScrollEnd: scrolled,
    scrollEventThrottle: 32,
  } as const;
  const approve = useScreenAction(hostClient, `command-approve:${props.view.identity}`, {
    label: "send your answer",
    done: "sent",
    happened: "your answer was sent",
    execute: () => review.approve(({ reason, words }) => homeRefusal(reason, words)),
  });
  const answer = useScreenAction(hostClient, `request:${request.id}`, {
    label: "send your answer",
    done: "sent",
    happened: "your answer was sent",
    execute: review.decline,
  });
  const busy = props.disabled || offline || approve.running || answer.running;
  const ready = armed && seen;
  const said = approve.line ?? answer.line;
  const line = said ?? review.changed;
  const screen = view.personOnly?.screen;
  const action = view.decline ? view.personOnly?.action : undefined;
  const triggerId = (request.command?.command as { readonly triggerId?: unknown } | undefined)
    ?.triggerId;
  // An automation's Secrets are on that automation's own page.
  const opens =
    screen?.id === "automation-secrets" && typeof triggerId === "string"
      ? { route: "Schedule", params: { deploymentId: props.deploymentId, triggerId } }
      : screen && commandScreenRoutes[screen.id]
        ? { route: commandScreenRoutes[screen.id]!, params: { deploymentId: props.deploymentId } }
        : null;
  const more = access ? accessCopy.requestMore : commandRequestWords.more;
  const approveHint = [
    !seen ? more : null,
    !armed ? (access ? accessCopy.requestArming : commandRequestWords.arming) : null,
  ]
    .filter(Boolean)
    .join(" ");
  if (loading) return <AppText role="secondary">{view.sentence}</AppText>;
  if (access) {
    if (access.result) return <AccessReceipt card={access} deploymentId={props.deploymentId} />;
    return (
      <RequestTray
        accessibilityLabel={access.title}
        docked={props.docked === true}
        maxHeight={room}
        highlighted={props.highlighted === true}
      >
        {props.lead === undefined ? null : <RequestHeader lead={props.lead} />}
        <ReviewBody
          answers={
            <View style={styles.answers}>
              <AnswerPill
                busy={answer.running}
                disabled={busy}
                fill
                label={access.decline!}
                onPress={() => void answer.run(false)}
                tone="secondary"
              />
              <AnswerPill
                busy={approve.running}
                disabled={busy || !ready}
                fill
                label={access.approve!}
                onPress={() => void approve.run(undefined)}
                tone="primary"
                {...(approveHint ? { accessibilityHint: approveHint } : {})}
              />
            </View>
          }
          changed={review.changed}
          foot={
            offline && !line ? (
              <AppText role="caption" tone="soft">
                {accessCopy.offline}
              </AppText>
            ) : null
          }
          head={
            <AppText role="secondary" style={styles.title}>
              {access.title}
            </AppText>
          }
          identity={identity}
          list={list}
          more={seen ? null : more}
          room={room}
          said={said}
          under={
            <AppText role="caption" tone="muted">
              {access.note}
            </AppText>
          }
        >
          {access.why && (
            <View style={styles.says}>
              <AppText role="caption" tone="muted">
                {accessCopy.agentSays}
              </AppText>
              <AppText role="secondary" tone="soft">
                {access.why}
              </AppText>
            </View>
          )}
          <CardLines lines={access.lines} />
        </ReviewBody>
      </RequestTray>
    );
  }
  if (view.notice) {
    const pending = view.decline !== null;
    const goal = view.personOnly?.action;
    // A sign-in names its account and computer; its button then needs only the verb.
    const place =
      goal?.type === "harness.authentication.begin"
        ? placements.find(
            (entry) =>
              entry.environmentId === goal.environmentId &&
              entry.harnessInstanceId === goal.harnessInstanceId,
          )
        : undefined;
    const title = place ? `Sign in to ${place.accountName} on ${place.whereLabel}` : view.sentence;
    const guidance = !pending
      ? view.line
      : goal?.type === "harness.authentication.begin"
        ? null
        : view.line;
    const decline = pending ? (
      <AnswerPill
        disabled={busy}
        label={view.decline!.label}
        onPress={() => void answer.run(false)}
        tone="secondary"
      />
    ) : null;
    return (
      <RequestTray
        accessibilityLabel={title}
        docked={props.docked === true}
        highlighted={props.highlighted === true}
      >
        {props.lead === undefined ? null : <RequestHeader lead={props.lead} />}
        <View style={styles.body}>
          <View style={styles.head}>
            <AppText role="secondary" style={styles.title}>
              {title}
            </AppText>
            <AppText role="caption" tone="muted">
              {view.asked ? `${view.askedBy} · ${view.asked}` : view.askedBy}
            </AppText>
          </View>
          {view.gives ? (
            <AppText role="caption" tone="soft">
              {view.gives}
            </AppText>
          ) : null}
          {guidance ? (
            <AppText role="caption" tone="muted">
              {guidance}
            </AppText>
          ) : null}
          {action?.type === "ui.activate" && action.platform !== "mobile" ? (
            <AppText role="caption" tone="muted">
              Open this request on a computer to review the desktop and web interface.
            </AppText>
          ) : null}
          {action?.type === "harness.authentication.begin" ? (
            props.onSignIn ? (
              <AccountAction
                key={identity}
                hostClient={hostClient}
                goal={action}
                decline={decline}
                disabled={busy}
                signIn={props.onSignIn}
              />
            ) : (
              <AccountModal
                key={identity}
                deploymentId={props.deploymentId}
                request={request}
                hostClient={hostClient}
                goal={action}
                decline={decline}
                disabled={busy}
              />
            )
          ) : action?.type === "ui.activate" && action.platform === "mobile" ? (
            <SidebarAction
              key={identity}
              hostClient={hostClient}
              goal={action}
              decline={decline}
              disabled={busy}
            />
          ) : action?.type === "plugins.account.link" ||
            action?.type === "plugins.webhook.setup.complete" ? (
            <PluginAction
              action={action}
              decline={decline}
              deploymentId={props.deploymentId}
              disabled={busy}
            />
          ) : action?.type === "channel.me.link" ? (
            <ChatAction
              key={identity}
              goal={action}
              decline={decline}
              disabled={busy}
              hostClient={hostClient}
            />
          ) : (
            decline && <AnswerRow>{decline}</AnswerRow>
          )}
          {line === null ? null : <ActionLine line={line} />}
        </View>
      </RequestTray>
    );
  }
  return (
    <RequestTray
      accessibilityLabel={view.sentence}
      docked={props.docked === true}
      maxHeight={room}
      highlighted={props.highlighted === true}
    >
      {props.lead === undefined ? null : <RequestHeader lead={props.lead} />}
      <ReviewBody
        answers={
          view.decline ? (
            <View style={styles.answers}>
              <AnswerPill
                disabled={busy}
                fill
                label={view.decline.label}
                onPress={() => void answer.run(false)}
                tone="secondary"
              />
              {view.doneMyself ? (
                <AnswerPill
                  disabled={busy}
                  fill
                  label={view.doneMyself.label}
                  onPress={() => void answer.run(true)}
                  tone="secondary"
                />
              ) : null}
              {view.approve ? (
                <AnswerPill
                  {...(approveHint ? { accessibilityHint: approveHint } : {})}
                  busy={approve.running}
                  disabled={busy || !ready}
                  fill
                  label={view.approve.label}
                  onPress={() => {
                    if (ready) void approve.run(undefined);
                  }}
                  tone="primary"
                />
              ) : null}
            </View>
          ) : null
        }
        changed={review.changed}
        head={
          <View style={styles.head}>
            <AppText role="secondary" style={styles.title}>
              {view.sentence}
            </AppText>
            <AppText role="caption" tone="muted">
              {view.asked ? `${view.askedBy} · ${view.asked}` : view.askedBy}
            </AppText>
          </View>
        }
        identity={identity}
        list={{
          ...list,
          accessibilityLabel: view.rowsHeading ?? view.sentence,
          testID: "command-rows",
        }}
        more={view.approve && !seen ? commandRequestWords.more : null}
        notes={
          <>
            {view.approve && !armed ? (
              <AppText role="caption" tone="soft">
                {commandRequestWords.arming}
              </AppText>
            ) : null}
            <AppText role="caption" tone="muted">
              {view.line}
            </AppText>
            {view.next ? (
              <AppText role="caption" tone="soft">
                {view.next}
              </AppText>
            ) : null}
          </>
        }
        opens={
          screen && opens ? (
            <AnswerPill
              label={`Open ${screen.label}`}
              onPress={() =>
                // Loaded when used: the card itself needs no navigator to show.
                void import("../navigation-ref.js").then(({ navigationRef }) => {
                  if (navigationRef.isReady())
                    (
                      navigationRef.navigate.bind(navigationRef) as (
                        name: string,
                        params: object,
                      ) => void
                    )(opens.route, opens.params);
                })
              }
              tone="secondary"
            />
          ) : null
        }
        room={room}
        said={said}
      >
        {/* First, so that a long card never cuts it off where it starts. */}
        {view.agentWords ? (
          <View style={styles.says}>
            <AppText role="caption" tone="muted">
              {view.agentWords.label}
            </AppText>
            <AppText role="caption" tone="soft">
              {view.agentWords.text}
            </AppText>
          </View>
        ) : null}
        <CardLines lines={commandCardLines(view)} />
        {view.personOnly ? (
          <AppText role="caption" tone="soft">
            {`${commandRequestWords.needs}: ${view.personOnly.needs}`}
          </AppText>
        ) : null}
        {view.rowsHeading ? (
          <AppText role="caption" tone="soft">
            {view.rowsHeading}
          </AppText>
        ) : null}
        {view.rows.map((row, index) => (
          <View
            key={`${index}:${row.path}`}
            style={[styles.row, { paddingLeft: row.depth * space[12] }]}
            testID={`command-row:${row.path}`}
          >
            <AppText role="caption" tone="muted">
              {row.label}
            </AppText>
            {row.value === null ? null : (
              <AppText role="caption" selectable style={{ fontFamily: monoFontFamily }}>
                {row.value}
              </AppText>
            )}
            {row.meaning ? (
              <AppText role="caption" tone="soft">
                {row.meaning}
              </AppText>
            ) : null}
            {row.name ? (
              <AppText role="caption" tone="soft">
                {row.name}
              </AppText>
            ) : null}
            {row.current === null ? null : (
              <AppText role="caption" tone="muted" selectable>
                {`${commandRequestWords.now}: ${row.current}`}
              </AppText>
            )}
          </View>
        ))}
      </ReviewBody>
    </RequestTray>
  );
}

/**
 * Less than this of the screen, in points at the default text size, does not hold what stays in
 * place around the list and some of the list too.
 */
const steadyRoom = 480;

/**
 * What is asked, over its answers. The question stays in place over a list that scrolls and gives
 * way to what stands around it, so that a card over a composer ends under the page's bar. Where the
 * screen is too short for that at the reader's text size, all of it but the answers scrolls.
 */
function ReviewBody(props: {
  readonly answers: ReactNode;
  /** Why the last yes was refused, on the card written anew: read before what is asked. */
  readonly changed: ActionLineValue | null;
  readonly children: ReactNode;
  readonly foot?: ReactNode;
  readonly head: ReactNode;
  /** Which revision it is: each has a list of its own, which starts at its top. */
  readonly identity: string;
  readonly list: ScrollViewProps;
  /** That there is more below, while its end was not seen. */
  readonly more: string | null;
  /** What Allow does, between the list and the answers. */
  readonly notes?: ReactNode;
  /** The way to the page that does it. */
  readonly opens?: ReactNode;
  readonly room: number | undefined;
  readonly said: ActionLineValue | null;
  /** What the answers save, under them. */
  readonly under?: ReactNode;
}): ReactNode {
  const { changed, room, said } = props;
  const { fontScale, height } = useWindowDimensions();
  const steady = room === undefined || room / fontScale >= steadyRoom;
  const line = said ?? (steady ? changed : null);
  return (
    <View style={styles.body}>
      {steady ? props.head : null}
      <ScrollView
        {...props.list}
        key={props.identity}
        keyboardShouldPersistTaps="handled"
        style={steady && { maxHeight: trayListHeight(height) }}
      >
        <View style={styles.rows}>
          {steady ? null : (
            <>
              {said === null && changed !== null ? <ActionLine line={changed} /> : null}
              {props.head}
            </>
          )}
          {props.children}
          {steady ? null : (
            <>
              {props.notes}
              {props.under}
            </>
          )}
        </View>
      </ScrollView>
      {props.more === null ? null : (
        <AppText
          role="caption"
          tone="soft"
          {...(steady ? {} : { maxFontSizeMultiplier: controlFontScaleLimit })}
        >
          {props.more}
        </AppText>
      )}
      {steady ? props.notes : null}
      {props.opens}
      {props.answers}
      {steady ? props.under : null}
      {props.foot}
      {line === null ? null : <ActionLine line={line} />}
    </View>
  );
}

/** The Home's words, just as it wrote them. */
function CardLines({ lines }: { readonly lines: readonly CommandCardLine[] }): ReactNode {
  return lines.map(({ look, text }, index) => (
    <AppText
      key={`${index}:${text}`}
      role="caption"
      style={
        look === "heading"
          ? [styles.heading, index > 0 && styles.next]
          : look === "under" && styles.under
      }
      tone={look === "heading" ? "default" : "soft"}
    >
      {text}
    </AppText>
  ));
}

function PluginAction({
  action,
  decline,
  deploymentId,
  disabled,
}: {
  readonly action: Extract<
    PersonalCommandAction,
    { type: "plugins.account.link" | "plugins.webhook.setup.complete" }
  >;
  readonly decline: ReactNode;
  readonly deploymentId: string;
  readonly disabled: boolean;
}) {
  return (
    <AnswerRow>
      {decline}
      <AnswerPill
        label={action.type === "plugins.account.link" ? "Connect account" : "Set up webhook"}
        disabled={disabled}
        tone="primary"
        onPress={() => {
          const { pluginId } = action;
          void import("../navigation-ref.js").then(({ navigationRef }) => {
            if (!navigationRef.isReady()) return;
            if (action.type === "plugins.account.link")
              navigationRef.navigate("PluginConnect", {
                deploymentId,
                pluginId,
                requirement: action.requirement,
                scope: action.scope,
              });
            else
              navigationRef.navigate("PluginDetail", {
                deploymentId,
                pluginId,
                webhookId: action.webhookId,
              });
          });
        }}
      />
    </AnswerRow>
  );
}

interface ActionProps<Type extends PersonalCommandAction["type"]> {
  readonly hostClient: HostClient;
  readonly goal: Extract<PersonalCommandAction, { type: Type }>;
  /** The card's Not now, first in the same row. */
  readonly decline: ReactNode;
  readonly disabled: boolean;
}

function ChatAction({ hostClient, goal, decline, disabled }: ActionProps<"channel.me.link">) {
  const [code, setCode] = useState("");
  const action = useScreenAction(
    hostClient,
    `chat-link:${goal.accountId}`,
    chatLinkAction(hostClient, goal, setCode),
  );
  return (
    <>
      {code ? (
        <AppText role="body" selectable>
          {code}
        </AppText>
      ) : null}
      <AnswerRow>
        {decline}
        <AnswerPill
          label={code ? "Get a new code" : "Get code"}
          disabled={disabled || action.running}
          tone="primary"
          onPress={() => void action.run(undefined)}
        />
      </AnswerRow>
      {action.line ? <ActionLine line={action.line} /> : null}
    </>
  );
}

function AccountModal({
  deploymentId,
  request,
  ...props
}: ActionProps<"harness.authentication.begin"> & {
  readonly deploymentId: string;
  readonly request: RequestView;
}) {
  const showTab = useShowTab(deploymentId, request.originatingThreadId ?? undefined);
  const [feedback, setFeedback] = useState<AccountSignInOutcome | null>(null);
  const { signIn, sheet } = useAccountSignIn(props.hostClient, setFeedback, { showTab });
  return (
    <>
      <AccountAction
        {...props}
        signIn={(input) => {
          setFeedback(null);
          signIn(input);
        }}
      />
      {feedback && (
        <AppText role="caption" tone={feedback.kind === "failed" ? "danger" : "muted"}>
          {feedback.message}
        </AppText>
      )}
      {sheet}
    </>
  );
}

function AccountAction({
  hostClient,
  goal,
  decline,
  disabled,
  signIn,
}: ActionProps<"harness.authentication.begin"> & { readonly signIn: OpenAccountSignIn }) {
  const environments = useHostSelector(hostClient, (snapshot) => snapshot.environments);
  const harnesses = useHostSelector(hostClient, (snapshot) => snapshot.harnesses);
  const placements = useMemo(
    () => threadPlacementOptions(environments, harnesses),
    [environments, harnesses],
  );
  const target = useMemo(() => requestedSignIn(placements, goal), [placements, goal]);
  return target ? (
    <AnswerRow>
      {decline}
      <AnswerPill
        disabled={disabled}
        tone="primary"
        // The notice above already names the account: the button says only what it does.
        label={target.request.useLocalSignIn ? target.label : "Sign in"}
        onPress={() => {
          signIn({ ...placementSignIn(target.placement), request: target.request });
        }}
      />
    </AnswerRow>
  ) : (
    <>
      <AppText role="caption" tone="muted">
        {signInUnavailable(placements, goal)}
      </AppText>
      <AnswerRow>{decline}</AnswerRow>
    </>
  );
}

function SidebarAction({ hostClient, goal, decline, disabled }: ActionProps<"ui.activate">) {
  const setting = useInterfaceSetting(hostClient, goal);
  if (!setting)
    return (
      <>
        <AppText role="caption">Checking the sidebar…</AppText>
        <AnswerRow>{decline}</AnswerRow>
      </>
    );
  return (
    <>
      <AppText role="secondary">{setting.title}</AppText>
      <AppText role="caption" tone="muted">
        {setting.detail}
      </AppText>
      <AnswerRow>
        {decline}
        {[...setting.actions].reverse().map((option) => (
          <AnswerPill
            key={option.label}
            disabled={disabled || option.disabled}
            tone={option === setting.actions[0] ? "primary" : "secondary"}
            label={option.label}
            onPress={option.onPress}
          />
        ))}
      </AnswerRow>
      {setting.line && <AppText role="caption">{setting.line.text}</AppText>}
    </>
  );
}

const styles = StyleSheet.create({
  answers: { flexDirection: "row", gap: space[8] },
  body: { flexShrink: 1, gap: space[8], paddingHorizontal: trayInset },
  head: { gap: space[4] },
  heading: { fontWeight: "600" },
  next: { marginTop: space[4] },
  row: { gap: space[2] },
  rows: { gap: space[6] },
  says: { borderLeftColor: color.muted, borderLeftWidth: 2, gap: space[2], paddingLeft: space[8] },
  title: { ...trayTitle, color: color.text },
  under: { paddingLeft: space[12] },
});
