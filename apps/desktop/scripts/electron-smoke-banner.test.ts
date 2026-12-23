import { readdirSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { electronSmokeBanner } from "./electron-smoke-banner.js";

const configs = readdirSync(import.meta.dirname).filter((name) =>
  /^tsup\.electron-.*\.config\.ts$/u.test(name),
);

it("finds the builds it guards", () => {
  expect(configs).toContain("tsup.electron-smoke.config.ts");
});

it.each(configs)("keeps %s off the login keychain", async (name) => {
  const { default: exported } = (await import(`./${name}`)) as { default: unknown };
  const builds = [exported].flat() as { readonly format: string[]; readonly banner?: unknown }[];
  // A page preload is built beside them as CommonJS; it runs in a renderer, which holds no key.
  const mains = builds.filter(({ format }) => format.includes("esm"));
  expect(mains.length).toBeGreaterThan(0);
  // Failure mode: a test asks macOS for the person's own key, and its prompt is never answered.
  for (const { banner } of mains) expect(banner).toBe(electronSmokeBanner);
});

it.each([
  ["browser", 1],
  ["utility", 0],
  [undefined, 0],
])("sets the mock keychain only where Electron reads it (process.type %s)", (type, times) => {
  const appendSwitch = vi.fn();
  const electron = vi.fn(() => ({ app: { commandLine: { appendSwitch } } }));
  runInNewContext(
    electronSmokeBanner.js.replace(/^import [^;]+;/u, "").replace(/import\.meta\.url/u, "''"),
    {
      __smokeCreateRequire: () => electron,
      process: { type },
    },
  );
  expect(appendSwitch).toHaveBeenCalledTimes(times);
  if (times) expect(appendSwitch).toHaveBeenCalledWith("use-mock-keychain");
});
