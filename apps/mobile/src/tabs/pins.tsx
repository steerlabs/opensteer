import {
  workspaceBrowsers,
  isTabPinned,
  pinRefusal,
  pinTabInput,
  tabTakesPin,
  unpinTabInput,
  type HostClient,
  type HostSnapshot,
} from "@opensteer/client/host";
import { useHostSelector, useTab, useTabLayout } from "@opensteer/client/react";
import type { TabId } from "@opensteer/core";
import * as Haptics from "expo-haptics";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from "react";
import type { AccessibilityActionEvent, HostInstance } from "react-native";
import type { NativeMenuOption } from "../thread/composer-menu.js";
import { failureWords } from "../ui/client-feedback.js";
import { tabActionSpecs } from "./tab-actions.js";

/**
 * What any screen does with the pins: raise them from its own Tabs button, pin the tab it shows,
 * and say how that went. The shell gives all three (`shell/pins-layer.tsx`), over every screen.
 */
export interface Pins {
  /** `TabsHold`, where the shell can draw the pins. */
  readonly Hold: ComponentType<TabsHoldProps>;
  /** Whether this tab's own screen has a Tabs button that can be held now. */
  readonly holds: (tabId: TabId) => boolean;
  /** A short word over the foot of this tab's screen, clear of its bar and what stands on it. */
  readonly say: (tabId: string, message: string) => void;
  /** This view is at the foot of this tab's screen; what it returns says it no longer is. */
  readonly stands: (tabId: string, view: RefObject<HostInstance | null>) => () => void;
}

export const PinsContext = createContext<Pins | null>(null);

/** What a Tabs button adds for a screen reader, which has no hold and slide. */
export interface TabsHoldActions {
  readonly accessibilityActions?: readonly { readonly name: string; readonly label: string }[];
  readonly onAccessibilityAction?: (event: AccessibilityActionEvent) => void;
}

export interface TabsHoldProps {
  /** The button stands in the bar at the screen's side: the pins rise beside it, not over it. */
  readonly beside?: boolean;
  readonly children: (actions: TabsHoldActions) => ReactNode;
  /** False where the pins are already in view. The button stays the same one. */
  readonly enabled?: boolean;
  /** The tab in front, which it offers to pin; null where none is. */
  readonly front: TabId | null;
  readonly onOpen: (tabId: TabId) => void;
}

const noActions: TabsHoldActions = {};

/**
 * The Tabs button, held: the pins rise out of it, and sliding to one and letting go opens it. A
 * press still opens Tabs. It is the bare button where there is nothing to raise.
 */
export function TabsHold(props: TabsHoldProps): ReactNode {
  const pins = use(PinsContext);
  return pins === null ? props.children(noActions) : <pins.Hold {...props} />;
}

/**
 * For a view at the foot of a tab's screen (its bar, a question or a call on the bar): what is
 * said over the screen stands above it. Null while no tab's screen is drawn.
 */
export function useStandsAtFoot(tabId: string | null): RefObject<HostInstance | null> {
  const stands = use(PinsContext)?.stands;
  const view = useRef<HostInstance>(null);
  useEffect(() => (tabId === null ? undefined : stands?.(tabId, view)), [stands, tabId]);
  return view;
}

export const selectTabPins = (snapshot: HostSnapshot) => snapshot.tabPinsAvailable === true;

/**
 * Pin or Unpin for the tab a screen shows, for that screen's own menu; null where the tab cannot
 * take one. A menu has no line to say why a choice is off, so with every place taken Pin stays
 * and says so.
 */
export function usePinChoice(hostClient: HostClient, tabId: TabId): NativeMenuOption | null {
  const pins = use(PinsContext);
  const available = useHostSelector(hostClient, selectTabPins);
  const tab = useTab(hostClient, tabId);
  const layout = useTabLayout(hostClient);
  const pinned = isTabPinned(layout, tabId);
  const takes = pins !== null && tabTakesPin({ tabPinsAvailable: available }, tab);
  const press = useCallback(() => {
    if (pins !== null) void setPinned(hostClient, tabId, !pinned, pins);
  }, [hostClient, pinned, pins, tabId]);
  return useMemo(
    () =>
      takes
        ? {
            icon: pinned ? "pin.slash" : "pin",
            id: "pin",
            label: pinned ? "Unpin tab" : "Pin tab",
            onPress: press,
          }
        : null,
    [pinned, press, takes],
  );
}

/** Pins or unpins a tab that stays in front, and says so, since nothing on its screen changes. */
export async function setPinned(
  hostClient: HostClient,
  tabId: TabId,
  pinned: boolean,
  { holds, say }: Pick<Pins, "holds" | "say">,
): Promise<void> {
  const { layout } = hostClient.getSnapshot().tabs;
  const tab = hostClient.getSnapshot().tabs.get(tabId);
  const refusal = pinned && tab !== undefined ? pinRefusal(layout, tab) : null;
  if (refusal !== null) return say(tabId, refusal);
  try {
    await workspaceBrowsers(hostClient).organizeTabs(
      pinned ? pinTabInput(tabId) : unpinTabInput(layout, tabId, "foot"),
    );
    void Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
    say(
      tabId,
      !pinned
        ? "Unpinned."
        : holds(tabId)
          ? "Pinned. Hold Tabs to reach it."
          : "Pinned. Find it on Tabs.",
    );
  } catch (error) {
    const words = failureWords(error, pinned ? tabActionSpecs.pin : tabActionSpecs.unpin);
    if (words !== null) say(tabId, words);
  }
}
