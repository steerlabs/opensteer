// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * What the drawer arrives over. What can go wrong:
 * - the dim does not follow the drawer, so the screen is dark before the drawer moves or stays
 *   light under it;
 * - the dim stops short where nothing darkens what is blurred, so the list is unreadable over a
 *   white page;
 * - the material is drawn while the drawer is away, costing the screen, or ignores Reduce
 *   Transparency;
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

async function draw(progress: number, visible: boolean) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(<SidebarBackdrop progress={{ value: progress } as never} visible={visible} />),
  );
  await act(async () => undefined);
  const layers = [...container.querySelectorAll<HTMLElement>("[data-opacity]")];
  return {
    container,
    dim: Number(layers.at(-1)?.dataset["opacity"]),
    material: container.querySelector("[data-material]"),
  };
}

describe("the drawer's backdrop", () => {
  it("dims with the drawer, from nothing closed to 0.72 over the material open", async () => {
    expect((await draw(0, false)).dim).toBe(0);
    const half = await draw(0.5, true);
    expect(half.dim).toBeCloseTo(0.36);
    const open = await draw(1, true);
    expect(open.dim).toBeCloseTo(0.72);
    expect(open.material).not.toBeNull();
  });

  it("draws the material only while the drawer is there", async () => {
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
  function stage(progress: number, visible: boolean): unknown {
    let style: unknown;
    function Probe(): ReactNode {
      style = useSidebarStageStyle({ value: progress } as never, visible);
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
    function Probe(props: { progress: number; visible: boolean }): ReactNode {
      style = fresh.useSidebarStageStyle({ value: props.progress } as never, props.visible);
      return null;
    }
    const root = createRoot(document.createElement("div"));
    roots.push(root);
    act(() => root.render(<Probe progress={1} visible />));
    expect(style).toEqual({ filter: [{ blur: 12 }] });
    act(() => root.render(<Probe progress={0} visible={false} />));
    expect(style).toEqual({ filter: [] });
  });

  it("is left alone on iOS, whose blur is the material over it", () => {
    expect(stage(1, true)).toEqual({});
  });
});
