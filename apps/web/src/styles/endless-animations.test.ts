import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import webConfig from "../../vite.config.js";

const source = path.resolve(import.meta.dirname, "..");
const sheets = readdirSync(source, { recursive: true, encoding: "utf8" })
  .filter((file) => file.endsWith(".css"))
  .map((file) => readFileSync(path.join(source, file), "utf8").replace(/\/\*[\s\S]*?\*\//gu, ""));

/** What the compositor moves without the page painting again. */
const composited = new Set(["animation-timing-function", "opacity", "transform"]);

/** Endless and repainting on purpose; each says why where it is declared or here. */
const repaints = new Set([
  // Live words where no surface vouches for its ground, a glass menu say (trace.css).
  "work-shimmer",
  // A caret that blinks twice in 1.1s, only while the cursor is between blocks.
  "ProseMirror-cursor-blink",
  // Three dots in one setup step, while it waits for the browser.
  "browser-wait-dot",
]);

function keyframes(): Map<string, Set<string>> {
  const found = new Map<string, Set<string>>();
  for (const sheet of sheets) {
    for (const [, name, body] of sheet.matchAll(
      /@keyframes\s+([\w-]+)\s*\{((?:[^{}]*\{[^{}]*\})*)\s*\}/gu,
    )) {
      const properties = [...body!.matchAll(/[{;]\s*([\w-]+)\s*:/gu)].map(
        ([, property]) => property!,
      );
      found.set(name!, new Set([...(found.get(name!) ?? []), ...properties]));
    }
  }
  return found;
}

describe("animations that never end", () => {
  const frames = keyframes();
  const endless = new Set(
    sheets.flatMap((sheet) =>
      [...sheet.matchAll(/animation:([^;}]*)/gu)]
        .flatMap(([, value]) => value!.split(/,(?![^(]*\))/u))
        .filter((value) => /\binfinite\b/u.test(value))
        .map((value) => value.split(/\s+/u).find((word) => frames.has(word)) ?? value.trim()),
    ),
  );

  it("are composited, so a working task never keeps the page painting", () => {
    expect([...endless].filter((name) => !frames.has(name))).toEqual([]);
    expect(endless.size).toBeGreaterThan(15);
    expect(endless).toContain("working-turn");
    expect(endless).toContain("live-shade-pass");
    expect(
      [...endless]
        .filter((name) => !repaints.has(name))
        .flatMap((name) =>
          [...frames.get(name)!]
            .filter((property) => !composited.has(property))
            .map((property) => `${name} animates ${property}`),
        ),
    ).toEqual([]);
  });
});

describe("a person's own build", () => {
  afterEach(() => vi.unstubAllEnvs());

  const drawn = async () => {
    const { plugins } = await webConfig({ command: "build", mode: "production" });
    const html = '<!doctype html><html lang="en"></html>';
    return (plugins as { transformIndexHtml?: (html: string) => string }[]).reduce(
      (page, plugin) => plugin.transformIndexHtml?.(page) ?? page,
      html,
    );
  };

  it("trusts no ground, for its backgrounds may have changed", async () => {
    expect(await drawn()).not.toContain("data-interface");
    vi.stubEnv("OPENSTEER_INTERFACE_BASE", "0".repeat(40));
    expect(await drawn()).toContain('data-interface="custom"');
    expect(sheets.join("\n")).toMatch(
      /html\[data-interface="custom"\]\s*\{\s*--solid-holds:\s*initial;/u,
    );
  });
});
