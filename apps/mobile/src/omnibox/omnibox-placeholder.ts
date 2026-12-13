/** Matches `controlFontScaleLimit` in `theme.ts`, kept pure so geometry tests need no RN runtime. */
const maxFontScale = 1.6;

const browsingRungs = [
  "Search tabs or enter website",
  "Search tabs or web",
  "Search tabs",
  "Search",
] as const;

const appsOnlyRungs = ["Search tabs and apps", "Search tabs", "Search"] as const;

/** Average character width at `type.secondary` (15pt), matching the composer's character estimate. */
const charWidth = 15 * 0.56;

/**
 * The longest placeholder rung that fits inside `textRoom` points at the field's capped font
 * scale, so the prompt never truncates mid-word on any phone width or Dynamic Type setting.
 */
export function omniboxPlaceholder(textRoom: number, fontScale: number, browsing: boolean): string {
  const scale = Math.min(Math.max(fontScale, 1), maxFontScale);
  const rungs = browsing ? browsingRungs : appsOnlyRungs;
  for (const rung of rungs) {
    if (rung.length * charWidth * scale <= textRoom) return rung;
  }
  return "Search";
}

/** What a screen reader hears for the Tabs omnibox field. */
export function omniboxAccessibilityLabel(browsing: boolean): string {
  return browsing ? "Search tabs, websites and apps" : "Search tabs and apps";
}

export const omniboxAccessibilityHint = "Return opens the first result.";
