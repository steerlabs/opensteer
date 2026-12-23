import { browserViewState, readMediaPicture, type BrowserWatchState } from "@opensteer/client/host";
import { describe, expect, it } from "vitest";
import type { NativeMediaStatePayload } from "../computers/phone-display-native.js";
import { browserMediaPicture, mediaPictureGeometry, mediaPictureStatus } from "./media-picture.js";

const surfaceId = "srf_00000000-0000-4000-8000-000000000001";
const live: NativeMediaStatePayload = {
  phase: "live",
  stale: false,
  hasPicture: true,
  geometryRevision: 9,
  viewportWidth: 800,
  viewportHeight: 600,
  captureWidth: 1600,
  captureHeight: 1200,
};

describe("mediaPictureStatus", () => {
  it("counts a picture live only once a frame of the current subscription is decoded", () => {
    expect(mediaPictureStatus(live, false)).toEqual({
      state: "live",
      stale: false,
      hasPicture: true,
    });
    // Subscribed, but its first frame not decoded yet.
    expect(
      mediaPictureStatus({ phase: "connecting", stale: true, hasPicture: false }, false),
    ).toEqual({ state: "connecting", stale: true, hasPicture: false });
    // A frame kept from before the current subscription, or the poster, is a picture to show,
    // never a live one, even once the Host says the stream is live.
    expect(mediaPictureStatus({ ...live, phase: "connecting", stale: true }, false)).toEqual({
      state: "connecting",
      stale: true,
      hasPicture: true,
    });
    expect(mediaPictureStatus({ phase: "live", stale: true, hasPicture: true }, false)).toEqual({
      state: "connecting",
      stale: true,
      hasPicture: true,
    });
    expect(mediaPictureStatus(null, false)).toEqual({
      state: "connecting",
      stale: true,
      hasPicture: false,
    });
  });

  it("shows the Home's still as the last picture while the media link has drawn nothing", () => {
    expect(mediaPictureStatus(null, true)).toEqual({
      state: "connecting",
      stale: true,
      hasPicture: true,
    });
    expect(
      mediaPictureStatus({ phase: "connecting", stale: true, hasPicture: false }, true),
    ).toEqual({ state: "connecting", stale: true, hasPicture: true });
  });

  it("waits on a sleeping tab with its poster, never calling it a failure", () => {
    expect(
      mediaPictureStatus(
        { phase: "failed", reason: "asleep", stale: true, hasPicture: true },
        false,
      ),
    ).toEqual({ state: "asleep", stale: true, hasPicture: true });
    expect(
      mediaPictureStatus(
        { phase: "failed", reason: "asleep", stale: true, hasPicture: false },
        true,
      ),
    ).toEqual({ state: "asleep", stale: true, hasPicture: true });
  });

  it("reads an expired media credential as late: the app refreshes it and the link reconnects", () => {
    expect(
      mediaPictureStatus(
        { phase: "failed", reason: "auth-expired", stale: true, hasPicture: true },
        false,
      ),
    ).toEqual({ state: "connecting", stale: true, hasPicture: true });
  });

  it("counts a poster the native surface shows as a picture, before any frame", () => {
    // The native surfaces report a poster in `hasPicture`, with no frame geometry.
    expect(
      mediaPictureStatus({ phase: "connecting", stale: true, hasPicture: true }, false),
    ).toEqual({ state: "connecting", stale: true, hasPicture: true });
  });

  it("reports a picture the Host gave up on, with its reason, until the person retries", () => {
    expect(
      mediaPictureStatus(
        { phase: "failed", reason: "no-picture", stale: true, hasPicture: true },
        false,
      ),
    ).toEqual({ state: "failed", stale: true, hasPicture: true, reason: "no-picture" });
    for (const reason of ["update-required", "Stream closed."])
      expect(
        mediaPictureStatus({ phase: "failed", reason, stale: true, hasPicture: false }, false),
      ).toEqual({ state: "failed", stale: true, hasPicture: false, reason });
  });

  it("reads every report exactly as the web reads its worker's", () => {
    const reports: NativeMediaStatePayload[] = [
      live,
      { phase: "connecting", stale: true, hasPicture: true },
      { phase: "live", stale: true, hasPicture: false },
      { phase: "failed", reason: "asleep", stale: true, hasPicture: true },
      { phase: "failed", reason: "auth-expired", stale: true, hasPicture: false },
      { phase: "failed", reason: "no-picture", stale: true, hasPicture: true },
      { phase: "failed", reason: "update-required", stale: true, hasPicture: false },
    ];
    for (const report of reports)
      expect(mediaPictureStatus(report, false)).toEqual(readMediaPicture(report));
  });
});

describe("browserMediaPicture", () => {
  it("describes the decoded frame, its raster and any capture region", () => {
    expect(browserMediaPicture(live, surfaceId)).toEqual({
      header: {
        geometryRevision: 9,
        rasterWidth: 1600,
        rasterHeight: 1200,
        surfaceId,
        viewportWidth: 800,
        viewportHeight: 600,
      },
    });
    expect(
      browserMediaPicture(
        { ...live, captureRevision: 4, cropWidth: 640, cropHeight: 480 },
        surfaceId,
      )?.header.capture,
    ).toEqual({ width: 640, height: 480, revision: 4 });
    expect(browserMediaPicture({ ...live, captureRevision: 4 }, surfaceId)?.header.capture).toEqual(
      {
        width: 800,
        height: 600,
        revision: 4,
      },
    );
  });

  it("gives nothing to aim at before a frame, or without its geometry revision", () => {
    // Only the poster is on screen: it carries no geometry.
    expect(
      browserMediaPicture({ phase: "connecting", stale: true, hasPicture: true }, surfaceId),
    ).toBeNull();
    const { geometryRevision: _revision, ...unrevised } = live;
    expect(browserMediaPicture(unrevised, surfaceId)).toBeNull();
    expect(browserMediaPicture(live, "")).toBeNull();
  });
});

describe("the browser view rules over the media surface", () => {
  const admitted: BrowserWatchState = {
    admitted: true,
    admissionId: "admission",
    error: null,
    status: "live",
  };
  const view = (state: NativeMediaStatePayload | null, still = false) =>
    browserViewState(admitted, mediaPictureStatus(state, still), "control");

  it("keeps keys, editing and clipboard on while the picture is stale, and holds only the pointer", () => {
    const stale = view({ ...live, phase: "connecting", stale: true });
    expect(stale).toMatchObject({
      stale: true,
      shows: "last-picture",
      keyboard: true,
      pointer: false,
    });
    expect(view(null)).toMatchObject({
      stale: true,
      shows: "nothing",
      keyboard: true,
      pointer: false,
    });
    expect(view(null, true)).toMatchObject({
      shows: "last-picture",
      keyboard: true,
      pointer: false,
    });
    expect(view(live)).toMatchObject({
      connection: "live",
      stale: false,
      shows: "picture",
      keyboard: true,
      pointer: true,
    });
  });

  it("offers Retry when the picture failed, and none while it is only late", () => {
    expect(
      view({ phase: "failed", reason: "producer-closed", stale: true, hasPicture: false }),
    ).toMatchObject({ connection: "failed", retry: true, keyboard: true, pointer: false });
    expect(
      view({ phase: "failed", reason: "no-picture", stale: true, hasPicture: false }),
    ).toMatchObject({ connection: "connecting", retry: false });
    expect(view({ phase: "connecting", stale: true, hasPicture: false })).toMatchObject({
      connection: "connecting",
      retry: false,
    });
  });

  it("offers no Retry on a sleeping tab, which selecting wakes", () => {
    expect(
      view({ phase: "failed", reason: "asleep", stale: true, hasPicture: true }),
    ).toMatchObject({
      connection: "connecting",
      shows: "last-picture",
      waking: true,
      retry: false,
      error: null,
      keyboard: true,
      pointer: false,
    });
  });

  it("offers no Retry where it cannot help: an update, or a picture this phone cannot play", () => {
    expect(
      view({ phase: "failed", reason: "update-required", stale: true, hasPicture: false }),
    ).toMatchObject({ retry: false, error: { code: "update-app" } });
    expect(
      view({ phase: "failed", reason: "decoder-unsupported", stale: true, hasPicture: false }),
    ).toMatchObject({ retry: false, unplayable: "decoder-unsupported" });
  });

  it("takes no input on a Watch, whatever its picture", () => {
    expect(browserViewState(admitted, mediaPictureStatus(live, false), "watch")).toMatchObject({
      keyboard: false,
      pointer: false,
      shows: "picture",
    });
  });
});

it("reads the geometry of a drawn window without a browser surface ID", () => {
  const window = { ...live, displayWindow: true as const, geometryRevision: 42 };
  expect(mediaPictureGeometry(window)).toMatchObject({
    geometryRevision: 42,
    viewportWidth: live.viewportWidth,
    viewportHeight: live.viewportHeight,
  });
  expect(mediaPictureGeometry({ ...window, phase: "protected", reason: "minimized" })).toBeNull();
  expect(mediaPictureStatus({ ...window, phase: "protected", reason: "minimized" }, true)).toEqual({
    state: "protected",
    reason: "minimized",
    stale: false,
    hasPicture: false,
  });
});
