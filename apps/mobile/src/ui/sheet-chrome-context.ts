import { createContext, useContext } from "react";
import type { NativeStackNavigationOptions } from "@react-navigation/native-stack";

/**
 * The native bar a sheet's own navigation bar stands in, where the platform draws one
 * (`sheet-chrome.ios.tsx`): what `SheetBar` hands its title and controls to instead of drawing
 * them in the sheet's content. Null where the sheet draws its own bar.
 */
export const SheetChromeContext = createContext<
  ((options: Partial<NativeStackNavigationOptions>) => void) | null
>(null);

/** Whether this sheet's bar is the platform's, so the sheet's content draws none. */
export function useNativeSheetChrome(): boolean {
  return useContext(SheetChromeContext) !== null;
}
