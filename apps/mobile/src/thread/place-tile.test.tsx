// @vitest-environment happy-dom
import type { HostClient, NamedPlace } from "@opensteer/client/host";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";

/*
 * A site's icon on its ground. What can go wrong: an icon the phone already holds flashes its
 * initial each time a sheet opens; one drawn in white marks vanishes into the light ground; one
 * that cannot be read leaves an empty tile.
 */

const site = vi.hoisted(() => ({ favicon: null as string | null, ink: null as string | null }));

vi.mock("@opensteer/client/host", () => ({ faviconInk: () => site.ink }));
vi.mock("@opensteer/client/react", () => ({ useTabIcon: () => site.favicon }));
vi.mock("react-native", async () => {
  const { reactNative } = await import("../../test-support/tab-screen-mocks.js");
  return { ...reactNative, StyleSheet: { create: <T,>(styles: T) => styles } };
});
vi.mock("react-native-reanimated", () => ({
  default: {
    View: (props: { children?: ReactNode; style?: object[] }) => (
      <div data-face={JSON.stringify(Object.assign({}, ...(props.style ?? [])))}>
        {props.children}
      </div>
    ),
  },
  useAnimatedStyle: (style: () => object) => style(),
  withTiming: (value: number) => value,
}));
vi.mock("../ui/motion.js", () => ({ duration: { enter: 220, exit: 150 } }));
vi.mock("../ui/symbol.js", () => ({ Symbol: () => null }));
vi.mock("../ui/primitives.js", () => ({
  AppText: (props: { children?: ReactNode }) => <b>{props.children}</b>,
}));
vi.mock("../computers/app-mark.js", () => ({ MacAppIcon: () => <i data-app="" /> }));
vi.mock("../ui/favicon-image.js", () => ({
  FaviconImage: (props: { onError: () => void; onLoad: () => void }) => (
    <>
      <button onClick={props.onLoad}>decoded</button>
      <button onClick={props.onError}>unreadable</button>
    </>
  ),
}));

const { PlaceTile } = await import("./place-tile.js");
const { color } = await import("../theme.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  Object.assign(site, { favicon: null, ink: null });
});

const place: NamedPlace = {
  destination: null,
  icon: { kind: "site", ref: "icon", tabId: "tab", url: null },
  key: "tab",
  site: "analytics.google.com",
  title: "Analytics | Home",
};
function draw() {
  const container = document.createElement("div");
  root = createRoot(container);
  const render = () =>
    act(() =>
      root!.render(<PlaceTile hostClient={{} as HostClient} place={{ ...place }} size={40} />),
    );
  render();
  return {
    face: () => {
      const face = container.querySelector<HTMLElement>("[data-face]");
      return face === null ? null : JSON.parse(face.dataset["face"]!);
    },
    initial: () => container.querySelector("b")?.textContent,
    press: (words: string) =>
      act(() =>
        [...container.querySelectorAll("button")]
          .find((each) => each.textContent === words)!
          .click(),
      ),
    render,
  };
}

it("shows an icon it holds at once, and fades in one that arrives later", () => {
  site.favicon = "data:held";
  expect(draw().face()).toMatchObject({ backgroundColor: color.faviconBacking, opacity: 1 });
  act(() => root!.unmount());
  site.favicon = null;
  const late = draw();
  expect([late.initial(), late.face()]).toEqual(["A", null]);
  site.favicon = "data:late";
  late.render();
  expect(late.face().opacity).toBe(0);
  late.press("decoded");
  expect(late.face().opacity).toBe(1);
});

it("keeps light marks on the dark ground, and the initial where an icon cannot be read", () => {
  Object.assign(site, { favicon: "data:light", ink: "light" });
  const tile = draw();
  expect(tile.face().backgroundColor).toBe(color.surfacePressed);
  tile.press("unreadable");
  expect([tile.initial(), tile.face()]).toEqual(["A", null]);
});
