import { useScreenAction } from "../ui/client-feedback.js";
import type { HostClient, PlaceItem } from "@opensteer/client/host";
import { usePlace } from "@opensteer/client/react";
import type { TabId, WorkOwner } from "@opensteer/core";
import { memo, useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import Animated from "react-native-reanimated";
import { standingWords, useRankedPlaceAgents, usePlaceStanding } from "../browser/place-agents.js";
import { bottomBarRim } from "../shell/bottom-bar-metrics.js";
import { color } from "../theme.js";
import { ActionLine } from "../ui/action-line.js";
import { GlassSurface } from "../ui/glass.js";
import { appear, enter, exit, move } from "../ui/motion.js";
import { HoldMenu, type HoldMenuItem } from "../ui/hold-menu.js";
import { pinPlate, pinTilePlace } from "./pin-plate.js";
import { pinPlateRadius, PinTile, pinTileRadius, pinWords } from "./pin-tile.js";
import { tabActionKey, tabActionSpecs } from "./tab-actions.js";
import { tabTitle } from "./tab-entries.js";
import { usePressScale } from "../ui/press-scale.js";
import { useHeldMenu } from "../ui/use-held-menu.js";

/** Why a pin cannot be pressed now, while a move is being placed; null where it can. */
export type PinMove = "moving" | "refused" | null;

export interface PinnedShelfProps {
  readonly hostClient: HostClient;
  /** The pins a filter keeps; null while there is none. The rest are dimmed, never taken away. */
  readonly matches: ReadonlySet<string> | null;
  readonly menu: (place: PlaceItem) => readonly HoldMenuItem[];
  /** While a tab is being moved, what each pin is to it; null while nothing is. */
  readonly moving: ((tabId: TabId) => PinMove) | null;
  readonly onOpen: (tabId: TabId) => void;
  readonly onOpenAgent: (owner: WorkOwner) => void;
  readonly pinned: readonly TabId[];
  /** The room across for the glass. */
  readonly room: number;
  readonly selectedTabId: TabId | null;
  readonly showProfile: boolean;
}

/**
 * The pinned tabs on Tabs: in one glass over the bar, under the thumb, where they stay however far
 * the grid is scrolled. Tap one to open it; hold it for everything else a tab can do, as a card.
 */
export const PinnedShelf = memo(function PinnedShelf(props: PinnedShelfProps): ReactNode {
  const { matches, pinned } = props;
  const plate = pinPlate(pinned.length, props.room);
  return (
    <Animated.View
      accessibilityLabel="Pinned tabs"
      accessibilityRole="list"
      entering={enter}
      exiting={exit}
      layout={move}
      style={{ height: plate.height, width: plate.width }}
      testID="pinned-tabs"
    >
      <GlassSurface radius={pinPlateRadius} style={styles.glass} tint={color.floatTint}>
        {pinned.map((tabId, index) => (
          <Animated.View
            entering={appear}
            exiting={exit}
            key={tabId}
            layout={move}
            style={[styles.place, pinTilePlace(plate, index)]}
          >
            <Pin
              dimmed={matches !== null && !matches.has(tabId)}
              hostClient={props.hostClient}
              menu={props.menu}
              move={props.moving?.(tabId) ?? null}
              onOpen={props.onOpen}
              onOpenAgent={props.onOpenAgent}
              placing={props.moving !== null}
              selected={props.selectedTabId === tabId}
              showProfile={props.showProfile}
              size={plate.tile}
              tabId={tabId}
            />
          </Animated.View>
        ))}
      </GlassSurface>
    </Animated.View>
  );
});

const Pin = memo(function Pin(
  props: Pick<
    PinnedShelfProps,
    "hostClient" | "menu" | "onOpen" | "onOpenAgent" | "showProfile"
  > & {
    readonly dimmed: boolean;
    readonly move: PinMove;
    readonly placing: boolean;
    readonly selected: boolean;
    readonly size: number;
    readonly tabId: TabId;
  },
): ReactNode {
  const { hostClient, menu, onOpenAgent, size, tabId } = props;
  const place = usePlace(hostClient, tabId);
  const { agents } = useRankedPlaceAgents(hostClient, tabId);
  const standing = usePlaceStanding(hostClient, tabId);
  const closing = useScreenAction(hostClient, tabActionKey("close", tabId), tabActionSpecs.close);
  const moved = useScreenAction(hostClient, tabActionKey("move", tabId), tabActionSpecs.move);
  const busy = closing.running || moved.running;
  // A card names who is in its tab and opens them; a pin has no room to, so its menu does.
  const items = useMemo(
    (): readonly HoldMenuItem[] =>
      place === undefined
        ? []
        : [
            ...agents.map((agent): HoldMenuItem => ({
              icon: "bubble.left",
              id: `agent:${agent.key}`,
              label: `Open ${agent.title}`,
              onPress: () => onOpenAgent(agent.owner),
            })),
            ...menu(place),
          ],
    [agents, menu, onOpenAgent, place],
  );
  const held = useHeldMenu(items, props.placing || busy);
  const press = usePressScale();
  const frame = { height: size, width: size };
  if (place === undefined) return <View style={frame} />;
  const blocked = props.move !== null;
  const lead = agents[0];
  return (
    <HoldMenu
      disabled={props.placing || busy}
      items={items}
      menuRef={held.menuRef}
      previewRadius={pinTileRadius}
      title={tabTitle(place.tab)}
    >
      <Animated.View style={[frame, press.style]}>
        <Pressable
          accessibilityActions={held.actions}
          accessibilityHint={
            props.placing ? "Puts the tab being moved before this one" : "Opens this pinned tab"
          }
          accessibilityLabel={
            lead === undefined
              ? pinWords(place, props.showProfile, standing)
              : `${pinWords(place, props.showProfile, null)}, ${lead.title}, ${standingWords(lead.standing)}`
          }
          accessibilityRole="button"
          accessibilityState={{ disabled: blocked, selected: props.selected }}
          disabled={blocked}
          onAccessibilityAction={held.onAction}
          onLongPress={held.hold}
          onPress={() => props.onOpen(tabId)}
          onPressIn={press.onPressIn}
          onPressOut={press.onPressOut}
          style={frame}
          testID={`pin:${tabId}`}
        >
          <PinTile
            dimmed={props.dimmed || blocked || closing.running}
            hostClient={hostClient}
            selected={props.selected}
            showProfile={props.showProfile}
            size={size}
            tabId={tabId}
          />
        </Pressable>
      </Animated.View>
    </HoldMenu>
  );
});

/** How an action on a pin went, over the shelf: a tile has no room to say it. */
export function PinOutcome(props: {
  readonly hostClient: HostClient;
  readonly tabId: TabId;
}): ReactNode {
  const { hostClient, tabId } = props;
  const closing = useScreenAction(hostClient, tabActionKey("close", tabId), tabActionSpecs.close);
  const moved = useScreenAction(hostClient, tabActionKey("move", tabId), tabActionSpecs.move);
  const { dismiss, line } = closing.line === null ? moved : closing;
  return line === null ? null : <ActionLine line={line} onDismiss={dismiss} />;
}

const styles = StyleSheet.create({
  glass: {
    borderColor: color.lineStrong,
    borderWidth: bottomBarRim,
    flex: 1,
    // A held pin lifts past the glass's edge.
    overflow: "visible",
  },
  place: { position: "absolute" },
});
