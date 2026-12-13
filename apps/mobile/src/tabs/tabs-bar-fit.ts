import { omniboxPlaceholder } from "../omnibox/omnibox-placeholder.js";

/** Matches `controlFontScaleLimit` in `theme.ts`, kept pure so geometry tests need no RN runtime. */
const maxFontScale = 1.6;

/** The field's own resting interior chrome: leading padding (14) + glyph (15) + gap (6) + trailing padding (14). */
export const tabsFieldChrome = 49;

/** Extra interior chrome while typing: clear button (18) + gap (6) on Android and iOS editing clear affordance. */
export const tabsEditingClearChrome = 24;

/** Interior chrome inside the field while engaged with text. */
export const tabsFocusedFieldChrome = tabsFieldChrome + tabsEditingClearChrome;

/** Minimum typed characters the focused field must fit before `+` steps out of the way. */
const minFocusedChars = 7;

/** Average character width at `type.secondary` (15pt), matching `omniboxPlaceholder`. */
const charWidth = 15 * 0.56;

/** Estimated Cancel capsule width before `onLayout` reports its measured width. */
export function estimatedCancelWidth(fontScale: number): number {
  const scale = Math.min(Math.max(fontScale, 1), maxFontScale);
  return Math.round(52 * scale + 30);
}

/** Estimated Done capsule width on the tab sheet before `onLayout` reports its measured width. */
export function estimatedDoneWidth(fontScale: number): number {
  const scale = Math.min(Math.max(fontScale, 1), maxFontScale);
  return Math.round(42 * scale + 32);
}

export interface TabsBarFit {
  /** Whether `+` collapses while the omnibox is engaged so the focused field keeps 7+ chars. */
  readonly collapsePlus: boolean;
  /** The longest placeholder rung that fits inside `textRoom` without cutting off. */
  readonly placeholder: string;
  /** Available width for text inside the field, in points. */
  readonly textRoom: number;
}

/**
 * Pure row-fit geometry for `TabsBar`: decides whether `+` collapses while focused and picks
 * the placeholder rung from the field's measured width (or resting analytic width before layout).
 */
export function tabsBarFit(input: {
  readonly browsing: boolean;
  readonly cancelRoom: number;
  readonly fieldWidth: number | null;
  readonly fontScale: number;
  readonly gap: number;
  readonly plusWidth: number;
  readonly restReserve: number;
  readonly rowWidth: number;
}): TabsBarFit {
  const scale = Math.min(Math.max(input.fontScale, 1), maxFontScale);
  const minFocusedTextRoom = minFocusedChars * charWidth * scale;
  const plusRoom = input.plusWidth + input.gap;
  const focusedFieldWithPlus = Math.max(0, input.rowWidth - plusRoom - input.cancelRoom);
  const collapsePlus = focusedFieldWithPlus - tabsFocusedFieldChrome < minFocusedTextRoom;
  const fieldWidth = input.fieldWidth ?? Math.max(0, input.rowWidth - plusRoom - input.restReserve);
  const textRoom = Math.max(0, fieldWidth - tabsFieldChrome);
  return {
    collapsePlus,
    placeholder: omniboxPlaceholder(textRoom, scale, input.browsing),
    textRoom,
  };
}
