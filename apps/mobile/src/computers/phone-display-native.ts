import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ComponentType, Ref } from "react";
import type { MediaSubscribeTarget } from "@opensteer/media";
import { Platform, type ViewProps } from "react-native";
import { viewFunctionsOf, viewTagModule } from "../platform/view-functions.js";

/** One encoded video frame, labelled with the decoder epoch it was queued under. */
export interface DisplayFrameMetadata {
  readonly epoch: string;
  readonly width: number;
  readonly height: number;
  readonly pts: number;
  readonly key: boolean;
  readonly replayed: boolean;
}

export interface NativeDecoder {
  reset(epoch: string): Promise<void>;
  /** Newer binaries can fence decoding without removing the displayed picture. */
  resetKeepingPicture?(epoch: string): Promise<void>;
  decode(frame: DisplayFrameMetadata & { readonly data: string }): Promise<boolean>;
  /** Present only in a binary reporting `binaryPresentationVersion` 1 or later. */
  decodeBytes?(bytes: Uint8Array, metadata: DisplayFrameMetadata): Promise<boolean>;
}

export const NativeDisplay = requireNativeView<
  ViewProps & {
    ref?: Ref<NativeDecoder>;
    onReady?: (event: { nativeEvent: { epoch: string; width: number; height: number } }) => void;
    onNeedsKeyframe?: (event: { nativeEvent: { epoch: string; pictureGone?: boolean } }) => void;
  }
>("PhoneDisplay");

/** What the native media surface reports, the same on iOS and Android (`media-picture.ts` reads it). */
export interface NativeMediaStatePayload {
  /** The view's media subscription, as its media link client says. */
  readonly phase: "connecting" | "live" | "protected" | "failed";
  /** Why it failed: `no-picture`, `asleep`, `update-required`, `auth-expired`, or the Host's reason. */
  readonly reason?: string;
  /** No frame received on the current subscription has been decoded: what shows is older. */
  readonly stale: boolean;
  /** The poster or a decoded frame (this subscription's or an earlier one's) is on screen. */
  readonly hasPicture: boolean;
  /** The decoded frame on screen, which input maps onto: absent while only a poster, or nothing, shows. */
  readonly geometryRevision?: number;
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
  readonly captureWidth?: number;
  readonly captureHeight?: number;
  readonly captureRevision?: number;
  readonly displayWindow?: true;
  readonly cropWidth?: number;
  readonly cropHeight?: number;
}

export type NativeMediaSurfaceView = ComponentType<
  ViewProps & {
    readonly endpointUrl: string;
    readonly authHeader: string;
    readonly apiVersion: string;
    readonly target: MediaSubscribeTarget | null;
    readonly mode: "control" | "watch";
    readonly active: boolean;
    readonly preserve?: boolean;
    readonly upscale: boolean;
    readonly cornerRadius: number;
    readonly onMediaState?: (event: { nativeEvent: NativeMediaStatePayload }) => void;
  }
>;

/**
 * Whether the installed binary's display view takes bytes rather than base64. A JavaScript
 * update can run on an older binary, so this reads the binary's own declaration rather than
 * guessing from the platform.
 */
export function phoneDisplayBinary(): boolean {
  const version =
    requireOptionalNativeModule<{ readonly binaryPresentationVersion?: number }>("PhoneDisplay")
      ?.binaryPresentationVersion ?? 0;
  return version >= 1;
}

let mediaSurfaceView: NativeMediaSurfaceView | null = null;
/** The native `/v1/media` surface: pictures never cross the JavaScript bridge. */
export function nativeMediaSurfaceView(): NativeMediaSurfaceView {
  mediaSurfaceView ??= requireNativeView("PhoneDisplay", "PhoneMediaSurface");
  return mediaSurfaceView;
}

/** An OTA update cannot enable Mac video on an iOS decoder without recovery. */
export function macWindowVideoSupported(): boolean {
  return (
    Platform.OS === "android" ||
    (Platform.OS === "ios" &&
      (requireOptionalNativeModule<{ decoderRecoveryVersion?: number }>("PhoneDisplay")
        ?.decoderRecoveryVersion ?? 0) >= 1)
  );
}

/**
 * The display view's functions, called so the JavaScript thread never waits for the main thread
 * (`viewFunctionsOf`): by the view's tag on an iOS binary that offers it.
 */
export function decoderFunctions(instance: NativeDecoder | null): NativeDecoder | null {
  return viewFunctionsOf(viewTagModule("PhoneDisplay"), instance as never, [
    "reset",
    "resetKeepingPicture",
    "decode",
    "decodeBytes",
  ]) as NativeDecoder | null;
}
