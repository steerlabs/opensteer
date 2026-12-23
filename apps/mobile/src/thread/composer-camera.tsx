import { useIsFocused } from "@react-navigation/native";
import {
  createContext,
  use,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Alert, Linking, StyleSheet, View, type LayoutChangeEvent } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import type { AttachmentSource } from "../platform/attachment-draft-files.js";
import { useTabDockYield } from "../shell/tab-dock-room.js";
import { usePaneInView } from "../ui/pane.js";

/** What the camera was opened for. */
export interface CameraShot {
  readonly onPhoto: (photo: AttachmentSource) => void;
  /** The panel has gone, by a photo or without one: a screen reader goes back to what opened it. */
  readonly onClosed: () => void;
}

type OpenCamera = (shot: CameraShot) => void;

const CameraContext = createContext<{
  readonly open: OpenCamera;
  /** Closes the camera if `shot` is what it is open, or being asked about, for. */
  readonly withdraw: (shot: CameraShot) => void;
} | null>(null);

/**
 * Opens the camera over the composer this control stands in. It belongs to that control: when the
 * control goes (another task, a question answered here instead), so does the camera.
 */
export function useComposerCamera(): OpenCamera {
  const camera = use(CameraContext);
  const latest = useRef<CameraShot | null>(null);
  const withdraw = camera?.withdraw;
  useEffect(
    () => () => {
      if (latest.current !== null) withdraw?.(latest.current);
    },
    [withdraw],
  );
  return useCallback(
    (shot) => {
      latest.current = shot;
      camera?.open(shot);
    },
    [camera],
  );
}

/** Loaded when it is first opened, so the camera's code costs a launch nothing. */
const loadPanel = () => require("./camera-panel.js") as typeof import("./camera-panel.js");

/**
 * A pane that can open the camera over its own composer. The panel is drawn by `place`, which puts
 * it where the bar is; the rest of the pane stays as it was, out of a screen reader's reach.
 */
export function ComposerCameraLayer(props: {
  readonly children: ReactNode;
  /** Draws the panel in the bar's column, moving with it. */
  readonly place: (panel: ReactNode) => ReactNode;
  readonly tabDock: boolean;
}): ReactNode {
  const active = useIsFocused() && usePaneInView();
  const [shown, setShown] = useState<CameraShot | null>(null);
  const [paneHeight, setPaneHeight] = useState(0);
  // Set from the tap until the panel is gone. The permission's answer can come after the person has
  // left, or after another tap.
  const wanted = useRef<CameraShot | null>(null);
  const canOpen = useRef(active);
  canOpen.current = active;

  const withdraw = useCallback((shot: CameraShot) => {
    if (wanted.current !== shot) return;
    wanted.current = null;
    setShown(null);
  }, []);
  useEffect(() => {
    if (!active && wanted.current !== null) withdraw(wanted.current);
  }, [active, withdraw]);

  const open = useCallback<OpenCamera>((shot) => {
    if (wanted.current !== null || !canOpen.current) return;
    wanted.current = shot;
    void loadPanel()
      .askForCamera()
      .catch(() => "unavailable" as const)
      .then((answer) => {
        if (wanted.current !== shot) return;
        if (answer === "granted") {
          void KeyboardController.dismiss();
          setShown(shot);
          return;
        }
        wanted.current = null;
        if (answer === "blocked")
          Alert.alert(
            "Opensteer can’t use the camera",
            "Allow Camera in Settings to take a photo.",
            [
              { style: "cancel", text: "Cancel" },
              { onPress: () => void Linking.openSettings(), text: "Open Settings" },
            ],
          );
        else if (answer === "unavailable") cameraUnavailable();
      });
  }, []);
  const [camera] = useState(() => ({ open, withdraw }));

  // Under the panel the bar has its whole row, and the dock would stand over the shutter.
  useTabDockYield(props.tabDock && shown !== null);
  const measure = useCallback((event: LayoutChangeEvent) => {
    setPaneHeight(event.nativeEvent.layout.height);
  }, []);
  const Panel = shown === null ? null : loadPanel().CameraPanel;
  return (
    <CameraContext value={camera}>
      <View
        accessibilityElementsHidden={shown !== null}
        // One native view for good: hiding it must never rebuild what it holds.
        collapsable={false}
        importantForAccessibility={shown === null ? "auto" : "no-hide-descendants"}
        onLayout={measure}
        style={styles.fill}
      >
        {props.children}
      </View>
      {shown === null || Panel === null
        ? null
        : props.place(
            <Panel
              onClosed={() => {
                withdraw(shown);
                shown.onClosed();
              }}
              onFailed={() => {
                withdraw(shown);
                cameraUnavailable();
              }}
              onPhoto={shown.onPhoto}
              paneHeight={paneHeight}
            />,
          )}
    </CameraContext>
  );
}

function cameraUnavailable(): void {
  Alert.alert("The camera could not be used", "Close other apps that use it, then try again.");
}

const styles = StyleSheet.create({ fill: { flex: 1 } });
