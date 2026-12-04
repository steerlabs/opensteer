import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { opensteerThemeCssHooks } from "@opensteer/core";
import { expect, it } from "vitest";

const sourceDirectory = join(import.meta.dirname, "..");
const source = readdirSync(sourceDirectory, { recursive: true, encoding: "utf8" })
  .filter((file) => /\.(tsx?|css)$/u.test(file) && !file.includes(".test."))
  .map((file) => readFileSync(join(sourceDirectory, file), "utf8"))
  .join("\n");

function sourcePattern(selector: string): RegExp {
  const slot = /^\[data-slot="([a-z-]+)"\]$/u.exec(selector)?.[1];
  if (slot) return new RegExp(`data-slot["']?\\s*[:=]\\s*["']${slot}["']`, "u");
  const attribute = /^\[(data-[a-z-]+)/u.exec(selector)?.[1];
  return new RegExp(`\\b${attribute ?? selector.slice(1)}\\b`, "u");
}

// Theme CSS and the agent customization guide rely on these selectors. Update the guide if one moves.
it.each(opensteerThemeCssHooks.map((hook) => hook.selector))(
  "%s is present in apps/web source",
  (selector) => {
    expect(source).toMatch(sourcePattern(selector));
  },
);
