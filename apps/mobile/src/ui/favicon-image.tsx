import { faviconInk } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { Image, StyleSheet, View, type ImageStyle, type StyleProp } from "react-native";
import { color } from "../theme.js";

/**
 * A site's icon, in the box `style` gives it. Every surface here is dark, so an icon drawn in
 * dark marks alone, as many are for a light tab strip, stands on a light backing the box's size,
 * its marks inset clear of the backing's edge; any other icon is drawn as it is. Every site icon
 * the app shows is drawn by this, so none of them vanishes into the surface beneath it.
 */
export function FaviconImage(props: {
  readonly favicon: string;
  /** A launcher tile supplies the contrast backing across its full surface. */
  readonly backedByParent?: boolean;
  readonly style: StyleProp<ImageStyle>;
  readonly onError?: () => void;
  readonly onLoad?: () => void;
}): ReactNode {
  const backed = !props.backedByParent && faviconInk(props.favicon) === "dark";
  const image = (
    <Image
      accessibilityIgnoresInvertColors
      resizeMode="contain"
      source={{ uri: props.favicon }}
      style={backed ? styles.inset : props.style}
      {...(props.onError ? { onError: props.onError } : {})}
      {...(props.onLoad ? { onLoad: props.onLoad } : {})}
    />
  );
  return backed ? (
    <View testID="favicon-backing" style={[props.style, styles.backing]}>
      {image}
    </View>
  ) : (
    image
  );
}

const styles = StyleSheet.create({
  backing: { backgroundColor: color.faviconBacking, overflow: "hidden" },
  inset: { height: "75%", left: "12.5%", position: "absolute", top: "12.5%", width: "75%" },
});
