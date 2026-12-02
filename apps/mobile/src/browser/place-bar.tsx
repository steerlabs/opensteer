import { useNavigation } from "@react-navigation/native";
import { createContext, useContext, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import type { HostInstance } from "react-native";
import {
  attentionBadge,
  menuHint,
  menuLabel,
  useIsTopLevel,
  useIsPresented,
  useMenuAttention,
} from "../navigation-header.js";
import { useSidebarControl, useSidebarDocked } from "../sidebar/sidebar-context.js";
import type { NativeMenuOption } from "../thread/composer-menu.js";
import { ToolbarButton, toolbarRoom } from "./toolbar.js";

/** What the inline Ask / Agent pill inside a place's capsule does. */
export interface PlaceBarAction {
  readonly onAsk: () => void;
  readonly onShowAgents: () => void;
}

interface PlaceBar {
  /** Ask and who is here, rendered inside the place's capsule. */
  readonly action: PlaceBarAction | null;
  /** Goes to an agent's task, where the person answers what it asks: the banner's Answer. */
  readonly onAnswer: ((threadId: string) => void) | null;
  /** Opens the tab's Tabs list, from More where the bar has no room for its button. */
  readonly onShowTabs: (() => void) | null;
  /** The Tabs button, with as many tabs as the list it opens shows. */
  readonly tabs: ReactNode;
  /** The system's vertical bar holds the native Back, so the place's bar leaves it out. */
  readonly verticalBar: boolean;
}

const PlaceBarContext = createContext<PlaceBar>({
  action: null,
  onAnswer: null,
  onShowTabs: null,
  tabs: null,
  verticalBar: false,
});

export function PlaceBarProvider(props: PlaceBar & { readonly children: ReactNode }): ReactNode {
  const { action, children, onAnswer, onShowTabs, tabs, verticalBar } = props;
  const value = useMemo(
    () => ({ action, onAnswer, onShowTabs, tabs, verticalBar }),
    [action, onAnswer, onShowTabs, tabs, verticalBar],
  );
  return <PlaceBarContext.Provider value={value}>{children}</PlaceBarContext.Provider>;
}

/**
 * Puts the native bar away while a place draws its own. A streamed page cannot
 * run under a bar, so the bar's row would cost the page its height, and the
 * place's own bar already names it. Only what draws its own bar asks, so a
 * state without one (ended, or still finding its tab) keeps the native Back.
 * The vertical bar stays: it holds Back beside the page, over nothing.
 */
export function useNativeBarAway(away = true): void {
  const navigation = useNavigation();
  const { verticalBar } = useContext(PlaceBarContext);
  const hide = away && !verticalBar;
  useLayoutEffect(() => {
    if (!hide) return;
    navigation.setOptions({ headerShown: false });
    return () => navigation.setOptions({ headerShown: true });
  }, [hide, navigation]);
}

/**
 * The way out, one control standing for the leading control the native bar would have had:
 * the Menu where the page is top-level (opened from the sidebar), else Back alone, as every
 * screen opened from inside another leads with Back; the sidebar is one Back away. The
 * vertical bar holds it instead, unless the native bar is put away even there (`ownRow`).
 */
export function ToolbarLeave(props: { readonly ownRow?: boolean }): ReactNode {
  const navigation = useNavigation();
  const verticalBar = useContext(PlaceBarContext).verticalBar;
  const topLevel = useIsTopLevel();
  if (verticalBar && props.ownRow !== true) return null;
  if (topLevel) return <ToolbarMenuButton />;
  return (
    <ToolbarButton
      accessibilityHint="Returns to the previous screen"
      label="Back"
      onPress={() => navigation.goBack()}
      symbol="chevron.left"
    />
  );
}

/** The Menu, only where a drawer sidebar can open from this screen. */
function ToolbarMenuButton(): ReactNode {
  const sidebar = useSidebarControl();
  const docked = useSidebarDocked();
  const presented = useIsPresented();
  if (sidebar === null || docked || presented) return null;
  return <ToolbarMenu sidebar={sidebar} />;
}

function ToolbarMenu({
  sidebar,
}: {
  readonly sidebar: NonNullable<ReturnType<typeof useSidebarControl>>;
}): ReactNode {
  const attention = useMenuAttention();
  const button = useRef<HostInstance>(null);
  return (
    <ToolbarButton
      accessibilityHint={menuHint}
      {...(attention === 0 ? {} : { badge: attentionBadge(attention) })}
      label={menuLabel(attention)}
      onPress={() => sidebar.open(button.current)}
      ref={button}
      symbol="line.3.horizontal"
    />
  );
}

/** The Ask / Agents actions for a place's capsule pill, or null outside a place. */
export function usePlaceAction(): PlaceBarAction | null {
  return useContext(PlaceBarContext).action;
}

/**
 * A bar with the way out, its capsule (with the inline Ask/Agent pill), Tabs and More:
 * narrower than this, Tabs waits in More so the capsule keeps room for both the place and its pill.
 */
export const barWithTabs = toolbarRoom(3);

/**
 * Where a place's bar shows its Tabs button, while the bar is `width` wide (null before it is
 * measured). A bar outside a place, or too narrow for it, shows nothing here: Tabs is in More.
 */
export function ToolbarTabs(props: { readonly width: number | null }): ReactNode {
  const { tabs } = useContext(PlaceBarContext);
  return props.width !== null && props.width < barWithTabs ? null : tabs;
}

/** Tabs as a choice in More, where the bar is too narrow for its button; null otherwise. */
export function useTabsInMore(width: number | null): NativeMenuOption | null {
  const { onShowTabs } = useContext(PlaceBarContext);
  if (onShowTabs === null || width === null || width >= barWithTabs) return null;
  return { icon: "square.grid.2x2", id: "tabs", label: "Tabs", onPress: onShowTabs };
}

/** Where the banner's Answer goes, or null outside a place. */
export function usePlaceAnswer(): ((threadId: string) => void) | null {
  return useContext(PlaceBarContext).onAnswer;
}
