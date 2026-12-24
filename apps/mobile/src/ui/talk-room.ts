import { useVoiceAction } from "../voice/use-voice-action.js";
import { barGap, barItemWidth } from "./bar-title.js";

/**
 * What Talk takes of a bar beside its Menu or Back (`navigation-header.tsx`), for a custom title to
 * leave (`useBarTitleWidth`): a wider title is pushed past the screen's edge, its "…" with it.
 */
export function useTalkRoom(): number {
  return useVoiceAction() === null ? 0 : barGap + barItemWidth;
}
