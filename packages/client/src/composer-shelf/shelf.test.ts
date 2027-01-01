import { describe, expect, it } from "vitest";
import { composerShelf, type ShelfMediaInput, type ShelfPlaceInput } from "./shelf.js";

/*
 * The one model every composer draws its shelf from. What can go wrong: a
 * photo is drawn as a file row; places alone are drawn as heavy tiles; a
 * page's piece shows its site's name twice; failures and waits stack up as
 * banners; a refused file offers a Retry that cannot help.
 */

const linkedIn: ShelfPlaceInput<string> = {
  key: "tab-1",
  kind: "page",
  source: "tab-1",
  title: "(15) Messaging | LinkedIn",
  url: "https://www.linkedin.com/messaging/",
};
const notes: ShelfPlaceInput<string> = {
  detail: "Studio Mac",
  key: "app:mac:com.apple.notes",
  kind: "app",
  source: "notes",
  title: "Notes",
};

function file(key: string, patch: Partial<ShelfMediaInput<string>> = {}): ShelfMediaInput<string> {
  return {
    key,
    mediaType: "application/pdf",
    name: `${key}.pdf`,
    sizeBytes: 1_258_291,
    source: key,
    transfer: "ready",
    ...patch,
  };
}

describe("composerShelf", () => {
  it("is empty with nothing on the draft", () => {
    const shelf = composerShelf({});
    expect(shelf).toMatchObject({ density: "line", empty: true, pieces: [], reply: null });
  });

  it("draws places alone as a line, titled cleanly and labelled whole", () => {
    const shelf = composerShelf({ places: [linkedIn, notes] });
    expect(shelf.density).toBe("line");
    expect(shelf.empty).toBe(false);
    const [page, app] = shelf.pieces;
    expect(page).toMatchObject({
      fullTitle: "(15) Messaging | LinkedIn",
      kind: "place",
      label: "(15) Messaging | LinkedIn, linkedin.com",
      removeLabel: "Remove Messaging",
      site: "linkedin.com",
      source: "tab-1",
      subtitle: "linkedin.com",
      title: "Messaging",
    });
    expect(app).toMatchObject({
      detail: "Studio Mac",
      placeKind: "app",
      site: null,
      subtitle: "Studio Mac",
      title: "Notes",
    });
  });

  it("puts places first and media after them in arrival order, as tiles", () => {
    const photo = file("photo", {
      mediaType: "image/png",
      name: "photo.png",
      preview: "blob:photo",
    });
    const shelf = composerShelf({ media: [file("roadmap"), photo], places: [linkedIn] });
    expect(shelf.density).toBe("tile");
    expect(shelf.pieces.map(({ key, kind }) => `${kind}:${key}`)).toEqual([
      "place:tab-1",
      "file:roadmap",
      "image:photo",
    ]);
    expect(shelf.pieces[1]).toMatchObject({ badge: "PDF", detail: "PDF · 1.2 MB" });
    expect(shelf.pieces[2]).toMatchObject({ preview: "blob:photo" });
  });

  it("draws an image this device cannot show, or an SVG, as a file", () => {
    const shelf = composerShelf({
      media: [
        file("restored", { mediaType: "image/png", name: "restored.png", preview: null }),
        file("vector", { mediaType: "image/svg+xml", name: "vector.svg", preview: "blob:svg" }),
      ],
    });
    expect(shelf.pieces.map((piece) => piece.kind)).toEqual(["file", "file"]);
    expect(shelf.pieces[0]).toMatchObject({ badge: "PNG" });
  });

  it("turns tiles on for a drag over the composer", () => {
    const shelf = composerShelf({ dropping: true, places: [linkedIn] });
    expect(shelf).toMatchObject({ density: "tile", dropping: true, empty: false });
  });

  it("says what a place is doing in its subtitle", () => {
    const shelf = composerShelf({
      places: [
        { ...linkedIn, auto: true },
        { ...linkedIn, key: "tab-2", state: "reading" },
        { ...linkedIn, key: "tab-3", state: "gone" },
        { ...notes, state: "gone" },
        { detail: null, key: "phone", kind: "phone", source: "phone", title: "Pixel" },
        { auto: true, key: "app", kind: "app", source: "app", title: "Xcode" },
      ],
    });
    expect(shelf.pieces.map((piece) => (piece.kind === "place" ? piece.subtitle : ""))).toEqual([
      "This tab · linkedin.com",
      "Reading page…",
      "Tab closed",
      "App quit",
      "Phone",
      "This app",
    ]);
    expect(shelf.pieces[0]).toMatchObject({ auto: true, state: "ready" });
    // Where a subtitle names a page's site, the words before it stand apart from it.
    expect(
      shelf.pieces.map((piece) => (piece.kind === "place" ? piece.subtitleLead : undefined)),
    ).toEqual(["This tab · ", null, null, null, null, null]);
    expect(composerShelf({ places: [linkedIn] }).pieces[0]).toMatchObject({
      site: "linkedin.com",
      subtitleLead: "",
    });
  });

  it("names an untitled page by its site", () => {
    const [piece] = composerShelf({
      places: [{ ...linkedIn, title: "  " }],
    }).pieces;
    expect(piece).toMatchObject({ fullTitle: "linkedin.com", title: "linkedin.com" });
  });

  it("says where each upload stands on the piece", () => {
    const shelf = composerShelf({
      media: [
        file("a", { transfer: "uploading" }),
        file("b", { transfer: "checking" }),
        file("c", { transfer: "paused" }),
        file("d", { error: "Too large.", transfer: "failed" }),
        file("e", { transfer: "sending" }),
      ],
    });
    expect(shelf.pieces.map((piece) => (piece.kind === "place" ? "" : piece.detail))).toEqual([
      "Uploading…",
      "Checking…",
      "Waiting for connection",
      "Too large.",
      "Sending…",
    ]);
    expect(shelf.pieces[3]).toMatchObject({
      retryLabel: "Try uploading d.pdf again",
      retryable: true,
    });
  });

  it("keeps one status line, the most pressing first", () => {
    const failed = file("roadmap", { transfer: "failed" });
    const paused = file("notes", { transfer: "paused" });
    expect(composerShelf({ media: [paused] }).status).toEqual({
      action: null,
      text: "1 file uploads when you’re back online.",
      tone: "caution",
    });
    expect(composerShelf({ media: [paused, { ...paused, key: "two" }] }).status?.text).toBe(
      "2 files upload when you’re back online.",
    );
    expect(composerShelf({ media: [paused, failed] }).status).toEqual({
      action: { keys: ["roadmap"], kind: "retry", label: "Try again" },
      text: "roadmap.pdf couldn’t upload.",
      tone: "danger",
    });
    expect(
      composerShelf({ media: [failed, failed], notice: "A message holds at most 10 files." })
        .status,
    ).toEqual({
      action: { kind: "dismiss", label: "Close" },
      text: "A message holds at most 10 files.",
      tone: "danger",
    });
    expect(
      composerShelf({ media: [failed, { ...failed, key: "other" }] }).status?.action,
    ).toMatchObject({ keys: ["roadmap", "other"], label: "Try all again" });
  });

  it("offers no Retry for a file the Host refused", () => {
    const refused = file("vector", {
      error: "This deployment does not accept files of this type.",
      retryable: false,
      transfer: "failed",
    });
    expect(composerShelf({ media: [refused] }).status).toEqual({
      action: null,
      text: "This deployment does not accept files of this type.",
      tone: "danger",
    });
    expect(composerShelf({ media: [refused, { ...refused, key: "x" }] }).status?.text).toBe(
      "2 files can’t be attached. Remove them to send.",
    );
    expect(composerShelf({ media: [refused] }).pieces[0]).toMatchObject({ retryable: false });
  });

  it("names the message it answers, even without an excerpt", () => {
    expect(
      composerShelf({ reply: { attribution: "Codex", excerpt: "I drafted three replies" } }).reply,
    ).toEqual({
      attribution: "Codex",
      excerpt: "I drafted three replies",
      label: "Replying to Codex: I drafted three replies",
    });
    expect(composerShelf({ reply: { attribution: "Quoted update", excerpt: "" } }).reply).toEqual({
      attribution: "Quoted update",
      excerpt: "",
      label: "Replying to Quoted update",
    });
  });
});

it("shows why a photo failed even when retry is possible and its tile has no subtitle", () => {
  const error = "Free up space on your computer and try again.";
  const photo = file("photo", {
    error,
    mediaType: "image/jpeg",
    preview: "blob:photo",
    transfer: "failed",
  });
  expect(composerShelf({ media: [photo] }).status).toMatchObject({
    action: { kind: "retry" },
    text: error,
  });
});
