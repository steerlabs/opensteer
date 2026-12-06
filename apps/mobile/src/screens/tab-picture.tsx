import type { BrowserTabPicture, TabPreviewSource } from "@opensteer/client/host";
import { Image, type ImageSource } from "expo-image";
import { useMemo, type ReactNode } from "react";
import { StyleSheet } from "react-native";

/**
 * A tab's picture as any source gives it: a persisted preview or a local capture
 * (`TabPreviewSource`), or a bare still.
 */
export type TabPictureSource = BrowserTabPicture &
  Partial<Pick<TabPreviewSource, "cacheKey" | "headers">>;

/**
 * A tab's picture in a grid card: it fills the card's frame from the top-left, where a page's
 * title and leading content start, so a taller page loses its foot and a wider one its right edge.
 * A still, with nothing on it that says live; it never fades in, so it reads as the picture it is.
 * Kept on disk by its cache key, so a grid opened again, or offline, draws at once.
 */
export function TabPicture(props: { readonly picture: TabPictureSource }): ReactNode {
  const { cacheKey, headers, uri } = props.picture;
  const source = useMemo<ImageSource>(
    () => ({
      uri,
      ...(cacheKey === undefined ? {} : { cacheKey }),
      ...(headers === undefined ? {} : { headers: { ...headers } }),
    }),
    [cacheKey, headers, uri],
  );
  return (
    <Image
      accessibilityIgnoresInvertColors
      accessible={false}
      cachePolicy="memory-disk"
      contentFit="cover"
      contentPosition={{ left: 0, top: 0 }}
      recyclingKey={cacheKey ?? uri}
      source={source}
      style={styles.fill}
      transition={0}
    />
  );
}

const styles = StyleSheet.create({
  fill: { height: "100%", width: "100%" },
});
