import { useEffect, useState } from "react";

/**
 * The time, refreshed as each minute turns while `active`, so text like "in 4 min" or "5m ago"
 * stays true without a timer per row. An inactive screen does no work, and reads the time afresh
 * when it is active again.
 */
export function useMinuteClock(active: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      timer = setTimeout(
        () => {
          setNow(Date.now());
          schedule();
        },
        60_000 - (Date.now() % 60_000),
      );
    };
    schedule();
    return () => clearTimeout(timer);
  }, [active]);
  return now;
}
