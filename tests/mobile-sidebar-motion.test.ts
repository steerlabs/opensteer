import { createRequire } from "node:module";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

// Plain TypeScript reads module bindings when called. The native worklet captures their
// values at definition time. Run the code sent to the UI thread with its captured values.
const mobile = join(import.meta.dirname, "../apps/mobile");
const babel = createRequire(join(mobile, "package.json"))("@babel/core") as {
  transformFileSync(path: string, options: object): { code: string };
};
const { code } = babel.transformFileSync(join(mobile, "src/sidebar/sidebar-motion.ts"), {
  cwd: mobile,
  envName: "production",
  caller: { name: "metro", platform: "ios", engine: "hermes", isDev: false, isServer: false },
});
const motion: Record<string, { __initData: { code: string } }> = {};
runInNewContext(code, { exports: motion });

function worklet<T extends "settleTiming" | "overpull">(
  name: T,
): (typeof import("../apps/mobile/src/sidebar/sidebar-motion.ts"))[T] {
  const fn = motion[name]!;
  return runInNewContext(fn.__initData.code).bind(fn);
}

it("keeps the iOS panel finite past the open edge, even by a single point", () => {
  const stretch = worklet("overpull");
  expect(stretch(0)).toBe(0);
  expect(stretch(1)).toBeGreaterThan(0);
  expect(stretch(1)).toBeLessThan(1);
  expect(stretch(400)).toBeGreaterThan(stretch(1));
  expect(stretch(400)).toBeLessThan(48);
});

it("lands a partial drag, reversal or throw exactly at rest within 300 ms", () => {
  const settle = worklet("settleTiming");
  for (const remaining of [-340, -170, -1, 0, 1, 170, 340]) {
    for (const velocity of [-5000, -400, 0, 400, 5000]) {
      const { duration, easing } = settle(remaining, 340, velocity);
      expect(duration).toBeGreaterThan(0);
      expect(duration).toBeLessThanOrEqual(300);
      expect(easing(0)).toBe(0);
      let previous = 0;
      for (let frame = 1; frame <= 36; frame++) {
        const progress = easing(frame / 36);
        expect(progress).toBeGreaterThanOrEqual(previous);
        expect(progress).toBeLessThanOrEqual(1);
        previous = progress;
      }
      expect(previous).toBe(1);
    }
  }
  expect(settle(30, 340, 0).duration).toBeLessThan(settle(340, 340, 0).duration);
  const { duration, easing } = settle(-150, 340, -600);
  const step = 0.00001;
  expect((-150 * easing(step) * 1000) / (step * duration)).toBeCloseTo(-600, 1);
});
