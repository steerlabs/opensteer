import type { MockHostClient } from "@opensteer/client/mock";
import { MediaCodec, type MediaConfigBody } from "@opensteer/media";
import type { ViewerSurfaceSnapshot } from "../../media/media-viewer-client.js";
import type { MediaPictureSource } from "./browser-picture.js";

type MockPicture = NonNullable<ReturnType<MockHostClient["mockMediaPicture"]>>;
type MockPictures = Pick<MockHostClient, "mockMediaPicture" | "subscribeMockMedia">;

/**
 * The mock Home's pictures, drawn the way the media viewer draws a real Home's: a subscription per
 * canvas and media target, live once its picture is drawn, and stale (its last picture kept) while
 * the mock has none to show. The mock Home resolves an owner view or a task's window to its
 * window tab, as the Home does.
 */
export function mockPictureSource(client: MockPictures): MediaPictureSource {
  let attachments = 0;
  return {
    attachCanvas(canvas, { target, onState }) {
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
        const picture = client.mockMediaPicture(target);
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
      const stop = client.subscribeMockMedia(target, update);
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
