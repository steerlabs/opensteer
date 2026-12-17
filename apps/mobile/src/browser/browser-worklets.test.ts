import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const load = createRequire(import.meta.url);
const babel = load("@babel/core");

// Metro wraps worklets in factories that capture their helpers at module initialization.
// Vitest alone hoists the same declarations, hiding an undefined helper until the first gesture.
function compile(file: string) {
  const { code } = babel.transformFileSync(fileURLToPath(new URL(file, import.meta.url)), {
    configFile: false,
    babelrc: false,
    envName: "production",
    caller: { name: "metro", platform: "ios", engine: "hermes", isDev: false },
    presets: [load.resolve("babel-preset-expo")],
  });
  const exports = {};
  // The pure worklets have no native dependencies. Stub the page's imports and styles.
  const stub: unknown = new Proxy(() => {}, {
    get: (_, key) => (key === Symbol.toPrimitive ? () => 0 : stub),
    apply: () => stub,
  });
  runInNewContext(code, { exports, require: () => stub, __DEV__: false });
  return exports;
}

it("runs native scrolling with the helpers captured by the Worklets compiler", () => {
  const { nextBar } = compile("./floating-bar.ts") as typeof import("./floating-bar.js");
  expect(nextBar({ from: 0, shrunk: false }, { y: 40, person: true, end: 400 })).toEqual({
    from: 40,
    shrunk: true,
  });
});

it("runs a pinch with the helpers captured by the Worklets compiler", () => {
  const { pinched } = compile("./browser-page.tsx") as typeof import("./browser-page.js");
  expect(
    pinched(
      { focalX: 100, focalY: 120, scale: 1, x: 0, y: 0 },
      { focalX: 100, focalY: 120, scale: 2 },
      { width: 400, height: 800 },
    ),
  ).toEqual({ scale: 2, x: -100, y: -120 });
});
