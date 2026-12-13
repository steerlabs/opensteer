/**
 * Maps physical screen-edge distances (e.g. UIKit's vertical bar or top-band status cluster,
 * which Swift already resolves to physical left/right) onto React Native's explicit logical
 * `start`/`end` properties so Yoga's default RTL `left`/`right` swap never mirrors them twice.
 */
export function physicalPadding(
  left: number,
  right: number,
  rtl: boolean,
): { readonly paddingEnd: number; readonly paddingStart: number } {
  return rtl
    ? { paddingEnd: left, paddingStart: right }
    : { paddingEnd: right, paddingStart: left };
}

export function physicalMargin(
  left: number,
  right: number,
  rtl: boolean,
): { readonly marginEnd: number; readonly marginStart: number } {
  return rtl ? { marginEnd: left, marginStart: right } : { marginEnd: right, marginStart: left };
}

export function physicalInset(
  left: number,
  right: number,
  rtl: boolean,
): { readonly end: number; readonly start: number } {
  return rtl ? { end: left, start: right } : { end: right, start: left };
}

export function physicalSide(
  side: "left" | "right",
  offset: number,
  rtl: boolean,
): { readonly start: number } | { readonly end: number } {
  "worklet";
  if (side === "right") return rtl ? { start: offset } : { end: offset };
  return rtl ? { end: offset } : { start: offset };
}
