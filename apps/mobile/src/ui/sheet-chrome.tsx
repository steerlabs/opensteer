import type { ComponentType, ReactNode } from "react";

/**
 * A route sheet's chrome. Android's form sheet has no navigation bar of its own, so the sheet
 * draws its bar in its content (`SheetBar`) and this adds nothing. iOS's is in
 * `sheet-chrome.ios.tsx`.
 */
export function SheetChrome(props: { readonly children: ReactNode }): ReactNode {
  return props.children;
}

/** A route sheet's screen inside its chrome. */
export function withSheetChrome<P extends object>(Screen: ComponentType<P>): ComponentType<P> {
  return Screen;
}
