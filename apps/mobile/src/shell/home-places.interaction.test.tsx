// @vitest-environment happy-dom

import { createRequire } from "node:module";
import { act, useEffect, useReducer, useState, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

/*
 * Home's own navigator, between its two places: a new task and Tabs. What can go wrong:
 * - a switch builds a place again, losing the draft or where the grid was, and doing on the
 *   switch the work that made the dock's pill stutter;
 * - a place is built before it is ever shown, costing Home's first frame;
 * - the place behind takes touches, is read by a screen reader, or counts as focused, so what
 *   listens or asks there runs while the other is in front;
 * - the place Home opens at fades in, or the first place fades out and shows the ground through
 *   two half-faded places;
 * - a switch is anything but a fade as long as the stack's between roots.
 */

const harness = vi.hoisted(() => ({
  mounts: { NewTask: 0, Tabs: 0 } as Record<string, number>,
  /** The opacity each place's layer started at, in the order the layers were built. */
  starts: [] as unknown[],
  unmounts: { NewTask: 0, Tabs: 0 } as Record<string, number>,
}));

// Keep the real navigator builder and tab router; only omit native views.
vi.mock("@react-navigation/native", async () => {
  const require = createRequire(import.meta.url);
  return await import(
    require.resolve("@react-navigation/core", {
      paths: [require.resolve("@react-navigation/native")],
    })
  );
});
vi.mock("react-native", () => ({
  StyleSheet: { absoluteFill: {}, create: <T,>(styles: T) => styles },
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
}));
// A shared value redraws what reads it when set, as the UI thread would on its next frame. A
// timing is drawn as where it is heading, `→1`, so a fade shows apart from a cut.
vi.mock("react-native-reanimated", () => {
  const shown = (value: unknown) =>
    typeof value === "object" && value !== null && "to" in value
      ? `→${String((value as { to: number }).to)}@${String((value as unknown as { ms: number }).ms)}`
      : String(value);
  return {
    default: {
      View: (props: {
        accessibilityElementsHidden?: boolean;
        children?: ReactNode;
        importantForAccessibility?: string;
        pointerEvents?: string;
        style?: readonly unknown[];
      }) => {
        const opacity = (props.style?.at(-1) as { opacity?: unknown } | undefined)?.opacity;
        return (
          <section
            aria-hidden={props.accessibilityElementsHidden}
            data-important={props.importantForAccessibility}
            data-opacity={shown(opacity)}
            data-pointer-events={props.pointerEvents}
          >
            {props.children}
          </section>
        );
      },
    },
    Easing: { out: (ease: unknown) => ease, quad: "quad" },
    useAnimatedStyle: (style: () => object) => style(),
    useSharedValue: function useSharedValue<T>(initial: T) {
      const [, redraw] = useReducer((count: number) => count + 1, 0);
      const [box] = useState(() => {
        harness.starts.push(initial);
        let value = initial;
        return {
          get value() {
            return value;
          },
          set value(next: T) {
            value = next;
            redraw();
          },
        };
      });
      return box;
    },
    withTiming: (to: number, config: { duration: number }) => ({ ms: config.duration, to }),
  };
});
vi.mock("../ui/motion.js", () => ({ duration: { enter: 220, exit: 150 } }));

const { createNavigationContainerRef, BaseNavigationContainer, TabActions, useIsFocused } =
  await import("@react-navigation/native");
const { createHomePlacesNavigator } = await import("./home-places.js");

const Places = createHomePlacesNavigator<{ NewTask: undefined; Tabs: undefined }>();

function Probe(props: { readonly name: "NewTask" | "Tabs" }): ReactNode {
  const focused = useIsFocused();
  useEffect(() => {
    harness.mounts[props.name] = (harness.mounts[props.name] ?? 0) + 1;
    return () => {
      harness.unmounts[props.name] = (harness.unmounts[props.name] ?? 0) + 1;
    };
  }, [props.name]);
  return <i data-focused={String(focused)} data-name={props.name} />;
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  harness.mounts = { NewTask: 0, Tabs: 0 };
  harness.unmounts = { NewTask: 0, Tabs: 0 };
  harness.starts = [];
  document.body.replaceChildren();
});

async function mount(initialRouteName?: "NewTask" | "Tabs") {
  const navigation = createNavigationContainerRef<{ NewTask: undefined; Tabs: undefined }>();
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () =>
    root.render(
      <BaseNavigationContainer ref={navigation}>
        <Places.Navigator {...(initialRouteName === undefined ? {} : { initialRouteName })}>
          <Places.Screen name="NewTask">{() => <Probe name="NewTask" />}</Places.Screen>
          <Places.Screen name="Tabs">{() => <Probe name="Tabs" />}</Places.Screen>
        </Places.Navigator>
      </BaseNavigationContainer>,
    ),
  );
  const show = (name: "NewTask" | "Tabs") =>
    act(async () => navigation.dispatch(TabActions.jumpTo(name)));
  /** Each place drawn, by name: whether it is focused, and how its layer stands. */
  const places = () =>
    Object.fromEntries(
      [...container.querySelectorAll("section")].map((layer) => {
        const probe = layer.querySelector("i")!;
        return [
          probe.dataset["name"],
          {
            focused: probe.dataset["focused"] === "true",
            hidden: layer.getAttribute("aria-hidden") === "true",
            important: layer.dataset["important"],
            opacity: layer.dataset["opacity"],
            touches: layer.dataset["pointerEvents"],
          },
        ];
      }),
    );
  return { places, show };
}

const front = { focused: true, hidden: false, important: "auto", touches: "auto" };
const behind = { focused: false, hidden: true, important: "no-hide-descendants", touches: "none" };

describe("Home's places", () => {
  it("opens on the new task alone, whole at once, building Tabs only when it is first shown", async () => {
    const { places, show } = await mount();
    expect(places()).toEqual({ NewTask: { ...front, opacity: "1" } });
    expect(harness.mounts).toEqual({ NewTask: 1, Tabs: 0 });
    expect(harness.starts).toEqual([1]);

    await show("Tabs");
    expect(harness.starts).toEqual([1, 0]);
    // Tabs fades in over the new task, which stays whole beneath it and takes nothing.
    expect(places()).toEqual({
      NewTask: { ...behind, opacity: "1" },
      Tabs: { ...front, opacity: "→1@220" },
    });
    expect(harness.mounts).toEqual({ NewTask: 1, Tabs: 1 });
  });

  it("keeps both places once shown, switching by a fade with nothing built again", async () => {
    const { places, show } = await mount();
    await show("Tabs");
    await show("NewTask");
    expect(places()).toEqual({
      NewTask: { ...front, opacity: "1" },
      Tabs: { ...behind, opacity: "→0@220" },
    });
    await show("Tabs");
    await show("NewTask");
    await show("Tabs");
    expect(places()).toEqual({
      NewTask: { ...behind, opacity: "1" },
      Tabs: { ...front, opacity: "→1@220" },
    });
    expect(harness.mounts).toEqual({ NewTask: 1, Tabs: 1 });
    expect(harness.unmounts).toEqual({ NewTask: 0, Tabs: 0 });
  });

  it("stands Tabs there at once when Home opens on it, building the new task only when shown", async () => {
    const { places, show } = await mount("Tabs");
    // Built whole, rather than fading in from nothing.
    expect(harness.starts).toEqual([1]);
    expect(places()).toEqual({
      Tabs: { ...front, opacity: expect.stringMatching(/^→?1(@220)?$/) },
    });
    expect(harness.mounts).toEqual({ NewTask: 0, Tabs: 1 });
    await show("NewTask");
    expect(places()).toEqual({
      NewTask: { ...front, opacity: "1" },
      Tabs: { ...behind, opacity: "→0@220" },
    });
  });
});
