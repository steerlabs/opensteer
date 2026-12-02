import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import * as ReactNative from "react-native";
import {
  StyleSheet,
  View,
  type LayoutChangeEvent,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  type ScrollViewInstance,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import { color } from "../theme.js";

/**
 * Soft native GPU gradient mask at the top or bottom edge of a bounded scroll
 * region, signalling clipped content without hard cutoffs or extra SVG views.
 */
export function EdgeFade(props: {
  readonly edge: "top" | "bottom";
  readonly height?: number;
  readonly tint?: string;
}): ReactNode {
  const height = props.height ?? 20;
  const tint = props.tint ?? color.background;
  return (
    <View
      pointerEvents="none"
      style={[
        styles.fade,
        props.edge === "top" ? styles.top : styles.bottom,
        {
          backgroundImage:
            props.edge === "top"
              ? `linear-gradient(to bottom, ${tint}, transparent)`
              : `linear-gradient(to top, ${tint}, transparent)`,
          height,
        },
      ]}
    />
  );
}

/**
 * Bounded nested scroll region for expanded trace groups and thinking prose.
 * Dynamically reveals top/bottom edge fades only when content overflows in that
 * direction, and optionally auto-follows the tail while streaming.
 */
export function BoundedScroll(props: {
  readonly children: ReactNode;
  readonly contentContainerStyle?: StyleProp<ViewStyle>;
  readonly fadeTint?: string;
  readonly followLive?: boolean;
  readonly maxHeight: number;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  const scrollRef = useRef<ScrollViewInstance>(null);
  const followingRef = useRef(true);
  const viewportHeight = useRef(0);
  const contentHeight = useRef(0);
  const scrollOffset = useRef(0);
  const [fades, setFades] = useState({ bottom: false, top: false });

  const syncFades = useCallback(() => {
    const distanceFromBottom =
      contentHeight.current - viewportHeight.current - scrollOffset.current;
    followingRef.current = distanceFromBottom <= 8;
    const top = scrollOffset.current > 2;
    const bottom = distanceFromBottom > 2;
    setFades((current) =>
      current.top === top && current.bottom === bottom ? current : { bottom, top },
    );
  }, []);

  const handleLayout = useCallback(
    (event: LayoutChangeEvent) => {
      viewportHeight.current = event.nativeEvent.layout.height;
      syncFades();
    },
    [syncFades],
  );

  const handleContentSize = useCallback(
    (_width: number, height: number) => {
      contentHeight.current = height;
      if (props.followLive === true && followingRef.current && height > viewportHeight.current) {
        scrollRef.current?.scrollToEnd({ animated: false });
        scrollOffset.current = Math.max(0, height - viewportHeight.current);
      }
      syncFades();
    },
    [props.followLive, syncFades],
  );

  const handleScroll = useCallback(
    (event: NativeSyntheticEvent<NativeScrollEvent>) => {
      const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
      scrollOffset.current = contentOffset.y;
      contentHeight.current = contentSize.height;
      viewportHeight.current = layoutMeasurement.height;
      syncFades();
    },
    [syncFades],
  );

  useEffect(() => {
    if (props.followLive !== true) return;
    followingRef.current = true;
  }, [props.followLive]);

  // Unit tests with minimal `react-native` mocks may omit `ScrollView`.
  const ScrollComponent =
    "ScrollView" in ReactNative && ReactNative.ScrollView !== undefined
      ? ReactNative.ScrollView
      : null;
  if (ScrollComponent === null) {
    return (
      <View style={[styles.container, props.style, { maxHeight: props.maxHeight }]}>
        {props.children}
      </View>
    );
  }

  return (
    <View style={[styles.container, props.style]}>
      <ScrollComponent
        contentContainerStyle={props.contentContainerStyle}
        nestedScrollEnabled
        onContentSizeChange={handleContentSize}
        onLayout={handleLayout}
        onScroll={handleScroll}
        ref={scrollRef}
        scrollEventThrottle={16}
        showsVerticalScrollIndicator={false}
        style={{ maxHeight: props.maxHeight }}
      >
        {props.children}
      </ScrollComponent>
      {fades.top ? (
        <EdgeFade edge="top" {...(props.fadeTint ? { tint: props.fadeTint } : {})} />
      ) : null}
      {fades.bottom ? (
        <EdgeFade edge="bottom" {...(props.fadeTint ? { tint: props.fadeTint } : {})} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  bottom: { bottom: 0 },
  container: { position: "relative" },
  fade: { left: 0, position: "absolute", right: 0 },
  top: { top: 0 },
});
