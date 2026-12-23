// @vitest-environment happy-dom
import { composerShelf, type ComposerShelfInput } from "@opensteer/client/composer-shelf";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  layoutPhones,
  layoutTextSizes,
  type LayoutPhone,
} from "../../../test-support/layout-phones.js";
import { inside, layout, layoutWindow, overlaps } from "../../../test-support/yoga-frames.js";

/*
 * The composer bar holding its shelf, laid out by React Native's own layout engine, on the
 * smallest phone, iPhone Duo beside its bar, a 393-point phone and a 760-point pane, at rest and
 * open, at the default and the largest text size. What can go wrong: a piece runs outside the glass
 * or over the words; pieces in one row stand at different heights, or wrap; a × covers a title; a photo is not square, or not
 * the height of the cards beside it; a title or status is clipped from the top or bottom at a
 * large text size; the reply bar is too short to tap; an empty shelf changes the resting capsule.
 */

const springChain: Record<string, () => unknown> = {};
for (const step of ["springify", "damping", "stiffness", "mass", "duration", "delay"])
  springChain[step] = () => springChain;

vi.mock("react-native", async () => {
  const React = await import("react");
  const { layoutReactNative } = await import("../../../test-support/yoga-frames.js");
  return {
    ...layoutReactNative,
    Modal: (props: { readonly children?: ReactNode }) =>
      React.createElement("div", null, props.children),
  };
});
vi.mock(
  "react-native-gesture-handler",
  async () => (await import("../../../test-support/yoga-frames.js")).layoutGestures,
);
vi.mock("react-native-reanimated", async () => {
  const { layoutReanimated } = await import("../../../test-support/yoga-frames.js");
  return { ...layoutReanimated, LinearTransition: springChain };
});
vi.mock("../../ui/glass.js", async () => {
  const { View } = (await import("../../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    GlassSurface: (props: { readonly children?: ReactNode; readonly style?: unknown }) => (
      <View style={props.style} testID="glass">
        {props.children}
      </View>
    ),
    useLiquidGlass: () => false,
  };
});
vi.mock("../../ui/symbol.js", async () => {
  const { View } = (await import("../../../test-support/yoga-frames.js")).layoutReactNative;
  return {
    Symbol: (props: { readonly size?: number }) => (
      <View style={{ height: props.size ?? 17, width: props.size ?? 17 }} />
    ),
  };
});
vi.mock("../../computers/app-mark.js", async () => {
  const { View } = (await import("../../../test-support/yoga-frames.js")).layoutReactNative;
  const Mark = (props: { readonly size?: number }) => (
    <View style={{ height: props.size ?? 32, width: props.size ?? 32 }} />
  );
  return { AppMark: Mark, MacAppIcon: Mark };
});
vi.mock("expo-clipboard", () => ({ setStringAsync: async () => true }));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => undefined }));
vi.mock("../../platform/attachment-draft-files.js", () => ({}));

const { ComposerBar, composerLaneHeight } = await import("../composer-bar.js");
const { ComposerShelf } = await import("./composer-shelf.js");
const { Pressable, View } = (await import("../../../test-support/yoga-frames.js"))
  .layoutReactNative;
const { controlFontScaleLimit, shelf: tokens, space, type } = await import("../../theme.js");
type ShelfPlace = import("./use-composer-shelf.js").ShelfPlace;
type ComposerAttachment = import("../draft-attachments.js").ComposerAttachment;

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  layoutWindow.fontScale = 1;
});

const phones: readonly LayoutPhone[] = [
  ...layoutPhones,
  {
    header: 96,
    insets: { bottom: 34, left: 0, right: 0, top: 54 },
    name: "a 393-point phone",
    window: { height: 852, width: 393 },
  },
  {
    header: 72,
    insets: { bottom: 20, left: 0, right: 0, top: 24 },
    name: "a 760-point pane",
    window: { height: 1024, width: 760 },
  },
];

const linkedIn: ShelfPlace = {
  auto: false,
  detail: null,
  icon: { kind: "site", ref: null, url: "https://www.linkedin.com/messaging/" },
  key: "tab-1",
  kind: "page",
  state: "ready",
  title: "(15) Messaging | LinkedIn",
  url: "https://www.linkedin.com/messaging/",
};
const gmail: ShelfPlace = {
  auto: true,
  detail: null,
  icon: { kind: "site", ref: null, url: "https://mail.google.com/mail/u/0/#inbox" },
  key: "tab-gmail",
  kind: "page",
  state: "ready",
  title: "Inbox (49,238) - person@example.com - Gmail",
  url: "https://mail.google.com/mail/u/0/#inbox",
};
const notes: ShelfPlace = {
  auto: false,
  detail: "Studio Mac",
  icon: { bundleId: "com.apple.Notes", kind: "app", machineId: "rnr_mac", name: "Notes" },
  key: "app:rnr_mac:com.apple.notes",
  kind: "app",
  state: "ready",
  title: "Launch plan",
  url: null,
};

function file(name: string, patch: Partial<ComposerAttachment> = {}): ComposerAttachment {
  return {
    attachmentId: `att:${name}`,
    error: null,
    localUri: `file:///private/${name}.draft`,
    mediaType: "application/pdf",
    name,
    retryable: true,
    sizeBytes: 1_258_291,
    status: "ready",
    ...patch,
  };
}
const place = (shown: ShelfPlace) => ({ ...shown, source: shown });
const media = (item: ComposerAttachment, transfer: "ready" | "failed" | "paused" = "ready") => ({
  error: item.error,
  key: item.localUri ?? item.name,
  mediaType: item.mediaType,
  name: item.name,
  preview: item.mediaType.startsWith("image/") ? item.localUri : null,
  retryable: item.retryable,
  sizeBytes: item.sizeBytes,
  source: item,
  transfer,
});

type Shape = "capsule" | "rounded";
interface Case {
  readonly name: string;
  readonly shelf: ComposerShelfInput<ShelfPlace, ComposerAttachment>;
}

const shelves: readonly Case[] = [
  {
    name: "places alone",
    shelf: { places: [place(linkedIn), place(gmail), place(notes)] },
  },
  {
    name: "a place, a file and a photo",
    shelf: {
      media: [media(file("Q4 roadmap.pdf")), media(file("beach.jpg", { mediaType: "image/jpeg" }))],
      places: [place(linkedIn)],
    },
  },
  {
    name: "a reply above a place",
    shelf: {
      places: [place(linkedIn)],
      reply: { attribution: "Codex", excerpt: "I drafted three replies to the hiring thread" },
    },
  },
  {
    name: "a failed photo and a file waiting for the connection",
    shelf: {
      media: [
        media(file("beach.jpg", { mediaType: "image/jpeg", status: "error" }), "failed"),
        media(file("notes.pdf", { status: "uploading" }), "paused"),
      ],
    },
  },
];

function Bar(props: {
  readonly phone: LayoutPhone;
  readonly shape: Shape;
  readonly shelf: ComposerShelfInput<ShelfPlace, ComposerAttachment>;
}) {
  const { width, height } = props.phone.window;
  return (
    <View
      style={{
        height,
        justifyContent: "flex-end",
        paddingBottom: props.phone.insets.bottom + 8,
        paddingHorizontal: 16,
        width,
      }}
    >
      <ComposerBar
        {...(props.shape === "rounded"
          ? { accessory: <View style={{ height: 32, width: 96 }} testID="pills" /> }
          : {})}
        action={<View style={{ height: 44, width: 44 }} testID="send" />}
        field={
          // The words' lane, holding the editor at the height it takes for one line: a body
          // line at the text size it is capped at, and its padding (`ui/composer-editor.tsx`).
          <Pressable style={{ justifyContent: "center", minHeight: composerLaneHeight }}>
            <View
              style={{
                height:
                  type.body.lineHeight * Math.min(layoutWindow.fontScale, controlFontScaleLimit) +
                  space[6] * 2,
              }}
              testID="field"
            />
          </Pressable>
        }
        leading={<View style={{ height: 44, width: 44 }} testID="plus" />}
        shape={props.shape}
        shelf={
          <ComposerShelf
            disabled={false}
            hostClient={null}
            onDismissNotice={() => undefined}
            onRemoveFile={() => undefined}
            onRemovePlace={() => undefined}
            onRemoveReply={() => undefined}
            onRetry={() => undefined}
            shelf={composerShelf(props.shelf)}
          />
        }
      />
    </View>
  );
}

async function laidOut(
  phone: LayoutPhone,
  fontScale: number,
  props: Omit<Parameters<typeof Bar>[0], "phone">,
) {
  Object.assign(layoutWindow, phone.window, { fontScale });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<Bar phone={phone} {...props} />));
  const frames = await layout(container, phone.window);
  const by = (id: string) => container.querySelector(`[data-testid="${id}"]`)!;
  return { by, container, frames };
}

/** Each piece of the row: its own outer view, one per key. */
function pieceFrames(container: Element, frames: Awaited<ReturnType<typeof layout>>) {
  const row = container.querySelector(
    '[aria-label="Included with your message"] [data-rn="ScrollContent"]',
  );
  return [...(row?.children ?? [])].map((child) => ({
    element: child,
    frame: frames.frame(child.firstElementChild ?? child),
  }));
}

/** The texts a person sees: not the copies a host's line measures itself by, unseen. */
function drawnTexts(element: Element): Element[] {
  return [...element.querySelectorAll('[data-rn="Text"]')].filter(
    (text) => !text.closest('[data-testid="host-line-measure"], [data-testid="host-line-room"]'),
  );
}

const cases = phones.flatMap((phone) =>
  layoutTextSizes.flatMap((fontScale) =>
    shelves.flatMap((shelf) =>
      (["capsule", "rounded"] as const).map((shape) => ({ ...shelf, fontScale, phone, shape })),
    ),
  ),
);

describe("the composer's shelf, laid out", () => {
  it.each(cases)(
    "holds $name inside the $shape glass on $phone.name at text size $fontScale",
    async ({ fontScale, phone, shape, shelf }) => {
      const { by, container, frames } = await laidOut(phone, fontScale, {
        shape,
        shelf,
      });
      expect(frames.settled).toBe(true);
      const glass = frames.frame(by("glass"));
      const field = frames.frame(by("field"));
      expect(glass.x).toBeGreaterThanOrEqual(0);
      expect(glass.x + glass.width).toBeLessThanOrEqual(phone.window.width + 0.5);
      expect(glass.y).toBeGreaterThanOrEqual(0);

      const pieces = pieceFrames(container, frames);
      if (shelf.places || shelf.media) {
        expect(pieces.length).toBe((shelf.places?.length ?? 0) + (shelf.media?.length ?? 0));
        // One row, one height: never wrapped, each starting the bar's inset inside its glass.
        const tops = new Set(pieces.map(({ frame }) => Math.round(frame.y)));
        expect(tops.size).toBe(1);
        const heights = new Set(pieces.map(({ frame }) => Math.round(frame.height)));
        expect(heights.size).toBe(1);
        const [first] = pieces;
        expect(first!.frame.x).toBeGreaterThanOrEqual(glass.x + tokens.inset - 0.5);
        expect(first!.frame.y).toBeGreaterThanOrEqual(glass.y + tokens.inset - 0.5);
        for (const { element, frame } of pieces) {
          expect(frame.height).toBeGreaterThanOrEqual(tokens.tile);
          // Above the words, never over them.
          expect(overlaps(frame, field)).toBe(false);
          expect(frame.y + frame.height).toBeLessThanOrEqual(field.y + 0.5);
          // Its × is in the same corner of every piece, clear of the words.
          const badge = frames.frame(element.querySelector('[aria-label^="Remove "]')!);
          expect(badge.y - frame.y).toBeCloseTo(tokens.badgeInset, 0);
          expect(frame.x + frame.width - badge.x - badge.width).toBeCloseTo(tokens.badgeInset, 0);
          for (const text of drawnTexts(element))
            expect(overlaps(frames.frame(text), badge)).toBe(false);
          // No word clipped from the top or bottom of its piece, at any text size.
          for (const text of drawnTexts(element))
            expect(inside(frames.frame(text), frame)).toBe(true);
        }
        const photo = pieces.find(({ element }) => element.querySelector('[data-rn="Image"]'));
        if (photo) {
          expect(photo.frame.width).toBeCloseTo(photo.frame.height, 1);
          expect(photo.frame.height).toBeCloseTo(pieces[0]!.frame.height, 1);
        }
      }

      const reply = container.querySelector('[aria-label^="Replying to "]');
      if (reply) {
        const bar = frames.frame(reply);
        expect(inside(bar, glass)).toBe(true);
        expect(bar.height).toBeGreaterThanOrEqual(44);
        for (const { frame } of pieces) expect(frame.y).toBeGreaterThanOrEqual(bar.y + bar.height);
        const remove = frames.frame(container.querySelector('[aria-label="Remove quote"]')!);
        expect(inside(remove, bar)).toBe(true);
      }

      const status = [...container.querySelectorAll('[data-rn="Text"]')].find((text) =>
        /couldn’t upload|back online/u.test(text.textContent ?? ""),
      );
      if (shelf.media?.some((item) => item.transfer !== "ready")) {
        expect(status).toBeDefined();
        const line = frames.frame(status!);
        expect(inside(line, glass)).toBe(true);
        for (const { frame } of pieces)
          expect(line.y).toBeGreaterThanOrEqual(frame.y + frame.height);
        expect(line.y + line.height).toBeLessThanOrEqual(field.y + 0.5);
      }
    },
  );

  it.each(phones.flatMap((phone) => layoutTextSizes.map((fontScale) => ({ fontScale, phone }))))(
    "stands the row over the resting line, and is only that line without one, on $phone.name at text size $fontScale",
    async ({ fontScale, phone }) => {
      const bare = await laidOut(phone, fontScale, { shape: "capsule", shelf: {} });
      const line = bare.frames.frame(bare.by("glass")).height;
      // At the default size that is 48 points inside a hairline rim; larger words grow the one line.
      if (fontScale === 1) expect(line).toBeLessThan(50);
      act(() => roots.pop()!.unmount());
      document.body.replaceChildren();
      const { by, container, frames } = await laidOut(phone, fontScale, {
        shape: "capsule",
        shelf: { places: [place({ ...linkedIn, auto: true })] },
      });
      const glass = frames.frame(by("glass"));
      const [piece] = pieceFrames(container, frames);
      expect(glass.height).toBeCloseTo(line + tokens.inset + piece!.frame.height, 1);
      // The controls keep to the line under it.
      for (const control of ["plus", "field", "send"])
        expect(frames.frame(by(control)).y).toBeGreaterThanOrEqual(
          piece!.frame.y + piece!.frame.height,
        );
    },
  );
});
