import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { visualTheme } from "./visualTheme.js";

const read = (file: string) =>
  readFileSync(new URL(`../../../${file}`, import.meta.url), "utf8").replace(
    /\/\*[\s\S]*?\*\//gu,
    "",
  );

type Rgba = readonly [number, number, number, number];
const hex = (value: string): Rgba => [
  ...([1, 3, 5].map((at) => Number.parseInt(value.slice(at, at + 2), 16)) as [
    number,
    number,
    number,
  ]),
  1,
];

/** The few colour forms the two palettes are written in. */
function rgba(value: string): Rgba {
  if (/^#[0-9a-f]{6}$/iu.test(value)) return hex(value);
  const channels = /^rgba?\((\d+)[ ,]+(\d+)[ ,]+(\d+)\s*[/,]\s*([\d.]+)(%?)\)$/u.exec(value);
  if (channels) {
    const [, r, g, b, alpha, percent] = channels;
    return [Number(r), Number(g), Number(b), Number(alpha) / (percent ? 100 : 1)];
  }
  const mix = /^color-mix\(in srgb, (#\w{6}) (\d+)%, (transparent|#\w{6})\)$/u.exec(value);
  if (!mix) throw Error("Unexpected color " + value);
  const [from, weight] = [hex(mix[1]!), Number(mix[2]) / 100];
  if (mix[3] === "transparent") return [from[0], from[1], from[2], weight];
  const toward = hex(mix[3]!);
  const channel = (at: 0 | 1 | 2) => Math.round(from[at] * weight + toward[at] * (1 - weight));
  return [channel(0), channel(1), channel(2), 1];
}

// The first :root block is the palette; later ones answer media queries.
const css = new Map<string, string>();
for (const [, name, value] of read("apps/web/src/styles/tokens.css")
  .split("@media")[0]!
  .matchAll(/(--[\w-]+):\s*([^;]+);/gu))
  css.set(name!, value!.replace(/\s+/gu, " ").trim());
const web = (expression: string): string =>
  expression.replace(/var\((--[\w-]+)\)/gu, (_, name: string) => {
    const value = css.get(name);
    if (!value) throw Error("tokens.css has no " + name);
    return web(value);
  });

const native = read("apps/mobile/src/theme.ts");
const palette = /export const color = \{([\s\S]*?)\n\} as const/u.exec(native)![1]!;
const mobile = (role: string): string => {
  const value =
    new RegExp(`\\b${role}: ("[^"]+"|\\w+),`, "u").exec(palette)?.[1] ??
    (new RegExp(`\\b${role},`, "u").test(palette) ? role : undefined);
  if (value?.startsWith('"')) return value.slice(1, -1);
  const constant = new RegExp(`const ${value} = "([^"]+)"`, "u").exec(native)?.[1];
  if (!constant) throw Error("theme.ts has no " + role);
  return constant;
};

/** Text in a status colour, by tokens.css's own rule for `--amber-text` and `--red-text`. */
const statusText = (token: string) => `color-mix(in srgb, var(${token}) 55%, var(--text))`;

/** Each color, as the web writes it and as the phone names it (where the phone has that role). */
const colors = {
  "--background": ["var(--bg)", "background"],
  "--foreground": ["var(--text)", "text"],
  "--card": ["var(--surface-elevated)", "surfaceElevated"],
  "--card-foreground": ["var(--text)", "text"],
  "--popover": ["var(--surface-raised)", "surfaceRaised"],
  "--popover-foreground": ["var(--text)", "text"],
  "--muted": ["var(--surface-raised)", "surfaceRaised"],
  "--muted-foreground": ["var(--muted)", "muted"],
  "--secondary": ["var(--surface-hover)", "surfacePressed"],
  "--secondary-foreground": ["var(--text)", "text"],
  "--border": ["var(--line-strong)", "lineStrong"],
  "--input": ["var(--rim-control)", "lineControl"],
  "--ring": ["var(--ember)", "ember"],
  "--primary": ["var(--ember)", "ember"],
  "--primary-foreground": ["var(--ink-on-ember)", "inkOnEmber"],
  "--accent": ["var(--ember)", "ember"],
  "--accent-foreground": ["var(--ink-on-ember)", "inkOnEmber"],
  "--accent-surface": ["var(--ember-wash)", "emberWash"],
  "--accent-surface-foreground": ["var(--ember-bright)", "emberBright"],
  "--destructive": ["var(--red)", "red"],
  "--destructive-foreground": ["var(--red-text)"],
  "--destructive-surface": ["var(--red-wash)", "redWash"],
  "--warning": ["var(--amber)", "amber"],
  "--warning-foreground": ["var(--amber-text)"],
  "--warning-surface": ["var(--amber-wash)", "amberWash"],
  "--success": ["var(--green)", "green"],
  "--success-foreground": [statusText("--green")],
  "--info": ["var(--blue)", "blue"],
  "--info-foreground": [statusText("--blue")],
  "--code-background": ["var(--surface-code)", "surfaceCode"],
  "--code-foreground": ["var(--text-soft)", "textSoft"],
  "--chart-1": ["var(--ember)", "ember"],
  "--chart-2": ["var(--red)", "red"],
  "--chart-3": ["var(--blue)", "blue"],
  "--chart-4": ["var(--amber)", "amber"],
  "--chart-5": ["var(--tab-group-purple)"],
  "--chart-6": ["var(--green)", "green"],
} as const satisfies Record<string, readonly [web: string, mobile?: string]>;

it.each(Object.entries(colors))("%s matches the web and phone palettes", (name, [token, role]) => {
  const value = rgba(visualTheme[name as keyof typeof colors]);
  expect(value).toEqual(rgba(web(token)));
  if (role) expect(value).toEqual(rgba(mobile(role)));
});

it("shares the web's fonts and both apps' medium radius, and leaves no variable unchecked", () => {
  const { "--radius": radius, "--font-sans": sans, "--font-mono": mono } = visualTheme;
  expect([radius, sans, mono]).toEqual([
    css.get("--radius-md"),
    css.get("--font-sans"),
    css.get("--font-mono"),
  ]);
  expect(radius).toBe(/const radius = \{[\s\S]*?\bmd: (\d+)/u.exec(native)?.[1] + "px");
  expect(Object.keys(visualTheme).toSorted()).toEqual(
    [...Object.keys(colors), "--radius", "--font-sans", "--font-mono"].toSorted(),
  );
});
