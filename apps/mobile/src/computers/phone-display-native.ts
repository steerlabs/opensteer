import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { ComponentType, Ref } from "react";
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

/** What became of one delivered picture; each settles exactly once. */
export type PictureOutcome = "presented" | "failed" | "dropped";

export interface PictureMetadata {
  /** The clear generation it was sent under; the view draws no other. */
  readonly generation: number;
  /** Pictures sharing input geometry. A newer one under another fence supersedes a decode. */
  readonly fence: string;
  /** The encoded raster; a decoded image of any other size fails. */
  readonly width: number;
  readonly height: number;
  /** The page region the raster shows, laid out with aspect-fit and centred. */
  readonly regionWidth: number;
  readonly regionHeight: number;
  readonly upscale: boolean;
  readonly cornerRadius: number;
}

export interface NativePicture {
  clear(generation: number): Promise<void>;
  present(bytes: Uint8Array, metadata: PictureMetadata): Promise<PictureOutcome>;
}

export type NativePictureView = ComponentType<
  ViewProps & {
    ref?: Ref<NativePicture>;
    /** The view dropped its pixels by itself: the app left the foreground or the view its window. */
    onCleared?: (event: { nativeEvent: { generation: number } }) => void;
    /** The view can draw again: it rejoined its window, or the app the foreground. Older binaries never say. */
    onShown?: (event: { nativeEvent: { generation: number } }) => void;
  }
>;

export interface BrowserVideoMetadata {
  readonly epoch: number;
  readonly seq: number;
  readonly width: number;
  readonly height: number;
  readonly pts: number;
  readonly key: boolean;
  readonly regionWidth: number;
  readonly regionHeight: number;
  readonly upscale: boolean;
  readonly cornerRadius: number;
}

export interface NativeBrowserVideo {
  resetBrowserVideo(epoch: number): Promise<void>;
  clearBrowserVideo(epoch: number): Promise<void>;
  decodeBrowserVideo(bytes: Uint8Array, metadata: BrowserVideoMetadata): Promise<boolean>;
}

export type NativeBrowserVideoView = ComponentType<
  ViewProps & {
    ref?: Ref<NativeBrowserVideo>;
    onFrameEnqueued?: (event: {
      nativeEvent: { epoch: number; seq: number; width: number; height: number };
    }) => void;
    onDecodeError?: (event: { nativeEvent: { epoch: number; reason: string } }) => void;
    onShown?: (event: { nativeEvent: { epoch: number } }) => void;
    onCleared?: (event: { nativeEvent: { epoch: number } }) => void;
  }
>;

export interface NativeMediaStatePayload {
  readonly status: string;
  readonly reason?: string;
  readonly epoch?: number;
  readonly configEpoch?: number;
  readonly geometryRevision?: number;
  readonly captureRevision?: number;
  readonly codec?: number;
  readonly viewportWidth?: number;
  readonly viewportHeight?: number;
  readonly captureWidth?: number;
  readonly captureHeight?: number;
  readonly cropWidth?: number;
  readonly cropHeight?: number;
  readonly hasLiveFrame: boolean;
  readonly stale: boolean;
}

export type NativeMediaSurfaceView = ComponentType<
  ViewProps & {
    readonly endpointUrl: string;
    readonly authHeader: string;
    readonly apiVersion: string;
    readonly sessionId: string;
    readonly surfaceId: string;
    readonly mode: "control" | "watch";
    readonly active: boolean;
    readonly preserve?: boolean;
    readonly upscale: boolean;
    readonly cornerRadius: number;
    readonly onMediaState?: (event: { nativeEvent: NativeMediaStatePayload }) => void;
  }
>;

/**
 * Whether the installed binary takes bytes rather than base64 and has the
 * picture view. A JavaScript update can run on an older binary, so this reads
 * the binary's own declaration rather than guessing from the platform.
 */
export function phoneDisplayBinary(): boolean {
  const version =
    requireOptionalNativeModule<{ readonly binaryPresentationVersion?: number }>("PhoneDisplay")
      ?.binaryPresentationVersion ?? 0;
  return version >= 1;
}

/** Whether the installed binary includes the hardware H.264 `PhoneBrowserVideo` view. */
export function browserVideoBinary(): boolean {
  const version =
    requireOptionalNativeModule<{ readonly browserVideoVersion?: number }>("PhoneDisplay")
      ?.browserVideoVersion ?? 0;
  return version >= 1;
}

/** Whether the installed binary includes the unified native `/v1/media` surface. */
export function mediaPlaneBinary(): boolean {
  const version =
    requireOptionalNativeModule<{ readonly mediaPlaneVersion?: number }>("PhoneDisplay")
      ?.mediaPlaneVersion ?? 0;
  return version >= 1;
}

let pictureView: NativePictureView | null = null;
/** The browser picture surface, or null on a binary without one. */
export function nativePictureView(): NativePictureView | null {
  if (!phoneDisplayBinary()) return null;
  pictureView ??= requireNativeView("PhoneDisplay", "PhoneDisplayPicture");
  return pictureView;
}

let browserVideoView: NativeBrowserVideoView | null = null;
/** The hardware H.264 browser video surface, or null on an older binary. */
export function nativeBrowserVideoView(): NativeBrowserVideoView | null {
  if (!browserVideoBinary()) return null;
  browserVideoView ??= requireNativeView("PhoneDisplay", "PhoneBrowserVideo");
  return browserVideoView;
}

let mediaSurfaceView: NativeMediaSurfaceView | null = null;
/** The unified native `/v1/media` browser surface (zero frames across JS bridge). */
export function nativeMediaSurfaceView(): NativeMediaSurfaceView | null {
  if (!mediaPlaneBinary()) return null;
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

/** The picture view's functions, called the same way. */
export function pictureFunctions(instance: NativePicture | null): NativePicture | null {
  return viewFunctionsOf(viewTagModule("PhoneDisplay"), instance as never, [
    "clear",
    "present",
  ]) as NativePicture | null;
}

/** The browser video view's functions, called by view tag on iOS so JS never blocks on main. */
export function browserVideoFunctions(
  instance: NativeBrowserVideo | null,
): NativeBrowserVideo | null {
  return viewFunctionsOf(viewTagModule("PhoneDisplay"), instance as never, [
    "resetBrowserVideo",
    "clearBrowserVideo",
    "decodeBrowserVideo",
  ]) as NativeBrowserVideo | null;
}
