import { accessCopy } from "@opensteer/client/access";
import { useCommandReview } from "@opensteer/client/react";
import { AccessReceipt } from "./access-receipt.js";
import {
  chatLinkAction,
  commandApproval,
  commandApprovalRefusal,
  commandDecline,
  commandDoneMyself,
  commandRequestWords,
  mutationIdempotencyKey,
  requestedSignIn,
  signInUnavailable,
  threadPlacementOptions,
  type CommandRequestView,
  type HostClient,
  type PersonalCommandAction,
  type RequestView,
} from "@opensteer/client/host";
import type { CommandRequestOutcome } from "@opensteer/core";
import { useHostSelector } from "@opensteer/client/react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ScrollView,
  StyleSheet,
  useWindowDimensions,
  View,
  type ScrollViewInstance,
} from "react-native";
import { color, space } from "../theme.js";
import { useInterfaceSetting } from "../screens/settings-interface.js";
import {
  placementSignIn,
  useAccountSignIn,
  type AccountSignInOutcome,
  type OpenAccountSignIn,
} from "../screens/use-account-sign-in.js";
import { useShowTab } from "../tabs/viewer-open.js";
import { ActionLine } from "../ui/action-line.js";
import { refusal as homeRefusal, useScreenAction } from "../ui/client-feedback.js";
import { AppText, monoFontFamily } from "../ui/primitives.js";
import { AnswerPill } from "./answer-pill.js";
import { RequestHeader, RequestTray, trayInset, trayTitle } from "./request-tray.js";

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
 * A command an agent proposed, all of it, as web shows it: the Home's sentence, who asked, every
 * argument whole with what the Home knows beside it, the agent's words kept as its own, then
 * Decline or Approve. The sentence and the buttons stay in view while the arguments scroll inside
 * the card; Approve waits until they were seen to their end and for a moment after the card
 * appears. After Approve it says what the command came to.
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
}): ReactNode {
  const { hostClient, request } = props;
  const { height } = useWindowDimensions();
  const environments = useHostSelector(hostClient, (snapshot) => snapshot.environments);
  const harnesses = useHostSelector(hostClient, (snapshot) => snapshot.harnesses);
  const placements = useMemo(
    () => threadPlacementOptions(environments, harnesses),
    [environments, harnesses],
  );
  const { identity, access, loading, offline, armed, record, view } = useCommandReview(
    hostClient,
    request,
    props.view,
  );
  // The scroll surface keeps its measurements across revisions (its box and what is in it), and
  // a new revision starts at its top: a short one is seen at once, a long one must be scrolled.
  const scroller = useRef<ScrollViewInstance>(null);
  const [scroll, setScroll] = useState({ box: 0, content: 0, offset: 0 });
  const [seenFor, setSeenFor] = useState<string | null>(null);
  const atEnd = (box: number, content: number, offset: number) =>
    box > 0 && content > 0 && offset + box >= content - 2;
  useEffect(() => {
    scroller.current?.scrollTo({ y: 0, animated: false });
    setScroll((now) => {
      const reset = { ...now, offset: 0 };
      if (atEnd(reset.box, reset.content, 0)) setSeenFor(identity);
      return reset;
    });
  }, [identity]);
  const measured = (next: Partial<typeof scroll>) =>
    setScroll((now) => {
      const merged = { ...now, ...next };
      if (atEnd(merged.box, merged.content, merged.offset)) setSeenFor(identity);
      return merged;
    });
  const seen = seenFor === identity;
  const approve = useScreenAction(hostClient, `command-approve:${props.view.identity}`, {
    label: "approve it",
    done: "approved",
    happened: "your approval was sent",
    execute: async () => {
      try {
        const answered = (await hostClient.dispatch(commandApproval(request))) as {
          readonly outcome?: CommandRequestOutcome;
        };
        if (answered.outcome) record(answered.outcome);
        return answered;
      } catch (error) {
        // The Home's reason, where it says one: changed since it was read, or no longer asked.
        const refused = commandApprovalRefusal(error);
        if (refused) throw homeRefusal(refused.reason, refused.words);
        throw error;
      }
    },
  });
  const answer = useScreenAction(hostClient, `request:${request.id}`, {
    label: "send your answer",
    done: "sent",
    happened: "your answer was sent",
    execute: async (done: boolean) => {
      const result = await hostClient.dispatch(
        (done ? commandDoneMyself : commandDecline)(
          request,
          mutationIdempotencyKey(`request:${request.id}`),
        ),
      );
      if (access && !done) record(null);
      return result;
    },
  });
  const busy = props.disabled || offline || approve.running || answer.running;
  const ready = armed && seen;
  const line = approve.line ?? answer.line;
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
  const approveHint = [
    !seen ? commandRequestWords.more : null,
    !armed ? commandRequestWords.arming : null,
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
        highlighted={props.highlighted === true}
      >
        {props.lead === undefined ? null : <RequestHeader lead={props.lead} />}
        <View style={styles.body}>
          <AppText role="secondary" style={styles.title}>
            {access.title}
          </AppText>
          <ScrollView
            bounces={false}
            onContentSizeChange={(_, content) => measured({ content })}
            onLayout={(event) => measured({ box: event.nativeEvent.layout.height })}
            onScroll={(event) => measured({ offset: event.nativeEvent.contentOffset.y })}
            ref={scroller}
            keyboardShouldPersistTaps="handled"
            scrollEventThrottle={32}
            style={{ maxHeight: Math.max(160, Math.min(height * 0.4, 360)) }}
          >
            <View style={styles.rows}>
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
              <View style={styles.answers}>
                <AnswerPill
                  busy={approve.running}
                  disabled={busy || !ready}
                  fill
                  label={access.approve!}
                  onPress={() => void approve.run(undefined)}
                  tone="primary"
                  {...(approveHint ? { accessibilityHint: approveHint } : {})}
                />
                <AnswerPill
                  busy={answer.running}
                  disabled={busy}
                  fill
                  label={access.decline!}
                  onPress={() => void answer.run(false)}
                  tone="secondary"
                />
              </View>
              <AppText role="caption" tone="muted">
                {access.note}
              </AppText>
            </View>
          </ScrollView>
          {!seen && (
            <AppText role="caption" tone="soft">
              {commandRequestWords.more}
            </AppText>
          )}
          {offline && !line && (
            <AppText role="caption" tone="soft">
              {accessCopy.offline}
            </AppText>
          )}
          {line && <ActionLine line={line} />}
        </View>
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
          {action?.type === "harness.authentication.begin" ? (
            props.onSignIn ? (
              <AccountAction
                key={identity}
                hostClient={hostClient}
                goal={action}
                disabled={busy}
                signIn={props.onSignIn}
                verbOnly
              />
            ) : (
              <AccountModal
                key={identity}
                deploymentId={props.deploymentId}
                request={request}
                hostClient={hostClient}
                goal={action}
                disabled={busy}
                verbOnly
              />
            )
          ) : null}
          {action?.type === "ui.activate" ? (
            action.platform === "mobile" ? (
              <SidebarAction key={identity} hostClient={hostClient} goal={action} disabled={busy} />
            ) : (
              <AppText role="caption" tone="muted">
                Open this request on a computer to review the desktop and web interface.
              </AppText>
            )
          ) : null}
          {action?.type === "plugins.account.link" ||
          action?.type === "plugins.webhook.setup.complete" ? (
            <PluginAction action={action} deploymentId={props.deploymentId} disabled={busy} />
          ) : null}
          {action?.type === "channel.me.link" ? (
            <ChatAction key={identity} goal={action} disabled={busy} hostClient={hostClient} />
          ) : null}
          {pending ? (
            <View style={styles.answers}>
              <AnswerPill
                disabled={busy}
                fill
                label={view.decline!.label}
                onPress={() => void answer.run(false)}
                tone="secondary"
              />
            </View>
          ) : null}
          {line === null ? null : <ActionLine line={line} />}
        </View>
      </RequestTray>
    );
  }
  return (
    <RequestTray
      accessibilityLabel={view.sentence}
      docked={props.docked === true}
      highlighted={props.highlighted === true}
    >
      {props.lead === undefined ? null : <RequestHeader lead={props.lead} />}
      <View style={styles.body}>
        <View style={styles.head}>
          <AppText role="secondary" style={styles.title}>
            {view.sentence}
          </AppText>
          <AppText role="caption" tone="muted">
            {view.asked ? `${view.askedBy} · ${view.asked}` : view.askedBy}
          </AppText>
        </View>
        <ScrollView
          accessibilityLabel={view.rowsHeading}
          bounces={false}
          onContentSizeChange={(_, content) => measured({ content })}
          onLayout={(event) => measured({ box: event.nativeEvent.layout.height })}
          onScroll={(event) => measured({ offset: event.nativeEvent.contentOffset.y })}
          ref={scroller}
          scrollEventThrottle={32}
          style={{ maxHeight: Math.max(160, Math.min(height * 0.4, 360)) }}
          testID="command-rows"
        >
          <View style={styles.rows}>
            {view.gives ? (
              <AppText role="caption" tone="soft">
                {view.gives}
              </AppText>
            ) : null}
            {view.personOnly ? (
              <AppText role="caption" tone="soft">
                {`${commandRequestWords.needs}: ${view.personOnly.needs}`}
              </AppText>
            ) : null}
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
            <AppText role="caption" tone="soft">
              {view.rowsHeading}
            </AppText>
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
          </View>
        </ScrollView>
        {view.approve && !seen ? (
          <AppText role="caption" tone="soft">
            {commandRequestWords.more}
          </AppText>
        ) : null}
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
        {action?.type === "harness.authentication.begin" ? (
          props.onSignIn ? (
            <AccountAction
              key={identity}
              hostClient={hostClient}
              goal={action}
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
              disabled={busy}
            />
          )
        ) : null}
        {action?.type === "ui.activate" ? (
          action.platform === "mobile" ? (
            <SidebarAction key={identity} hostClient={hostClient} goal={action} disabled={busy} />
          ) : (
            <AppText role="caption" tone="muted">
              Open this request on a computer to review the desktop and web interface.
            </AppText>
          )
        ) : null}
        {action?.type === "plugins.account.link" ||
        action?.type === "plugins.webhook.setup.complete" ? (
          <PluginAction action={action} deploymentId={props.deploymentId} disabled={busy} />
        ) : null}
        {action?.type === "channel.me.link" ? (
          <ChatAction key={identity} goal={action} disabled={busy} hostClient={hostClient} />
        ) : null}
        {screen && opens ? (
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
        ) : null}
        {view.decline ? (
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
        ) : null}
        {line === null ? null : <ActionLine line={line} />}
      </View>
    </RequestTray>
  );
}

function PluginAction({
  action,
  deploymentId,
  disabled,
}: {
  readonly action: Extract<
    PersonalCommandAction,
    { type: "plugins.account.link" | "plugins.webhook.setup.complete" }
  >;
  readonly deploymentId: string;
  readonly disabled: boolean;
}) {
  return (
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
  );
}

interface ActionProps<Type extends PersonalCommandAction["type"]> {
  readonly hostClient: HostClient;
  readonly goal: Extract<PersonalCommandAction, { type: Type }>;
  readonly disabled: boolean;
}

function ChatAction({ hostClient, goal, disabled }: ActionProps<"channel.me.link">) {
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
      <AnswerPill
        label={code ? "Get a new code" : "Get code"}
        disabled={disabled || action.running}
        tone="primary"
        onPress={() => void action.run(undefined)}
      />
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
  readonly verbOnly?: boolean;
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
  disabled,
  signIn,
  verbOnly = false,
}: ActionProps<"harness.authentication.begin"> & {
  readonly signIn: OpenAccountSignIn;
  /** The notice above already names the account: the button says only what it does. */
  readonly verbOnly?: boolean;
}) {
  const environments = useHostSelector(hostClient, (snapshot) => snapshot.environments);
  const harnesses = useHostSelector(hostClient, (snapshot) => snapshot.harnesses);
  const placements = useMemo(
    () => threadPlacementOptions(environments, harnesses),
    [environments, harnesses],
  );
  const target = useMemo(() => requestedSignIn(placements, goal), [placements, goal]);
  return target ? (
    <AnswerPill
      disabled={disabled}
      tone="primary"
      label={verbOnly && !target.request.useLocalSignIn ? "Sign in" : target.label}
      onPress={() => {
        signIn({ ...placementSignIn(target.placement), request: target.request });
      }}
    />
  ) : (
    <AppText role="caption" tone="muted">
      {signInUnavailable(placements, goal)}
    </AppText>
  );
}

function SidebarAction({ hostClient, goal, disabled }: ActionProps<"ui.activate">) {
  const setting = useInterfaceSetting(hostClient, goal);
  if (!setting) return <AppText role="caption">Checking the sidebar…</AppText>;
  return (
    <>
      <AppText role="secondary">{setting.title}</AppText>
      <AppText role="caption" tone="muted">
        {setting.detail}
      </AppText>
      {setting.actions.map((option, index) => (
        <AnswerPill
          key={option.label}
          disabled={disabled || option.disabled}
          tone={index === 0 ? "primary" : "secondary"}
          label={option.label}
          onPress={option.onPress}
        />
      ))}
      {setting.line && <AppText role="caption">{setting.line.text}</AppText>}
    </>
  );
}

const styles = StyleSheet.create({
  answers: { flexDirection: "row", gap: space[8] },
  body: { gap: space[8], paddingHorizontal: trayInset },
  head: { gap: space[4] },
  row: { gap: space[2] },
  rows: { gap: space[6] },
  says: { borderLeftColor: color.muted, borderLeftWidth: 2, gap: space[2], paddingLeft: space[8] },
  title: { ...trayTitle, color: color.text },
});
