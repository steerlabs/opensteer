import { MenuView, type MenuAction, type MenuComponentRef } from "@expo/ui/community/menu";
import { type HostClient, type StartPageItem } from "@opensteer/client/host";
import type { ComputerAppIdentity, PluginSummaryView } from "@opensteer/protocol";
import { memo, useRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Image,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type AccessibilityActionEvent,
} from "react-native";
import { useAppIcon } from "@opensteer/client/react";
import { ActingDot } from "../browser/acting-dot.js";
import { AppMark } from "../computers/app-mark.js";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { FaviconImage } from "../ui/favicon-image.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { AppCoverMark, useOwnApp } from "./own-apps.js";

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

/**
 * The body every tile's picture shows, whatever its kind: a site's plate, an app's cover, a
 * phone, a Mac app's icon. All read as one size: a finger's, as a home screen's icons are.
 */
export const iconSide = 44;
const iconRadius = Math.round(iconSide * 0.25);

/**
 * A Mac app's icon carries its own clear margin around its artwork (its body is about 82% of its
 * canvas), so its canvas is drawn larger, centred on the same body, for the artwork to match.
 */
export const macIconCanvas = Math.round(iconSide / 0.82);

/** The least distance from one tile's centre to the next: the body and three fifths again. */
const leastPitch = iconSide * 1.6;

/** Between one tile's cell, and so its name, and the next one's. */
const nameSpacing = space[6];

/** The narrowest a name may be drawn before a row takes one fewer tile: nine characters or so. */
const leastName = 60;

/** How far a tile's name and where it lives may grow: as a home screen's labels, a little. */
export const tileFontScaleLimit = 1.35;

/** How a row of tiles is laid out across a stage. */
export interface TileMetrics {
  readonly columns: number;
  /** A tile's cell: its touch target and its name's room, its picture centred over it. */
  readonly cell: number;
}

/**
 * How a row lays out in a stage `width` points wide (the page's width less its sides): as many
 * tiles as keep their pictures clear of each other and leave each name room for about nine
 * characters at the reader's text size — more on a wider pane rather than wider gaps, fewer at a
 * large text size, and never fewer than three.
 */
export function tileMetrics(width: number, fontScale = 1): TileMetrics {
  // From the first picture's centre to the last one's.
  const span = width - 2 * libraryInset - iconSide;
  const least = leastName * Math.max(1, Math.min(fontScale, tileFontScaleLimit));
  const columns = Math.max(3, Math.floor(span / Math.max(leastPitch, least + nameSpacing)) + 1);
  // A hair under the exact share, so rounding never pushes a row's last tile onto the next row.
  const pitch = Math.floor((span / (columns - 1)) * 100) / 100;
  return { columns, cell: pitch - nameSpacing };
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
 * Anything New tab opens, as one tile: its picture, its name on one line, and — where kinds
 * mix — one quiet line saying where it lives. What is happening there now sits small on
 * the picture: green on its corner while an agent works there, and how many tabs it is open in
 * once that is more than one. A long press offers Pin or Unpin, and a Mac app's own windows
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
              <View style={styles.corner}>
                <ActingDot grouped size={8} />
              </View>
            ) : item.tabs > 1 ? (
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
            tone={pressed ? "default" : "soft"}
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
 * A tile's name, centred under its icon on one line, as a home screen's are: one too long for its
 * cell ends in an ellipsis, and the tile's label says it whole. Then, where `detail` is not
 * undefined, one fixed line for where it lives, so a row's names and lines stay level.
 */
function TileWords(props: {
  /** Undefined keeps no line; null keeps the line empty. */
  readonly detail?: string | null | undefined;
  readonly name: string;
  readonly tone: "default" | "soft" | "muted";
}): ReactNode {
  const name = useTileLine(nameLine);
  const where = useTileLine(whereLine);
  return (
    <View style={styles.words}>
      <View style={{ height: name }}>
        <AppText
          maxFontSizeMultiplier={tileFontScaleLimit}
          numberOfLines={1}
          role="caption"
          style={[styles.centred, styles.name]}
          tone={props.tone}
        >
          {props.name}
        </AppText>
      </View>
      {props.detail === undefined ? null : (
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
      return <OwnAppArt hostClient={props.hostClient} plugin={art.plugin} />;
    case "app":
      return art.app.target.kind === "app" ? (
        <MacAppArt
          hostClient={props.hostClient}
          identity={art.app.target.app}
          machineId={art.app.machineId}
        />
      ) : (
        <PhoneArt />
      );
    case "phone":
      return <PhoneArt />;
  }
}

/** A site's icon, or its initial where it has none or while the icon decodes. */
function SiteArt(props: { readonly favicon: string | null; readonly name: string }): ReactNode {
  const [loaded, setLoaded] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const showImage = props.favicon !== null && failed !== props.favicon;
  const ready = showImage && loaded === props.favicon;
  return (
    <View style={styles.squircle}>
      {ready ? null : (
        <AppText maxFontSizeMultiplier={1} role="title" tone="soft">
          {props.name.charAt(0).toUpperCase()}
        </AppText>
      )}
      {showImage ? (
        <FaviconImage
          favicon={props.favicon!}
          onError={() => setFailed(props.favicon)}
          onLoad={() => setLoaded(props.favicon)}
          style={[styles.favicon, { opacity: ready ? 1 : 0 }]}
        />
      ) : null}
    </View>
  );
}

/**
 * A Mac app's own icon, its canvas centred on the body and reaching past it evenly, so its
 * artwork is the body's size; where the Mac has not lent its icon, its initial on a plate the
 * body's size, as a site's is.
 */
function MacAppArt(props: {
  readonly hostClient: HostClient;
  readonly identity: ComputerAppIdentity;
  readonly machineId: string;
}): ReactNode {
  const { identity } = props;
  const png = useAppIcon(props.hostClient, props.machineId, identity);
  if (png === null) return <AppMark name={identity.displayName} size={iconSide} />;
  return (
    <View style={styles.body}>
      <Image
        accessibilityElementsHidden
        accessibilityIgnoresInvertColors
        importantForAccessibility="no-hide-descendants"
        source={{ uri: `data:image/png;base64,${png}` }}
        style={styles.macCanvas}
        testID="new-tab-mac-canvas"
      />
    </View>
  );
}

/** The person's own app: its face, as the task that published it lends it. */
function OwnAppArt(props: {
  readonly hostClient: HostClient;
  readonly plugin: PluginSummaryView;
}): ReactNode {
  const { cover } = useOwnApp(props.hostClient, props.plugin);
  return <AppCoverMark cover={cover} glyph={22} radius={iconRadius} size={iconSide} />;
}

function PhoneArt(): ReactNode {
  return (
    <View style={styles.squircle}>
      <Symbol name="smartphone" size={22} tint={color.textSoft} />
    </View>
  );
}

/** A section's quiet name over its tiles: Pinned, Recent, Apps and devices. */
export function ShelfHeading(props: { readonly children: string }): ReactNode {
  return (
    <View accessibilityRole="header" style={styles.heading} testID="new-tab-heading">
      <AppText
        maxFontSizeMultiplier={controlFontScaleLimit}
        numberOfLines={1}
        role="secondaryMedium"
        tone="muted"
      >
        {props.children}
      </AppText>
    </View>
  );
}

/** Above a row's icons: with a heading's own space under it, a heading stands 20 over its tiles. */
const tileTop = space[8];

const styles = StyleSheet.create({
  body: { alignItems: "center", height: iconSide, justifyContent: "center", width: iconSide },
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
  corner: {
    alignItems: "center",
    backgroundColor: color.surfaceElevated,
    borderRadius: radius.full,
    height: 12,
    justifyContent: "center",
    minWidth: 12,
    position: "absolute",
    right: -5,
    top: -5,
  },
  count: {
    backgroundColor: color.surfacePressed,
    borderColor: color.surfaceElevated,
    borderWidth: 1.5,
    height: 16,
    minWidth: 16,
    paddingHorizontal: space[2],
  },
  countText: { color: color.text, fontSize: 9, fontWeight: "700", lineHeight: 12 },
  favicon: { borderRadius: radius.xs, height: 24, position: "absolute", width: 24 },
  grid: {
    columnGap: nameSpacing,
    flexDirection: "row",
    flexWrap: "wrap",
    paddingHorizontal: libraryInset,
    rowGap: space[16],
  },
  name: { fontSize: 12, lineHeight: nameLine },
  heading: { marginBottom: space[12], paddingHorizontal: libraryInset },
  macCanvas: { height: macIconCanvas, width: macIconCanvas },
  pressed: { opacity: 0.72, transform: [{ scale: 0.94 }] },
  squircle: {
    alignItems: "center",
    backgroundColor: color.surfaceRaised,
    borderColor: color.line,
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
  unreachable: { opacity: 0.45 },
  where: { fontSize: 11, lineHeight: whereLine },
  words: { alignItems: "stretch", alignSelf: "stretch", gap: space[2], marginTop: space[6] },
});
