import React, { type ComponentRef, type Ref } from "react";
import { Platform, StyleSheet, Text, type TextProps, type TextStyle } from "react-native";
import { getNativeSelectableTextComponents } from "./native-components";
import { flattenStyles } from "./util";

const TextAncestorContext = React.createContext<[boolean, TextStyle]>([false, {}]);

/** True when rendered inside a native iOS `SelectableText` host so nested text emits runs. */
export function useInSelectableText(): boolean {
  return React.useContext(TextAncestorContext)[0];
}

export type SelectableTextProps = Omit<TextProps, "onTextLayout" | "onPress" | "onLongPress"> & {
  readonly nativeTextRef?: Ref<ComponentRef<typeof Text>>;
  readonly onSelectionChange?: (event: {
    nativeEvent: { target: number; start: number; end: number };
  }) => void;
};

/**
 * Word- and character-selectable text. On iOS this renders a read-only Fabric
 * `UITextView` (native selection handles, loupe, Select All, Copy); on Android
 * React Native's `<Text selectable>` already uses `TextView.setTextIsSelectable`.
 */
export function SelectableText({
  style,
  children,
  nativeTextRef,
  selectable = true,
  allowFontScaling = true,
  maxFontSizeMultiplier,
  numberOfLines,
  ellipsizeMode,
  selectionColor,
  onSelectionChange,
  ...props
}: SelectableTextProps) {
  const [isAncestor, rootStyle] = React.useContext(TextAncestorContext);
  const nativeComponents = Platform.OS === "ios" ? getNativeSelectableTextComponents() : null;
  const flattenedStyle = React.useMemo(
    () => (nativeComponents !== null ? flattenStyles(rootStyle, style) : null),
    [nativeComponents, rootStyle, style],
  );
  const contextValue = React.useMemo<[boolean, TextStyle]>(
    () => [true, nativeComponents !== null ? (StyleSheet.flatten([rootStyle, style]) ?? {}) : {}],
    [nativeComponents, rootStyle, style],
  );

  if (nativeComponents === null || flattenedStyle === null || (!isAncestor && !selectable)) {
    return (
      <Text
        ref={nativeTextRef}
        allowFontScaling={allowFontScaling}
        ellipsizeMode={ellipsizeMode}
        maxFontSizeMultiplier={maxFontSizeMultiplier}
        numberOfLines={numberOfLines}
        selectable={selectable}
        selectionColor={selectionColor}
        style={style}
        {...props}
      >
        {children}
      </Text>
    );
  }

  const { Host, Run } = nativeComponents;
  const runProps = {
    backgroundColor: flattenedStyle.backgroundColor,
    fontWeight: flattenedStyle.fontWeight,
    shadowOffset: flattenedStyle.shadowOffset,
    textDecorationLine: flattenedStyle.textDecorationLine,
    ...(flattenedStyle.color === undefined ? {} : { color: flattenedStyle.color }),
    ...(flattenedStyle.fontFamily === undefined ? {} : { fontFamily: flattenedStyle.fontFamily }),
    ...(flattenedStyle.fontSize === undefined ? {} : { fontSize: flattenedStyle.fontSize }),
    ...(flattenedStyle.fontStyle === undefined ? {} : { fontStyle: flattenedStyle.fontStyle }),
    ...(flattenedStyle.letterSpacing === undefined
      ? {}
      : { letterSpacing: flattenedStyle.letterSpacing }),
    ...(flattenedStyle.lineHeight === undefined ? {} : { lineHeight: flattenedStyle.lineHeight }),
    ...(flattenedStyle.textAlign === undefined ? {} : { textAlign: flattenedStyle.textAlign }),
    ...(flattenedStyle.textDecorationColor === undefined
      ? {}
      : { textDecorationColor: flattenedStyle.textDecorationColor }),
    ...(flattenedStyle.textDecorationStyle === undefined
      ? {}
      : { textDecorationStyle: flattenedStyle.textDecorationStyle }),
    ...(flattenedStyle.textShadowRadius === undefined
      ? {}
      : { shadowRadius: flattenedStyle.textShadowRadius }),
  };

  const runs = React.Children.toArray(children).map((child, index) => {
    if (React.isValidElement(child)) return child;
    if (typeof child !== "string" && typeof child !== "number") return null;
    return <Run key={index} {...runProps} style={flattenedStyle} text={String(child)} />;
  });

  if (isAncestor) {
    return <TextAncestorContext.Provider value={contextValue}>{runs}</TextAncestorContext.Provider>;
  }

  return (
    <TextAncestorContext.Provider value={contextValue}>
      <Host
        {...props}
        allowFontScaling={allowFontScaling}
        {...(ellipsizeMode === undefined ? {} : { ellipsizeMode })}
        maxFontSizeMultiplier={maxFontSizeMultiplier ?? 0}
        {...(numberOfLines === undefined ? {} : { numberOfLines })}
        {...(onSelectionChange === undefined ? {} : { onSelectionChange })}
        selectable={selectable}
        {...(selectionColor === undefined ? {} : { selectionColor })}
        style={flattenedStyle}
      >
        {runs}
      </Host>
    </TextAncestorContext.Provider>
  );
}
