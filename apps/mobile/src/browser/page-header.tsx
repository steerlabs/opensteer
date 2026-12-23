import type { HostClient, PlaceAgents } from "@opensteer/client/host";
import { useNavigation } from "@react-navigation/native";
import type {
  NativeStackHeaderItem,
  NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { color, headerFontScaleLimit, pillHeight, radius, space, touchTarget } from "../theme.js";
import { barOverContentOptions } from "../ui/bar-over-content.js";
import {
  NativeMenu,
  type NativeMenuOption,
  type NativeMenuSection,
} from "../thread/composer-menu.js";
import { barItemWidth, useBarTitleWidth } from "../ui/bar-title.js";
import { GlassSurface, useLiquidGlass } from "../ui/glass.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { opensteerAppGlyph } from "./agent-surface.js";
import { PlaceIdentity } from "./place-agent-line.js";

/** Where Ask starts work about the page. */
export type AskTarget = "task" | "thread";

/**
 * An Opensteer App's own actions, offered from its name. Share hands out the
 * app's share link, never its address here: that is a private credential.
 */
export interface AppMenu {
  /** Close can be chosen now: connected, still open, and not already closing. */
  readonly closable: boolean;
  /** The app is showing, so Reload has a page to reload. */
  readonly live: boolean;
  readonly onClose: () => void;
  /** The conversation that made the app, as its own screen; null while it is not known. */
  readonly onOpenThread: (() => void) | null;
  readonly onReload: () => void;
  readonly onReport: () => void;
  /** Who can open it and its link; null for an app whose page cannot be shared. */
  readonly onShare: (() => void) | null;
  /** Pin or Unpin; null where its tab takes no pin. */
  readonly pin: NativeMenuOption | null;
}

/**
 * The native bar, for a place with no bar of its own to stand in for it: a tab
 * with no page to drive, under its name, and an Opensteer App. Where iOS has a
 * vertical bar it is also every other place's Back and Ask, with no row and no
 * title: UIKit stands the items in the vertical bar, clear of the page.
 *
 * An app's name is the title, with the agent leading its tab under it, and
 * carries the app's menu; beside it are the Tabs button and Ask. On iOS the
 * app runs under the bar, as a conversation does. Android keeps Material's
 * opaque bar, the menu behind its overflow button. Ask, with agents in the
 * place, shows who is in it (`PlaceAgents`); with none it is a native menu
 * with New task. A place a Thread made is asked about in that Thread, so there
 * Ask is one button rather than a menu.
 *
 * The bar is set again only when what it shows changes; its handlers are
 * read when they are used, so a page that re-renders on every picture never
 * rebuilds a native bar.
 */
export function usePageHeader(props: {
  readonly agents: PlaceAgents;
  /** The app open as this tab, with what its menu can do now; null for any other place. */
  readonly app: AppMenu | null;
  /** Ask goes to the Thread that made this place, with no choice to offer. */
  readonly asksThread: boolean;
  /** The page's own bar has Ask in its More, beside a Thread, so the native bar offers none. */
  readonly noAsk: boolean;
  readonly onAsk: (target: AskTarget) => void;
  /** Who is in the place, as its own sheet. */
  readonly onShowAgents: () => void;
  /** The tab shown, whose leading agent an app's name carries. */
  readonly place: { readonly hostClient: HostClient; readonly tabId: string };
  /** An app's Tabs button: as many tabs as the list it opens shows. Null for any other place. */
  readonly tabs: { readonly count: number; readonly onPress: () => void } | null;
  /** The place's own name. */
  readonly title: string;
  /** The screen has iOS's vertical bar. */
  readonly verticalBar: boolean;
}): void {
  const navigation = useNavigation();
  const glass = useLiquidGlass();
  const latest = useRef(props);
  latest.current = props;
  const { agents, asksThread, noAsk, place, title, verticalBar } = props;
  const isApp = props.app !== null;
  const tabCount = props.tabs?.count ?? null;
  const appClosable = props.app?.closable === true;
  const appLive = props.app?.live === true;
  const appOpensThread = props.app?.onOpenThread != null;
  const appShares = props.app?.onShare != null;
  const appPin = props.app?.pin ?? null;
  // An app's bar holds Tabs beside Ask, and Android's More too.
  const titleWidth = useBarTitleWidth(
    isApp ? (Platform.OS === "android" ? 3 : 2) * barItemWidth : barItemWidth,
  );

  useLayoutEffect(() => {
    const ask = (target: AskTarget) => latest.current.onAsk(target);
    const showAgents = () => latest.current.onShowAgents();
    const showTabs = () => latest.current.tabs?.onPress();
    // An app's Ask is about the app; a place's other agents are in its sheet.
    const anyone = !isApp && agents.agents.length > 0;
    // Over nothing, in the vertical bar: no row, so no title and no ground over the page.
    const noRow = verticalBar && !isApp;
    const appSections = isApp
      ? appMenuSections(
          {
            closable: appClosable,
            live: appLive,
            onClose: () => latest.current.app?.onClose(),
            onOpenThread: appOpensThread ? () => latest.current.app?.onOpenThread?.() : null,
            onReload: () => latest.current.app?.onReload(),
            onReport: () => latest.current.app?.onReport(),
            onShare: appShares ? () => latest.current.app?.onShare?.() : null,
            pin: appPin,
          },
          askChoices({ asksThread, onAsk: ask }),
        )
      : null;
    const onAskPress = asksThread ? () => ask("thread") : anyone ? showAgents : () => ask("task");
    const askHint = asksThread
      ? threadHint
      : anyone
        ? agentsHint
        : "Starts a new task about this page";
    const askControl = (
      <Pressable
        accessibilityHint={askHint}
        accessibilityLabel="Ask"
        accessibilityRole="button"
        onPress={onAskPress}
        style={({ pressed }) => [styles.askPill, pressed && styles.pressed]}
      >
        <AppText
          maxFontSizeMultiplier={headerFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={styles.askText}
        >
          Ask
        </AppText>
      </Pressable>
    );
    const tabsControl =
      tabCount === null ? null : (
        <Pressable
          accessibilityHint={tabsHint}
          accessibilityLabel={`Tabs, ${tabCount}`}
          accessibilityRole="button"
          onPress={showTabs}
          style={styles.ask}
        >
          <Symbol name="square.on.square" size={20} tint={color.text} />
        </Pressable>
      );
    const tabsItem: readonly NativeStackHeaderItem[] =
      tabCount === null
        ? []
        : [
            {
              accessibilityHint: tabsHint,
              accessibilityLabel: `Tabs, ${tabCount}`,
              badge: { value: tabCount },
              icon: { name: "square.on.square", type: "sfSymbol" },
              label: "Tabs",
              onPress: showTabs,
              type: "button",
            },
          ];
    const appBar = isApp && Platform.OS === "ios";
    navigation.setOptions({
      // headerTransparent lets the page extend under the bar. The stack's explicit background
      // still paints a strip behind the empty row unless we clear it while Back is on the side.
      ...(appBar
        ? barOverContentOptions(glass)
        : { headerStyle: { backgroundColor: noRow ? "transparent" : color.background } }),
      headerTransparent: noRow || appBar,
      headerRight: () =>
        noRow ? null : appSections !== null && Platform.OS === "android" ? (
          <View style={styles.actions}>
            {tabsControl}
            {noAsk ? null : askControl}
            <NativeMenu
              accessibilityHint="Shows what you can do with this app"
              accessibilityLabel="More"
              onPresent={noop}
              onSettle={noop}
              options={appSections}
              // The whole 44 dp square is the trigger, not only the glyph centred in it.
              triggerStyle={styles.ask}
            >
              <Symbol name="ellipsis" size={20} tint={color.text} />
            </NativeMenu>
          </View>
        ) : (
          <View style={styles.actions}>
            {tabsControl}
            {noAsk ? null : askControl}
          </View>
        ),
      headerTitle: () =>
        noRow ? null : appSections !== null ? (
          <AppPill
            maxWidth={titleWidth}
            place={place}
            sections={Platform.OS === "android" ? null : appSections}
            title={title}
          />
        ) : (
          <PageTitle maxWidth={titleWidth} title={title} />
        ),
      title: noRow ? "" : title,
      unstable_headerRightItems: () =>
        noRow
          ? []
          : [
              ...tabsItem,
              ...(noAsk
                ? []
                : [
                    {
                      accessibilityHint: askHint,
                      accessibilityLabel: "Ask",
                      label: "Ask",
                      onPress: onAskPress,
                      tintColor: color.ember,
                      type: "button" as const,
                    },
                  ]),
            ],
    });
  }, [
    agents,
    appClosable,
    appLive,
    appOpensThread,
    appPin,
    appShares,
    asksThread,
    glass,
    isApp,
    navigation,
    noAsk,
    place,
    tabCount,
    title,
    titleWidth,
    verticalBar,
  ]);
  // The navigator merges options, so the place's name would outlive it: over the sign-in after
  // signing out, for whoever holds the phone then.
  useLayoutEffect(() => () => navigation.setOptions(noPlace), [navigation]);
}

/** The bar with no place under it, as the route itself has it. */
const noPlace: NativeStackNavigationOptions = {
  headerRight: () => null,
  headerStyle: { backgroundColor: color.background },
  headerTitle: "Tabs",
  headerTransparent: false,
  title: "Tabs",
  unstable_headerRightItems: () => [],
};

const threadHint = "Opens the conversation that made this app";
const agentsHint = "Shows who is in this tab, or starts a new task about it";
const tabsHint = "Shows your tabs";

/**
 * Ask's choices as a menu draws them: in the Thread that made the place, or
 * a new task. The bar draws them, and so does the
 * page's own More while its bar is put away beside a Thread.
 */
export function askChoices(props: {
  readonly asksThread: boolean;
  readonly onAsk: (target: AskTarget) => void;
}): readonly NativeMenuOption[] {
  const { onAsk } = props;
  if (props.asksThread)
    return [{ icon: "bubble.left", id: "thread", label: "Ask", onPress: () => onAsk("thread") }];
  const newTask: NativeMenuOption = {
    icon: "square.and.pencil",
    id: "task",
    label: "New task",
    onPress: () => onAsk("task"),
  };
  return [newTask];
}

/** An app's menu: Ask first, then what the app itself offers, and Close last. */
export function appMenuSections(
  app: AppMenu,
  ask: readonly NativeMenuOption[],
): NativeMenuSection[] {
  return [
    ask.map((option) =>
      option.id === "thread" ? { ...option, label: "Ask about this app" } : option,
    ),
    [
      ...(app.onShare === null
        ? []
        : [
            {
              icon: "square.and.arrow.up",
              id: "share",
              label: "Share…",
              onPress: app.onShare,
            } satisfies NativeMenuOption,
          ]),
      ...(app.onOpenThread === null
        ? []
        : [
            {
              icon: "bubble.left.and.bubble.right",
              id: "open-thread",
              label: "Open its conversation",
              onPress: app.onOpenThread,
            } satisfies NativeMenuOption,
          ]),
      {
        disabled: !app.live,
        icon: "arrow.clockwise",
        id: "reload",
        label: "Reload",
        onPress: app.onReload,
      },
      {
        icon: "exclamationmark.bubble",
        id: "report",
        label: "Report a problem",
        onPress: app.onReport,
      },
    ],
    [
      ...(app.pin === null ? [] : [app.pin]),
      {
        destructive: true,
        disabled: !app.closable,
        icon: "xmark.circle",
        id: "close",
        label: "Close tab",
        onPress: app.onClose,
      },
    ],
  ];
}

/**
 * An app's glyph and name, one line, with the agent leading its tab under it
 * while there is one, and its menu. Liquid Glass draws it as a capsule beside
 * the bar's own buttons, as it does a conversation's name; a pill floating
 * over the app with no bar under it is always the capsule. Elsewhere it is the
 * bar's plain title, and with no sections it is only the name, as Material's
 * bar keeps its menu behind the overflow button.
 */
export function AppPill(props: {
  readonly floating?: boolean;
  readonly maxWidth: number;
  /** The app's tab, whose leading agent the pill names. */
  readonly place: { readonly hostClient: HostClient; readonly tabId: string };
  readonly sections: readonly NativeMenuSection[] | null;
  readonly title: string;
}): ReactNode {
  const glass = useLiquidGlass();
  const words = (
    <>
      <Symbol name={opensteerAppGlyph} size={15} tint={color.muted} />
      <PlaceIdentity
        hostClient={props.place.hostClient}
        style={styles.appLines}
        tabId={props.place.tabId}
      >
        {(limit) => (
          <AppText
            maxFontSizeMultiplier={Math.min(limit, headerFontScaleLimit)}
            numberOfLines={1}
            role="secondaryMedium"
            style={styles.appName}
          >
            {props.title}
          </AppText>
        )}
      </PlaceIdentity>
      {props.sections === null ? null : (
        <Symbol name="chevron.down" size={11} tint={color.muted} weight="bold" />
      )}
    </>
  );
  const named =
    props.sections === null ? (
      <View accessibilityRole="header" accessible style={styles.appTrigger}>
        {words}
      </View>
    ) : (
      <NativeMenu
        accessibilityHint="Shows what you can do with this app"
        accessibilityLabel={`${props.title}. Actions`}
        options={props.sections}
        title={props.title}
        triggerStyle={styles.appTrigger}
      >
        {words}
      </NativeMenu>
    );
  if (!glass && props.floating !== true)
    return <View style={[styles.appPlain, { maxWidth: props.maxWidth }]}>{named}</View>;
  return (
    <GlassSurface
      interactive
      shape="capsule"
      style={[styles.appCapsule, { maxWidth: props.maxWidth }]}
    >
      {named}
    </GlassSurface>
  );
}

function noop(): void {}

function PageTitle(props: { readonly maxWidth: number; readonly title: string }): ReactNode {
  return (
    <View style={[styles.title, { maxWidth: props.maxWidth }]}>
      <AppText
        maxFontSizeMultiplier={headerFontScaleLimit}
        numberOfLines={1}
        role="secondaryMedium"
      >
        {props.title}
      </AppText>
    </View>
  );
}

const styles = StyleSheet.create({
  actions: { alignItems: "center", flexDirection: "row", gap: space[4] },
  appCapsule: { paddingHorizontal: space[12] },
  appLines: { flexShrink: 1 },
  appName: { flexShrink: 1, fontWeight: "600" },
  appPlain: { alignItems: "center", flexDirection: "row" },
  appTrigger: {
    alignItems: "center",
    flexDirection: "row",
    flexShrink: 1,
    gap: space[6],
    minHeight: touchTarget,
  },
  ask: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: touchTarget,
    minWidth: touchTarget,
  },
  askPill: {
    alignItems: "center",
    backgroundColor: color.emberWash,
    borderColor: color.emberLine,
    borderRadius: radius.full,
    borderWidth: 1,
    height: pillHeight,
    justifyContent: "center",
    paddingHorizontal: space[12],
  },
  askText: { color: color.ember, fontWeight: "500" },
  pressed: { opacity: 0.65 },
  title: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: touchTarget,
  },
});
