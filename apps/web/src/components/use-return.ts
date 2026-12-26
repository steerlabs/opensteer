import { useCallback, useLayoutEffect, useRef } from "react";

/**
 * Takes a person back once what they asked for about `thing` is done, if they never left it
 * meanwhile. Held by the route: a change that works can take away the row or the form that asked.
 * What it gives belongs to this visit: seen again later, or uncovered again, the same thing is
 * another one. `thing` is null while something else covers the page.
 */
export function useReturn(thing: string | null, back: () => void): () => void {
  const shown = useRef<{ readonly visit: () => void; readonly back: () => void } | null>(null);
  const visit: () => void = useCallback(() => {
    if (shown.current?.visit === visit) shown.current.back();
    // Each thing begins a visit of its own.
  }, [thing]);
  useLayoutEffect(() => {
    if (thing === null) return;
    shown.current = { visit, back };
    return () => {
      shown.current = null;
    };
  });
  return visit;
}
