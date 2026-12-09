import {
  conversationSurfaces,
  conversationThreadIds,
  runPageView,
  sameConversationSurfaceSource,
  subscribeRunPageView,
  type ConversationSurfaceSource,
  type HostClient,
  type HostSnapshot,
  type TabDestination,
} from "@opensteer/client/host";
import { useHostSelector, useTabIcon } from "@opensteer/client/react";
import { useNavigationState } from "@react-navigation/native";
import { memo, useCallback, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { ScrollView, StyleSheet, type LayoutChangeEvent } from "react-native";
import Animated from "react-native-reanimated";
import { opensteerAppGlyph, surfaceGlyph, type SurfaceGlyph } from "../browser/agent-surface.js";
import { paramsTabId } from "../browser/surface-route.js";
import { layoutRoute } from "../navigation-presentations.js";
import { color, space } from "../theme.js";
import { descend, exit } from "../ui/motion.js";
import { useContentInsets } from "../ui/pane.js";
import { useGutter, useLayout } from "../ui/screen.js";
import { SurfaceChip } from "./surface-chips.js";

/**
 * One open tab, Mac app, phone or Opensteer App this conversation holds, and
 * exactly what a press opens.
 */
export interface StripPlace {
  readonly key: string;
  readonly glyph: SurfaceGlyph;
  readonly title: string;
  /** The page's stored site icon reference, which `useTabIcon` reads by its tab. */
  readonly iconRef: string | null;
  readonly destination: TabDestination;
}

/**
 * The places a conversation holds open now, in the order they opened: the
 * tabs it and the work it handed out use (`conversationSurfaces`), then the
 * Opensteer Apps it opened as tabs. Nothing here invents a relation the Host
 * did not record.
 */
export function conversationPlaces(
  source: ConversationSurfaceSource,
  threadId: string,
): readonly StripPlace[] {
  const places = conversationSurfaces(source, threadId).map((item): StripPlace => ({
    destination: item.destination,
    glyph: surfaceGlyph(item),
    iconRef: item.icon.kind === "site" ? item.icon.ref : null,
    key: item.key,
    title: item.title,
  }));
  const listed = new Set(places.map(({ key }) => key));
  const apps = [...source.tabs.rows.values()]
    .filter(
      (tab) =>
        tab.kind === "plugin" &&
        !listed.has(tab.tabId) &&
        tab.openedBy !== "person" &&
        tab.openedBy.taskId === threadId,
    )
    .reverse()
    .map((tab): StripPlace => ({
      destination: { kind: "tab", tabId: tab.tabId },
      glyph: opensteerAppGlyph,
      iconRef: null,
      key: tab.tabId,
      title: tab.title,
    }));
  return [...places, ...apps];
}

function samePlaces(left: readonly StripPlace[], right: readonly StripPlace[]): boolean {
  return (
    left === right ||
    (left.length === right.length &&
      left.every((place, index) => {
        const other = right[index];
        return (
          other !== undefined &&
          place.key === other.key &&
          place.glyph === other.glyph &&
          place.title === other.title &&
          place.iconRef === other.iconRef &&
          place.destination.tabId === other.destination.tabId
        );
      }))
  );
}

/**
 * A selector for one conversation's places. They are listed again only when
 * what they are read from changes, never for a streamed token.
 */
function placesSelector(threadId: string): (snapshot: HostSnapshot) => readonly StripPlace[] {
  let held: {
    readonly source: ConversationSurfaceSource;
    readonly tabRows: HostSnapshot["tabs"]["rows"];
    readonly places: readonly StripPlace[];
  } | null = null;
  return (snapshot) => {
    if (
      held === null ||
      held.tabRows !== snapshot.tabs.rows ||
      !sameConversationSurfaceSource(held.source, snapshot)
    )
      held = {
        places: conversationPlaces(snapshot, threadId),
        source: snapshot,
        tabRows: snapshot.tabs.rows,
      };
    return held.places;
  };
}

interface StripProps {
  /** Drawn beside a page: the page in front and the Run's place are not listed again. */
  readonly beside: boolean;
  readonly hostClient: HostClient;
  /** Hears how far down the strip reaches past `top`, or zero while it is not drawn. */
  readonly onInset: (inset: number) => void;
  readonly onOpen: (destination: TabDestination) => void;
  /** The conversation's own Run, whose place the Run page pictures. */
  readonly runId: string | null;
  readonly threadId: string;
  /** Where it stands: directly under the bar. */
  readonly top: number;
}

/**
 * The places this conversation holds, as one row of chips under the bar:
 * hidden while the Run's live page panel is open above the conversation (so
 * two overlays never stack and squeeze the transcript), and shown once the
 * page folds into the bar or the run ends — excluding the tab the folded
 * thumbnail already pictures. Working places come first, each with the green
 * dot while an agent of this conversation acts there, and a chip opens exactly
 * that tab, from this conversation. It scrolls sideways when the row overflows
 * and is not drawn when there is nothing to list.
 *
 * Beside a page, the page in front is the subject and the Run's own place is
 * named by the row over the conversation, so neither is listed again.
 *
 * It reads the Host's tab list and per-tab activity only: it starts no
 * picture or stream, and an agent starting or stopping in a tab redraws this
 * row alone, never the transcript.
 */
export const SurfaceStrip = memo(function SurfaceStrip(props: StripProps): ReactNode {
  return props.beside ? <BesideStrip {...props} /> : <PaneStrip {...props} />;
});

function PaneStrip(props: StripProps): ReactNode {
  const { hostClient, onInset, threadId } = props;
  // Only whether the Run page is open above the pane, or folded (and for which Run):
  // a picture arriving or the page resizing never redraws this row.
  const subscribe = useCallback(
    (listener: () => void) => subscribeRunPageView(hostClient, threadId, listener),
    [hostClient, threadId],
  );
  const read = useCallback(() => {
    const view = runPageView(hostClient, threadId);
    if (view.shown === "page" || view.shown === "row") return "open";
    if (view.shown === "folded" && view.runId !== null) return `folded:${view.runId}`;
    return "none";
  }, [hostClient, threadId]);
  const state = useSyncExternalStore(subscribe, read, read);
  const open = state === "open";
  const foldedRunId = state.startsWith("folded:") ? state.slice("folded:".length) : null;
  const pictured = useRunPlaceTab(hostClient, foldedRunId);
  useEffect(() => {
    if (open) onInset(0);
  }, [onInset, open]);
  if (open) return null;
  return <Strip {...props} hidden={pictured} inFront={null} />;
}

function BesideStrip(props: StripProps): ReactNode {
  const inFront = useNavigationState((state) => {
    const current = layoutRoute(state);
    return current?.name === "WorkspaceBrowser" ? paramsTabId(current.params) : null;
  });
  const named = useRunPlaceTab(props.hostClient, props.runId);
  return <Strip {...props} hidden={named} inFront={inFront} />;
}

/** The tab a Run's place is in, or null while it is in none. */
function useRunPlaceTab(hostClient: HostClient, runId: string | null): string | null {
  const subscribe = useCallback(
    (listener: () => void) =>
      runId === null ? () => undefined : hostClient.subscribeRunPlace(runId, listener),
    [hostClient, runId],
  );
  const read = useCallback(
    () => (runId === null ? null : (hostClient.runPlace(runId)?.data.tabId ?? null)),
    [hostClient, runId],
  );
  return useSyncExternalStore(subscribe, read, read);
}

function Strip(
  props: StripProps & {
    /** The place pictured or named elsewhere on this screen already. */
    readonly hidden: string | null;
    readonly inFront: string | null;
  },
): ReactNode {
  const { hidden, hostClient, inFront, onInset, threadId } = props;
  const select = useMemo(() => placesSelector(threadId), [threadId]);
  const all = useHostSelector(hostClient, select, samePlaces);
  const listed = useMemo(
    () => all.filter(({ key }) => key !== hidden && key !== inFront),
    [all, hidden, inFront],
  );
  const acting = useActing(hostClient, listed, threadId);
  const places = useMemo(
    () => [
      ...listed.filter(({ key }) => acting.has(key)),
      ...listed.filter(({ key }) => !acting.has(key)),
    ],
    [acting, listed],
  );
  const insets = useContentInsets();
  const gutter = useGutter();
  const column = useLayout().readingWidth + 2 * gutter;
  const shown = places.length > 0;
  useEffect(() => {
    if (!shown) onInset(0);
  }, [onInset, shown]);
  const measure = useCallback(
    (event: LayoutChangeEvent) => onInset(event.nativeEvent.layout.height),
    [onInset],
  );
  if (!shown) return null;
  return (
    <Animated.View
      entering={descend}
      exiting={exit}
      onLayout={measure}
      style={[
        styles.strip,
        {
          paddingLeft: insets.left,
          paddingRight: insets.right,
          top: props.top,
        },
      ]}
      testID="surface-strip"
    >
      <ScrollView
        accessibilityLabel="Open places"
        contentContainerStyle={[styles.row, { paddingHorizontal: gutter }]}
        horizontal
        showsHorizontalScrollIndicator={false}
        style={[styles.scroll, { maxWidth: column }]}
      >
        {places.map((place) => (
          <StripChip
            acting={acting.has(place.key)}
            hostClient={hostClient}
            key={place.key}
            onOpen={props.onOpen}
            place={place}
          />
        ))}
      </ScrollView>
    </Animated.View>
  );
}

const StripChip = memo(function StripChip(props: {
  readonly acting: boolean;
  readonly hostClient: HostClient;
  readonly onOpen: (destination: TabDestination) => void;
  readonly place: StripPlace;
}): ReactNode {
  const { onOpen, place } = props;
  const favicon = useTabIcon(props.hostClient, place.key, place.iconRef);
  return (
    <SurfaceChip
      acting={props.acting}
      ended={false}
      favicon={favicon}
      glyph={place.glyph}
      maxWidth={280}
      onPress={() => onOpen(place.destination)}
      secondary={null}
      title={place.title}
    />
  );
});

/**
 * The listed places an agent of this conversation, or of work it handed out,
 * acts in now. The Host's per-tab activity is not part of the snapshot, so
 * each listed tab is heard on its own; the set changes only when who acts
 * where does.
 */
function useActing(
  hostClient: HostClient,
  places: readonly StripPlace[],
  threadId: string,
): ReadonlySet<string> {
  const keys = useMemo(() => places.map(({ key }) => key), [places]);
  const subscribe = useCallback(
    (listener: () => void) => {
      const releases = keys.map((key) => hostClient.subscribePlaceActivity(key, listener));
      return () => {
        for (const release of releases) release();
      };
    },
    [hostClient, keys],
  );
  // A string, so an unchanged answer is the same value and draws nothing.
  const read = useCallback(() => {
    const threads = conversationThreadIds(hostClient.getSnapshot(), threadId);
    return keys
      .filter((key) => hostClient.placeActivity(key).some((record) => threads.has(record.threadId)))
      .join("\n");
  }, [hostClient, keys, threadId]);
  const working = useSyncExternalStore(subscribe, read, read);
  return useMemo(() => new Set(working === "" ? [] : working.split("\n")), [working]);
}

const styles = StyleSheet.create({
  // Opaque under the bar too, as the Run's page is, so nothing scrolling beneath shows through.
  strip: {
    backgroundColor: color.background,
    borderBottomColor: color.line,
    borderBottomWidth: StyleSheet.hairlineWidth,
    left: 0,
    position: "absolute",
    right: 0,
  },
  scroll: { alignSelf: "center", flexGrow: 0, width: "100%" },
  // The chips sit on the transcript's own gutters; 6pt vertical padding gives a full 44pt touch row.
  row: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[6],
    paddingVertical: space[6],
  },
});
