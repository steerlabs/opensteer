import { createContext, useContext } from "react";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";

/**
 * The native bar a sheet's own navigation bar stands in, where the platform draws one
 * (`sheet-chrome.ios.tsx`). `SheetBar` hands its title and controls to it instead of drawing them
 * in the sheet's content, and the sheet's content starts `top` points down, under the bar.
 *
 * The bar stands over the content rather than above it: the content is laid out as tall as the
 * sheet, so a list scrolls to its own end at every detent, and it clears the bar by this inset.
 */
export interface SheetChrome {
  readonly setOptions: (options: Partial<NativeStackNavigationOptions>) => void;
  /** How tall the bar over the content is: where the content starts. */
  readonly top: number;
}

/** Null where the sheet draws its own bar in its content. */
export const SheetChromeContext = createContext<SheetChrome | null>(null);

export function useSheetChrome(): SheetChrome | null {
  return useContext(SheetChromeContext);
}

/** Whether this sheet's bar is the platform's, so the sheet's content draws none. */
export function useNativeSheetChrome(): boolean {
  return useSheetChrome() !== null;
}
