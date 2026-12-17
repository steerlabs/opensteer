import type { BrowserTabPicture, TabPreviewSource } from "@opensteer/client/host";
import { Image, type ImageSource } from "expo-image";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
 * Persisted previews can be opened offline. Inline stills and local captures stay in memory.
 */
export function TabPicture(props: {
  readonly picture: TabPictureSource;
  readonly fallback?: ReactNode;
  readonly onDisplay?: (() => void) | undefined;
  /** Report a failed persisted preview so the card can ask for a still instead. */
  readonly onError?: (cacheKey: string) => void;
}): ReactNode {
  const { cacheKey, headers, uri } = props.picture;
  const persisted = cacheKey !== undefined && /^https?:\/\//u.test(uri);
  const source = useMemo<ImageSource>(
    () => ({
      uri,
      ...(cacheKey === undefined ? {} : { cacheKey }),
      ...(headers === undefined ? {} : { headers: { ...headers } }),
    }),
    [cacheKey, headers, uri],
  );
  // Recreating the headers object with the same credential is not a new attempt,
  // but a refreshed Authorization header must retry the image cleanly.
  const authHeader = headers?.Authorization ?? headers?.authorization ?? null;
  const attempt = useMemo(() => Symbol(), [authHeader, cacheKey, uri]);
  const [failed, setFailed] = useState<symbol | null>(null);
  const loading = useRef<symbol | null>(null);
  useLayoutEffect(() => {
    loading.current = attempt;
    return () => {
      loading.current = null;
    };
  }, [attempt]);
  if (failed === attempt) return props.fallback ?? null;
  return (
    <Image
      accessibilityIgnoresInvertColors
      accessible={false}
      cachePolicy={persisted ? "memory-disk" : "memory"}
      contentFit="cover"
      contentPosition={{ left: 0, top: 0 }}
      {...(props.onDisplay
        ? {
            onDisplay: () => {
              if (loading.current === attempt) props.onDisplay?.();
            },
          }
        : {})}
      onError={() => {
        // A recycled image can still report a late error. Inline stills are the last attempt.
        if (loading.current !== attempt) return;
        loading.current = null;
        setFailed(attempt);
        if (persisted) props.onError?.(cacheKey);
      }}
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
