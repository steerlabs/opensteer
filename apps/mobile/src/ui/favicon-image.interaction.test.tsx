// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ImageStyle, ViewStyle } from "react-native";
import { afterEach, expect, it, vi } from "vitest";

const flat = (style: unknown): object =>
  Array.isArray(style) ? Object.assign({}, ...style.map(flat)) : ((style as object) ?? {});
vi.mock("react-native", () => ({
  Platform: { OS: "ios", Version: "26" },
  StyleSheet: { create: (styles: object) => styles },
  Image: (props: { source: { uri: string }; style: ImageStyle; onLoad?: () => void }) => (
    <img
      data-style={JSON.stringify(flat(props.style))}
      onLoad={props.onLoad}
      src={props.source.uri}
    />
  ),
  View: (props: { children: ReactNode; style: ViewStyle; testID?: string }) => (
    <div data-style={JSON.stringify(flat(props.style))} data-testid={props.testID}>
      {props.children}
    </div>
  ),
}));
const { FaviconImage } = await import("./favicon-image.js");
const { color } = await import("../theme.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  root = null;
});

/** 16×16, drawn by Node's zlib as a browser runtime draws one: a black letter on nothing. */
const blackLetter =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAGElEQVR4nGNgGLbgPw48asCoAfQ1YAgBABehO8VFpvXiAAAAAElFTkSuQmCC";
/** The same letter in a mid-tone blue, seen on any surface. */
const blueLetter =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAG0lEQVR4nGNgGJ5AqvjFf2x41IBRA+hrwNACALDOkzGoHQadAAAAAElFTkSuQmCC";

function draw(favicon: string, onLoad?: () => void) {
  const container = document.createElement("div");
  root = createRoot(container);
  const box = { borderRadius: 3, height: 20, opacity: 0, position: "absolute", width: 20 } as const;
  act(() =>
    root!.render(<FaviconImage favicon={favicon} style={box} {...(onLoad ? { onLoad } : {})} />),
  );
  return container;
}

it("stands an icon drawn only in dark marks on a light backing the box's size, inset", () => {
  const onLoad = vi.fn();
  const container = draw(blackLetter, onLoad);
  const backing = container.querySelector<HTMLElement>('[data-testid="favicon-backing"]')!;
  expect(JSON.parse(backing.dataset.style!)).toEqual({
    backgroundColor: color.faviconBacking,
    borderRadius: 3,
    height: 20,
    opacity: 0,
    overflow: "hidden",
    position: "absolute",
    width: 20,
  });
  const image = backing.querySelector("img")!;
  expect(image.getAttribute("src")).toBe(blackLetter);
  expect(JSON.parse(image.dataset.style!)).toEqual({
    height: "75%",
    left: "12.5%",
    position: "absolute",
    top: "12.5%",
    width: "75%",
  });
  // The page's own load event may already have come: count only the one sent here.
  onLoad.mockClear();
  act(() => {
    image.dispatchEvent(new Event("load"));
  });
  expect(onLoad).toHaveBeenCalledTimes(1);
});

it("draws an icon whose marks are seen on dark surfaces as it is", () => {
  const container = draw(blueLetter);
  expect(container.querySelector('[data-testid="favicon-backing"]')).toBeNull();
  const image = container.querySelector("img")!;
  expect(container.firstElementChild).toBe(image);
  expect(JSON.parse(image.dataset.style!)).toEqual({
    borderRadius: 3,
    height: 20,
    opacity: 0,
    position: "absolute",
    width: 20,
  });
});

vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../computers/app-mark.js", () => ({ AppMark: () => null, MacAppIcon: () => null }));
vi.mock("../browser/agent-surface.js", () => ({ opensteerAppGlyph: "app" }));

it("reads a sleeping cloud tab's saved icon on a phone without a viewer", async () => {
  const { PlaceMark } = await import("../thread/shelf/place-mark.js");
  const read = vi.fn(async () => blueLetter);
  const client = {
    getSnapshot: () => ({ connection: "connected" }),
    subscribe: () => () => {},
    readBrowserTabIcon: read,
  } as unknown as import("@opensteer/client/host").HostClient;
  const container = document.createElement("div");
  root = createRoot(container);
  const icon = {
    kind: "site" as const,
    tabId: "hbt:cloud:one",
    ref: "saved",
    url: "https://example.test/",
  };
  await act(async () => root!.render(<PlaceMark hostClient={client} icon={icon} size={20} />));
  expect(read).toHaveBeenCalledExactlyOnceWith(icon.tabId, icon.ref);
  expect(container.querySelector("img")?.getAttribute("src")).toBe(blueLetter);
});
