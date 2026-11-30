import type { BrowserTabPicture } from "@opensteer/client/host";
import { useMemo, type ReactNode } from "react";
import { Image, StyleSheet } from "react-native";

/**
 * A tab's still in a grid card: it fills the card's picture frame from the top, so a page
 * taller than the frame shows where it starts, and a wider one is centred. A still, with
 * nothing on it that says live; it never fades in, so it reads as the picture it is.
 */
export function TabPicture(props: {
  readonly picture: BrowserTabPicture;
  /** The frame's width over its height. */
  readonly shape: number;
}): ReactNode {
  const { picture } = props;
  const uri = picture.uri;
  const source = useMemo(() => ({ uri }), [uri]);
  const own = picture.width / picture.height;
  return (
    <Image
      accessibilityIgnoresInvertColors
      fadeDuration={0}
      resizeMethod="resize"
      source={source}
      style={[own > props.shape ? styles.wide : styles.tall, { aspectRatio: own }]}
    />
  );
}

const styles = StyleSheet.create({
  tall: { alignSelf: "flex-start", width: "100%" },
  wide: { alignSelf: "center", height: "100%" },
});
