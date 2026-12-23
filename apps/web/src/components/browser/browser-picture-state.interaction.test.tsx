// @vitest-environment happy-dom
import { act } from "react";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  click,
  element,
  mount,
  pageTab,
  settle,
  tabSearch,
  until,
} from "../workspace/workspace.interaction.test-support.js";
import { mockPictureSource } from "./mock-picture-source.js";
import { controlledPictures, viewerPictures } from "./picture-source.test-support.js";
import { readMediaPicture } from "@opensteer/client/host";
import { viewerPictureStatus } from "./browser-picture.js";

/**
 * The view rules over a page's media picture (`browserViewState`): one
 * state for the person, a stale picture dimmed and named, keys never waiting on a picture, the
 * pointer waiting only while stale, and Retry where the picture failed.
 */

async function openPage() {
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ close: vi.fn() })),
  );
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    drawImage: vi.fn(),
  } as unknown as CanvasRenderingContext2D);
  let pictures: ReturnType<typeof controlledPictures> | null = null;
  await mount((source) => `/${tabSearch(pageTab(source))}`, {
    pictures: (mock) => (pictures = controlledPictures(mockPictureSource(mock))).source,
  });
  const stage = await until("The page's picture was never live", () => {
    const shown = element(".browser-stage");
    expect(shown.getAttribute("data-connection")).toBe("live");
    return shown;
  });
  return { pictures: pictures!, stage };
}

const keyboard = () =>
  element<HTMLTextAreaElement>('textarea[aria-label="Browser keyboard input"]');

describe("a page's picture", () => {
  it("only says a first picture is slow, and shows the frame when it comes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const pictures = viewerPictures();
    await mount((source) => `/${tabSearch(pageTab(source))}`, { pictures: () => pictures.source });
    await until("The page's picture was never asked for", () =>
      expect(pictures.attached()).toHaveLength(1),
    );
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(element(".browser-status").textContent).toBe("Taking longer than usual…");
    expect(document.querySelector(".place-state")).toBeNull();
    // The one subscription stands, and its late frame is the page.
    expect(pictures.attached()).toMatchObject([{ detached: false }]);
    await act(async () => pictures.draw({ width: 1280, height: 800, geometryRevision: 1 }));
    await settle();
    expect(document.querySelector(".browser-status")).toBeNull();
    expect(element(".browser-stage").getAttribute("data-connection")).toBe("live");
    expect(pictures.attached()).toHaveLength(1);
  });

  it("dims a stale picture under its name, keeps the keyboard, and refuses only the pointer", async () => {
    const { pictures, stage } = await openPage();
    expect(document.querySelector(".browser-stale")).toBeNull();
    expect(keyboard().disabled).toBe(false);
    expect(element(".browser-canvas").getAttribute("role")).toBe("application");
    await act(async () => pictures.stale());
    await settle();
    expect(stage.getAttribute("data-connection")).toBe("connecting");
    const cover = element(".browser-stale");
    expect(cover.textContent).toBe("Last picture");
    // Keys never wait on a picture.
    expect(keyboard().disabled).toBe(false);
    expect(element(".browser-canvas").getAttribute("role")).toBe("application");
    // A pointer aims at the picture, so it waits for a fresh one: a press on it is not sent.
    expect(element<HTMLElement>(".browser-canvas").style.cursor).toBe("default");
    expect(
      element<HTMLButtonElement>(".browser-touch-tools button").disabled,
      "Drag/select is a pointer tool",
    ).toBe(true);
  });

  it("says the picture failed, and Retry subscribes again", async () => {
    const { pictures, stage } = await openPage();
    const subscriptions = pictures.attaches();
    // The Host is still asking for a picture: the last one stays, and nothing has failed.
    await act(async () => pictures.fail("no-picture"));
    await settle();
    expect(stage.getAttribute("data-connection")).toBe("connecting");
    expect(element(".browser-stale").textContent).toBe("Last picture");
    expect(document.querySelector(".place-state")).toBeNull();
    // The Host ended the stream for good.
    await act(async () => pictures.fail("producer-closed"));
    await settle();
    expect(stage.getAttribute("data-connection")).toBe("failed");
    const state = element(".place-state");
    expect(state.textContent).toContain("Couldn't open this page's picture");
    // Keys still reach the page while the picture is gone.
    expect(keyboard().disabled).toBe(false);
    const retry = [...state.querySelectorAll("button")].find(
      (button) => button.textContent === "Try again",
    )!;
    await click(retry);
    expect(pictures.attaches()).toBe(subscriptions + 1);
    await until("The retried picture never came", () =>
      expect(stage.getAttribute("data-connection")).toBe("live"),
    );
    expect(document.querySelector(".place-state")).toBeNull();
  });

  it("says this browser can't play a picture it cannot decode, with why, and offers no Retry", async () => {
    const { pictures, stage } = await openPage();
    await act(async () => pictures.fail("decoder-unsupported"));
    await settle();
    expect(stage.getAttribute("data-connection")).toBe("failed");
    const state = element(".place-state");
    expect(state.textContent).toContain("This browser can’t play the page’s picture");
    expect(state.textContent).toContain("It has no decoder for the page’s video (H.264).");
    expect(state.querySelector("button")).toBeNull();
    // Keys still reach the page: they never wait on a picture.
    expect(keyboard().disabled).toBe(false);
  });

  it("reads an expired credential being refreshed as connecting, never a failure to retry", async () => {
    const { pictures, stage } = await openPage();
    await act(async () => pictures.fail("auth-expired"));
    await settle();
    expect(stage.getAttribute("data-connection")).toBe("connecting");
    expect(document.querySelector(".place-state")).toBeNull();
    expect(element(".browser-stale").textContent).toBe("Last picture");
  });

  it("shows a tab the Home says sleeps as waking, never as a failure to retry", async () => {
    const { pictures, stage } = await openPage();
    await act(async () => pictures.fail("asleep"));
    await settle();
    expect(stage.getAttribute("data-connection")).toBe("connecting");
    expect(element(".browser-stale").textContent).toBe("Waking this tab…");
    expect(
      [...document.querySelectorAll(".browser-stage button")].some(
        (button) => button.textContent === "Try again",
      ),
    ).toBe(false);
    expect(keyboard().disabled).toBe(false);
  });
});

describe("viewerPictureStatus", () => {
  const snapshot = {
    key: "k",
    config: null,
    displayedEpoch: null,
    displayedGeometryRevision: null,
  } as const;
  it("is live only for a decoded frame of the current subscription", () => {
    expect(
      viewerPictureStatus({ ...snapshot, phase: "live", stale: false, picture: "frame" }),
    ).toEqual({ state: "live", stale: false, hasPicture: true });
    expect(
      viewerPictureStatus({ ...snapshot, phase: "connecting", stale: true, picture: "poster" }),
    ).toEqual({ state: "connecting", stale: true, hasPicture: true });
    expect(
      viewerPictureStatus({ ...snapshot, phase: "connecting", stale: true, picture: "none" }),
    ).toEqual({ state: "connecting", stale: true, hasPicture: false });
    expect(
      viewerPictureStatus({
        ...snapshot,
        phase: "failed",
        stale: true,
        picture: "frame",
        reason: "no-picture",
      }),
    ).toEqual({ state: "failed", stale: true, hasPicture: true, reason: "no-picture" });
    // The same subscription goes live when the tab wakes.
    expect(
      viewerPictureStatus({
        ...snapshot,
        phase: "failed",
        stale: true,
        picture: "poster",
        reason: "asleep",
      }),
    ).toEqual({ state: "asleep", stale: true, hasPicture: true });
    // A credential being refreshed reconnects by itself: the picture is late, not failed.
    expect(
      viewerPictureStatus({
        ...snapshot,
        phase: "failed",
        stale: true,
        picture: "frame",
        reason: "auth-expired",
      }),
    ).toEqual({ state: "connecting", stale: true, hasPicture: true });
    // A protected picture is no failure and shows nothing, whatever the canvas held.
    expect(
      viewerPictureStatus({
        ...snapshot,
        phase: "protected",
        stale: true,
        picture: "none",
        reason: "minimized",
      }),
    ).toEqual({ state: "protected", stale: true, hasPicture: false, reason: "minimized" });
    expect(viewerPictureStatus(null)).toBeNull();
  });

  it("reads every snapshot by the shared rule, as mobile reads its native surface's report", () => {
    for (const [phase, reason, picture] of [
      ["live", undefined, "frame"],
      ["connecting", undefined, "poster"],
      ["failed", "asleep", "none"],
      ["failed", "auth-expired", "poster"],
      ["failed", "no-picture", "frame"],
      ["failed", "decoder-unsupported", "none"],
      ["protected", "locked-screen", "none"],
    ] as const) {
      const stale = phase !== "live";
      expect(
        viewerPictureStatus({
          ...snapshot,
          phase,
          stale,
          picture,
          ...(reason ? { reason } : {}),
        }),
      ).toEqual(readMediaPicture({ phase, stale, hasPicture: picture !== "none", reason }));
    }
  });
});
