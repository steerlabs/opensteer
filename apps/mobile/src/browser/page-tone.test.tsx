// @vitest-environment happy-dom
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

const motion = vi.hoisted(() => ({ finish: [] as (() => void)[], to: 1 }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: () => undefined },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 0.33 },
}));
vi.mock("react-native-reanimated", () => ({
  default: { View: (props: { children?: ReactNode }) => <div>{props.children}</div> },
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: number) => ({ value }),
  withTiming: (value: number, _timing: object, done?: (finished: boolean) => void) => {
    motion.to = value;
    if (done) motion.finish.push(() => done(true));
    return value;
  },
}));
vi.mock("react-native-worklets", () => ({
  // What crosses between the threads is a copy.
  scheduleOnRN: (run: (value: unknown) => void, value: unknown) => run(structuredClone(value)),
}));

const { darkTone, lightTone, PageToneProvider, toneOver, usePageTone } =
  await import("./page-tone.js");
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

/** WCAG contrast of `ink` drawn on `ground`, both `#rrggbb`. */
function contrast(ink: string, ground: string): number {
  const light = (hex: string) =>
    [1, 3, 5]
      .map((at) => Number.parseInt(hex.slice(at, at + 2), 16) / 255)
      .map((part) => (part <= 0.04045 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4))
      .reduce((sum, part, index) => sum + part * [0.2126, 0.7152, 0.0722][index]!, 0);
  const [high, low] = [light(ink), light(ground)].sort((a, b) => b - a) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

it("draws words at 4.5:1 and marks at 3:1 in both tones", () => {
  for (const tone of [darkTone, lightTone]) {
    for (const words of [tone.mark, tone.muted])
      expect(contrast(words, tone.ground)).toBeGreaterThanOrEqual(4.5);
    for (const mark of [tone.loading, ...Object.values(tone.standing)])
      expect(contrast(mark, tone.ground)).toBeGreaterThanOrEqual(3);
  }
});

it("follows the page's colour, and stays dark where there is none to follow", () => {
  for (const light of ["#ffffff", "#fff4d6", "#8a8a8a"]) expect(toneOver(light)).toBe(lightTone);
  for (const dark of ["#000000", "#101214", "#6a1b9a"]) expect(toneOver(dark)).toBe(darkTone);
  for (const unknown of [null, "", "white", "#fff"]) expect(toneOver(unknown)).toBe(darkTone);
});

it("turns only once its marks have faded, and never at first", () => {
  const seen: string[] = [];
  const Probe = () => {
    seen.push(usePageTone().scheme);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  const draw = (tone: typeof darkTone) =>
    act(() =>
      root.render(
        <PageToneProvider tone={tone}>
          <Probe />
        </PageToneProvider>,
      ),
    );
  draw(lightTone);
  expect(seen).toEqual(["light"]);
  draw(darkTone);
  expect(seen.at(-1)).toBe("light");
  act(() => motion.finish.splice(0).forEach((finish) => finish()));
  expect(seen.at(-1)).toBe("dark");
  // And its marks come back.
  expect(motion.to).toBe(1);
  expect(motion.finish).toEqual([]);
  act(() => root.unmount());
});
