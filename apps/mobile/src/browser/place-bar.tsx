import type { WorkOwner } from "@opensteer/core";
import { useNavigation } from "@react-navigation/native";
import { createContext, useContext, useLayoutEffect, useMemo, type ReactNode } from "react";
import type { BrowserExit } from "../top-level.js";
import { ToolbarButton } from "./toolbar.js";

/** The chat side of a place's bar: where its one chat button can go (`place-dock.tsx`). */
export interface PlaceChat {
  /** Where browsing began, and so where leaving goes. */
  readonly exit: BrowserExit;
  readonly onAsk: () => void;
  readonly onLeave: () => void;
  readonly onShowAgents: () => void;
}

interface PlaceBar {
  readonly chat: PlaceChat | null;
  /**
   * Goes where the person answers what the task or connected agent in the tab asks: a task's
   * conversation, an agent's own view. The banner's Answer.
   */
  readonly onAnswer: ((owner: WorkOwner) => void) | null;
  readonly tabs: ReactNode;
  /** The system's vertical bar holds the native Back, so the place's own bar leaves it out. */
  readonly verticalBar: boolean;
}

const PlaceBarContext = createContext<PlaceBar>({
  chat: null,
  onAnswer: null,
  tabs: null,
  verticalBar: false,
});

export function PlaceBarProvider(props: PlaceBar & { readonly children: ReactNode }): ReactNode {
  const { chat, children, onAnswer, tabs, verticalBar } = props;
  const value = useMemo(
    () => ({ chat, onAnswer, tabs, verticalBar }),
    [chat, onAnswer, tabs, verticalBar],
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
 * is its chat button (`ToolbarDock`).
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

/** What a place's bar ends with (`ToolbarDock`): its chat and its Tabs button. */
export function usePlaceDock(): Pick<PlaceBar, "chat" | "tabs"> {
  return useContext(PlaceBarContext);
}

/** Where the banner's Answer goes, or null outside a place. */
export function usePlaceAnswer(): ((owner: WorkOwner) => void) | null {
  return useContext(PlaceBarContext).onAnswer;
}
