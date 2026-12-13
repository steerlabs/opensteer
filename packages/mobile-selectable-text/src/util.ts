import { I18nManager, StyleSheet, type StyleProp, type TextStyle } from "react-native";
import type { NativeFontWeight } from "./OpensteerSelectableTextRunNativeComponent";

function mergeStyleProp(style: StyleProp<TextStyle>): TextStyle {
  if (typeof StyleSheet?.flatten === "function") {
    return (StyleSheet.flatten(style) ?? {}) as TextStyle;
  }
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map((item) => mergeStyleProp(item as StyleProp<TextStyle>)));
  }
  return style && typeof style === "object" ? (style as TextStyle) : {};
}

export function flattenStyles(rootStyle: TextStyle, style: StyleProp<TextStyle>) {
  const flattenedStyle = mergeStyleProp([rootStyle, style]);
  const isRTL = I18nManager?.isRTL === true;
  const textDecorationLine = flattenedStyle.textDecorationLine;
  const textAlign =
    flattenedStyle.textAlign === "start"
      ? isRTL
        ? ("right" as const)
        : ("left" as const)
      : flattenedStyle.textAlign === "end"
        ? isRTL
          ? ("left" as const)
          : ("right" as const)
        : flattenedStyle.textAlign;

  return {
    ...flattenedStyle,
    textAlign,
    textDecorationStyle:
      flattenedStyle.textDecorationStyle === "wavy"
        ? ("solid" as const)
        : flattenedStyle.textDecorationStyle,
    textDecorationLine:
      textDecorationLine === "underline" || textDecorationLine === "line-through"
        ? textDecorationLine
        : ("none" as const),
    fontWeight: fontWeightToNativeProp(flattenedStyle.fontWeight ?? "normal"),
    backgroundColor: flattenedStyle.backgroundColor ?? "transparent",
    shadowOffset: flattenedStyle.shadowOffset ?? { width: 0, height: 0 },
  };
}

// Codegen cannot use integer enums; convert font weights to native props.
function fontWeightToNativeProp(fontWeight: TextStyle["fontWeight"]): NativeFontWeight {
  switch (fontWeight) {
    case "normal":
    case 400:
    case "400":
    case "regular":
      return "normal";
    case 100:
    case "100":
    case 200:
    case "200":
    case "ultralight":
      return "ultraLight";
    case 300:
    case "300":
    case "light":
      return "light";
    case 500:
    case "500":
    case "medium":
      return "medium";
    case 600:
    case "600":
    case "semibold":
      return "semibold";
    case 700:
    case "700":
    case 800:
    case "800":
    case "bold":
      return "bold";
    case 900:
    case "900":
    case "heavy":
      return "heavy";
    default:
      return "normal";
  }
}
