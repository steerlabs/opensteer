import { collectComposerTokens, type ComposerEditorHandle } from "@opensteer/client/references";
import { useMemo, type ReactNode, type RefObject } from "react";
import { Pressable, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { useBottomBar } from "../shell/bottom-bar.js";
import { useTabDockKeptWidth, useTabDockYield } from "../shell/tab-dock-room.js";
import { color, controlFontScaleLimit, space, touchTarget, type } from "../theme.js";
import { ComposerEditor, type ComposerEditorProps } from "../ui/composer-editor.js";
import { composerLaneHeight } from "./composer-bar.js";

/** Both composers make the same tradeoff between typing space and controls at rest. */
export function useComposerRoom(tabDock: boolean, inUse: boolean, header = 0) {
  const { fontScale, height } = useWindowDimensions();
  const bar = useBottomBar();
  const kept = useTabDockKeptWidth(tabDock);
  useTabDockYield(tabDock && inUse);
  return {
    compact: kept > 0,
    /** How high a card over the resting bar may be, to end under the page's own bar. */
    card: height - header - bar.bottom - bar.height - 2 * space[8],
    fits: (trailing: number) => restLaneFits(bar.width - kept, fontScale, trailing),
  };
}

/** Keep one native editor and its selection through every change in the row's width. */
export function ComposerField({
  open,
  inputRef,
  onPress,
  onTouchStart,
  ...editor
}: Omit<ComposerEditorProps, "ref" | "maxHeight" | "paddingVertical" | "style"> & {
  readonly open: boolean;
  readonly inputRef: RefObject<ComposerEditorHandle | null>;
  readonly onPress: () => void;
  readonly onTouchStart?: () => void;
}): ReactNode {
  const { fontScale, height } = useWindowDimensions();
  const lineHeight = type.body.lineHeight * Math.min(fontScale, controlFontScaleLimit);
  // Six lines, or fewer where they would take over a small screen: past a fifth of it, a long
  // draft over the keyboard pushes what the task asks up under the bar.
  const lines = open ? Math.min(6, Math.max(2, Math.floor(height / 5 / lineHeight))) : 1;
  const words = useMemo(() => (open ? "" : firstLine(editor.value)), [open, editor.value]);
  // At rest one line says it all: the draft's first, or the invitation, whole or cut short, where
  // the editor would wrap either out of the line at a large text size.
  const restLine = open ? "" : words || (editor.placeholder ?? "");
  return (
    <Pressable
      accessible={false}
      onPress={onPress}
      onTouchStart={onTouchStart}
      style={[styles.lane, !open && styles.laneRest]}
    >
      {restLine === "" ? null : (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          pointerEvents="none"
          style={styles.restLine}
          testID="composer-rest-line"
        >
          <Text
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            style={[styles.restWords, words === "" && styles.restInvitation]}
          >
            {restLine}
          </Text>
        </View>
      )}
      <ComposerEditor
        {...editor}
        ref={inputRef}
        maxHeight={lineHeight * lines + space[6] * 2}
        paddingVertical={space[6]}
        {...(restLine === "" ? {} : { style: styles.fieldUnder })}
      />
    </Pressable>
  );
}

/**
 * The draft as the resting capsule says it: its first line with words in it, a reference by its
 * own name rather than its link.
 */
function firstLine(text: string): string {
  let named = text;
  for (const token of [...collectComposerTokens(text, { commitTrailing: true })].reverse())
    named = named.slice(0, token.start) + token.label + named.slice(token.end);
  return (
    named
      .split("\n")
      .find((line) => line.trim() !== "")
      ?.trim() ?? ""
  );
}

/** The glass between the resting capsule's rim and its controls. */
const restInset = 2;

/**
 * Whether the resting capsule, `width` wide, keeps room for about seven characters of its words
 * beside the `+` and `trailing` controls after them: short of that, the circle waits for the bar
 * to open and the words keep their room.
 */
function restLaneFits(width: number, fontScale: number, trailing: number): boolean {
  const lane = width - 2 * restInset - touchTarget * (1 + trailing);
  return lane >= 7 * type.body.fontSize * 0.55 * Math.min(fontScale, controlFontScaleLimit);
}

const styles = StyleSheet.create({
  // Unseen under the line, but not zero: a screen reader finds no field in a view with no opacity.
  fieldUnder: { opacity: 0.011 },
  lane: { flex: 1, justifyContent: "center", minHeight: composerLaneHeight },
  laneRest: { height: composerLaneHeight, overflow: "hidden" },
  restLine: {
    bottom: 0,
    justifyContent: "center",
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  restInvitation: { color: color.muted },
  restWords: { ...type.body, color: color.text },
});
