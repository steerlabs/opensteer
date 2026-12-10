import { listedRowThreadId, workWords, type HostClient } from "@opensteer/client/host";
import type { TabId } from "@opensteer/core";
import { StackActions, useNavigation } from "@react-navigation/native";
import type {
  NativeStackHeaderItem,
  NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import { useCallback, useLayoutEffect, useState, type ReactElement, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { color, headerFontScaleLimit, space, touchTarget } from "../theme.js";
import {
  sameThreadHeader,
  type SessionHeader,
  type ThreadHeaderState,
} from "../thread/thread-pane.js";
import { TaskStateIndicator } from "../thread/task-status.js";
import type { NativeMenuOption } from "../thread/composer-menu.js";
import { openTopLevel } from "../top-level.js";
import { ThreadMenu, ThreadMenuChevron } from "../thread/thread-menu.js";
import { useAssignmentStopLine } from "../thread/reviewed-stop.js";
import { ThreadName, ThreadSubtitle } from "../thread/thread-subtitle.js";
import { AppText } from "../ui/primitives.js";
import { BarControl } from "../ui/bar-control.js";
import { barItemWidth, useBarTitleWidth } from "../ui/bar-title.js";
import { barOverContentOptions } from "../ui/bar-over-content.js";
import { retryConnection } from "../ui/connection-live.js";
import { useBarConnectionStatus } from "../ui/connection-status.js";
import { GlassSurface, useLiquidGlass } from "../ui/glass.js";
import { useHostUserId } from "../ui/mobile-client-context.js";
import { useConnectionInBar } from "../ui/shell-gate.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";
import { useShowTab } from "../tabs/viewer-open.js";
import { ExternalAgentMark } from "./external-agent-mark.js";

interface ScopedHeader {
  readonly header: ThreadHeaderState;
  readonly hostClient: HostClient;
  readonly threadId: string;
  readonly userId: string | null;
}

/**
 * The header a pane reported, for exactly the Host, reader and Thread it was
 * reported under.
 *
 * A header is the reader's own words — a task's title, a workspace name — so
 * one reported under another attachment, another signed-in person or another
 * Thread is never shown: it is dropped in the same render that changes any of
 * them, before the bar can paint it, and the pane reports afresh. Only a
 * change to the values reaches the bar: an unchanged set is dropped here
 * rather than rebuilding a header component while the transcript streams.
 */
export function useScopedThreadHeader(
  hostClient: HostClient | null,
  threadId: string | null,
): {
  readonly header: ThreadHeaderState | null;
  readonly onHeader: (header: ThreadHeaderState) => void;
} {
  const userId = useHostUserId(hostClient);
  const [scoped, setScoped] = useState<ScopedHeader | null>(null);
  const onHeader = useCallback(
    (next: ThreadHeaderState) => {
      if (hostClient === null || threadId === null) return;
      setScoped((current) =>
        current !== null &&
        current.hostClient === hostClient &&
        current.threadId === threadId &&
        current.userId === userId &&
        sameThreadHeader(current.header, next)
          ? current
          : { header: next, hostClient, threadId, userId },
      );
    },
    [hostClient, threadId, userId],
  );
  const header =
    scoped !== null &&
    scoped.hostClient === hostClient &&
    scoped.threadId === threadId &&
    scoped.userId === userId
      ? scoped.header
      : null;
  return { header, onHeader };
}

/**
 * The bar over a task or a voice conversation.
 *
 * The transcript runs under it, which is why the header is configured by the
 * screen rather than in the route table: it needs the thread's own name and
 * state, and what separates it from the words beneath differs by platform.
 *
 * The title is the conversation's name and where it stands, and it opens the
 * conversation's menu: Run details opens from the reply under way and from
 * each reply's menu, where the reader is already looking. Nothing trails it:
 * the Run's page opens over the conversation or folds above the composer, and
 * the pages a reply's Runs used stand under that reply.
 */
export function useThreadHeader(props: {
  readonly deploymentId: string;
  /** What the bar says while no current header has been reported. */
  readonly fallbackTitle: string;
  readonly savedSubtitle?: {
    readonly label: string;
    readonly capturedAt: string;
    readonly onRetry?: () => void;
  };
  /** The pane's header values, scoped by `useScopedThreadHeader`. */
  readonly header: ThreadHeaderState | null;
  /** The attached Host, or null while the screen is waiting for one. */
  readonly hostClient: HostClient | null;
  readonly threadId: string | null;
}): void {
  const navigation = useNavigation();
  const glass = useLiquidGlass();
  const { deploymentId, fallbackTitle, header, hostClient, threadId, savedSubtitle } = props;
  const showTab = useShowTab(deploymentId, threadId ?? undefined);
  useLayoutEffect(() => {
    const attached = hostClient !== null && threadId !== null;
    const agent = attached && !savedSubtitle ? header?.agent : undefined;
    if (agent !== undefined) {
      // A connected agent's own task: its bar names the agent, with Access and its tab.
      navigation.setOptions({
        ...sessionTrailingOptions(
          sessionActions(agent, {
            onAccess: (connectionId) =>
              navigation.navigate("ConnectedAgent", { deploymentId, connectionId }),
            onPlace: showTab,
          }),
        ),
        ...barOverContentOptions(glass),
        headerTransparent: true,
        headerTitle: () => <SessionTitle agent={agent} />,
        title: agent.name,
      });
      return;
    }
    navigation.setOptions({
      ...(attached && header !== null && !savedSubtitle ? {} : trailingOptions(null)),
      ...barOverContentOptions(glass),
      headerTransparent: true,
      // Both keys are always written: the navigator merges options, so a title
      // left out would keep whatever an earlier header put there.
      ...(savedSubtitle
        ? {
            headerTitle: () => (
              <View
                accessibilityLabel={`${fallbackTitle}. Saved view, last updated ${savedSubtitle.capturedAt}.`}
              >
                <AppText role="title">{fallbackTitle}</AppText>
                <ThreadSubtitle
                  connectionLabel={savedSubtitle.label}
                  onRetry={savedSubtitle.onRetry}
                  task={null}
                />
              </View>
            ),
            title: fallbackTitle,
          }
        : header === null || hostClient === null || threadId === null
          ? { headerTitle: fallbackTitle, title: fallbackTitle }
          : {
              headerTitle: () => (
                <ThreadTitle
                  {...header}
                  deploymentId={deploymentId}
                  threadId={threadId}
                  hostClient={hostClient}
                  onOpenThread={(id) =>
                    navigation.dispatch(StackActions.push("Thread", { deploymentId, threadId: id }))
                  }
                />
              ),
              // The route keeps a plain name as well: it is what a back control
              // on the screen above this one has to say.
              title: header.title,
            }),
    });
  }, [
    deploymentId,
    fallbackTitle,
    glass,
    header,
    hostClient,
    navigation,
    showTab,
    threadId,
    savedSubtitle,
  ]);
}

/** One of a connected agent's bar items. */
interface SessionAction {
  readonly key: string;
  readonly label: string;
  readonly hint: string;
  readonly symbol: SFSymbolName;
  readonly tint?: string;
  readonly onPress: () => void;
}

/**
 * What trails a connected agent's name: the tab it works in, while it does, ringed green while it
 * works there, as a task's live page is; then Access, its page, where what it may use is.
 */
function sessionActions(
  agent: SessionHeader,
  open: {
    readonly onAccess: (connectionId: string) => void;
    readonly onPlace: (tabId: TabId) => void;
  },
): readonly SessionAction[] {
  const { connectionId, place } = agent;
  return [
    ...(place === null
      ? []
      : [
          {
            key: "place",
            label: workWords("work.openPlace", { place: place.title }),
            hint: "Opens the tab it works in",
            symbol: "rectangle.on.rectangle" as const,
            ...(agent.working ? { tint: color.green } : {}),
            onPress: () => open.onPlace(place.tabId),
          },
        ]),
    ...(connectionId === null
      ? []
      : [
          {
            key: "access",
            label: "Access",
            hint: "Opens what it can use",
            symbol: "shield" as const,
            onPress: () => open.onAccess(connectionId),
          },
        ]),
  ];
}

/**
 * The items as the bar's own: UIKit's bar buttons on iOS, drawn in its glass and placed by it;
 * the same symbols as touch targets in the trailing slot elsewhere. Both slots are always
 * written, as `trailingOptions` writes them.
 */
function sessionTrailingOptions(actions: readonly SessionAction[]): NativeStackNavigationOptions {
  const items = actions.map((action): NativeStackHeaderItem => ({
    accessibilityHint: action.hint,
    accessibilityLabel: action.label,
    icon: { name: action.symbol, type: "sfSymbol" },
    label: action.label,
    onPress: action.onPress,
    ...(action.tint === undefined ? {} : { tintColor: action.tint }),
    type: "button",
    variant: "plain",
  }));
  const drawn =
    actions.length === 0 ? null : (
      <BarControl>
        <View style={styles.actions}>
          {actions.map((action) => (
            <Pressable
              accessibilityHint={action.hint}
              accessibilityLabel={action.label}
              accessibilityRole="button"
              key={action.key}
              onPress={action.onPress}
              style={styles.action}
            >
              <Symbol name={action.symbol} size={19} tint={action.tint ?? color.text} />
            </Pressable>
          ))}
        </View>
      </BarControl>
    );
  return {
    headerRight: () => drawn,
    unstable_headerRightItems: () => items,
  };
}

/**
 * A connected agent's name in the bar, where a task's title would be: its mark, ringed while it
 * works, its plain name, and the quiet word that tells it from a same-named one. It opens no
 * menu: nothing about another agent's task is the person's to rename or mark done.
 */
function SessionTitle(props: { readonly agent: SessionHeader }): ReactNode {
  const { agent } = props;
  const actions = (agent.place === null ? 0 : 1) + (agent.connectionId === null ? 0 : 1);
  const maxWidth = useBarTitleWidth(actions * barItemWidth);
  const glass = useLiquidGlass();
  return (
    <View
      accessibilityLabel={[agent.name, agent.distinction, agent.working ? "working" : null]
        .filter(Boolean)
        .join(", ")}
      accessibilityRole="header"
      accessible
      style={[styles.session, glass ? { width: maxWidth } : { maxWidth }]}
      testID="session-title"
    >
      <ExternalAgentMark
        initial={agent.initial}
        providerId={agent.providerId}
        size={22}
        working={agent.working}
      />
      <AppText
        ellipsizeMode="middle"
        maxFontSizeMultiplier={headerFontScaleLimit}
        numberOfLines={1}
        role="title"
        style={styles.sessionName}
      >
        {agent.name}
        {agent.distinction === null ? null : (
          <AppText inline style={styles.sessionDistinction}>
            {` · ${agent.distinction}`}
          </AppText>
        )}
      </AppText>
    </View>
  );
}

/**
 * The bar's one trailing control, or none. iOS gets it as a custom bar item,
 * so on iOS 26 UIKit draws it in the bar's glass capsule; Android gets the
 * same view in the bar's trailing slot. Both slots are always written: the
 * navigator merges options, so a slot left out would keep the last control.
 */
function trailingOptions(control: ReactElement | null): NativeStackNavigationOptions {
  const item = control === null ? null : <BarControl>{control}</BarControl>;
  return {
    headerRight: () => item,
    unstable_headerRightItems: () =>
      item === null ? [] : [{ element: item, type: "custom" as const }],
  };
}

/** The standalone screen's title: clean borderless native title with full bar width. */
function ThreadTitle(
  props: ThreadHeaderState & {
    readonly deploymentId: string;
    readonly hostClient: HostClient;
    readonly threadId: string;
    readonly onOpenThread: (threadId: string) => void;
  },
): ReactNode {
  const navigation = useNavigation();
  // Live folded pages live in the thumb-zone FloatingWorkingControl above the composer,
  // giving the navigation bar its full width for the thread title on narrow & Duo screens.
  const maxWidth = useBarTitleWidth(0);
  const { deploymentId, hostClient, threadId } = props;
  useLayoutEffect(() => {
    navigation.setOptions(trailingOptions(null));
  }, [navigation]);
  // Done on the task in view moves on to the next one, while it is still in view.
  const onMarkedDone = (next: string | null) => {
    const state = navigation.getState();
    if (
      state === undefined ||
      !navigation.isFocused() ||
      listedRowThreadId(hostClient.getSnapshot(), threadId) !== threadId
    )
      return;
    const action = openTopLevel(
      state,
      next === null
        ? { name: "Home", params: { deploymentId } }
        : { name: "Thread", params: { deploymentId, threadId: next } },
    );
    if (action !== null) navigation.dispatch(action);
  };
  return (
    <ThreadTitlePill
      {...props}
      maxWidth={maxWidth}
      onMarkedDone={onMarkedDone}
      onFind={() => navigation.navigate("ThreadFind", { deploymentId, threadId })}
    />
  );
}

/**
 * The conversation's mark and name, where it stands, and its menu.
 *
 * Inside a native transparent navigation bar (`floating !== true`), the title sits
 * borderless over UIKit's automatic scroll-edge blur so it never competes with scrolled
 * content as a heavy floating pill. Only a title floating directly over a full-bleed
 * page with no bar (`floating === true`) wears the Liquid Glass capsule.
 */
export function ThreadTitlePill(
  props: ThreadHeaderState & {
    readonly deploymentId: string;
    /** More the menu offers where the pill is drawn, after the conversation's own. */
    readonly extraActions?: readonly NativeMenuOption[];
    readonly floating?: boolean;
    readonly hostClient: HostClient;
    readonly maxWidth: number;
    readonly onFind: () => void;
    readonly onMarkedDone?: (next: string | null) => void;
    readonly onOpenThread: (threadId: string) => void;
    readonly threadId: string;
  },
): ReactNode {
  const glass = useLiquidGlass();
  const { deploymentId, threadId } = props;
  // The Home still trying to reach the computer is said here, under the title
  // ("Reconnecting…"): the pill leaves it to this bar instead of floating over the words.
  const { connection } = props.hostClient;
  const reaching = useBarConnectionStatus(connection);
  useConnectionInBar(connection);
  const connectionLabel = reaching?.label ?? props.connectionLabel;
  const connectionKeepsEnd = reaching === null ? props.connectionKeepsEnd : undefined;
  // Stop asked from the menu says how it went where the task's state is.
  const stopLine = useAssignmentStopLine(
    props.hostClient,
    props.task === null
      ? null
      : { assignmentId: props.task.assignmentId, open: props.task.open, title: props.title },
  );
  const width = props.maxWidth;
  // The chevron (and on Liquid Glass the task's state) rides the name's own line, so a
  // second line under it, such as "Can't reach Mac mini", never pulls them off the name.
  const name = (
    <ThreadName
      maxFontSizeMultiplier={headerFontScaleLimit}
      numberOfLines={1}
      title={props.title}
      icon={props.icon}
      color={props.color}
      isVoice={props.isVoice}
      trailing={
        <>
          {(glass || props.floating === true) && props.task !== null ? (
            <TaskStateIndicator moving={props.task.moving} tone={props.task.tone} />
          ) : null}
          <ThreadMenuChevron />
        </>
      }
    />
  );
  const menu = (children: ReactNode, maxWidth: number) => (
    <ThreadMenu
      chevronInChildren
      connectionLabel={connectionLabel}
      deploymentId={deploymentId}
      extraActions={props.extraActions ?? []}
      hostClient={props.hostClient}
      maxWidth={maxWidth}
      onFind={props.onFind}
      {...(props.onMarkedDone ? { onMarkedDone: props.onMarkedDone } : {})}
      onOpenThread={props.onOpenThread}
      {...(reaching?.retry === true
        ? { onRetryConnection: () => retryConnection(connection) }
        : {})}
      task={props.task}
      threadId={threadId}
      title={props.title}
    >
      {children}
    </ThreadMenu>
  );
  const compactHeaderContent = (
    <View style={[styles.words, styles.wordsLeading]}>
      {name}
      {/* The one state worth a second line: nothing will answer until it is back. */}
      {connectionLabel === null && stopLine === null ? null : (
        <ThreadSubtitle
          connectionLabel={connectionLabel}
          {...(connectionKeepsEnd === undefined ? {} : { connectionKeepsEnd })}
          line={stopLine}
          task={null}
        />
      )}
    </View>
  );
  if (props.floating === true)
    return (
      <GlassSurface interactive shape="capsule" style={[styles.capsule, { maxWidth: width }]}>
        {menu(compactHeaderContent, width - 2 * capsuleInset)}
      </GlassSurface>
    );
  // On Liquid Glass the title leads, beside the bar's Menu or Back, as an
  // editor-style bar does: the view takes the bar's whole room and starts its words
  // at the leading edge, so the bar reads as one compact row rather than a short
  // title floating in the middle of an empty band.
  if (glass)
    return (
      <View style={[styles.title, styles.leading, { width }]}>
        {menu(compactHeaderContent, width)}
      </View>
    );
  return (
    <View style={[styles.title, { maxWidth: width }]}>
      {menu(
        <View style={styles.words}>
          {name}
          <ThreadSubtitle
            connectionLabel={connectionLabel}
            {...(connectionKeepsEnd === undefined ? {} : { connectionKeepsEnd })}
            line={stopLine}
            // iOS says "Completed" in the menu's heading and its accessible
            // name, so the bar keeps one line for the title. Android's menu
            // has no heading, and every other state stays here.
            task={Platform.OS === "ios" && props.task?.tone === "completed" ? null : props.task}
          />
        </View>,
        width,
      )}
    </View>
  );
}

const capsuleInset = space[12];

const styles = StyleSheet.create({
  action: {
    alignItems: "center",
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  actions: { alignItems: "center", flexDirection: "row" },
  capsule: { paddingHorizontal: capsuleInset },
  session: { alignItems: "center", flexDirection: "row", gap: space[8] },
  sessionDistinction: { color: color.muted, fontWeight: "400" },
  sessionName: { flexShrink: 1 },
  title: { alignItems: "center", flexDirection: "row", gap: space[4] },
  leading: { justifyContent: "flex-start" },
  // Material's title leads; iOS centres it in the bar.
  words: { alignItems: Platform.OS === "android" ? "flex-start" : "center", flexShrink: 1 },
  // A leading title's second line starts under its first.
  wordsLeading: { alignItems: "flex-start" },
});
