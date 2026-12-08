import type { MediaSubscribeTarget } from "@opensteer/media";
import { encodeBase64 } from "@opensteer/shared/base64url";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Image, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import type { NativeMediaStatePayload } from "../computers/phone-display-native.js";
import { framePlacement, isBrowserPictureCropped } from "./browser-frame.js";
import type { MobileMockMedia } from "./media-host-registry.js";

/**
 * The mock app's stand-in for the native media surface: it draws the mock Home's picture of a
 * page and reports the same state events, so the browser view treats a mock page exactly as a
 * real one. Like the native surface, it keeps its last picture, stale, while inactive.
 */
export function MockMediaSurface(props: {
  readonly media: MobileMockMedia;
  readonly target: MediaSubscribeTarget | null;
  readonly active: boolean;
  readonly accessibilityLabel?: string | undefined;
  readonly style?: StyleProp<ViewStyle>;
  readonly preserve?: boolean | undefined;
  readonly onMediaState?: (event: { nativeEvent: NativeMediaStatePayload }) => void;
}) {
  const { active, media, preserve, target } = props;
  const report = useRef(props.onMediaState);
  report.current = props.onMediaState;
  const subscribe = useCallback(
    (listener: () => void) => (active && target ? media.subscribe(target, listener) : () => {}),
    [active, media, target],
  );
  const read = useCallback(
    () => (active && target ? media.read(target) : null),
    [active, media, target],
  );
  const current = useSyncExternalStore(subscribe, read, read);
  const [last, setLast] = useState(current);
  const shown = current ?? (preserve ? last : null);
  useEffect(() => {
    if (active && current) setLast(current);
  }, [active, current]);
  const uri = useMemo(
    () => (shown ? `data:image/png;base64,${encodeBase64(shown.image)}` : null),
    [shown],
  );
  useEffect(() => {
    const geometry = shown?.geometry;
    const live = active && current !== null && shown === current;
    const asleep = active && target?.kind === "display" && current === null;
    report.current?.({
      nativeEvent: geometry
        ? {
            phase: live ? "live" : asleep ? "failed" : "connecting",
            ...(asleep ? { reason: "asleep" } : {}),
            stale: !live,
            hasPicture: true,
            geometryRevision: geometry.geometryRevision,
            viewportWidth: geometry.viewportWidth,
            viewportHeight: geometry.viewportHeight,
            captureWidth: geometry.rasterWidth,
            captureHeight: geometry.rasterHeight,
            ...(target?.kind === "display" ? { displayWindow: true as const } : {}),
            ...(geometry.capture
              ? {
                  captureRevision: geometry.capture.revision,
                  ...(isBrowserPictureCropped(geometry)
                    ? { cropWidth: geometry.capture.width, cropHeight: geometry.capture.height }
                    : {}),
                }
              : {}),
          }
        : asleep
          ? { phase: "failed", reason: "asleep", stale: true, hasPicture: false }
          : { phase: "connecting", stale: true, hasPicture: false },
    });
  }, [active, current, shown, target?.kind]);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  return (
    <View
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        setStage((previous) =>
          previous.width === width && previous.height === height ? previous : { width, height },
        );
      }}
      style={props.style}
    >
      {shown && uri ? (
        <View
          style={[
            styles.frame,
            framePlacement(
              stage,
              target?.kind === "display" && !isBrowserPictureCropped(shown.geometry)
                ? {
                    rasterWidth: shown.geometry.rasterWidth,
                    rasterHeight: shown.geometry.rasterHeight,
                  }
                : shown.geometry,
            ),
          ]}
        >
          <Image
            accessibilityIgnoresInvertColors
            accessibilityLabel={props.accessibilityLabel}
            fadeDuration={0}
            resizeMode="stretch"
            source={{ uri }}
            style={StyleSheet.absoluteFill}
          />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({ frame: { position: "absolute", overflow: "hidden" } });
