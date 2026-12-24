import { Camera, CameraView, type CameraType } from "expo-camera";
import * as Haptics from "expo-haptics";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  AppState,
  BackHandler,
  Platform,
  Pressable,
  StyleSheet,
  View,
  type HostInstance,
  type LayoutChangeEvent,
} from "react-native";
import Animated, {
  Easing,
  interpolate,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
} from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { moveReaderTo, NativeReaderFocus } from "../../modules/reader-focus/index.js";
import {
  discardAttachmentSource,
  type AttachmentSource,
} from "../platform/attachment-draft-files.js";
import { takePhoto } from "../platform/photo-file.js";
import { useBottomBar } from "../shell/bottom-bar.js";
import { barRadius, color, radius, space } from "../theme.js";
import { GlassSurface } from "../ui/glass.js";
import { duration } from "../ui/motion.js";
import { usePaneGeometry } from "../ui/pane.js";
import { Symbol, type SFSymbolName } from "../ui/symbol.js";

/**
 * `granted` opens the camera; `refused` was said just now and needs no answer; `blocked` was said
 * before, so only the system's Settings can change it.
 */
export async function askForCamera(): Promise<"granted" | "refused" | "blocked"> {
  const before = await Camera.getCameraPermissionsAsync();
  if (before.granted) return "granted";
  if (!before.canAskAgain) return "blocked";
  return (await Camera.requestCameraPermissionsAsync()).granted ? "granted" : "refused";
}

/** A photo's longer side to its shorter. */
const photoShape = 4 / 3;
const shutterSize = 68;
const sideSize = 46;

const grow = { duration: 280, easing: Easing.bezier(0.2, 0.8, 0.2, 1) };

/**
 * The camera, where the composer is: it grows out of the bar, takes one photo and shrinks back into
 * it. It runs only while this is mounted, and this goes with the app's screen, the app itself, Back
 * and a screen reader's escape.
 */
export function CameraPanel(props: {
  readonly onClosed: () => void;
  readonly onFailed: () => void;
  readonly onPhoto: (photo: AttachmentSource) => void;
}): ReactNode {
  const { onClosed, onFailed, onPhoto } = props;
  const bar = useBottomBar();
  const geometry = usePaneGeometry();
  // The picture as it stands, for a photo cut to what the person saw.
  const size = useRef({ height: photoShape, width: 1 });
  const camera = useRef<CameraView>(null);
  const shutter = useRef<HostInstance>(null);
  const [facing, setFacing] = useState<CameraType>("back");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const leaving = useRef(false);
  useEffect(
    () => () => {
      leaving.current = true;
    },
    [],
  );

  // 0 is the bar, 1 the open panel; the picture is uncovered once there is one.
  const opened = useSharedValue(0);
  const covered = useSharedValue(1);
  useEffect(() => {
    // A screen reader goes to the shutter once it can be seen.
    const arrive = () => moveReaderTo(shutter.current);
    opened.value = withTiming(1, grow, (finished) => {
      "worklet";
      if (finished === true) scheduleOnRN(arrive);
    });
  }, [opened]);
  useEffect(() => {
    covered.value = withTiming(ready ? 0 : 1, { duration: ready ? duration.enter : duration.exit });
  }, [covered, ready]);
  const close = useCallback(() => {
    if (leaving.current) return;
    leaving.current = true;
    opened.value = withTiming(0, { ...grow, duration: duration.enter }, () => {
      "worklet";
      scheduleOnRN(onClosed);
    });
  }, [onClosed, opened]);
  const latestClose = useRef(close);
  latestClose.current = close;

  useEffect(() => {
    const back = BackHandler.addEventListener("hardwareBackPress", () => {
      latestClose.current();
      return true;
    });
    return () => back.remove();
  }, []);
  useEffect(() => {
    // Not `inactive`, which is also Control Centre and the app switcher passing over.
    const state = AppState.addEventListener("change", (next) => {
      if (next === "background") onClosed();
    });
    return () => state.remove();
  }, [onClosed]);

  const shoot = async (): Promise<void> => {
    if (!ready || busy || leaving.current || camera.current === null) return;
    setBusy(true);
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
    try {
      const uri = await takePhoto(camera.current, size.current.width / size.current.height);
      const photo = { mediaType: "image/jpeg", name: photoName(new Date()), temporary: true, uri };
      // Closed while the photo was on its way: it is nobody's.
      if (leaving.current) return discardAttachmentSource(photo);
      onPhoto(photo);
      close();
    } catch {
      if (!leaving.current) onFailed();
    }
  };

  // The panel rises over a picture that stays where it is, so its size is layout's alone.
  const rise = useAnimatedStyle(() => ({
    // The bar under it is seen again only as the panel reaches it.
    opacity: interpolate(opened.value, [0, 0.15], [0, 1], "clamp"),
    transform: [{ translateY: `${(1 - opened.value) * 100}%` }],
  }));
  const stay = useAnimatedStyle(() => ({
    transform: [{ translateY: `${(opened.value - 1) * 100}%` }],
  }));
  const cover = useAnimatedStyle(() => ({ opacity: covered.value }));
  return (
    <>
      <Pressable
        accessible={false}
        importantForAccessibility="no"
        onPress={close}
        style={StyleSheet.absoluteFill}
      />
      <View
        pointerEvents="box-none"
        style={[styles.room, { bottom: bar.bottom, left: bar.left, right: bar.right }]}
      >
        <View pointerEvents="box-none" style={styles.tall}>
          <View pointerEvents="none" style={styles.upright} />
          <View pointerEvents="box-none" style={styles.across}>
            <Animated.View
              onAccessibilityEscape={close}
              style={[styles.panel, rise]}
              testID="camera-panel"
            >
              <View pointerEvents="none" style={styles.wide} />
              {NativeReaderFocus === null ? null : (
                // Again for each arrangement, which can bring a column in beside this pane.
                <NativeReaderFocus key={geometry} style={styles.readerFocus} />
              )}
              <Animated.View
                onLayout={(event: LayoutChangeEvent) => {
                  size.current = event.nativeEvent.layout;
                }}
                style={[styles.content, stay]}
              >
                <CameraView
                  animateShutter
                  facing={facing}
                  // iOS says it is ready only as it mounts; Android says so for each camera.
                  key={Platform.OS === "ios" ? facing : "camera"}
                  onCameraReady={() => setReady(true)}
                  onMountError={onFailed}
                  ref={camera}
                  responsiveOrientationWhenOrientationLocked
                  style={StyleSheet.absoluteFill}
                />
                <Animated.View
                  pointerEvents="none"
                  style={[StyleSheet.absoluteFill, styles.cover, cover]}
                />
                <View style={styles.controls}>
                  <SideButton icon="xmark" label="Close camera" onPress={close} />
                  <Pressable
                    accessibilityLabel="Take photo"
                    accessibilityRole="button"
                    accessibilityState={{ busy, disabled: !ready || busy }}
                    disabled={!ready || busy}
                    onPress={() => void shoot()}
                    ref={shutter}
                    style={({ pressed }) => [
                      styles.shutter,
                      (!ready || busy) && styles.waiting,
                      pressed && styles.pressed,
                    ]}
                  >
                    <View style={styles.shutterFace} />
                  </Pressable>
                  <SideButton
                    disabled={!ready || busy}
                    icon="arrow.triangle.2.circlepath.camera"
                    label={facing === "back" ? "Use front camera" : "Use back camera"}
                    onPress={() => {
                      setReady(false);
                      setFacing(facing === "back" ? "front" : "back");
                    }}
                  />
                </View>
              </Animated.View>
            </Animated.View>
          </View>
        </View>
      </View>
    </>
  );
}

function SideButton(props: {
  readonly disabled?: boolean;
  readonly icon: SFSymbolName;
  readonly label: string;
  readonly onPress: () => void;
}): ReactNode {
  return (
    <Pressable
      accessibilityLabel={props.label}
      accessibilityRole="button"
      accessibilityState={{ disabled: props.disabled === true }}
      disabled={props.disabled === true}
      onPress={props.onPress}
      style={({ pressed }) => [props.disabled && styles.waiting, pressed && styles.pressed]}
    >
      <GlassSurface interactive shape="capsule" style={styles.side}>
        <Symbol name={props.icon} size={19} weight="semibold" />
      </GlassSurface>
    </Pressable>
  );
}

/** Named by when it was taken, so several in one message can be told apart. */
function photoName(at: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `Photo ${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}.jpg`;
}

const styles = StyleSheet.create({
  across: { ...StyleSheet.absoluteFill, flexDirection: "row", justifyContent: "center" },
  content: { ...StyleSheet.absoluteFill, borderRadius: barRadius, overflow: "hidden" },
  controls: {
    alignItems: "center",
    bottom: space[20],
    flexDirection: "row",
    justifyContent: "space-between",
    left: space[20],
    position: "absolute",
    right: space[20],
  },
  cover: { backgroundColor: color.surfaceCode },
  // As wide as the bar, and never wider than a photo on its side: where the pane is short, as on a
  // phone turned, it stands in the middle. The bar's own corner, so it grows without that changing.
  panel: {
    backgroundColor: color.surfaceCode,
    borderRadius: barRadius,
    flexShrink: 1,
    overflow: "hidden",
  },
  pressed: { opacity: 0.7 },
  readerFocus: { height: 0, position: "absolute", width: 0 },
  // What the panel may take of its pane.
  room: { height: "68%", justifyContent: "flex-end", position: "absolute" },
  shutter: {
    alignItems: "center",
    borderColor: color.text,
    borderRadius: radius.full,
    borderWidth: 4,
    height: shutterSize,
    justifyContent: "center",
    width: shutterSize,
  },
  shutterFace: {
    backgroundColor: color.text,
    borderRadius: radius.full,
    height: shutterSize - 16,
    width: shutterSize - 16,
  },
  side: { alignItems: "center", height: sideSize, justifyContent: "center", width: sideSize },
  // As tall as an upright photo as wide as the bar, or as the room there is.
  tall: { maxHeight: "100%" },
  upright: { aspectRatio: 1 / photoShape, width: "100%" },
  waiting: { opacity: 0.4 },
  // What the panel would be as a photo on its side, before the bar's width holds it.
  wide: { aspectRatio: photoShape, height: "100%" },
});
