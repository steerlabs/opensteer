// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"enableIframePageLoading":true}}

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createId, type AttachmentId } from "@opensteer/core";
import type { MessageEntry } from "@opensteer/client/host";
import { MockHostClient } from "@opensteer/client/mock";
import { TranscriptImageContext } from "@opensteer/client/react";
import { visualMediaType } from "@opensteer/shared/transcriptMedia";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AgentTranscript } from "./agent-activity.js";
import { TranscriptVisual } from "./transcript-visual.js";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const threadId = createId("thread");
const roots: Root[] = [];
let client: MockHostClient;
/** The address the Host signs for the visual next, or why it has none. */
let minted: string | "offline";
let renew: () => void;
let reload: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IntersectionObserver", undefined);
  minted = "about:blank#1";
  renew = () => undefined;
  client = new MockHostClient({ latencyMs: 0 });
  const snapshot = { ...client.getSnapshot(), transcriptMediaAvailable: true };
  vi.spyOn(client, "getSnapshot").mockReturnValue(snapshot);
  vi.spyOn(client.assetUrls, "imageResult").mockImplementation(async () =>
    minted === "offline"
      ? { status: "unavailable", reason: "missing", offline: true }
      : {
          status: "ok",
          width: null,
          height: null,
          revision: "r1",
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          url: "/media/token/file",
          source: minted,
          mediaType: visualMediaType,
        },
  );
  vi.spyOn(client.assetUrls, "subscribeImage").mockImplementation((_d, _t, _s, _v, listener) => {
    renew = listener;
    return () => undefined;
  });
  reload = vi.spyOn(client.assetUrls, "get").mockImplementation(async () => {
    renew();
    return { status: "unavailable", reason: "missing" };
  });
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  client.dispose();
  document.body.replaceChildren();
  Reflect.deleteProperty(window, "opensteerDesktop");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function draw(node: React.ReactNode) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => root.render(node));
  const unmount = () => {
    roots.splice(roots.indexOf(root), 1);
    act(() => root.unmount());
  };
  return { container, unmount };
}

const drawVisual = (attachmentId: AttachmentId = createId("attachment")) =>
  draw(
    <TranscriptImageContext value={{ client, threadId }}>
      <TranscriptVisual source={{ kind: "attachment", attachmentId }} title="Cash runway" />
    </TranscriptImageContext>,
  );

const frameOf = (container: HTMLElement) => container.querySelector("iframe")!;
const boxOf = (container: HTMLElement) =>
  container.querySelector<HTMLElement>(".transcript-visual__frame")!;
const button = (container: HTMLElement, name: string) =>
  container.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!;

function send(
  container: HTMLElement,
  data: unknown,
  { origin = "null", source = frameOf(container).contentWindow as Window | null } = {},
) {
  act(() => {
    window.dispatchEvent(new MessageEvent("message", { source, origin, data }));
  });
}
const sendHeight = (container: HTMLElement, height: number) =>
  send(container, { type: "visual-height", height });
const load = (container: HTMLElement) =>
  act(() => {
    frameOf(container).dispatchEvent(new Event("load"));
  });
const wait = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const focus = (element: HTMLElement) => act(() => element.focus());
const focusFrame = (container: HTMLElement) => focus(frameOf(container));

it.each([
  ["a task", false],
  ["Talk", true],
])("draws a visual message in %s as its visual alone, named by its words", async (_, talk) => {
  const message: MessageEntry = {
    author: { cause: "test", kind: "platform" },
    attachments: [
      {
        type: "artifact",
        artifactId: createId("attachment"),
        mediaType: visualMediaType,
        name: "cash-runway.html",
        sizeBytes: 900,
      },
    ],
    body: " Cash runway to June ",
    createdAt: "2026-08-16T10:00:02.000Z",
    direct: true,
    id: "message-visual",
    kind: "message",
    messageKind: "assistant",
    runId: createId("run"),
  };
  const { container } = await draw(
    <AgentTranscript
      attachmentReader={client}
      conversation={talk}
      entries={[message]}
      threadId={threadId}
    />,
  );
  await wait(0);
  expect(frameOf(container).title).toBe("Cash runway to June");
  expect(container.querySelector(".transcript-media")).toBeNull();
  expect(container.querySelector(".md-prose, .reply__bubble")).toBeNull();
  expect(container.querySelector('[aria-label="Copy reply"]')).toBeNull();
  expect(container.textContent).not.toContain("Cash runway");
  expect(container.textContent).not.toContain("cash-runway.html");
});

it("keeps the frame isolated and hears only its own page", async () => {
  const { container } = await drawVisual();
  const frame = frameOf(container);
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
  expect(frame.getAttribute("allow")).toBe("fullscreen");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  const height = { type: "visual-height", height: 450 };
  send(container, height, { source: window });
  send(container, height, { origin: "https://other.invalid" });
  expect(boxOf(container).style.height).toBe("320px");
  send(container, height);
  expect(boxOf(container).style.height).toBe("450px");
});

it("opens again at the height its page last had", async () => {
  const attachmentId = createId("attachment");
  const first = await drawVisual(attachmentId);
  sendHeight(first.container, 812);
  first.unmount();
  const again = await drawVisual(attachmentId);
  expect(boxOf(again.container).style.height).toBe("812px");
  expect(boxOf((await drawVisual()).container).style.height).toBe("320px");
});

it("keeps a page that is up through every renewal of its address", async () => {
  const { container } = await drawVisual();
  sendHeight(container, 450);
  const frame = frameOf(container);
  for (const next of ["about:blank#2", "offline"]) {
    minted = next;
    await act(async () => renew());
    expect(frameOf(container)).toBe(frame);
    expect(frame.getAttribute("src")).toBe("about:blank#1");
  }
});

it("asks once more for a page that loads and says nothing, then offers Reload", async () => {
  const { container } = await drawVisual();
  const first = frameOf(container);
  load(container);
  await wait(1_400);
  expect(reload).not.toHaveBeenCalled();
  minted = "about:blank#2";
  await wait(200);
  expect(reload).toHaveBeenCalledOnce();
  expect(frameOf(container)).not.toBe(first);
  expect(frameOf(container).getAttribute("src")).toBe("about:blank#2");
  load(container);
  await wait(1_600);
  expect(reload).toHaveBeenCalledOnce();
  expect(container.querySelector("iframe")).toBeNull();
  expect(container.textContent).toContain("This visual didn't load.");

  minted = "about:blank#3";
  await act(async () => button(container, "Reload Cash runway").click());
  expect(reload).toHaveBeenCalledTimes(2);
  load(container);
  sendHeight(container, 260);
  await wait(5_000);
  expect(frameOf(container).getAttribute("src")).toBe("about:blank#3");
  expect(boxOf(container).style.height).toBe("260px");
});

it("leaves a page alone that reported in before its frame finished loading", async () => {
  const { container } = await drawVisual();
  sendHeight(container, 450);
  load(container);
  await wait(5_000);
  expect(reload).not.toHaveBeenCalled();
  expect(container.querySelector("iframe")).not.toBeNull();
});

it("says when the computer holding it is offline", async () => {
  minted = "offline";
  const { container } = await drawVisual();
  expect(container.textContent).toContain("Computer offline.");
  expect(button(container, "Reload Cash runway")).not.toBeNull();
});

it.each(["with a top layer", "without one"])(
  "opens over the window in the same frame, %s",
  async (support) => {
    const showPopover = vi.fn();
    if (support === "with a top layer") Object.assign(HTMLElement.prototype, { showPopover });
    else Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    const acquireOverlay = vi.fn(async () => undefined);
    const releaseOverlay = vi.fn(async () => undefined);
    Reflect.set(window, "opensteerDesktop", {
      browserPresentation: { acquireOverlay, releaseOverlay },
    });
    try {
      const { container } = await drawVisual();
      sendHeight(container, 450);
      const frame = frameOf(container);
      const expand = button(container, "Expand Cash runway");
      const dialog = () => container.querySelector<HTMLElement>('[role="dialog"]');
      expect(dialog()).toBeNull();
      expect(acquireOverlay).not.toHaveBeenCalled();

      await act(async () => expand.click());
      expect(dialog()?.querySelector("h2")?.textContent).toBe("Cash runway");
      expect(frameOf(container)).toBe(frame);
      expect(dialog()?.contains(frame)).toBe(true);
      expect(acquireOverlay).toHaveBeenCalledOnce();
      expect(showPopover).toHaveBeenCalledTimes(support === "with a top layer" ? 1 : 0);
      expect(document.activeElement).toBe(button(container, "Close"));

      // Its own height changes; its place in the conversation does not.
      sendHeight(container, 300);
      expect(frame.style.height).toBe("300px");
      expect(boxOf(container).style.height).toBe("450px");

      await act(async () => button(container, "Close").click());
      expect(dialog()).toBeNull();
      expect(frameOf(container)).toBe(frame);
      expect(releaseOverlay).toHaveBeenCalledOnce();
      expect(document.activeElement).toBe(expand);
      expect(boxOf(container).style.height).toBe("450px");
      sendHeight(container, 480);
      await wait(200);
      expect(boxOf(container).style.height).toBe("480px");

      await act(async () => expand.click());
      await act(async () => button(container, "Close visual").click());
      expect(dialog()).toBeNull();

      await act(async () => expand.click());
      act(() => {
        button(container, "Close").dispatchEvent(
          new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }),
        );
      });
      expect(dialog()).toBeNull();

      // Escape inside the page closes it only while the reader is in that page.
      await act(async () => expand.click());
      send(container, { type: "visual-escape" });
      expect(dialog()).not.toBeNull();
      focusFrame(container);
      send(container, { type: "visual-escape" });
      expect(dialog()).toBeNull();
      expect(frameOf(container)).toBe(frame);
      expect(document.activeElement).toBe(expand);
    } finally {
      Reflect.deleteProperty(HTMLElement.prototype, "showPopover");
    }
  },
);

it("asks before opening a link, and only for one the reader pressed", async () => {
  const activation = { isActive: true };
  Object.defineProperty(navigator, "userActivation", { configurable: true, value: activation });
  try {
    const { container } = await drawVisual();
    sendHeight(container, 450);
    const url = "https://www.example.test/reports/june?view=full";
    const press = () => send(container, { type: "visual-link", url });
    const link = () => container.querySelector<HTMLAnchorElement>("a");

    focus(button(container, "Expand Cash runway"));
    press();
    expect(link()).toBeNull();

    focusFrame(container);
    activation.isActive = false;
    press();
    expect(link()).toBeNull();

    activation.isActive = true;
    press();
    expect(link()?.href).toBe(url);
    expect(link()?.target).toBe("_blank");
    expect(link()?.rel).toBe("noreferrer");
    expect(container.textContent).toContain(url);
    expect(boxOf(container).style.height).toBe("450px");
    act(() => button(container, "Close").click());
    expect(link()).toBeNull();
  } finally {
    Reflect.deleteProperty(navigator, "userActivation");
  }
});
