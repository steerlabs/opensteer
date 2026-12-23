import { MenuView, type MenuAction, type MenuComponentRef } from "../ui/platform-menu.js";
import { faviconInk, type HostClient, type StartPageItem } from "@opensteer/client/host";
import { memo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type AccessibilityActionEvent,
} from "react-native";
import { ActingDot } from "../browser/acting-dot.js";
import { MacAppIcon } from "../computers/app-mark.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { FaviconImage } from "../ui/favicon-image.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { OwnAppMark } from "./own-apps.js";

/*
 * New tab's library, drawn: one tile for anything it opens — a site, the person's own app, a Mac
 * app, a phone — the grid that holds them level, and the quiet name over each section.
 *
 * Everything on New tab starts on one edge: each section's name, the first picture of a row,
 * the profile line and the field's own words. A row's last picture ends on the same edge
 * mirrored, so a full row spans exactly the field's words. Each tile is a cell as wide as its
 * name may be, its picture centred over it; the room a row has is shared evenly between the
 * cells, which stand a fixed distance apart, so names never meet.
 */

/** How far in from the stage's side everything starts. */
export const libraryInset = space[12];

/** The visible artwork, independent of the padding in a native app's PNG. */
const iconSide = 48;
const iconRadius = 14;
const leastPitch = 84;
const nameSpacing = space[6];
const leastName = 72;

/** How far a tile's name and where it lives may grow. */
export const tileFontScaleLimit = 1.35;

export interface TileMetrics {
  readonly columns: number;
  readonly cell: number;
  readonly gap: number;
}

/** Keep the outside icons on the headings' edges. When larger text costs a column,
 * put any excess space between cells so their labels stay inside the screen. */
export function tileMetrics(width: number, fontScale = 1): TileMetrics {
  const span = width - 2 * libraryInset - iconSide;
  const least = leastName * Math.max(1, Math.min(fontScale, tileFontScaleLimit));
  const columns = Math.max(3, Math.floor(span / Math.max(leastPitch, least + nameSpacing)) + 1);
  const pitch = Math.floor((span / (columns - 1)) * 100) / 100;
  const cell = Math.min(pitch - nameSpacing, iconSide + 2 * (libraryInset + space[10]));
  return { columns, cell, gap: pitch - cell };
}

/** The height a line of a tile's words takes at the reader's text size. */
function useTileLine(height: number): number {
  const { fontScale } = useWindowDimensions();
  return Math.ceil(height * Math.min(fontScale, tileFontScaleLimit));
}
const nameLine = 16;
const whereLine = 15;

/** Tiles in rows of equal tiles, each row's names on one baseline. */
export function TileGrid(props: {
  readonly children: ReactNode;
  readonly metrics: TileMetrics;
}): ReactNode {
  return (
    <View
      // The first picture's body on the shared edge, its cell reaching out from it evenly. A full
      // row fills the grid exactly, so the grid has a point more past its last cell: without it,
      // rounding to the pixel grid (which depends on where the screen stands, mid-transition too)
      // can push a row's last tile onto the next row.
      style={[
        styles.grid,
        {
          columnGap: props.metrics.gap,
          marginLeft: (iconSide - props.metrics.cell) / 2,
          marginRight: (iconSide - props.metrics.cell) / 2 - 1,
        },
      ]}
      testID="new-tab-grid"
    >
      {props.children}
    </View>
  );
}

/** What a tile offers besides opening, in the platform's own menu on a long press. */
export interface TileMenuEntry {
  readonly id: string;
  readonly title: string;
  readonly image?: MenuAction["image"];
  readonly onPress: () => void;
}

/**
 * Anything New tab opens, as one tile: its picture, its name, and — where kinds
 * mix — one quiet line saying where it lives. What is happening there now sits small on
 * the picture: green on its corner while an agent works there, and how many tabs it is open in
 * once that is more than one. A long press offers to keep it in Favorites or let it go, and a Mac app's own windows
 * where it has several.
 */
export const LibraryTile = memo(function LibraryTile(props: {
  /** The quiet second line: where it lives, or why it can't open now; null leaves the line out. */
  readonly detail: string | null;
  /** Whether the grid keeps a line for `detail`, so a row's names share one baseline. */
  readonly detailed: boolean;
  /** Something else is opening: nothing more starts until it has. */
  readonly disabled: boolean;
  readonly hostClient: HostClient;
  readonly item: StartPageItem;
  readonly menu: readonly TileMenuEntry[];
  readonly metrics: TileMetrics;
  readonly onOpen: (item: StartPageItem) => void;
  readonly pending: boolean;
  /** Whether the tile can do anything when tapped: open, or show its computer's steps. */
  readonly reachable: boolean;
}): ReactNode {
  const { item } = props;
  const menuRef = useRef<MenuComponentRef>(null);
  const occupant = item.occupants[0] ?? null;
  // A site names the profile it opens in, so the same site in two profiles is told apart by ear.
  const named = item.kind === "site" && item.provenance !== null;
  const where =
    item.kind === "app"
      ? `${item.name} on ${item.provenance}`
      : named
        ? `${item.name}, ${item.provenance}`
        : item.name;
  const label = [
    where,
    item.tabs === 1 ? "open" : item.tabs > 1 ? `open in ${item.tabs} tabs` : null,
    occupant
      ? `${occupant.owner.kind === "agent" ? "an agent" : "a task"} is ${occupant.acting ? "working " : ""}here`
      : null,
    item.result.notReady === undefined || named ? null : props.detail,
  ]
    .filter((part) => part !== null)
    .join(", ");
  const content = (
    <Pressable
      accessibilityActions={props.menu.map((entry) => ({ label: entry.title, name: entry.id }))}
      accessibilityHint={props.reachable ? `Opens ${item.name}` : undefined}
      accessibilityLabel={label}
      accessibilityRole="button"
      accessibilityState={{
        busy: props.pending,
        disabled: !props.reachable || props.disabled,
      }}
      disabled={props.disabled || !props.reachable}
      onAccessibilityAction={(event: AccessibilityActionEvent) =>
        props.menu.find((entry) => entry.id === event.nativeEvent.actionName)?.onPress()
      }
      onLongPress={
        // Android's menu opens from this handle; iOS opens its context menu from the press itself.
        Platform.OS === "android" ? () => menuRef.current?.show() : undefined
      }
      onPress={() => props.onOpen(item)}
      style={[styles.tile, { width: props.metrics.cell }]}
      testID={`new-tab-tile:${item.key}`}
    >
      {({ pressed }) => (
        <>
          <View
            style={[!props.reachable && styles.unreachable, pressed && styles.pressed]}
            testID="new-tab-tile-icon"
          >
            <TileArt hostClient={props.hostClient} item={item} />
            {props.pending ? (
              <View style={styles.busy}>
                <ActivityIndicator color={color.text} />
              </View>
            ) : null}
            {occupant?.acting === true ? (
              <View style={[styles.corner, styles.activity]}>
                <ActingDot grouped size={8} />
              </View>
            ) : null}
            {item.tabs > 1 ? (
              <View style={[styles.corner, styles.count]}>
                <AppText maxFontSizeMultiplier={1} role="caption" style={styles.countText}>
                  {String(item.tabs)}
                </AppText>
              </View>
            ) : null}
          </View>
          <TileWords
            detail={props.detailed ? props.detail : undefined}
            name={item.name}
            site={item.kind === "site"}
            tone={!props.reachable ? "muted" : pressed ? "default" : "soft"}
          />
        </>
      )}
    </Pressable>
  );
  if (props.menu.length === 0) return content;
  return (
    <MenuView
      actions={props.menu.map((entry) => ({
        id: entry.id,
        title: entry.title,
        ...(entry.image === undefined ? {} : { image: entry.image }),
      }))}
      colorScheme="dark"
      onPressAction={({ nativeEvent }) =>
        props.menu.find((entry) => entry.id === nativeEvent.event)?.onPress()
      }
      ref={menuRef}
      shouldOpenOnLongPress
    >
      {content}
    </MenuView>
  );
});

/**
 * A tile has two lines to spend. The second holds its source when present,
 * or gives a long app name room to wrap. Sites keep their domain on one line.
 */
function TileWords(props: {
  /** Undefined keeps no line; null keeps the line empty. */
  readonly detail?: string | null | undefined;
  readonly name: string;
  readonly tone: "default" | "soft" | "muted";
  readonly site: boolean;
}): ReactNode {
  const wrap = !props.site && props.detail == null;
  const name = useTileLine(nameLine);
  const where = useTileLine(whereLine);
  return (
    <View style={styles.words}>
      <View style={{ minHeight: name + (wrap && props.detail === null ? where + space[2] : 0) }}>
        <AppText
          maxFontSizeMultiplier={tileFontScaleLimit}
          ellipsizeMode={props.site ? "middle" : "tail"}
          numberOfLines={wrap ? 2 : 1}
          role="caption"
          style={[styles.centred, styles.name, props.site && styles.domain]}
          tone={props.tone}
        >
          {props.name}
        </AppText>
      </View>
      {props.detail === undefined || wrap ? null : (
        <View style={{ height: where }}>
          {props.detail === null ? null : (
            <AppText
              maxFontSizeMultiplier={tileFontScaleLimit}
              numberOfLines={1}
              role="caption"
              style={[styles.centred, styles.where]}
              tone="muted"
            >
              {props.detail}
            </AppText>
          )}
        </View>
      )}
    </View>
  );
}

function TileArt(props: {
  readonly hostClient: HostClient;
  readonly item: StartPageItem;
}): ReactNode {
  const { art } = props.item;
  const history = props.hostClient.browserHistory;
  switch (art.kind) {
    case "site":
      // The icon the profile it opens in keeps for it.
      return (
        <SiteArt
          favicon={history.icon(history.iconRef(art.profileId, art.origin))}
          name={props.item.name}
        />
      );
    case "opensteer-app":
      return <OwnAppMark hostClient={props.hostClient} plugin={art.plugin} size={iconSide} />;
    case "app":
      return art.app.target.kind === "app" ? (
        <MacAppIcon
          app={art.app.target.app}
          hostClient={props.hostClient}
          iconPng={art.app.iconPng}
          machineId={art.app.machineId}
          size={iconSide}
          fitArtwork
        />
      ) : (
        <PhoneArt />
      );
    case "phone":
      return <PhoneArt />;
  }
}

/** A site's icon, or its initial where it has none or while the icon decodes. */
export function SiteArt(props: {
  readonly favicon: string | null;
  readonly name: string;
  readonly compact?: boolean;
}): ReactNode {
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = props.favicon !== null && failed !== props.favicon;
  const ready = showImage && loaded === props.favicon;
  return (
    <View
      style={[
        styles.squircle,
        props.compact && styles.compact,
        ready && faviconInk(props.favicon!) === "dark" && styles.light,
      ]}
    >
      {ready ? null : (
        <AppText
          maxFontSizeMultiplier={1}
          role={props.compact ? "secondaryMedium" : "title"}
          tone="soft"
        >
          {props.name.charAt(0).toUpperCase()}
        </AppText>
      )}
      {showImage ? (
        <FaviconImage
          favicon={props.favicon!}
          backedByParent
          onError={() => setFailed(props.favicon)}
          onLoad={() => setLoaded(props.favicon)}
          style={[
            styles.favicon,
            props.compact && styles.compactFavicon,
            { opacity: ready ? 1 : 0 },
          ]}
        />
      ) : null}
    </View>
  );
}

function PhoneArt(): ReactNode {
  return (
    <View style={styles.squircle}>
      <Symbol name="smartphone" size={24} tint={color.blue} />
    </View>
  );
}

/** A section's quiet name over its tiles: Favorites, Recent, Apps and devices. */
export function ShelfHeading(props: {
  readonly children: string;
  /** Stands at the end of its line. */
  readonly trailing?: ReactNode;
}): ReactNode {
  return (
    <View style={styles.heading}>
      <View accessibilityRole="header" style={styles.headingWords} testID="new-tab-heading">
        <AppText
          maxFontSizeMultiplier={controlFontScaleLimit}
          numberOfLines={1}
          role="secondaryMedium"
          style={styles.headingText}
        >
          {props.children}
        </AppText>
      </View>
      {props.trailing}
    </View>
  );
}

/** Above a row's icons: with a heading's own space under it, a heading stands 20 over its tiles. */
const tileTop = space[8];

const styles = StyleSheet.create({
  busy: {
    alignItems: "center",
    backgroundColor: color.scrimMedia,
    borderRadius: iconRadius,
    bottom: 0,
    justifyContent: "center",
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  centred: { textAlign: "center" },
  compact: { borderRadius: radius.sm, height: 30, width: 30 },
  compactFavicon: { borderRadius: 3, height: 18, width: 18 },
  corner: {
    alignItems: "center",
    backgroundColor: color.background,
    borderRadius: radius.full,
    height: 12,
    justifyContent: "center",
    minWidth: 12,
    position: "absolute",
  },
  activity: { right: -5, top: -5 },
  count: {
    backgroundColor: color.surfacePressed,
    borderColor: color.background,
    borderWidth: 2,
    bottom: -6,
    height: 21,
    minWidth: 21,
    paddingHorizontal: space[4],
    right: -8,
  },
  countText: {
    color: color.text,
    fontSize: 10,
    fontWeight: "600",
    fontVariant: ["tabular-nums"],
    lineHeight: 13,
  },
  domain: { fontSize: 11.5, fontWeight: "400", letterSpacing: -0.2 },
  favicon: { borderRadius: 5, height: 26, position: "absolute", width: 26 },
  grid: {
    flexDirection: "row",
    flexWrap: "wrap",
    paddingHorizontal: libraryInset,
    rowGap: space[12],
  },
  name: { fontSize: 12.5, fontWeight: "500", lineHeight: nameLine },
  heading: {
    alignItems: "center",
    columnGap: space[12],
    flexDirection: "row",
    justifyContent: "space-between",
    marginBottom: space[12],
    paddingHorizontal: libraryInset,
  },
  headingText: { fontWeight: "600", letterSpacing: -0.2 },
  headingWords: { flexShrink: 1 },
  light: { backgroundColor: color.faviconBacking },
  pressed: { opacity: 0.72, transform: [{ scale: 0.94 }] },
  squircle: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    backgroundImage: "linear-gradient(155deg, #ffffff10, #ffffff00 62%)",
    borderColor: color.line,
    borderCurve: "continuous",
    borderRadius: iconRadius,
    borderWidth: StyleSheet.hairlineWidth,
    height: iconSide,
    justifyContent: "center",
    overflow: "hidden",
    width: iconSide,
  },
  // Never less than a finger, however small its picture.
  tile: {
    alignItems: "center",
    minHeight: touchTarget,
    minWidth: touchTarget,
    paddingTop: tileTop,
  },
  unreachable: { opacity: 0.58 },
  where: { fontSize: 11, lineHeight: whereLine },
  words: { alignItems: "stretch", alignSelf: "stretch", gap: space[2], marginTop: space[8] },
});
