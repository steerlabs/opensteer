import { omniboxPlaceholder } from "../omnibox/omnibox-placeholder.js";

/** Matches `controlFontScaleLimit` in `theme.ts`, kept pure so geometry tests need no RN runtime. */
const maxFontScale = 1.6;

/** The field's own resting interior chrome: leading padding (14) + glyph (15) + gap (6) + trailing padding (14). */
export const tabsFieldChrome = 49;

/** Estimated Done capsule width on the tab sheet before `onLayout` reports its measured width. */
export function estimatedDoneWidth(fontScale: number): number {
  const scale = Math.min(Math.max(fontScale, 1), maxFontScale);
  return Math.round(42 * scale + 32);
}

export interface TabsBarFit {
  /** The longest placeholder rung that fits inside `textRoom` without cutting off. */
  readonly placeholder: string;
  /** Available width for text inside the field, in points. */
  readonly textRoom: number;
}

/**
 * Pure row-fit geometry for `TabsBar`: picks the placeholder rung from the field's measured width
 * (or resting analytic width before layout).
 */
export function tabsBarFit(input: {
  readonly browsing: boolean;
  readonly fieldWidth: number | null;
  readonly fontScale: number;
  readonly gap: number;
  readonly plusWidth: number;
  readonly restReserve: number;
  readonly rowWidth: number;
}): TabsBarFit {
  const scale = Math.min(Math.max(input.fontScale, 1), maxFontScale);
  const plusRoom = input.plusWidth + input.gap;
  const fieldWidth = input.fieldWidth ?? Math.max(0, input.rowWidth - plusRoom - input.restReserve);
  const textRoom = Math.max(0, fieldWidth - tabsFieldChrome);
  return {
    placeholder: omniboxPlaceholder(textRoom, scale, input.browsing),
    textRoom,
  };
}
