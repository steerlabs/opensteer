import type { WorkOwner } from "@opensteer/core";
import { useNavigation } from "@react-navigation/native";
import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from "react";
import type { NativeMenuOption } from "../thread/composer-menu.js";
import type { BrowserExit } from "../top-level.js";
import type { SFSymbolName } from "../ui/symbol.js";
import { ToolbarButton, ToolbarGroup, toolbarRoom } from "./toolbar.js";

/** What the inline Ask / Agent pill inside a place's capsule does. */
export interface PlaceBarAction {
  readonly onAsk: () => void;
  readonly onShowAgents: () => void;
}

interface PlaceBar {
  /** Ask and who is here, rendered inside the place's capsule. */
  readonly action: PlaceBarAction | null;
  /** The way out of a web page, which stands beside Tabs (`ToolbarDock`). */
  readonly leave: { readonly exit: BrowserExit; readonly onPress: () => void } | null;
  /**
   * Goes where the person answers what the task or connected agent in the tab asks: a task's
   * conversation, an agent's own view. The banner's Answer.
   */
  readonly onAnswer: ((owner: WorkOwner) => void) | null;
  /** Opens the tab's Tabs list, from More where the bar has no room for its button. */
  readonly onShowTabs: (() => void) | null;
  /** The Tabs button, with as many tabs as the list it opens shows. */
  readonly tabs: ReactNode;
  /** The system's vertical bar holds the native Back, so the place's own bar leaves it out. */
  readonly verticalBar: boolean;
}

const PlaceBarContext = createContext<PlaceBar>({
  action: null,
  leave: null,
  onAnswer: null,
  onShowTabs: null,
  tabs: null,
  verticalBar: false,
});

export function PlaceBarProvider(props: PlaceBar & { readonly children: ReactNode }): ReactNode {
  const { action, children, leave, onAnswer, onShowTabs, tabs, verticalBar } = props;
  const value = useMemo(
    () => ({ action, leave, onAnswer, onShowTabs, tabs, verticalBar }),
    [action, leave, onAnswer, onShowTabs, tabs, verticalBar],
  );
  return <PlaceBarContext.Provider value={value}>{children}</PlaceBarContext.Provider>;
}

/**
 * Puts the native bar away while a place draws its own. A streamed page cannot
 * run under a bar, so the bar's row would cost the page its height, and the
 * place's own bar already names it. Only what draws its own bar asks, so a
 * state without one (ended, or still finding its tab) keeps the native Back.
 * The vertical bar stays while it holds the place's Back, over nothing.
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
 * The way out of a Mac app, a phone or an Opensteer App, one control standing for the leading
 * control the native bar would have had: Back, as every screen opened from inside another leads
 * with Back; the sidebar is one Back away. The vertical bar holds it instead, unless the native
 * bar is put away even there (`ownRow`). A web page's Back is its own history, and its way out
 * stands beside Tabs instead (`ToolbarDock`).
 */
export function ToolbarLeave(props: { readonly ownRow?: boolean }): ReactNode {
  const navigation = useNavigation();
  const verticalBar = useContext(PlaceBarContext).verticalBar;
  if (verticalBar && props.ownRow !== true) return null;
  return (
    <ToolbarButton
      accessibilityHint="Returns to the previous screen"
      label="Back"
      onPress={() => navigation.goBack()}
      symbol="chevron.left"
    />
  );
}

const exits: Readonly<
  Record<BrowserExit, { readonly label: string; readonly symbol: SFSymbolName }>
> = {
  conversation: { label: "Current task", symbol: "bubble.left" },
  done: { label: "Done", symbol: "checkmark" },
  "new-task": { label: "New task", symbol: "bubble.left" },
};

/**
 * What a web page's bar ends with, as the app's tab dock pairs them in the same spot: the way out
 * to the conversation side, then Tabs. Neither ever gives way to a narrow bar. Upright on iPhone
 * Duo's rail.
 */
export function ToolbarDock(props: { readonly axis: "horizontal" | "vertical" }): ReactNode {
  const { leave, tabs } = useContext(PlaceBarContext);
  if (leave === null) return tabs;
  return (
    <ToolbarGroup accessibilityLabel="Conversation and tabs" axis={props.axis}>
      <ToolbarButton
        accessibilityHint="Leaves this tab open"
        onPress={leave.onPress}
        {...exits[leave.exit]}
      />
      {tabs}
    </ToolbarGroup>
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
 * Where a Mac app's or phone's bar shows its Tabs button, while the bar is `width` wide (null
 * before it is measured); in a bar too narrow for it, Tabs waits in More.
 */
export function ToolbarTabs(props: { readonly width: number | null }): ReactNode {
  const { tabs } = useContext(PlaceBarContext);
  return props.width !== null && props.width < barWithTabs ? null : tabs;
}

/** Tabs as a choice in More, where the bar is too narrow for its button. */
export function useTabsInMore(width: number | null): NativeMenuOption | null {
  const { onShowTabs } = useContext(PlaceBarContext);
  if (onShowTabs === null || width === null || width >= barWithTabs) return null;
  return { icon: "square.grid.2x2", id: "tabs", label: "Tabs", onPress: onShowTabs };
}

/** Where the banner's Answer goes, or null outside a place. */
export function usePlaceAnswer(): ((owner: WorkOwner) => void) | null {
  return useContext(PlaceBarContext).onAnswer;
}
