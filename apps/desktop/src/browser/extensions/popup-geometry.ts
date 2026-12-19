import type { Rectangle, Size } from "electron";

export const minimumPopupSize = 25;

// Width and height include both edges. The content origin also needs the actual
// left and top insets, since the native title bar isn't a symmetric border.
export interface PopupFrame extends Size {
  readonly left: number;
  readonly top: number;
}

export function extensionPopupContentBounds({
  parentContent,
  workArea,
  anchor,
  preferred,
  frame,
}: {
  parentContent: Rectangle;
  workArea: Rectangle;
  anchor: Rectangle;
  preferred: Size;
  frame: PopupFrame;
}): Rectangle {
  const width = Math.min(
    Math.max(minimumPopupSize, Math.ceil(preferred.width)),
    800,
    Math.max(1, workArea.width - frame.width),
  );
  const height = Math.min(
    Math.max(minimumPopupSize, Math.ceil(preferred.height)),
    600,
    Math.max(1, workArea.height - frame.height),
  );
  // Clamp the entire native window to the display even when the parent is smaller.
  const right = Math.round(parentContent.x + anchor.x + anchor.width);
  const below = Math.round(parentContent.y + anchor.y + anchor.height) + 5;
  const x = Math.max(
    workArea.x,
    Math.min(right, workArea.x + workArea.width) - width - frame.width,
  );
  const y = Math.max(
    workArea.y,
    Math.min(below, workArea.y + workArea.height - height - frame.height),
  );
  return { x: x + frame.left, y: y + frame.top, width, height };
}
