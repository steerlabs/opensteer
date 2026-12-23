import { useLayoutEffect, useRef } from "react";

const arrivalGuardMs = 450;

/**
 * Whether what this is called in has stood long enough to take a tap, counted
 * again when `what` it is changes. What appears by itself under a thumb on its
 * way somewhere else (a request above the composer, the Stop that takes Send's
 * place) ignores the first moment's.
 */
export function useArrivalGuard(what?: string): () => boolean {
  const arrived = useRef({ at: Date.now(), what });
  useLayoutEffect(() => {
    if (arrived.current.what !== what) arrived.current = { at: Date.now(), what };
  }, [what]);
  return () => Date.now() - arrived.current.at >= arrivalGuardMs;
}
