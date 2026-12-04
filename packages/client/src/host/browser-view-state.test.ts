import { describe, expect, it } from "vitest";
import {
  browserPictureRetry,
  browserViewState,
  readBrowserPicture,
  type BrowserPictureStatus,
} from "./browser-view-state.js";
import type { BrowserWatchState } from "./browser-watch.js";

const admitted: BrowserWatchState = {
  admitted: true,
  admissionId: "admission-1",
  input: "editing",
  status: "live",
  error: null,
};
const connecting: BrowserWatchState = { status: "connecting", error: null };
const live: BrowserPictureStatus = { state: "live", stale: false, hasPicture: true };
const joining: BrowserPictureStatus = { state: "connecting", stale: true, hasPicture: true };

describe("browserViewState", () => {
  it("takes keys, text and clipboard whenever the control socket is admitted, also while stale", () => {
    for (const picture of [null, joining, { ...joining, hasPicture: false }, live])
      expect(browserViewState(admitted, picture, "control").keyboard).toBe(true);
    expect(browserViewState(connecting, live, "control").keyboard).toBe(false);
  });

  it("holds the pointer only while the picture is stale", () => {
    const stale = browserViewState(admitted, joining, "control");
    expect(stale).toMatchObject({ stale: true, pointer: false, shows: "last-picture" });
    const fresh = browserViewState(admitted, live, "control");
    expect(fresh).toMatchObject({ stale: false, pointer: true, shows: "picture" });
    // A live subscription whose newest frame is not decoded yet is still stale.
    expect(browserViewState(admitted, { ...live, stale: true }, "control").pointer).toBe(false);
    expect(browserViewState(admitted, null, "control")).toMatchObject({
      stale: true,
      pointer: false,
      shows: "nothing",
    });
  });

  it("offers Retry when the picture failed, without taking the keyboard away", () => {
    const failed = browserViewState(
      admitted,
      { state: "failed", stale: true, hasPicture: true, reason: "no-picture" },
      "control",
    );
    expect(failed).toMatchObject({
      connection: "failed",
      retry: true,
      keyboard: true,
      pointer: false,
      shows: "last-picture",
      error: { code: "open-failed", reason: "no-picture" },
    });
    expect(browserViewState(admitted, live, "control").retry).toBe(false);
  });

  it("says one connection state for the socket and the picture together", () => {
    expect(browserViewState(connecting, live, "control").connection).toBe("connecting");
    expect(browserViewState(admitted, joining, "control").connection).toBe("connecting");
    expect(browserViewState(admitted, live, "control").connection).toBe("live");
    const lost: BrowserWatchState = { status: "unavailable", error: { code: "access-lost" } };
    expect(browserViewState(lost, { ...joining, state: "failed" }, "control")).toMatchObject({
      connection: "unavailable",
      retry: false,
      error: { code: "access-lost" },
    });
  });

  it("keeps Watch passive: it shows pictures and takes no input", () => {
    const watch = browserViewState(admitted, live, "watch");
    expect(watch).toMatchObject({ connection: "live", keyboard: false, pointer: false });
  });

  it("never dims a live picture, also while the control socket reconnects: only input waits", () => {
    expect(browserViewState(connecting, live, "control")).toMatchObject({
      connection: "connecting",
      stale: false,
      shows: "picture",
      keyboard: false,
      pointer: false,
    });
  });

  it("says a sleeping tab is waking where selecting it wakes it, never failed", () => {
    const asleep = readBrowserPicture({
      phase: "failed",
      reason: "asleep",
      stale: true,
      hasPicture: true,
    });
    expect(browserViewState(admitted, asleep, "control")).toMatchObject({
      connection: "connecting",
      shows: "last-picture",
      waking: true,
      retry: false,
      unplayable: null,
      error: null,
      keyboard: true,
      pointer: false,
    });
    // A Watch never wakes a tab: it shows the last picture, and says nothing of waking.
    expect(browserViewState(admitted, asleep, "watch")).toMatchObject({
      shows: "last-picture",
      waking: false,
      retry: false,
    });
  });

  it("offers Retry only where subscribing again can help", () => {
    const failed = (reason: string) =>
      browserViewState(
        admitted,
        readBrowserPicture({ phase: "failed", reason, stale: true, hasPicture: false }),
        "control",
      );
    expect(failed("Stream closed.")).toMatchObject({ connection: "failed", retry: true });
    // An app that speaks another media wire needs an update, not another subscription.
    expect(failed("update-required")).toMatchObject({
      connection: "failed",
      retry: false,
      unplayable: null,
      error: { code: "update-app" },
    });
    // A device that cannot decode the picture says so, with the reason, and offers nothing.
    for (const reason of ["decoder-unsupported", "media-plane-unsupported"])
      expect(failed(reason)).toMatchObject({
        connection: "failed",
        retry: false,
        unplayable: reason,
        error: null,
        keyboard: true,
      });
  });
});

describe("readBrowserPicture", () => {
  it("is live only for a decoded frame of the current subscription; a poster is a picture to show", () => {
    expect(readBrowserPicture({ phase: "live", stale: false, hasPicture: true })).toEqual(live);
    expect(readBrowserPicture({ phase: "live", stale: true, hasPicture: true })).toEqual(joining);
    // Only the poster is on screen: still a picture to show, never "nothing".
    expect(readBrowserPicture({ phase: "connecting", stale: true, hasPicture: true })).toEqual(
      joining,
    );
  });

  it("reads an expired media credential as late, not failed: it is refreshed and reconnects", () => {
    const expired = readBrowserPicture({
      phase: "failed",
      reason: "auth-expired",
      stale: true,
      hasPicture: true,
    });
    expect(expired).toEqual(joining);
    expect(browserViewState(admitted, expired, "control")).toMatchObject({
      connection: "connecting",
      retry: false,
      error: null,
    });
  });

  it("keeps the reason of a picture the Host or the viewer gave up on", () => {
    expect(
      readBrowserPicture({ phase: "failed", reason: "no-picture", stale: true, hasPicture: true }),
    ).toEqual({ state: "failed", stale: true, hasPicture: true, reason: "no-picture" });
    expect(readBrowserPicture({ phase: "failed", stale: true, hasPicture: false })).toEqual({
      state: "failed",
      stale: true,
      hasPicture: false,
      reason: "failed",
    });
  });
});

describe("browserPictureRetry", () => {
  it("answers for a picture alone, as a view with no control socket of its own reads it", () => {
    expect(browserPictureRetry(null)).toBe(false);
    expect(browserPictureRetry(live)).toBe(false);
    expect(browserPictureRetry({ ...joining, state: "asleep" })).toBe(false);
    expect(browserPictureRetry({ ...joining, state: "failed", reason: "no-picture" })).toBe(true);
    expect(
      browserPictureRetry({ ...joining, state: "failed", reason: "decoder-unsupported" }),
    ).toBe(false);
  });
});
