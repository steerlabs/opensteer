import { useLayoutEffect, useState } from "react";
import { useScreenPresence } from "../ui/page-presence.js";

const listeners = new Set<(now: number) => void>();
let timer: ReturnType<typeof setInterval> | null = null;

/** Share one tick across live labels. Catch up before painting a resumed screen. */
export function useSecondClock(active: boolean): number {
  const showing = useScreenPresence().shown;
  const ticking = active && showing;
  const [now, setNow] = useState(Date.now);
  useLayoutEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    listeners.add(setNow);
    timer ??= setInterval(() => {
      const time = Date.now();
      for (const tick of listeners) tick(time);
    }, 1000);
    return () => {
      listeners.delete(setNow);
      if (!listeners.size && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
  }, [ticking]);
  return now;
}
