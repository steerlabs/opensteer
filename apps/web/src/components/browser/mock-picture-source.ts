import type { MockHostClient } from "@opensteer/client/mock";
import { MediaCodec, type MediaConfigBody } from "@opensteer/media";
import type { ViewerSurfaceSnapshot } from "../../media/media-viewer-client.js";
import type { BrowserPictureSource } from "./browser-picture.js";

type MockPicture = NonNullable<ReturnType<MockHostClient["mockBrowserPicture"]>>;

/**
 * The mock Home's pictures, drawn the way the media viewer draws a real Home's: a subscription per
 * canvas, live once its picture is drawn, and stale (its last picture kept) while the mock has
 * none to show.
 */
export function mockPictureSource(
  client: Pick<MockHostClient, "mockBrowserPicture" | "subscribeBrowserWatch">,
): BrowserPictureSource {
  let attachments = 0;
  return {
    attachCanvas(canvas, { sessionId, surfaceId, onState }) {
      const key = `mock_${++attachments}`;
      let shown: MockPicture | null = null;
      let config: MediaConfigBody | null = null;
      let drawn = 0;
      let detached = false;
      const snapshot = (live: boolean): ViewerSurfaceSnapshot => ({
        key,
        phase: live ? "live" : "connecting",
        stale: !live,
        picture: config === null ? "none" : "frame",
        config,
        displayedEpoch: config?.epoch ?? null,
        displayedGeometryRevision: config?.geometryRevision ?? null,
      });
      const update = () => {
        const picture = client.mockBrowserPicture(sessionId, surfaceId);
        if (picture === shown) return;
        shown = picture;
        if (!picture) {
          onState(snapshot(false));
          return;
        }
        const draw = ++drawn;
        void paint(canvas, picture).then((painted) => {
          if (!painted || detached || draw !== drawn) return;
          config = mockConfig(picture, draw);
          onState(snapshot(true));
        });
      };
      const stop = client.subscribeBrowserWatch(sessionId, surfaceId, update);
      onState(snapshot(false));
      update();
      return {
        // A mock picture costs nothing to keep: neither size nor visibility changes what it draws.
        resize: () => undefined,
        setVisible: () => undefined,
        detach: () => {
          detached = true;
          stop();
        },
      };
    },
  };
}

function mockConfig(picture: MockPicture, epoch: number): MediaConfigBody {
  const { geometry } = picture;
  return {
    epoch,
    codec: MediaCodec.JPEG,
    viewportWidth: geometry.viewportWidth,
    viewportHeight: geometry.viewportHeight,
    captureWidth: geometry.rasterWidth,
    captureHeight: geometry.rasterHeight,
    deviceScaleFactor: 1,
    geometryRevision: geometry.geometryRevision,
    ...(geometry.capture
      ? {
          captureRevision: geometry.capture.revision,
          crop: { x: 0, y: 0, width: geometry.capture.width, height: geometry.capture.height },
        }
      : {}),
  };
}

/** A picture counts once it is drawn, as a media frame counts once it is decoded. */
async function paint(canvas: HTMLCanvasElement, picture: MockPicture): Promise<boolean> {
  if (typeof createImageBitmap !== "function") return false;
  const context = canvas.getContext("2d");
  if (!context) return false;
  try {
    const bitmap = await createImageBitmap(new Blob([picture.image], { type: "image/png" }));
    canvas.width = picture.geometry.rasterWidth;
    canvas.height = picture.geometry.rasterHeight;
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    return true;
  } catch {
    return false;
  }
}
