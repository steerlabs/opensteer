import {
  createContext,
  use,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Alert, Linking } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";
import type { AttachmentSource } from "../platform/attachment-draft-files.js";
import { useTabDockYield } from "../shell/tab-dock-room.js";
import { useInFront } from "../ui/in-front.js";
import { useModalOver } from "../ui/modal.js";
import { loadCameraPanel } from "./load-camera-panel.js";

/** What the camera was opened for. */
export interface CameraShot {
  readonly onPhoto: (photo: AttachmentSource) => void;
  /** The panel has gone, by a photo or without one: a screen reader goes back to what opened it. */
  readonly onClosed: () => void;
}

type OpenCamera = (shot: CameraShot) => boolean;

const CameraContext = createContext<{
  readonly open: OpenCamera;
  /** Closes the camera if `shot` is what it is open, or being asked about, for. */
  readonly withdraw: (shot: CameraShot) => void;
} | null>(null);

/**
 * Opens the camera over the composer this control stands in. It belongs to that control: when the
 * control goes (another task, a question answered here instead), so does the camera.
 */
export function useComposerCamera(): (shot: CameraShot) => void {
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
      // An ignored retry must not replace the request this control needs to withdraw.
      if (camera?.open(shot)) latest.current = shot;
    },
    [camera],
  );
}

/**
 * A pane that can open the camera over its own composer. The panel is drawn by `place`, which puts
 * it where the bar is. The camera runs only while the pane is in front of the person: whatever
 * covers it or takes it away ends it.
 */
export function ComposerCameraLayer(props: {
  readonly children: ReactNode;
  /** Draws the panel in the bar's column, moving with it. */
  readonly place: (panel: ReactNode) => ReactNode;
  readonly tabDock: boolean;
}): ReactNode {
  const inFront = useInFront();
  const covered = useModalOver();
  const active = inFront && !covered;
  const [shown, setShown] = useState<CameraShot | null>(null);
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
  // Told once the panel is gone, so that what it kept a screen reader from can be reached again.
  const closed = useRef<CameraShot | null>(null);
  useEffect(() => {
    if (shown !== null) return;
    closed.current?.onClosed();
    closed.current = null;
  }, [shown]);

  const open = useCallback<OpenCamera>((shot) => {
    if (wanted.current !== null || !canOpen.current) return false;
    wanted.current = shot;
    void loadCameraPanel()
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
    return true;
  }, []);
  const [camera] = useState(() => ({ open, withdraw }));

  // Under the panel the bar has its whole row, and the dock would stand over the shutter.
  useTabDockYield(props.tabDock && shown !== null);
  const Panel = shown === null ? null : loadCameraPanel().CameraPanel;
  return (
    <CameraContext value={camera}>
      {props.children}
      {shown === null || Panel === null
        ? null
        : props.place(
            <Panel
              onClosed={() => {
                if (wanted.current === shown) closed.current = shown;
                withdraw(shown);
              }}
              onFailed={() => {
                withdraw(shown);
                cameraUnavailable();
              }}
              onPhoto={shown.onPhoto}
            />,
          )}
    </CameraContext>
  );
}

function cameraUnavailable(): void {
  Alert.alert("The camera could not be used", "Close other apps that use it, then try again.");
}
