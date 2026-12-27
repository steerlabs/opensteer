// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createId } from "@opensteer/core";
import type { HostClient } from "@opensteer/client/host";
import type { StagedAttachment } from "../attachments/use-staged-attachments.js";
import type { ComposerQuote } from "../composer.js";
import type { ContextChip } from "../workspace/composer-context.js";
import { ComposerShelf, focusLastPiece } from "./composer-shelf.js";
import { useComposerShelf } from "./use-composer-shelf.js";

/*
 * The web composer's shelf, drawn from the shared model. What can go wrong: a
 * photo is drawn as a file row; places alone are drawn as heavy tiles; a page
 * shows its unread count and its site's name twice; a hover preview outlives
 * its piece or a scroll; Backspace strands focus on the page body; failures
 * and waits stack up as separate banners.
 */

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  if (root) act(() => root!.unmount());
  root = null;
  document.body.replaceChildren();
  vi.useRealTimers();
});

function chip(key: string, title: string, url: string, patch: Partial<ContextChip> = {}) {
  return {
    auto: false,
    computer: null,
    destination: { kind: "tab", tabId: key },
    gone: false,
    icon: { kind: "site", ref: null, url },
    key,
    part: null,
    pending: false,
    site: new URL(url).hostname,
    thumbnail: null,
    title,
    ...patch,
  } as ContextChip;
}

function staged(localId: string, patch: Partial<StagedAttachment> = {}): StagedAttachment {
  return {
    error: null,
    localId,
    mediaType: "application/pdf",
    mention: null,
    name: `${localId}.pdf`,
    part: null,
    previewUrl: null,
    progress: null,
    retryable: true,
    sizeBytes: 1_258_291,
    slot: null,
    status: "ready",
    ...patch,
  };
}

const linkedIn = chip("tab-1", "(15) Messaging | LinkedIn", "https://www.linkedin.com/messaging/");
const notes = chip("tab-2", "Notes", "https://notes.example.com/");

interface Draft {
  readonly chips: readonly ContextChip[];
  readonly dropping?: boolean;
  readonly items: readonly StagedAttachment[];
  readonly notice?: string | null;
  readonly quote?: ComposerQuote | null;
}

function mount(initial: Draft, hostClient: HostClient | null = null) {
  const calls = {
    dismiss: vi.fn(),
    leave: vi.fn(),
    removeFile: vi.fn(),
    removePlace: vi.fn(),
    removeReply: vi.fn(),
    retry: vi.fn(),
  };
  let set: (draft: Draft) => void = () => undefined;
  function Harness() {
    const [draft, setDraft] = useState(initial);
    set = setDraft;
    const shelf = useComposerShelf({
      chips: draft.chips,
      dropping: draft.dropping ?? false,
      items: draft.items,
      notice: draft.notice ?? null,
      quote: draft.quote ?? null,
      sending: new Set(),
    });
    return (
      <div className="composer">
        <ComposerShelf
          disabled={false}
          hostClient={hostClient}
          onDismissNotice={calls.dismiss}
          onLeave={calls.leave}
          onRemoveFile={(key) => {
            calls.removeFile(key);
            setDraft((current) => ({
              ...current,
              items: current.items.filter((item) => item.localId !== key),
            }));
          }}
          onRemovePlace={(key) => {
            calls.removePlace(key);
            setDraft((current) => ({
              ...current,
              chips: current.chips.filter((item) => item.key !== key),
            }));
          }}
          onRemoveReply={calls.removeReply}
          onRetry={calls.retry}
          shelf={shelf}
        />
      </div>
    );
  }
  const node = document.createElement("div");
  document.body.append(node);
  root = createRoot(node);
  act(() => root!.render(<Harness />));
  return { calls, node, update: (draft: Draft) => act(() => set(draft)) };
}

const pieces = (node: Element) =>
  [...node.querySelectorAll<HTMLElement>("[data-shelf-piece]")].map((piece) =>
    [...piece.classList].filter((name) => name !== "shelf-piece").join(" "),
  );
const button = (label: string) =>
  document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
function key(target: Element, name: string) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: name }));
  });
}

describe("the composer's shelf", () => {
  it("draws nothing for an empty draft", () => {
    const { node } = mount({ chips: [], items: [] });
    expect(node.querySelector(".composer-shelf")).toBeNull();
  });

  it("shows the total while some of the included items are out of view", () => {
    const { node } = mount({
      chips: [],
      items: [staged("air"), staged("notes"), staged("review")],
    });
    const row = node.querySelector("ul")!;
    let width = 370;
    Object.defineProperties(row, {
      clientWidth: { get: () => width },
      scrollWidth: { value: 600 },
    });
    const measure = () =>
      act(() => {
        row.dispatchEvent(new Event("scroll"));
      });
    measure();
    expect(node.textContent).toContain("3 items");
    row.scrollLeft = 230;
    measure();
    expect(node.textContent).toContain("3 items");
    width = 600;
    measure();
    expect(node.textContent).not.toContain("3 items");
  });

  it("draws places alone as a line, cleanly titled, and turns every piece into a tile with a file", () => {
    const { node, update } = mount({ chips: [linkedIn, notes], items: [] });
    const shelf = node.querySelector(".composer-shelf")!;
    expect(shelf.getAttribute("data-density")).toBe("line");
    expect(pieces(node)).toEqual([
      "shelf-piece--place shelf-piece--line",
      "shelf-piece--place shelf-piece--line",
    ]);
    const first = node.querySelector("[data-shelf-piece]")!;
    expect(first.querySelector(".shelf-piece__title")!.textContent).toBe("Messaging");
    expect(first.querySelector(".shelf-piece__subtitle")!.textContent).toBe("linkedin.com");
    // The whole title is still what a screen reader hears.
    expect(first.getAttribute("aria-label")).toBe("(15) Messaging | LinkedIn, linkedin.com");
    expect(button("Remove Messaging")).not.toBeNull();

    update({
      chips: [linkedIn, notes],
      items: [
        staged("roadmap"),
        staged("photo", { mediaType: "image/png", name: "photo.png", previewUrl: "blob:photo" }),
      ],
    });
    expect(shelf.getAttribute("data-density")).toBe("tile");
    expect(pieces(node)).toEqual([
      "shelf-piece--place shelf-piece--card",
      "shelf-piece--place shelf-piece--card",
      "shelf-piece--file shelf-piece--card",
      "shelf-piece--image",
    ]);
    const file = node.querySelector('[data-shelf-piece="roadmap"]')!;
    expect(file.querySelector(".shelf-doc")!.textContent).toBe("PDF");
    expect(file.querySelector(".shelf-piece__subtitle")!.textContent).toBe("PDF · 1.2 MB");
    expect(node.querySelector<HTMLImageElement>(".shelf-piece--image img")!.src).toBe("blob:photo");
  });

  it("shows where dropped files will land", () => {
    const { node } = mount({ chips: [linkedIn], dropping: true, items: [] });
    expect(node.querySelector(".composer-shelf")!.getAttribute("data-density")).toBe("tile");
    expect(node.querySelector(".shelf-ghost")).not.toBeNull();
  });

  it("names the message it answers, and takes it off", () => {
    const { calls, node } = mount({
      chips: [],
      items: [],
      quote: { attribution: "Codex", excerpt: "I drafted three replies", messageId: "m-1" },
    });
    const reply = node.querySelector(".composer-reply")!;
    expect(reply.getAttribute("aria-label")).toBe("Replying to Codex: I drafted three replies");
    expect(reply.textContent).toContain("Codex");
    act(() => button("Remove quote").click());
    expect(calls.removeReply).toHaveBeenCalledOnce();
  });

  it("says what is wrong on one line, with the one thing that answers it", () => {
    const { calls, node, update } = mount({
      chips: [],
      items: [staged("roadmap", { error: "Network lost.", status: "failed" })],
    });
    const status = () => node.querySelector(".composer-shelf__status");
    expect(status()!.className).toContain("composer-shelf__status--danger");
    expect(status()!.textContent).toContain("roadmap.pdf couldn’t upload.");
    expect(node.querySelector(".shelf-piece--failed .shelf-piece__subtitle")!.textContent).toBe(
      "Network lost.",
    );
    act(() => status()!.querySelector("button")!.click());
    expect(calls.retry).toHaveBeenCalledExactlyOnceWith(["roadmap"]);

    update({ chips: [], items: [staged("roadmap", { status: "waiting" })] });
    expect(status()!.className).toContain("composer-shelf__status--caution");
    expect(status()!.textContent).toBe("1 file uploads when you’re back online.");
    expect(node.querySelector(".shelf-piece--paused .shelf-piece__pause")).not.toBeNull();

    update({ chips: [], items: [], notice: "A message holds at most 10 files." });
    expect(node.querySelectorAll(".composer-shelf__status")).toHaveLength(1);
    act(() => button("Close").click());
    expect(calls.dismiss).toHaveBeenCalledOnce();
  });

  it("opens a staged document without sending it, then returns the keyboard to its tile", () => {
    const open = vi.fn(() => new Promise(() => {}));
    const part = {
      type: "artifact" as const,
      artifactId: createId("attachment"),
      name: "outline.pdf",
      mediaType: "application/pdf",
      sizeBytes: 123,
    };
    const { calls, node } = mount(
      {
        chips: [],
        items: [staged("outline", { part }), staged("second", { status: "uploading" })],
      },
      {
        subscribe: () => () => {},
        transcriptFiles: { open, sleepingComputer: () => null, cachedText: () => undefined },
      } as unknown as HostClient,
    );
    expect(button("Preview second.pdf")).toBeNull();
    const preview = button("Preview outline.pdf");
    expect(preview).not.toBeNull();
    preview.focus();
    act(() => preview.click());
    expect(open).toHaveBeenCalledExactlyOnceWith(
      null,
      { kind: "attachment", attachmentId: part.artifactId },
      expect.any(AbortSignal),
    );
    key(button("Close"), "Escape");
    expect(document.activeElement).toBe(preview);
    expect(calls.removeFile).not.toHaveBeenCalled();
    expect(node.querySelectorAll("[data-shelf-piece]")).toHaveLength(2);
    act(() => button("Remove outline.pdf").click());
    expect(calls.removeFile).toHaveBeenCalledExactlyOnceWith("outline");
  });

  it("retries a failed photo when it is pressed, and opens a ready one larger", () => {
    const { calls, node } = mount({
      chips: [],
      items: [
        staged("failed", {
          mediaType: "image/png",
          name: "failed.png",
          previewUrl: "blob:failed",
          status: "failed",
        }),
        staged("ready", { mediaType: "image/jpeg", name: "beach.jpg", previewUrl: "blob:beach" }),
      ],
    });
    act(() => button("Try uploading failed.png again").click());
    expect(calls.retry).toHaveBeenCalledExactlyOnceWith(["failed"]);
    act(() => button("Preview beach.jpg").click());
    const preview = document.querySelector(".shelf-preview")!;
    expect(preview.querySelector("img")!.getAttribute("src")).toBe("blob:beach");
    expect(preview.textContent).toContain("JPG · 1.2 MB");
    expect(document.activeElement).toBe(preview.querySelector('button[aria-label="Close"]'));
    key(preview, "Escape");
    expect(document.querySelector(".shelf-preview")).toBeNull();
    expect(node.querySelector('[data-shelf-piece="ready"]')).not.toBeNull();
  });

  it("removes a focused piece with Backspace and lands on its neighbour, then the words", () => {
    const { calls, node } = mount({ chips: [linkedIn, notes], items: [staged("roadmap")] });
    expect(focusLastPiece(node)).toBe(true);
    expect(document.activeElement).toBe(button("Remove roadmap.pdf"));
    key(document.activeElement!, "ArrowLeft");
    expect(document.activeElement).toBe(button("Remove Notes"));
    key(document.activeElement!, "Backspace");
    expect(calls.removePlace).toHaveBeenCalledExactlyOnceWith("tab-2");
    expect(document.activeElement).toBe(button("Remove Messaging"));
    key(document.activeElement!, "Delete");
    expect(document.activeElement).toBe(button("Remove roadmap.pdf"));
    expect(calls.leave).not.toHaveBeenCalled();
    key(document.activeElement!, "Backspace");
    expect(calls.removeFile).toHaveBeenCalledExactlyOnceWith("roadmap");
    expect(calls.leave).toHaveBeenCalledOnce();
    expect(node.querySelector(".composer-shelf")).toBeNull();
    expect(focusLastPiece(node)).toBe(false);
  });

  it("sends focus back to the words when a piece is pressed away", () => {
    const { calls } = mount({ chips: [linkedIn], items: [] });
    act(() => button("Remove Messaging").click());
    expect(calls.removePlace).toHaveBeenCalledExactlyOnceWith("tab-1");
    expect(calls.leave).toHaveBeenCalledOnce();
  });

  it("previews a page on hover, and never outlives a scroll or the piece", () => {
    vi.useFakeTimers();
    const shot = "data:image/jpeg;base64,AAAA";
    const { node, update } = mount({ chips: [{ ...linkedIn, thumbnail: shot }], items: [] });
    const piece = () => node.querySelector<HTMLElement>('[data-shelf-piece="tab-1"]')!;
    const hover = () =>
      act(() => {
        piece().dispatchEvent(
          new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }),
        );
        vi.advanceTimersByTime(500);
      });
    hover();
    const peek = () => document.querySelector(".piece-peek");
    expect(peek()).not.toBeNull();
    expect(peek()!.querySelector("img")!.getAttribute("src")).toBe(shot);
    expect(peek()!.textContent).toContain("(15) Messaging | LinkedIn");
    expect(peek()!.textContent).toContain("www.linkedin.com/messaging/");
    act(() => {
      window.dispatchEvent(new Event("scroll"));
    });
    expect(peek()).toBeNull();
    hover();
    expect(peek()).not.toBeNull();
    update({ chips: [], items: [] });
    expect(peek()).toBeNull();
  });

  it("offers no preview for a page still being read", () => {
    vi.useFakeTimers();
    const { node } = mount({ chips: [{ ...linkedIn, pending: true }], items: [] });
    const piece = node.querySelector<HTMLElement>('[data-shelf-piece="tab-1"]')!;
    expect(piece.className).toContain("shelf-piece--reading");
    expect(piece.querySelector(".shelf-piece__subtitle")!.textContent).toBe("Reading page…");
    act(() => {
      piece.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      vi.advanceTimersByTime(500);
    });
    expect(document.querySelector(".piece-peek")).toBeNull();
  });

  it("places the page hover preview below the piece when there is no room above it", () => {
    vi.useFakeTimers();
    const { node } = mount({
      chips: [{ ...linkedIn, thumbnail: "data:image/jpeg;base64,AAAA" }],
      items: [],
    });
    const piece = node.querySelector<HTMLElement>('[data-shelf-piece="tab-1"]')!;
    vi.spyOn(piece, "getBoundingClientRect").mockReturnValue({
      bottom: 70,
      height: 30,
      left: 24,
      right: 224,
      toJSON: () => ({}),
      top: 40,
      width: 200,
      x: 24,
      y: 40,
    });
    act(() => {
      piece.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      vi.advanceTimersByTime(500);
    });
    const peek = document.querySelector<HTMLElement>(".piece-peek")!;
    expect(peek.style.top).toBe("78px");
    expect(peek.style.bottom).toBe("");
  });
});
