import {
  messagePages,
  recordedPlace,
  TabStore,
  type HostClient,
  type HostSnapshot,
  type NamedPlace,
  type PlaceEntry,
  type PlaceIcon,
  type TabDestination,
} from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { DeviceIdSchema } from "@opensteer/core";
import type {
  BrowserPageContentPart,
  ComputerAppContentPart,
  PhoneContentPart,
  TabId,
} from "@opensteer/core";
import { createContext, useContext, useMemo, type ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import {
  color,
  controlFontScaleLimit,
  material,
  pillHeight,
  radius,
  space,
  touchTarget,
} from "../theme.js";
import { HostLine } from "../ui/address-text.js";
import { AppText } from "../ui/primitives.js";
import { placeHint, placeWords } from "./place-row.js";
import type { ReplyTurn } from "./reply-places.js";
import { PlaceMark } from "./shelf/place-mark.js";
import { useTabSource } from "./tab-source.js";
import { TraceRow } from "./trace-row.js";
import { traceRow } from "./trace-styles.js";

/**
 * How transcript rows reach the pages and apps they name. Rows are memoized
 * on their entries, and a browser opens, changes title and ends without
 * touching one, so the chips read the Host's browsers from here.
 */
export interface TranscriptSurfaces {
  readonly hostClient: HostClient;
  /** The conversation on screen, whose agent a page's live dot is for. */
  readonly threadId: string;
  /** Each stretch's turn key finds the gathered work of its owning reply. */
  readonly turns?: ReadonlyMap<string, ReplyTurn>;
  /** Opens exactly this page or app; nothing stands in for one that has gone. */
  readonly open: (destination: TabDestination) => void;
  /** Lists the places a reply used, over the conversation. */
  readonly list: (places: readonly NamedPlace[]) => void;
}

export const TranscriptSurfacesContext = createContext<TranscriptSurfaces | null>(null);

/**
 * How an app's card reaches its tab. Apart from the surfaces above, whose value
 * changes with every streamed token, so a card never redraws on one.
 */
export interface TranscriptAppTabs {
  /** Shows the app's tab, opened from this conversation. */
  readonly show: (tabId: TabId) => void;
}

export const TranscriptAppTabsContext = createContext<TranscriptAppTabs | null>(null);

/**
 * The page a person included with their message, above its words: the page
 * as they saw it, which opens that exact tab while its browser is open.
 */
export function MessagePages(props: {
  readonly pages: readonly BrowserPageContentPart[];
}): ReactNode {
  const surfaces = useContext(TranscriptSurfacesContext);
  if (surfaces === null || props.pages.length === 0) return null;
  return <IncludedPages pages={props.pages} surfaces={surfaces} />;
}

function IncludedPages(props: {
  readonly pages: readonly BrowserPageContentPart[];
  readonly surfaces: TranscriptSurfaces;
}): ReactNode {
  const { hostClient, open } = props.surfaces;
  const source = useTabSource(hostClient);
  const pages = useMemo(() => messagePages(props.pages, source), [props.pages, source]);
  return (
    <View style={styles.pages}>
      {pages.map((page) => (
        <PlaceChip hostClient={hostClient} key={page.key} onOpen={open} place={page} />
      ))}
    </View>
  );
}

/**
 * The apps and phones a person included with their message, beside its pages:
 * named as they were sent, even once gone. A phone is its own address and
 * opens while its view does; an app names no session of its own, so it is
 * only named, never opened by commandeering one.
 */
export function MessagePlaces(props: {
  readonly places: readonly (ComputerAppContentPart | PhoneContentPart)[];
}): ReactNode {
  const surfaces = useContext(TranscriptSurfacesContext);
  if (surfaces === null || props.places.length === 0) return null;
  return <IncludedPlaces places={props.places} surfaces={surfaces} />;
}

function IncludedPlaces(props: {
  readonly places: readonly (ComputerAppContentPart | PhoneContentPart)[];
  readonly surfaces: TranscriptSurfaces;
}): ReactNode {
  const { hostClient, open } = props.surfaces;
  const machines = useHostSelector(hostClient, selectMachines);
  const connection = useHostSelector(hostClient, selectConnection);
  return (
    <View style={styles.pages}>
      {props.places.map((part) => {
        if (part.type === "computer-app")
          return (
            <SurfaceChip
              closed={false}
              hostClient={hostClient}
              icon={{
                bundleId: part.app.bundleId,
                kind: "app",
                machineId: part.machineId,
                name: part.name,
              }}
              key={`app:${part.machineId}:${part.app.bundleId}`}
              label={part.name}
              onPress={null}
              title={part.name}
            />
          );
        // A phone opens its one tab, which wakes it only for this explicit Open.
        const reachable =
          connection === "connected" && machines.some(({ id }) => id === part.machineId);
        return (
          <SurfaceChip
            closed={!reachable}
            hint="Opens this phone"
            hostClient={hostClient}
            icon={phoneIcon}
            key={`phone:${part.machineId}:${part.display}`}
            label={reachable ? part.name : `${part.name}, finished`}
            onPress={() => {
              // The person's Open of its one tab, which may wake it once when shown.
              const computerId = DeviceIdSchema.safeParse(part.machineId);
              if (!computerId.success) return;
              void hostClient
                .openTab({ kind: "phone", computerId: computerId.data })
                .then((tab) => open({ kind: "tab", tabId: tab.tabId }))
                .catch(() => undefined);
            }}
            title={part.name}
          />
        );
      })}
    </View>
  );
}
const phoneIcon: PlaceIcon = { kind: "phone" };

/**
 * Where the Run began acting in a browser tab: a row of the trace, its page's
 * mark in the glyph's slot, the page as it was then for its label and the
 * site after it. It opens that exact tab while it is open; a closed one stays,
 * dimmed, and opens nothing. `markOnly` is the mark alone, for a group's line.
 */
export function TracePlace(props: {
  readonly entry: PlaceEntry;
  readonly markOnly?: boolean;
}): ReactNode {
  const surfaces = useContext(TranscriptSurfacesContext);
  return surfaces === null ? (
    // Where nothing reaches the tabs, a page is named as the Run saw it and opens nothing.
    <PlaceStop
      hostClient={null}
      markOnly={props.markOnly === true}
      place={recordedPlace(props.entry, noTabs)}
    />
  ) : (
    <ListedStop entry={props.entry} markOnly={props.markOnly === true} surfaces={surfaces} />
  );
}
const noTabs = { browserProfiles: [], tabs: new TabStore() };

function ListedStop(props: {
  readonly entry: PlaceEntry;
  readonly markOnly: boolean;
  readonly surfaces: TranscriptSurfaces;
}): ReactNode {
  const { hostClient, open } = props.surfaces;
  const source = useTabSource(hostClient);
  const place = useMemo(() => recordedPlace(props.entry, source), [props.entry, source]);
  return (
    <PlaceStop hostClient={hostClient} markOnly={props.markOnly} onOpen={open} place={place} />
  );
}

function PlaceStop(props: {
  readonly hostClient: HostClient | null;
  readonly markOnly: boolean;
  /** Absent where nothing reaches the tabs, which is not a page that has closed. */
  readonly onOpen?: (destination: TabDestination) => void;
  readonly place: NamedPlace;
}): ReactNode {
  const { onOpen, place } = props;
  const { destination } = place;
  const mark = <PlaceMark hostClient={props.hostClient} icon={place.icon} size={traceRow.glyph} />;
  if (props.markOnly) return mark;
  const row = {
    host: place.site === null || place.site === place.title ? "" : place.site,
    label: place.title,
    mark,
  };
  if (onOpen === undefined) return <TraceRow {...row} />;
  return destination === null ? (
    <View style={styles.closed}>
      <TraceRow accessibilityLabel={placeWords(place)} {...row} />
    </View>
  ) : (
    <TraceRow accessibilityHint="Opens this page" onPress={() => onOpen(destination)} {...row} />
  );
}

/** A page a message names, as the chip that opens it while its tab is listed. */
export function PlaceChip(props: {
  readonly hostClient: HostClient;
  readonly onOpen: (destination: TabDestination) => void;
  readonly place: NamedPlace;
}): ReactNode {
  const { onOpen, place } = props;
  const { destination } = place;
  return (
    <SurfaceChip
      closed={destination === null}
      hint={placeHint(place)}
      hostClient={props.hostClient}
      icon={place.icon}
      label={placeWords(place)}
      onPress={destination === null ? null : () => onOpen(destination)}
      site={place.site}
      title={place.title}
    />
  );
}

/**
 * One page, Mac app or phone as a chip: its own mark, its title, and its site muted after it. One
 * that has closed is still named, dimmed, and opens nothing.
 */
function SurfaceChip(props: {
  readonly closed: boolean;
  /** What pressing it opens, as a screen reader is told before it does. */
  readonly hint?: string;
  readonly hostClient: HostClient;
  readonly icon: PlaceIcon;
  /** The chip in words. */
  readonly label: string;
  /** Null for a chip that only names what it was. */
  readonly onPress: (() => void) | null;
  readonly site?: string | null;
  readonly title: string;
}): ReactNode {
  const site = props.site ?? null;
  const opens = !props.closed && props.onPress !== null;
  return (
    <Pressable
      accessibilityHint={opens ? props.hint : undefined}
      accessibilityLabel={props.label}
      accessibilityRole={opens || props.closed ? "button" : "text"}
      accessibilityState={{ disabled: props.closed }}
      disabled={!opens}
      hitSlop={chipSlop}
      onPress={props.onPress ?? undefined}
      style={({ pressed }) => [
        styles.chip,
        pressed && styles.pressed,
        props.closed && styles.closed,
      ]}
    >
      <PlaceMark hostClient={props.hostClient} icon={props.icon} size={16} />
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="caption"
        style={styles.title}
        tone={props.closed ? "muted" : "default"}
      >
        {props.title}
      </AppText>
      {site === null || site === props.title ? null : (
        <>
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            tone="muted"
          >
            ·
          </AppText>
          <HostLine
            host={site}
            maxFontSizeMultiplier={controlFontScaleLimit}
            oneLine
            role="caption"
            style={styles.site}
            tone="muted"
          />
        </>
      )}
    </Pressable>
  );
}

/** A chip is drawn slimmer than a finger: its target reaches the touch minimum. */
const chipSlop = { bottom: (touchTarget - pillHeight) / 2, top: (touchTarget - pillHeight) / 2 };

const selectMachines = (snapshot: HostSnapshot) => snapshot.machines;
const selectConnection = (snapshot: HostSnapshot) => snapshot.connection;

const styles = StyleSheet.create({
  chip: {
    ...material.control,
    alignItems: "center",
    borderRadius: radius.full,
    flexDirection: "row",
    flexShrink: 1,
    gap: space[6],
    maxWidth: "100%",
    minHeight: pillHeight,
    overflow: "hidden",
    paddingHorizontal: space[10] - (1 - StyleSheet.hairlineWidth),
    paddingVertical: space[4],
  },
  closed: { opacity: 0.55 },
  // The message's column places these, so a person's own page stands at the end with their bubble.
  pages: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space[6],
    justifyContent: "flex-end",
    maxWidth: "100%",
  },
  pressed: { ...material.platePressed },
  // Both shrink proportionally to their width so a long title never crushes the host to a sliver.
  site: { flexShrink: 1, minWidth: 0 },
  title: { flexShrink: 1, minWidth: 0 },
});
