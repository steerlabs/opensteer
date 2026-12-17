import { createElement, type ComponentProps, type ReactNode } from "react";
import type { DockedBar as DockedBarType, FloatingBar as FloatingBarType } from "./active-bar.js";

let loaded: typeof import("./active-bar.js") | null = null;

function activeBarModule(): typeof import("./active-bar.js") {
  return (loaded ??= require("./active-bar.js") as typeof import("./active-bar.js"));
}

/**
 * Evaluate the active voice call bar (and its Request-card/keyboard subtree)
 * synchronously on first mount so Welcome, Home and Browser cold starts never
 * pay for it while voice is idle.
 */
export function DockedBar(props: ComponentProps<typeof DockedBarType>): ReactNode {
  return createElement(activeBarModule().DockedBar, props);
}

export function FloatingBar(props: ComponentProps<typeof FloatingBarType>): ReactNode {
  return createElement(activeBarModule().FloatingBar, props);
}
