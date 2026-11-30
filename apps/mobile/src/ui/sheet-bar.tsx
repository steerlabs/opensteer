import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, material, radius, space, touchTarget } from "../theme.js";
import { GlassSurface, useLiquidGlass } from "./glass.js";
import { useContentInsets } from "./pane.js";
import { AppText } from "./primitives.js";
import { Symbol } from "./symbol.js";

/**
 * A route sheet's bar, the same in every sheet on iOS and Android: the sheet's title at the
 * leading edge, with one line under it when the sheet has one (a count, a status), and one Close
 * at the trailing edge, which closes the sheet and nothing else. A sheet that commits something
 * does it with its own button in its content, never a second control here. A sheet that steps
 * inside itself puts Back to its first step before the title.
 *
 * A sheet that scrolls makes this its list's first child and holds it there
 * (`stickyHeaderIndices={[0]}`), so the list stays the sheet's own child, which iOS sizes to each
 * detent, and scrolls beneath the bar. A sheet that fits its contents holds the bar among them,
 * so it is measured with them. The bar stands below the grabber; at any text size the title
 * keeps to one line and truncates, and Close keeps its full touch target.
 */
export function SheetBar(props: {
  readonly back?: { readonly hint: string; readonly onPress: () => void };
  readonly detail?: string | null;
  readonly onClose: () => void;
  readonly title: string;
}): ReactNode {
  const insets = useContentInsets();
  return (
    <View
      style={[
        styles.bar,
        {
          paddingLeft: insets.left + (props.back === undefined ? space[16] : space[4]),
          paddingRight: insets.right + space[4],
        },
      ]}
    >
      {props.back === undefined ? null : (
        <BarButton
          hint={props.back.hint}
          icon="chevron.left"
          label="Back"
          onPress={props.back.onPress}
        />
      )}
      <View accessibilityRole="header" style={styles.title}>
        <AppText maxFontSizeMultiplier={controlFontScaleLimit} numberOfLines={1} role="title">
          {props.title}
        </AppText>
        {props.detail === undefined || props.detail === null ? null : (
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            tone="muted"
          >
            {props.detail}
          </AppText>
        )}
      </View>
      <BarButton hint="Closes this sheet" icon="xmark" label="Close" onPress={props.onClose} />
    </View>
  );
}

/** The bar's round button: glass where the system draws glass, a quiet disc elsewhere. */
function BarButton(props: {
  readonly hint: string;
  readonly icon: "chevron.left" | "xmark";
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  const glass = useLiquidGlass();
  return (
    <Pressable
      accessibilityHint={props.hint}
      accessibilityLabel={props.label}
      accessibilityRole="button"
      hitSlop={space[4]}
      onPress={props.onPress}
      style={styles.hit}
    >
      {({ pressed }) => {
        const icon = <Symbol name={props.icon} size={17} weight="semibold" />;
        return glass ? (
          <GlassSurface interactive shape="capsule" style={styles.round}>
            {icon}
          </GlassSurface>
        ) : (
          <View style={[styles.round, styles.disc, pressed && styles.pressed]}>{icon}</View>
        );
      }}
    </Pressable>
  );
}

/** The round face inside a button's touch target. */
const faceSize = 36;

const styles = StyleSheet.create({
  // The top clears iOS's grabber (5 pt tall, 5 pt from the sheet's top) whatever the bar holds.
  bar: {
    alignItems: "center",
    backgroundColor: color.surfaceElevated,
    flexDirection: "row",
    gap: space[4],
    minHeight: touchTarget + space[12],
    paddingTop: space[12],
  },
  disc: { ...material.quiet, borderRadius: radius.full },
  hit: {
    alignItems: "center",
    flexShrink: 0,
    height: touchTarget,
    justifyContent: "center",
    width: touchTarget,
  },
  pressed: { backgroundColor: material.selected.backgroundColor },
  round: { alignItems: "center", height: faceSize, justifyContent: "center", width: faceSize },
  title: { flex: 1, gap: space[2], minWidth: 0 },
});
