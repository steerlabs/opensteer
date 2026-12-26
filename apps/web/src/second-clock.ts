import { useEffect, useState } from "react";
import { observePageVisibility, pageVisible } from "./page-visibility.js";

const listeners = new Set<() => void>();
let timer: number | undefined;
let stop: (() => void) | undefined;

function tick() {
  for (const listener of listeners) listener();
}

function sync() {
  window.clearInterval(timer);
  timer = undefined;
  if (pageVisible()) {
    timer = window.setInterval(tick, 1000);
    tick();
  }
}

/** All live clocks share a single tick, including direct DOM text updates in traces. */
export function onEachSecond(listener: () => void) {
  listeners.add(listener);
  if (listeners.size === 1) {
    stop = observePageVisibility(sync);
    sync();
  } else if (pageVisible()) listener();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.clearInterval(timer);
      timer = undefined;
      stop?.();
      stop = undefined;
    }
  };
}

export function useSecondClock(active = true) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => (active ? onEachSecond(() => setNow(Date.now())) : undefined), [active]);
  return now;
}
