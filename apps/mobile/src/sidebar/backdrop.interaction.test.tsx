// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * What the drawer arrives over. What can go wrong:
 * - the dim does not follow the drawer, so the screen is dark before the drawer moves or stays
 *   light under it;
 * - the glass and the dim come late, so the first points of a swipe show nothing and the reader
 *   cannot tell the drawer is coming, or run ahead of the finger, so a slow pull looks finished
 *   long before it is;
 * - the dim stops short where nothing darkens what is blurred, so the list is unreadable over a
 *   white page;
 * - the material is missing when a swipe starts, so it frosts from nothing a frame late, or is
 *   held where the drawer cannot come, or ignores Reduce Transparency;
 * - the backdrop takes touches or is read by a screen reader;
 * - the screen's own pane keeps a filter while the drawer is closed.
 */

const harness = vi.hoisted(() => ({
  material: true,
  os: "ios",
  version: 26 as number | string,
  reduceTransparency: false,
}));

vi.mock("react-native", () => ({
  AccessibilityInfo: {
    addEventListener: () => ({ remove: () => undefined }),
    isReduceTransparencyEnabled: async () => harness.reduceTransparency,
  },
  get Platform() {
    return { OS: harness.os, Version: harness.version };
  },
  StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles },
  View: (props: {
    accessibilityElementsHidden?: boolean;
    children?: ReactNode;
    pointerEvents?: string;
    testID?: string;
  }) => (
    <div
      aria-hidden={props.accessibilityElementsHidden}
      data-pointer-events={props.pointerEvents}
      data-testid={props.testID}
    >
      {props.children}
    </div>
  ),
}));
vi.mock("react-native-reanimated", () => {
  const flatten = (style: unknown): Record<string, unknown> =>
    Array.isArray(style)
      ? Object.assign({}, ...style.map(flatten))
      : typeof style === "object" && style !== null
        ? (style as Record<string, unknown>)
        : {};
  return {
    default: {
      View: (props: { children?: ReactNode; style?: unknown }) => {
        const { opacity } = flatten(props.style);
        return (
          <div data-opacity={opacity === undefined ? undefined : String(opacity)}>
            {props.children}
          </div>
        );
      },
    },
    Extrapolation: { CLAMP: "clamp" },
    // The worklet run at the progress it is handed, as the UI thread would on that frame.
    interpolate: (value: number, input: number[], output: number[]) => {
      const [from, to] = input as [number, number];
      const [low, high] = output as [number, number];
      const share = Math.min(1, Math.max(0, (value - from) / (to - from)));
      return low + (high - low) * share;
    },
    useAnimatedStyle: (worklet: () => object) => worklet(),
  };
});
vi.mock("./backdrop-material.js", () => ({
  get backdropMaterialAvailable() {
    return harness.material;
  },
  BackdropMaterial: () => <i data-material />,
}));

const { SidebarBackdrop, useSidebarStageStyle } = await import("./backdrop.js");

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.replaceChildren();
  Object.assign(harness, { material: true, os: "ios", reduceTransparency: false, version: 26 });
});

async function draw(progress: number, ready: boolean) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(<SidebarBackdrop progress={{ value: progress } as never} ready={ready} />),
  );
  await act(async () => undefined);
  const layers = [...container.querySelectorAll<HTMLElement>("[data-opacity]")];
  const material = container.querySelector("[data-material]");
  return {
    container,
    dim: Number(layers.at(-1)?.dataset["opacity"]),
    // The glass is the material's own layer, under the dim.
    glass: material === null ? null : Number(layers[0]?.dataset["opacity"]),
    material,
  };
}

describe("the drawer's backdrop", () => {
  it("dims with the drawer, from nothing closed to 0.72 over the material open", async () => {
    expect((await draw(0, true)).dim).toBe(0);
    const open = await draw(1, true);
    expect(open.dim).toBeCloseTo(0.72);
    expect(open.glass).toBeCloseTo(1);
  });

  it("keeps pace with the finger: there from its first points, finished only near the end", async () => {
    // The first tenth of the way already softens the screen.
    expect((await draw(0.1, true)).glass).toBeGreaterThan(0.15);
    // A quarter of the way, the dim is a quarter deep and the glass is still frosting.
    const early = await draw(0.25, true);
    expect(early.dim).toBeCloseTo(0.72 / 4);
    expect(early.glass).toBeLessThan(0.7);
    // It deepens all the way, the glass frosted well before the end.
    const most = await draw(0.7, true);
    expect(most.dim).toBeGreaterThan(early.dim);
    expect(most.glass).toBeCloseTo(1);
  });

  it("holds the material while the drawer can come, clear until it does, and drops it elsewhere", async () => {
    const ready = await draw(0, true);
    expect(ready.material).not.toBeNull();
    expect(ready.glass).toBe(0);
    expect((await draw(0, false)).material).toBeNull();
  });

  it("dims deeper on its own where there is no material, or Reduce Transparency is on", async () => {
    harness.material = false;
    expect((await draw(1, true)).dim).toBeCloseTo(0.9);
    harness.material = true;
    harness.reduceTransparency = true;
    const reduced = await draw(1, true);
    expect(reduced.material).toBeNull();
    expect(reduced.dim).toBeCloseTo(0.9);
  });

  it("takes no touches and is not read", async () => {
    const { container } = await draw(1, true);
    const backdrop = container.querySelector<HTMLElement>('[data-testid="sidebar-backdrop"]')!;
    expect(backdrop.dataset["pointerEvents"]).toBe("none");
    expect(backdrop.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("the screen's own pane under the drawer", () => {
  function stage(progress: number): unknown {
    let style: unknown;
    function Probe(): ReactNode {
      style = useSidebarStageStyle({ value: progress } as never);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    roots.push(root);
    act(() => root.render(<Probe />));
    return style;
  }

  it("blurs with the drawer on Android 12 and later, and carries no filter closed", async () => {
    harness.os = "android";
    harness.version = 31;
    vi.resetModules();
    const fresh = await import("./backdrop.js");
    let style: unknown;
    function Probe(props: { progress: number }): ReactNode {
      style = fresh.useSidebarStageStyle({ value: props.progress } as never);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    roots.push(root);
    act(() => root.render(<Probe progress={1} />));
    expect(style).toEqual({ filter: [{ blur: 12 }] });
    act(() => root.render(<Probe progress={0} />));
    expect(style).toEqual({ filter: [] });
  });

  it("is left alone on iOS, whose blur is the material over it", () => {
    expect(stage(1)).toEqual({});
  });
});
