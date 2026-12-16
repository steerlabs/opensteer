import type { BrowserFrameView } from "@opensteer/client/host";
import {
  browserFrameContentRect,
  browserFrameCornerRadii,
  type BrowserFrameRect,
} from "@opensteer/shared/browserPresentation";
import type { ViewStyle } from "react-native";

/** Let Yoga fit the page to the available height, capped at the pane's width.
 * A preview and a live picture can have completely different aspect ratios. */
export function pagePictureStyle(width: number, aspect: number): ViewStyle {
  return width > 0 && aspect > 0
    ? {
        height: "100%",
        aspectRatio: aspect,
        maxWidth: "100%",
        maxHeight: width / aspect,
        alignSelf: "center",
      }
    : { height: "100%", width: "100%" };
}

type FrameLayoutHeader = Pick<BrowserFrameView["header"], "rasterWidth" | "rasterHeight"> &
  Partial<Pick<BrowserFrameView["header"], "capture" | "viewportWidth" | "viewportHeight">>;

export function isBrowserPictureCropped(header: FrameLayoutHeader | null | undefined): boolean {
  return (
    header?.capture !== undefined &&
    (header.capture.width !== header.viewportWidth ||
      header.capture.height !== header.viewportHeight)
  );
}

/** Mirrors the native picture layout, including when the raster is downscaled. */
export function mobileBrowserFrameContentRect(
  box: BrowserFrameRect,
  header: FrameLayoutHeader,
  align: "top" | "center" = "top",
) {
  const { capture, rasterWidth, rasterHeight, viewportWidth, viewportHeight } = header;
  const cropped = isBrowserPictureCropped(header);
  const viewport =
    viewportWidth !== undefined &&
    viewportHeight !== undefined &&
    Number.isFinite(viewportWidth) &&
    Number.isFinite(viewportHeight) &&
    viewportWidth > 0 &&
    viewportHeight > 0
      ? { width: viewportWidth, height: viewportHeight }
      : undefined;
  return browserFrameContentRect(
    box,
    rasterWidth,
    rasterHeight,
    cropped ? capture : viewport,
    cropped || !viewport ? "center" : align,
    !cropped,
  );
}

/**
 * Where a touch lands on the drawn picture, as the input targeted control
 * accepts: that picture's geometry revision, and no modifier keys.
 */
export function mobileBrowserPoint(input: {
  readonly frame: BrowserFrameView | null;
  readonly width: number;
  readonly height: number;
  readonly x: number;
  readonly y: number;
  readonly clampOutside?: boolean;
}) {
  const { frame, width, height } = input;
  if (frame === null || width <= 0 || height <= 0) return null;
  const rect = mobileBrowserFrameContentRect({ left: 0, top: 0, width, height }, frame.header);
  if (!rect) return null;
  const x = (input.x - rect.left) / rect.width;
  const y = (input.y - rect.top) / rect.height;
  if (
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    (!input.clampOutside && (x < 0 || x > 1 || y < 0 || y > 1))
  )
    return null;
  return {
    geometryRevision: frame.header.geometryRevision,
    ...(frame.header.capture ? { captureRevision: frame.header.capture.revision } : {}),
    modifiers: [],
    surfaceId: frame.header.surfaceId,
    viewportWidth: frame.header.viewportWidth,
    viewportHeight: frame.header.viewportHeight,
    x: Math.max(0, Math.min(1, x)),
    y: Math.max(0, Math.min(1, y)),
  };
}

/**
 * The geometry a touch is aimed with: a change of any of it ends a gesture begun on the picture
 * before.
 */
export function browserPictureFence(frame: BrowserFrameView): string {
  const { header } = frame;
  return [
    header.surfaceId,
    header.viewportWidth,
    header.viewportHeight,
    header.geometryRevision,
    header.capture?.revision ?? "",
  ].join(":");
}

/** Where a picture sits in the stage, round only at the corners where it floats free. */
export function framePlacement(
  stage: { readonly width: number; readonly height: number },
  header: FrameLayoutHeader,
  align: "top" | "center" = "top",
): ViewStyle | null {
  const box = { ...stage, left: 0, top: 0 };
  const rect = mobileBrowserFrameContentRect(box, header, align);
  if (!rect) return null;
  const [topLeft, topRight, bottomRight, bottomLeft] = browserFrameCornerRadii(box, rect);
  return {
    ...rect,
    borderTopLeftRadius: topLeft,
    borderTopRightRadius: topRight,
    borderBottomRightRadius: bottomRight,
    borderBottomLeftRadius: bottomLeft,
  };
}
