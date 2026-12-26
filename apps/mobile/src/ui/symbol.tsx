import {
  isProductIcon,
  productIconPaths,
  type ProductIconName,
} from "@opensteer/shared/productIcons";
import { SymbolView } from "expo-symbols";
import type { ReactNode } from "react";
import { StyleSheet, Text } from "react-native";
import Svg, { Path } from "react-native-svg";
import { androidMaterialSymbol } from "./symbol-android.js";
import { symbolArt } from "./symbol-art.js";
import { color } from "../theme.js";

/**
 * One glyph, in the platform's own hand where the platform has one.
 *
 * iOS draws the SF Symbol, which is the system's own icon set: weighted and
 * optically sized with the text beside it, and what makes a control read as
 * the operating system's rather than as a picture drawn inside the app.
 * Android draws the Material Symbol of the same meaning
 * (`symbol-android.ts`), from the font `expo-symbols` bundles, so its glyphs
 * are the platform's own rather than characters the device font may not have.
 * A name with web stroke art (`symbol-art.ts`) keeps that art on Android, so a
 * reference chip matches the composer that draws the same paths. The stroke
 * art or character below is also the answer on an iOS version that never
 * shipped the symbol being asked for.
 *
 * The allowed names are a closed union rather than every SF Symbol, because a
 * name that is only a string is a name nobody has drawn a fallback for:
 * adding one here adds both halves at once.
 */

export type SFSymbolName =
  | "123.rectangle"
  | "archivebox"
  | "arrow.clockwise"
  | "arrow.down"
  | "arrow.down.circle"
  | "arrow.down.backward.circle"
  | "arrow.left"
  | "arrow.right"
  | "arrow.triangle.2.circlepath.camera"
  | "arrow.triangle.branch"
  | "arrow.turn.down.right"
  | "arrow.up"
  | "arrow.up.right"
  | "arrow.up.arrow.down"
  | "arrow.up.left.and.arrow.down.right"
  | "arrowshape.turn.up.left"
  | "asterisk"
  | "at"
  | "bell"
  | "bolt"
  | "bubble.left"
  | "bubble.left.fill"
  | "bubble.left.and.bubble.right"
  | "calendar"
  | "camera"
  | "checklist"
  | "circle"
  | "checkmark"
  | "checkmark.circle"
  | "checkmark.circle.fill"
  | "checkmark.square.fill"
  | "chevron.down"
  | "chevron.left"
  | "chevron.right"
  | "chevron.up"
  | "circle.dotted"
  | "clock"
  | "clock.arrow.circlepath"
  | "cloud"
  | "cpu"
  | "desktopcomputer"
  | "doc"
  | "doc.text"
  | "ellipsis"
  | "exclamationmark.circle"
  | "exclamationmark.triangle.fill"
  | "eye"
  | "folder"
  | "gearshape"
  | "globe"
  | "hand.raised"
  | "hifispeaker"
  | "icloud.slash"
  | "house"
  | "house.fill"
  | "key"
  | "keyboard"
  | "laptopcomputer"
  | "laptopcomputer.and.iphone"
  | "lightbulb"
  | "line.3.horizontal"
  | "line.3.horizontal.decrease"
  | "link"
  | "list.bullet"
  | "location.fill"
  | "lock"
  | "lock.open"
  | "mic"
  | "mic.slash"
  | "moon"
  | "number"
  | "paperclip"
  | "macmini"
  | "magnifyingglass"
  | "pause"
  | "pencil"
  | "person"
  | "person.2"
  | "person.3"
  | "person.badge.plus"
  | "person.crop.circle"
  | "person.crop.circle.badge.exclamationmark"
  | "photo"
  | "pin"
  | "pin.slash"
  | "play"
  | "plus"
  | "power"
  | "powerplug"
  | "puzzlepiece.extension"
  | "qrcode.viewfinder"
  | "questionmark.circle"
  | "rectangle.on.rectangle"
  | "rectangle.portrait.and.arrow.right"
  | "repeat"
  | "safari"
  | "server.rack"
  | "shield"
  | "sidebar.left"
  | "smartphone"
  | "sparkles"
  | "square"
  | "square.grid.2x2"
  | "square.on.square"
  | "square.fill.on.square.fill"
  | "square.and.arrow.up"
  | "square.and.pencil"
  | "stop.circle"
  | "stop.fill"
  | "tablecells"
  | "terminal"
  | "text.append"
  | "text.quote"
  | "trash"
  | "tv"
  | "waveform"
  | "waveform.path.ecg"
  | "wifi.slash"
  | "xmark";

/** Only system names may be passed on to the native symbol lookup. */
export type SymbolName = SFSymbolName | ProductIconName;
export type SymbolWeightName = "regular" | "medium" | "semibold" | "bold";

export function Symbol(props: {
  /**
   * What a screen reader says. Without one the glyph is decoration — the
   * control or label beside it already carries the meaning — and it is hidden
   * rather than read out as its symbol name.
   */
  readonly accessibilityLabel?: string;
  readonly name: SymbolName;
  readonly size?: number;
  readonly tint?: string;
  readonly weight?: SymbolWeightName;
}): ReactNode {
  const size = props.size ?? 17;
  const tint = props.tint ?? color.text;
  const weight = props.weight ?? "regular";
  const label = props.accessibilityLabel;
  const appearance = { label, size, tint, weight };
  if (isProductIcon(props.name)) return <Art art={productIconPaths[props.name]} {...appearance} />;
  const art = symbolArt[props.name];

  return (
    <SymbolView
      {...accessibility(label)}
      // The fallback replaces the whole view where there are no SF Symbols and
      // takes none of these props with it, so it carries its own size, colour
      // and accessibility rather than inheriting them.
      fallback={
        art === undefined ? (
          <Glyph name={props.name} {...appearance} />
        ) : (
          <Art art={art} filled={props.name === "bubble.left.fill"} {...appearance} />
        )
      }
      // iOS reads `ios` exactly as it read the bare name. Android draws the
      // Material Symbol, or the stroke art where the composer draws the same.
      name={
        art === undefined
          ? { ios: props.name, android: androidMaterialSymbol[props.name] }
          : { ios: props.name }
      }
      size={size}
      tintColor={tint}
      weight={weight}
    />
  );
}

/**
 * The same meaning as one character of the system font.
 *
 * A glyph is a graphic sized to the slot it sits in, not text anyone reads, so
 * it does not grow with Dynamic Type: the fixed-height control around it would
 * clip it, and the label beside it grows instead.
 */
function Glyph(props: {
  readonly label: string | undefined;
  readonly name: SFSymbolName;
  readonly size: number;
  readonly tint: string;
  readonly weight: SymbolWeightName;
}): ReactNode {
  return (
    <Text
      {...accessibility(props.label)}
      allowFontScaling={false}
      style={[
        styles.glyph,
        {
          color: props.tint,
          fontSize: props.size,
          fontWeight: glyphWeight[props.weight],
          lineHeight: props.size,
          width: props.size,
        },
      ]}
    >
      {glyph[props.name]}
    </Text>
  );
}

/** The glyph drawn in strokes, where a character would read as a box or an emoji. */
function Art(props: {
  readonly art: string;
  readonly filled?: boolean;
  readonly label: string | undefined;
  readonly size: number;
  readonly tint: string;
  readonly weight: SymbolWeightName;
}): ReactNode {
  return (
    <Svg
      {...accessibility(props.label)}
      fill={props.filled ? props.tint : "none"}
      height={props.size}
      stroke={props.tint}
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth={artStroke[props.weight]}
      viewBox="0 0 24 24"
      width={props.size}
    >
      <Path d={props.art} />
    </Svg>
  );
}

function accessibility(label: string | undefined): {
  readonly accessibilityElementsHidden?: boolean;
  readonly accessibilityLabel?: string;
  readonly accessibilityRole?: "image";
  readonly importantForAccessibility?: "no-hide-descendants";
} {
  if (label === undefined) {
    return { accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" };
  }
  return { accessibilityLabel: label, accessibilityRole: "image" };
}

/**
 * One character per name, taken from the ranges Android's own font fallback
 * covers, so a phone without SF Symbols draws the mark rather than a box.
 */
const glyph: Record<SFSymbolName, string> = {
  "123.rectangle": "#",
  archivebox: "▭",
  "arrow.clockwise": "↻",
  "arrow.down": "↓",
  "arrow.down.circle": "⇩",
  "arrow.down.backward.circle": "↙",
  "arrow.left": "←",
  "arrow.right": "→",
  "arrow.triangle.2.circlepath.camera": "⟲",
  "arrow.triangle.branch": "⑂",
  "arrow.turn.down.right": "↳",
  "arrow.up": "↑",
  "arrow.up.right": "↗",
  "arrow.up.arrow.down": "⇅",
  "arrow.up.left.and.arrow.down.right": "⤢",
  "arrowshape.turn.up.left": "↩\uFE0E",
  asterisk: "✱",
  at: "@",
  bell: "◔",
  bolt: "ϟ",
  "bubble.left": "✉\uFE0E",
  "bubble.left.fill": "✉\uFE0E",
  "bubble.left.and.bubble.right": "◌",
  calendar: "▦",
  camera: "◙",
  checklist: "☑︎",
  circle: "○",
  checkmark: "✓",
  "checkmark.circle": "✓",
  "checkmark.circle.fill": "✔",
  "checkmark.square.fill": "☑",
  "chevron.down": "▾",
  "chevron.left": "◂",
  "chevron.right": "▸",
  "chevron.up": "▴",
  "circle.dotted": "◌",
  clock: "◷",
  "clock.arrow.circlepath": "↺",
  cloud: "☁",
  cpu: "▣",
  desktopcomputer: "▭",
  doc: "▯",
  "doc.text": "▤",
  ellipsis: "…",
  "exclamationmark.circle": "!",
  "exclamationmark.triangle.fill": "⚠",
  eye: "◉",
  folder: "▭",
  gearshape: "⚙",
  globe: "◍",
  "hand.raised": "✋\uFE0E",
  hifispeaker: "♫",
  "icloud.slash": "⊘",
  house: "⌂",
  "house.fill": "⌂",
  key: "⚷",
  keyboard: "⌨",
  laptopcomputer: "⌨",
  "laptopcomputer.and.iphone": "⌨",
  lightbulb: "✱",
  "line.3.horizontal": "☰",
  "line.3.horizontal.decrease": "≡",
  link: "⚭",
  "list.bullet": "≔",
  "location.fill": "➤",
  lock: "⚿",
  "lock.open": "🔓\uFE0E",
  mic: "♩",
  "mic.slash": "⊘",
  moon: "☾",
  number: "#",
  paperclip: "⌇",
  macmini: "▬",
  magnifyingglass: "⌕",
  pause: "⏸\uFE0E",
  pencil: "✎",
  person: "♙",
  "person.2": "☺︎",
  "person.3": "☷",
  "person.badge.plus": "⊕",
  "person.crop.circle": "☻",
  "person.crop.circle.badge.exclamationmark": "☻",
  photo: "▨",
  pin: "⚲",
  "pin.slash": "⊘",
  play: "▶\uFE0E",
  plus: "+",
  power: "⏻",
  powerplug: "⌁",
  "puzzlepiece.extension": "⧉",
  "qrcode.viewfinder": "⌗",
  "questionmark.circle": "?",
  "rectangle.on.rectangle": "❐",
  "rectangle.portrait.and.arrow.right": "⇥",
  repeat: "↻",
  safari: "◉",
  "server.rack": "☰",
  shield: "⛉",
  "sidebar.left": "◧",
  smartphone: "▯",
  sparkles: "✦",
  square: "□",
  "square.grid.2x2": "⊞",
  "square.on.square": "❐",
  "square.fill.on.square.fill": "❐",
  "square.and.arrow.up": "⇧",
  "square.and.pencil": "✎",
  "stop.circle": "◼",
  "stop.fill": "■",
  tablecells: "⊞",
  terminal: "›",
  "text.append": "≡",
  "text.quote": "❝",
  trash: "⌫",
  tv: "⊡",
  waveform: "⦀",
  "waveform.path.ecg": "∿",
  "wifi.slash": "⊘",
  xmark: "✕",
};

const artStroke: Record<SymbolWeightName, number> = {
  bold: 2.4,
  medium: 2,
  regular: 1.8,
  semibold: 2.2,
};

const glyphWeight: Record<SymbolWeightName, "400" | "500" | "600" | "700"> = {
  bold: "700",
  medium: "500",
  regular: "400",
  semibold: "600",
};

const styles = StyleSheet.create({
  glyph: { textAlign: "center" },
});
