import { useCallback, useState, type ReactNode } from "react";
import {
  StyleSheet,
  View,
  useWindowDimensions,
  type StyleProp,
  type TextLayoutEvent,
  type ViewStyle,
} from "react-native";
import { useSafeAreaFrame } from "react-native-safe-area-context";
import { TextLines } from "../markdown/text-lines.js";
import { color } from "../theme.js";
import { useCenteredContentInsets } from "../ui/screen.js";

/** Messages' bubble, measured from its screenshots on iOS 26, in points at the default text size. */
export const bubble = {
  /** Between bubbles of one group, and between groups. */
  gap: 4,
  groupGap: 10,
  /**
   * The share of the column a bubble of words may take. Wider than Messages' 70%, as a reply here
   * is often a paragraph or more, and short of the whole, so the side a bubble is on still shows.
   */
  mineMaxWidth: "82%",
  theirsMaxWidth: "90%",
  padX: 14,
  padY: 10,
  /** On the continuous curve, which makes a one-line bubble a capsule. */
  radius: 20,
} as const;

/**
 * A hook under a flat bubble's corner, in two plain views: a turned bar in the
 * bubble's fill, then a circle of the ground over the pinch. SVG would cost a
 * native view and a parse for every bubble; these are two more rectangles.
 */
const tail = { angle: 32, drop: 4.05, height: 9, inset: 5.7, tip: 1.5, width: 16 };
const notch = { drop: 6.2, inset: 1.1, size: 11.6 };

/**
 * An edge drawn within a bubble's own outline: a plate's rim, a refusal's, a
 * waiting message's dashes. The padding gives up what the edge takes, so a
 * message keeps its size as it waits, is sent or is refused.
 */
export function bubbleEdge(width: number): ViewStyle {
  return {
    borderWidth: width,
    paddingHorizontal: bubble.padX - width,
    paddingVertical: bubble.padY - width,
  };
}

const fittedLimit = 500;
const fitted = new Map<string, number>();

/**
 * A bubble's width from its longest line, as Messages sizes it: a Text left to
 * itself takes all the width it may. Measured once per text, text size and
 * column, and kept, so a row scrolled back into view lands at its width on its
 * first frame. The column is the pane's, not the window's: beside a page the
 * same words wrap narrower than in the conversation alone.
 */
function useFit(words: string | null): {
  readonly onTextLayout: (event: TextLayoutEvent) => void;
  readonly width: number | undefined;
} {
  const { fontScale } = useWindowDimensions();
  const { width: pane } = useSafeAreaFrame();
  const { paddingLeft, paddingRight } = useCenteredContentInsets();
  const column = Math.max(0, pane - paddingLeft - paddingRight);
  const key = words === null ? null : `${fontScale}:${column}:${words}`;
  const [measured, setMeasured] = useState<{ key: string; width: number } | null>(null);
  const width = key === null ? undefined : measured?.key === key ? measured.width : fitted.get(key);
  const onTextLayout = useCallback(
    (event: TextLayoutEvent): void => {
      if (key === null) return;
      const longest = Math.ceil(Math.max(...event.nativeEvent.lines.map((line) => line.width)));
      setMeasured((current) => {
        const known = current?.key === key ? current.width : (fitted.get(key) ?? 0);
        if (longest <= known) return current;
        if (fitted.size >= fittedLimit) fitted.clear();
        fitted.set(key, longest);
        return { key, width: longest };
      });
    },
    [key],
  );
  return { onTextLayout, width };
}

/**
 * A message's shape, fitted to its words. Opensteer's is a flat `fill`, with a
 * tail on the last of a run; the reader's brings its surface in `style` and
 * points at them with a corner instead.
 */
export function Bubble(props: {
  readonly children: ReactNode;
  readonly fill?: string;
  /** The words it holds, to size it by its longest line; null where it fills its column. */
  readonly fit: string | null;
  readonly style?: StyleProp<ViewStyle>;
  readonly tail?: boolean;
}): ReactNode {
  const { onTextLayout, width } = useFit(props.fit);
  return (
    <View
      style={[
        styles.bubble,
        props.fill !== undefined && { backgroundColor: props.fill },
        width !== undefined && { width: width + bubble.padX * 2 + 1 },
        props.style,
      ]}
    >
      {props.tail === true && props.fill !== undefined ? (
        <>
          <View style={[styles.tail, { backgroundColor: props.fill }]} />
          <View style={styles.notch} />
        </>
      ) : null}
      <TextLines value={props.fit === null ? null : onTextLayout}>{props.children}</TextLines>
    </View>
  );
}

const styles = StyleSheet.create({
  bubble: {
    borderCurve: "continuous",
    borderRadius: bubble.radius,
    paddingHorizontal: bubble.padX,
    paddingVertical: bubble.padY,
  },
  notch: {
    backgroundColor: color.background,
    borderRadius: notch.size / 2,
    bottom: -notch.drop,
    height: notch.size,
    left: -notch.inset,
    position: "absolute",
    width: notch.size,
  },
  tail: {
    borderBottomLeftRadius: tail.tip,
    bottom: -tail.drop,
    height: tail.height,
    left: tail.inset,
    position: "absolute",
    transform: [{ rotate: `${-tail.angle}deg` }],
    width: tail.width,
  },
});
