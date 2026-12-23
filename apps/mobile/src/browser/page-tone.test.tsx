// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: () => undefined },
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 0.33 },
  View: () => null,
}));

const { darkTone, halfwayGround, lightTone, PageToneProvider, toneOver, usePageTone } =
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
  // Halfway through a turn the old marks stand on this ground, and the new ones after them.
  for (const tone of [darkTone, lightTone])
    expect(contrast(tone.mark, halfwayGround)).toBeGreaterThanOrEqual(4);
});

it("follows the page's colour, and stays dark where there is none to follow", () => {
  for (const light of ["#ffffff", "#fff4d6", "#8a8a8a"]) expect(toneOver(light)).toBe(lightTone);
  for (const dark of ["#000000", "#101214", "#6a1b9a"]) expect(toneOver(dark)).toBe(darkTone);
  for (const unknown of [null, "", "white", "#fff"]) expect(toneOver(unknown)).toBe(darkTone);
});

it("never takes the marks away: they change halfway, on a ground both read on", () => {
  vi.useFakeTimers();
  const seen: string[] = [];
  const Probe = () => {
    const { ground, mark } = usePageTone();
    seen.push(`${mark} on ${ground}`);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  const draw = (tone: typeof darkTone): void => {
    act(() => {
      root.render(
        <PageToneProvider tone={tone}>
          <Probe />
        </PageToneProvider>,
      );
    });
  };
  const wait = (ms: number): void => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };
  const light = `${lightTone.mark} on ${lightTone.ground}`;
  const dark = `${darkTone.mark} on ${darkTone.ground}`;
  try {
    draw(lightTone);
    expect(seen).toEqual([light]);
    draw(darkTone);
    expect(seen.at(-1)).toBe(`${lightTone.mark} on ${halfwayGround}`);
    wait(100);
    expect(seen.at(-1)).toBe(`${darkTone.mark} on ${halfwayGround}`);
    wait(50);
    expect(seen.at(-1)).toBe(dark);

    // A page that flashes: the bar stands until its rest is over, then turns once.
    seen.length = 0;
    for (let flash = 0; flash < 6; flash += 1) {
      draw(flash % 2 === 0 ? lightTone : darkTone);
      wait(60);
    }
    draw(lightTone);
    expect(new Set(seen)).toEqual(new Set([dark]));
    wait(140);
    expect(seen.at(-1)).toBe(`${darkTone.mark} on ${halfwayGround}`);
    // Back again before it is halfway: it ends where the page is, its marks never changed.
    draw(darkTone);
    wait(150);
    expect(seen.at(-1)).toBe(dark);
    expect(seen.some((drawn) => drawn.startsWith(lightTone.mark))).toBe(false);
    wait(5000);
    expect(seen.at(-1)).toBe(dark);

    // Long since rested, it turns at once.
    draw(lightTone);
    expect(seen.at(-1)).toBe(`${darkTone.mark} on ${halfwayGround}`);
    wait(150);
    expect(seen.at(-1)).toBe(light);
  } finally {
    act(() => root.unmount());
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  }
});

it("goes on from the bar it takes over from", () => {
  vi.useFakeTimers();
  const seen: string[] = [];
  const Probe = () => {
    seen.push(usePageTone().scheme);
    return null;
  };
  const root = createRoot(document.createElement("div"));
  try {
    act(() => {
      root.render(
        <PageToneProvider from={lightTone} tone={darkTone}>
          <Probe />
        </PageToneProvider>,
      );
    });
    expect(new Set(seen)).toEqual(new Set(["light"]));
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(seen.at(-1)).toBe("dark");
  } finally {
    act(() => root.unmount());
    vi.useRealTimers();
  }
});
