import type { HostClient, PlaceItem, TabPreviewSource } from "@opensteer/client/host";
import { useTabPreviewImage } from "@opensteer/client/react";
import {
  createContext,
  use,
  useDeferredValue,
  useEffect,
  useImperativeHandle,
  useRef,
  type ReactNode,
  type RefObject,
} from "react";
import { StyleSheet, View } from "react-native";
import { tabSiteLabel } from "../browser/site-label.js";
import { TabPicture } from "../screens/tab-picture.js";
import { color, controlFontScaleLimit, material, plateFill, radius, space } from "../theme.js";
import { PlaceMark } from "../thread/shelf/place-mark.js";
import { HostLine } from "../ui/address-text.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { tabDetail, tabTitle } from "./tab-entries.js";

/**
 * How many times a grid has come on screen, or null while it is not: a card asks for its picture
 * only then, and again on each visit. Only pictures in view observe it, so a card's menu, labels
 * and gestures stay mounted and memoized while a page and the grid hand off.
 */
export const PreviewVisit = createContext<number | null>(null);

/**
 * Counts a grid's visits for the pictures in it. They hear of one once the switch itself is drawn,
 * so they never hold up its first frame.
 */
export function PreviewVisits(props: {
  readonly children: ReactNode;
  readonly shown: boolean;
}): ReactNode {
  const shown = useDeferredValue(props.shown);
  // Change the stamp on the way out so the next visit starts with one read, not two.
  const visit = useRef(0);
  useEffect(() => {
    if (!shown) visit.current++;
  }, [shown]);
  return <PreviewVisit value={shown ? visit.current : null}>{props.children}</PreviewVisit>;
}

/**
 * A tab as a card shows it, wherever cards of tabs stand: its picture where one is held (a still,
 * never a stream), else what stands for it — its mark and its site, "Guest tab", or why it cannot
 * be opened. What can be done with it is the card's own.
 */
export function TabFace(props: {
  readonly hostClient: HostClient;
  readonly place: PlaceItem;
  /** An agent acts in it, so its picture is asked for again once it stops. */
  readonly acting: boolean;
  /** Drawn as set aside, such as the tab being moved. An unavailable one always is. */
  readonly dimmed: boolean;
  readonly inView: boolean;
  /** The picture as it is drawn, for what opens out of the card. */
  readonly ref?: RefObject<TabPreviewSource | null>;
}): ReactNode {
  const { hostClient, place } = props;
  const { tab } = place;
  // Read only in view, so a switch redraws no card beyond it.
  const visit = props.inView ? use(PreviewVisit) : null;
  const { picture, onError } = useTabPreviewImage(hostClient, tab, {
    enabled: visit !== null,
    stamp: `${tab.updatedAt}|${props.acting ? "acting" : "idle"}|${visit}`,
  });
  useImperativeHandle<typeof picture, typeof picture>(props.ref, () => picture, [picture]);
  const instead = <FaceMark hostClient={hostClient} place={place} />;
  return (
    <View style={[styles.fill, (tab.state === "unavailable" || props.dimmed) && styles.dimmed]}>
      {picture ? <TabPicture fallback={instead} onError={onError} picture={picture} /> : instead}
    </View>
  );
}

/** What stands for a tab with no picture to show. */
function FaceMark(props: {
  readonly hostClient: HostClient;
  readonly place: PlaceItem;
}): ReactNode {
  const { tab } = props.place;
  const unavailable = tab.state === "unavailable";
  if (tab.kind === "page" && !tab.profile && !unavailable)
    return (
      <View style={styles.fallback}>
        <Symbol name="lock" size={24} tint={color.muted} weight="medium" />
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
          Guest tab
        </AppText>
      </View>
    );
  const site = tab.kind === "page" ? tabSiteLabel(tab.url ?? null) : null;
  return (
    <View style={styles.fallback}>
      <View style={styles.fallbackTile}>
        <PlaceMark hostClient={props.hostClient} icon={props.place.icon} size={32} />
      </View>
      {unavailable ? (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={3}
          role="caption"
          style={styles.fallbackWords}
          tone="muted"
        >
          {tab.unavailableReason ?? "Unavailable"}
        </AppText>
      ) : site !== null ? (
        <HostLine
          host={site}
          maxFontSizeMultiplier={controlFontScaleLimit}
          oneLine
          role="caption"
          tone="muted"
        />
      ) : (
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={2}
          role="caption"
          style={styles.fallbackWords}
          tone="muted"
        >
          {tabDetail(tab, { showComputer: false, showProfile: false })[0] ?? ""}
        </AppText>
      )}
    </View>
  );
}

/** The tab's mark and title, for the one line under its picture. */
export function TabName(props: {
  readonly hostClient: HostClient;
  readonly place: PlaceItem;
}): ReactNode {
  const { place } = props;
  return (
    <>
      <PlaceMark hostClient={props.hostClient} icon={place.icon} size={16} />
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="caption"
        style={styles.name}
        tone={place.tab.state === "unavailable" ? "muted" : "default"}
      >
        {tabTitle(place.tab)}
      </AppText>
    </>
  );
}

/** What frames every card of tabs: its picture, the edge drawn over it, and the one ring it wears. */
export const tabCard = StyleSheet.create({
  // A tab's picture, or what stands for one: the whole card but its caption. Its edge is drawn
  // over it (`edge`), since a picture would cover a rim of its own.
  picture: { backgroundColor: plateFill, borderRadius: radius.lg, overflow: "hidden" },
  // Keep a fine rim legible over both light and dark page captures.
  edge: {
    ...StyleSheet.absoluteFill,
    borderColor: color.lineStrong,
    borderRadius: radius.lg,
    borderWidth: StyleSheet.hairlineWidth,
  },
  ring: {
    ...StyleSheet.absoluteFill,
    borderColor: color.ember,
    borderRadius: radius.lg,
    borderWidth: 2.5,
  },
});

const styles = StyleSheet.create({
  dimmed: { opacity: 0.45 },
  fallback: {
    alignItems: "center",
    flex: 1,
    gap: space[10],
    justifyContent: "center",
    padding: space[12],
  },
  fallbackTile: {
    ...material.raised,
    alignItems: "center",
    borderRadius: radius.lg,
    height: 56,
    justifyContent: "center",
    width: 56,
  },
  fallbackWords: { textAlign: "center" },
  fill: { flex: 1 },
  name: { flexShrink: 1, fontWeight: "500" },
});
