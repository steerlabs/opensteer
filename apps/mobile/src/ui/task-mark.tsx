import { defaultTaskSymbol } from "@opensteer/core";
import {
  contactInitial,
  markColorPaint,
  type TaskMark as TaskMarkValue,
} from "@opensteer/client/host";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, radius, type } from "../theme.js";
import { IconGlyph } from "./icon-glyph.js";
import { AppText } from "./primitives.js";

/**
 * A task's subject, independent of its state or unread status: a
 * tile tinted with the task's colour under its symbol, and a neutral tile when
 * colour is missing. Unnamed tasks show the default symbol. The web's
 * `.task-mark` draws the same tile at the same sizes.
 */
export function TaskMark(props: {
  readonly mark: TaskMarkValue;
  readonly size?: 16 | 20 | 22;
  readonly quiet?: boolean;
}): ReactNode {
  const size = props.size ?? 20;
  const { icon } = props.mark;
  const paint = props.mark.color === null ? null : markColorPaint[props.mark.color];
  const tile = tiles[size];
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.tile,
        {
          backgroundColor: paint?.wash ?? color.surfaceRaised,
          borderRadius: tile.radius,
          height: size,
          width: size,
        },
        props.quiet ? styles.quiet : null,
      ]}
    >
      <IconGlyph
        color={paint?.glyph ?? color.muted}
        icon={icon ?? defaultTaskSymbol}
        size={tile.glyph}
        strokeWidth={tile.stroke}
      />
    </View>
  );
}

/**
 * Whoever a chat is with, round where a task is a tile: the initial of its name, or the symbol
 * someone gave it. The web's `.contact-avatar` draws the same.
 */
export function ContactAvatar(props: {
  readonly mark: TaskMarkValue;
  readonly name: string;
  readonly size: 20 | 26 | 72;
}): ReactNode {
  const { size } = props;
  const symbol = props.mark.icon === defaultTaskSymbol ? null : props.mark.icon;
  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.contact, { height: size, width: size }]}
    >
      {symbol ? (
        <IconGlyph color={color.inkOnEmber} icon={symbol} size={size / 2} strokeWidth={2} />
      ) : (
        <AppText
          maxFontSizeMultiplier={1}
          style={[styles.initial, { fontSize: size * 0.48, lineHeight: size * 0.64 }]}
        >
          {contactInitial(props.name)}
        </AppText>
      )}
    </View>
  );
}

/** About 1.4pt of stroke at every size, so the smallest glyph does not thin out. */
const tiles = {
  16: { glyph: 11, radius: 5, stroke: 3 },
  20: { glyph: 14, radius: 6, stroke: 2.4 },
  22: { glyph: 15, radius: 7, stroke: 2.25 },
} as const;

const styles = StyleSheet.create({
  contact: {
    alignItems: "center",
    backgroundColor: color.ember,
    borderRadius: radius.full,
    justifyContent: "center",
  },
  initial: {
    color: color.inkOnEmber,
    fontFamily: type.hero.fontFamily,
    fontWeight: type.hero.fontWeight,
  },
  quiet: { opacity: 0.6 },
  tile: {
    alignItems: "center",
    borderColor: color.line,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
});
