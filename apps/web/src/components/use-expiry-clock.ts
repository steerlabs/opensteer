import { useEffect, useState } from "react";
import { usePageVisible } from "../ui-utils.js";

/** Wake only when the displayed minute changes, then at expiry. Exactly one
 * minute and less than one minute have different labels. */
export function useExpiryClock(expiresAt: string | undefined) {
  const visible = usePageVisible();
  const deadline = expiresAt ? Date.parse(expiresAt) : NaN;
  const [, redraw] = useState(0);
  useEffect(() => {
    if (!visible || !Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const left = deadline - Date.now();
      if (left <= 0) return;
      const delay = left === 60000 ? 1 : left % 60000 || 60000;
      timer = setTimeout(() => {
        redraw((n) => n + 1);
        schedule();
      }, delay);
    };
    schedule();
    return () => clearTimeout(timer);
  }, [deadline, visible]);
  return new Date();
}
