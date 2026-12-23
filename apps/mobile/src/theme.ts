/**
 * Opensteer's accent and reading surfaces, with platform system typography.
 * Native controls retain their own spacing and materials. Shared content uses
 * these roles so Dynamic Type and Android font scaling grow it coherently.
 */
import { Platform, type BoxShadowValue, type ViewStyle } from "react-native";

/**
 * The accent and its ink, named before the palette, so the roles that *are*
 * the accent cannot drift from it when one of them is edited.
 */
const ember = "#e6beb0";
const inkOnEmber = "#1b120e";
const surfaceElevated = "#171717";
const surfaceRaised = "#1d1d1d";
const surfacePressed = "#242424";

export const color = {
  background: "#080808",
  surface: "#101010",
  surfaceElevated,
  /** A floor beneath native glass that would otherwise sample only the page. */
  floatTint: alpha(surfaceElevated, 0.6),
  /** Lighter glass for a field that results scroll under and still show through. */
  fieldTint: alpha(surfacePressed, 0.5),
  surfaceRaised,
  surfacePressed,
  surfaceCode: "#0d0d0d",
  text: "#f5f4f2",
  textSoft: "#cecbc7",
  /** Behind a site icon drawn only in dark marks, which would vanish into these surfaces. */
  faviconBacking: "#e9e7e4",
  /** A control's glyph while it can do nothing: dimmed as the glass under it is lit. */
  textDisabled: "rgba(245, 244, 242, 0.4)",
  muted: "#8e8a86",
  mutedDim: "#898581",

  line: "rgba(255, 255, 255, 0.07)",
  lineStrong: "rgba(255, 255, 255, 0.12)",
  lineHover: "rgba(255, 255, 255, 0.18)",
  /**
   * The boundary of something that can be pressed or typed into. It resolves
   * to 3:1 against the ground — the floor a control's edge has to clear to be
   * seen at all in daylight or with low contrast sensitivity — and it is drawn
   * at a full point, because a third of a point of any tint is not an edge on a
   * near-black screen. Separators inside a group keep the hairline: they divide,
   * they do not need to be found.
   */
  lineControl: "rgba(255, 255, 255, 0.34)",

  ember,
  emberBright: "#f1cabe",
  /** The web's `--ember-dim`: the ember pulled back toward muted, for a label
   * that names an author rather than offering an action. */
  emberDim: "#c7aca1",
  emberWash: "rgba(230, 190, 176, 0.11)",
  emberLine: "rgba(230, 190, 176, 0.22)",
  inkOnEmber,
  /** Native word/character selection tint in threads and verbatim blocks. */
  selectionHighlight: ember,
  selectionHandle: ember,

  /**
   * The fill of a person's own message in a transcript (`material.bubble`): a
   * step lighter than anything else in a thread, because the one thing a person
   * scanning a long one looks for is what they asked.
   */
  bubble: surfacePressed,
  /** What an agent says in a chat: a flat grey a step under it, as the other side of Messages is. */
  bubbleTheirs: surfaceRaised,

  green: "#71c6a5",
  amber: "#dfb36b",
  /** Words on an amber fill: the count of questions waiting on the reader. */
  inkOnAmber: "#1a1408",
  red: "#e77e76",
  blue: "#84b5e0",

  greenWash: "rgba(113, 198, 165, 0.09)",
  greenLine: "rgba(113, 198, 165, 0.30)",
  redWash: "rgba(231, 126, 118, 0.09)",
  redLine: "rgba(231, 126, 118, 0.34)",
  amberWash: "rgba(223, 179, 107, 0.07)",
  amberLine: "rgba(223, 179, 107, 0.32)",
  /** A step up from the wash: an amber mark's own plate on it, or the wash under a finger. */
  amberFill: "rgba(223, 179, 107, 0.14)",
  /** People only: a channel agents can't be woken in, read or search. */
  blueWash: "rgba(132, 181, 224, 0.09)",
  blueLine: "rgba(132, 181, 224, 0.32)",

  /** Grounds that must read over any photo: a remove badge, an upload's veil. */
  scrimBadge: "rgba(8, 8, 8, 0.72)",
  scrimMedia: "rgba(8, 8, 8, 0.46)",
} as const;

/** The web's even 2px rhythm through 24px, then 4px steps. */
export const space = {
  2: 2,
  4: 4,
  6: 6,
  8: 8,
  10: 10,
  12: 12,
  14: 14,
  16: 16,
  18: 18,
  20: 20,
  22: 22,
  24: 24,
  28: 28,
  32: 32,
  40: 40,
  48: 48,
  56: 56,
  64: 64,
} as const;

export const radius = {
  xs: 6,
  sm: 9,
  md: 12,
  lg: 16,
  /** A chat bubble: the largest radius that still reads as a rectangle. */
  xl: 20,
  /** A floating card or sheet header, where the corner carries the elevation. */
  xxl: 24,
  full: 999,
} as const;

/**
 * The product's one display face, as the web sets its titles: Fraunces at 500, embedded at
 * prebuild by `expo-font` (`app.config.ts`). A build without it draws the system face instead.
 */
const displayFace = "Fraunces";

/**
 * Omitting fontFamily lets iOS and Android use their own system typefaces. Only Home's question
 * (`hero`) is set in the display face; it has three sizes, chosen by the stage it stands on.
 */
export const type = {
  hero: {
    fontFamily: displayFace,
    fontWeight: "500",
    fontSize: 31,
    lineHeight: 36,
    letterSpacing: -0.4,
  },
  /** A short stage: a small phone, a long question card, or a large text size. */
  heroCompact: {
    fontFamily: displayFace,
    fontWeight: "500",
    fontSize: 28,
    lineHeight: 33,
    letterSpacing: -0.3,
  },
  /** A column floating in a wide pane, centred, as the web's hero is. */
  heroWide: {
    fontFamily: displayFace,
    fontWeight: "500",
    fontSize: 34,
    lineHeight: 40,
    letterSpacing: -0.5,
  },
  displayLarge: { fontWeight: "700", fontSize: 28, lineHeight: 34 },
  displaySmall: { fontWeight: "600", fontSize: 22, lineHeight: 28 },
  /**
   * A place to go in the drawer: as large as a small display title, at a calm weight, on one
   * line. It is a label and not a heading, so its caller caps how far it grows.
   */
  place: { fontWeight: "500", fontSize: 23, lineHeight: 28, letterSpacing: -0.2 },
  title: { fontWeight: "600", fontSize: 17, lineHeight: 23 },
  body: { fontWeight: "400", fontSize: 17, lineHeight: 24 },
  bodyMedium: { fontWeight: "500", fontSize: 17, lineHeight: 24 },
  secondary: { fontWeight: "400", fontSize: 15, lineHeight: 21 },
  secondaryMedium: { fontWeight: "500", fontSize: 15, lineHeight: 21 },
  caption: { fontWeight: "400", fontSize: 13, lineHeight: 18 },
  captionMedium: { fontWeight: "500", fontSize: 13, lineHeight: 18 },
  action: { fontWeight: "600", fontSize: 17, lineHeight: 24 },
  /**
   * Long Markdown in a task's column: a reading measure a point under iOS body
   * with a looser line, so a reply reads as prose rather than as a dense block.
   */
  reading: { fontWeight: "400", fontSize: 16, lineHeight: 23 },
  /** Words in a chat bubble: the reading size, on the tighter line a bubble wants. */
  bubble: { fontWeight: "400", fontSize: 16, lineHeight: 21 },
} as const;

/** The smallest a control may be, in points, whatever it contains. */
export const touchTarget = 44;

/** How far a task group's tasks stand in from the rest of the list, wherever tasks are listed. */
export const groupIndent = space[16];

/**
 * The height of a docked bar at rest — the composer's capsule, a floating
 * toolbar. It equals `touchTarget` because the bar *is* the control at that
 * moment, and it is named separately because it grows: the composer's field
 * takes more lines and its pills appear, and what must not change is the
 * height it returns to.
 */
export const barHeight = 44;

/**
 * A pill inside a bar: the model chip, the access chip, a workspace filter.
 * Below the touch target on purpose — a pill is a passenger in a bar that is
 * already 44 points tall, so the row gives it the hit area its own height does
 * not, through `hitSlop` rather than through padding that would swell the bar.
 */
export const pillHeight = 32;

/**
 * The composer bar's corner: half its 48-point capsule, and the send circle's
 * radius plus the glass around it, so the bar grows without its corners changing.
 */
export const barRadius = 24;

/**
 * The composer's shelf: what a message carries beside its words, one row inside
 * the bar. Every corner is concentric with the bar's — a piece's radius is the
 * bar's minus the inset, a well's is the piece's minus the well's own inset.
 * With places alone a piece is a 32-point line (a pill, given its hit area by
 * `hitSlop`); with any photo or file every piece is a 56-point tile.
 */
export const shelf = {
  inset: space[8],
  gap: space[8],
  tile: 56,
  line: pillHeight,
  well: 40,
  radius: barRadius - space[8],
  wellRadius: 8,
  badge: 20,
  cardMinWidth: 136,
  cardMaxWidth: 216,
} as const;

/** The width of a control's edge: see `color.lineControl`. */
export const controlBorderWidth = 1;

const light = "#ffffff";
const shade = "#000000";

/** sRGB, like the web's color-mix: changing the palette changes every material. */
export function mix(from: string, toward: string, weight: number): string {
  return `#${[1, 3, 5]
    .map((offset) =>
      Math.round(
        Number.parseInt(from.slice(offset, offset + 2), 16) * (1 - weight) +
          Number.parseInt(toward.slice(offset, offset + 2), 16) * weight,
      )
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function alpha(hex: string, opacity: number): string {
  return `rgba(${[1, 3, 5].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16)).join(", ")}, ${opacity})`;
}

// RN's InsetBoxShadowDrawable requires API 29; the app also runs on API 24–28.
// There the same light occupies the top border, without adding a view per card.
const insetLight = Platform.OS !== "android" || Number(Platform.Version) >= 29;
const floatSpread = -16;
export const floatShadowInset = 8;
const floatLift: BoxShadowValue[] =
  Platform.OS === "android" && Number(Platform.Version) < 28
    ? []
    : [
        {
          offsetX: 0,
          offsetY: 12,
          blurRadius: 32,
          spreadDistance: floatSpread,
          color: alpha(shade, 0.6),
        },
      ];

function topLight(edge: string): BoxShadowValue[] {
  return insetLight ? [{ offsetX: 0, offsetY: 1, blurRadius: 0, color: edge, inset: true }] : [];
}

function surface(fill: string, rim: string, edge: string, sheen = alpha(light, 0.035)): ViewStyle {
  return {
    backgroundColor: fill,
    backgroundImage: `linear-gradient(${sheen}, ${alpha(light, 0)})`,
    borderColor: rim,
    borderWidth: controlBorderWidth,
    boxShadow: topLight(edge),
    ...(!insetLight && { borderTopColor: edge }),
  };
}

export const plateFill = mix(color.background, light, 0.05);
const plateHover = mix(color.background, light, 0.08);
const plate = {
  ...surface(plateFill, color.line, alpha(light, 0.07)),
  ...(!insetLight && { borderTopColor: color.lineHover }),
};
const accentRim = mix(color.ember, color.inkOnEmber, 0.24);

/**
 * Opaque reading surfaces; only GlassSurface may replace float with Liquid Glass.
 * Full-point rims belong to surfaces, hairlines only to the separators within.
 * These weights match the web Material block; native typography and targets keep
 * their own scale. Press removes the top light without growing a shadow.
 */
export const material = {
  quiet: { backgroundColor: alpha(light, 0.05) },
  plate,
  control: {
    ...plate,
    borderColor: color.lineControl,
    ...(!insetLight && { borderTopColor: alpha(light, 0.4) }),
  },
  selected: { ...plate, backgroundColor: plateHover, borderColor: color.lineStrong },
  /**
   * A control standing on a raised surface — a sheet's chips: a step lighter than the sheet, lit
   * from above with a soft rim, as the system's glass buttons beside it are. Filled, not
   * outlined: on a sheet an outline reads as a drawing of a button.
   */
  raised: surface(
    mix(color.surfaceElevated, light, 0.075),
    alpha(light, 0.06),
    alpha(light, 0.12),
    alpha(light, 0.05),
  ),
  raisedPressed: {
    backgroundColor: mix(color.surfaceElevated, light, 0.13),
    boxShadow: [],
    transform: [{ scale: 0.97 }],
  },
  /** Somewhere to type on a raised surface: a filled well with no rim, as the system's own. */
  well: { backgroundColor: mix(color.surfaceElevated, light, 0.07) },
  /**
   * The one choice that is on in a row of choices — a filter chip, an agent being browsed: a
   * light, raised key, lit from above and set down on the surface by a short shadow. Never the
   * accent, which belongs to the choice in force.
   */
  chosen: {
    ...surface(color.text, alpha(shade, 0.28), alpha(light, 0.9), alpha(light, 0.7)),
    boxShadow: [
      ...topLight(alpha(light, 0.9)),
      { offsetX: 0, offsetY: 1, blurRadius: 3, color: alpha(shade, 0.5) },
    ],
  },
  float: {
    ...plate,
    backgroundColor: color.surfaceElevated,
    boxShadow: [...topLight(alpha(light, 0.07)), ...floatLift],
  },
  /**
   * A person's own message: the plate on its own opaque fill, so their words are the raised
   * thing in a thread. An agent's bubble stays flat, a mark and not a surface with an edge.
   */
  bubble: { ...plate, backgroundColor: color.bubble },
  /**
   * `float`'s lift for a clipped surface, which casts none: a bare view
   * `floatShadowInset` inside it casts the same shadow, and stays hidden under it.
   */
  floatShadow: {
    boxShadow: floatLift.map((lift) => ({
      ...lift,
      spreadDistance: floatSpread + floatShadowInset,
    })),
  },
  accent: surface(color.ember, accentRim, alpha(light, 0.5), alpha(light, 0.16)),
  /**
   * A mark in its own colour — a profile's disc, the agent orb — lit like the
   * accent. Its colour is the person's, so the rim deepens whatever hue is
   * there; the caller supplies the fill and the shape.
   */
  mark: {
    backgroundImage: `linear-gradient(${alpha(light, 0.18)}, ${alpha(light, 0)} 70%)`,
    ...(insetLight
      ? {
          boxShadow: [
            ...topLight(alpha(light, 0.24)),
            {
              offsetX: 0,
              offsetY: 0,
              blurRadius: 0,
              spreadDistance: 1,
              color: alpha(shade, 0.22),
              inset: true,
            },
          ],
        }
      : {
          borderColor: alpha(shade, 0.22),
          borderTopColor: alpha(light, 0.24),
          borderWidth: controlBorderWidth,
        }),
  },
  destructive: surface(
    color.red,
    mix(color.red, color.inkOnEmber, 0.24),
    alpha(light, 0.5),
    alpha(light, 0.16),
  ),
  attention: surface(plateFill, alpha(color.ember, 0.26), alpha(color.ember, 0.3)),
  attentionPressed: {
    backgroundColor: plateHover,
    borderTopColor: alpha(color.ember, 0.26),
    boxShadow: [],
    transform: [{ scale: 0.97 }],
  },
  platePressed: {
    backgroundColor: plateHover,
    borderTopColor: undefined,
    boxShadow: [],
    transform: [{ scale: 0.97 }],
  },
  accentPressed: {
    backgroundColor: color.emberBright,
    borderTopColor: accentRim,
    boxShadow: [],
    transform: [{ scale: 0.97 }],
  },
  floatPressed: {
    backgroundColor: mix(color.surfaceElevated, light, 0.05),
    borderTopColor: undefined,
    boxShadow: floatLift,
    transform: [{ scale: 0.97 }],
  },
} satisfies Record<string, ViewStyle>;

/**
 * How far Dynamic Type may grow text inside a fixed-height control before the
 * control would clip it. Body text carries no cap at all.
 */
export const controlFontScaleLimit = 1.6;

/**
 * How far a display heading may grow. iOS grows its own large titles far less than body text
 * at the largest sizes; uncapped, a 28-point heading at the largest size runs past the
 * composer at the foot of the screen. A search result stops here too, where a few still stand over
 * the keyboard. Body text carries no cap at all.
 */
export const displayFontScaleLimit = 2;

/**
 * How far Home's question in the display face may grow: iOS's own large titles barely grow, and
 * the question is a title, not a sentence to read. Past this it would push the stage off a phone.
 */
export const heroFontScaleLimit = 1.35;

/**
 * The same limit for a SwiftUI title (`dynamicTypeSize({ max })`): the Dynamic Type size whose
 * text is about twice the default, as `displayFontScaleLimit` is.
 */
export const displayDynamicTypeLimit = "accessibility2";

/**
 * How far a one-word status may grow beside a row's mark: as large as the narrowest phone's
 * text column (320 points) still holds whole, so it moves to its own line rather than breaking
 * inside the word. Body text carries no cap at all.
 */
export const statusFontScaleLimit = 3;

/**
 * The text size from which a row stacks: its marks and controls on a line of their own, its
 * words the full width under them. Beside a mark and two controls, a column at an accessibility
 * text size is narrower than one long word, which would then break inside itself.
 */
export const stackedFontScale = 2;

/**
 * The same limit for the navigation bar, which is tighter still.
 *
 * The system's own bar does not grow its title at all, and its left and right
 * slots are a fixed width: past this, an action's label is cut rather than
 * wrapped. Native header items use the platform's own sizing instead.
 */
export const headerFontScaleLimit = 1.2;

/**
 * A Deployment's independent identity palette, kept apart from task marks.
 */
export const deploymentPaint = {
  violet: { fill: "#342d3e", ink: "#cfc4dd" },
  emerald: { fill: "#243831", ink: "#a7d6c3" },
  amber: { fill: "#453627", ink: "#e2c79c" },
  sky: { fill: "#2a3945", ink: "#b0cde3" },
  rose: { fill: "#412d32", ink: "#e0b3bd" },
  teal: { fill: "#233c3b", ink: "#a2d3d1" },
} as const;

export type DeploymentTone = keyof typeof deploymentPaint;
