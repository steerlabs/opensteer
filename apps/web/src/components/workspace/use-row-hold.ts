import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

/** A finger can scroll from a sidebar row or hold it for its menu.
 * Leave pointer capture and scrolling to the browser. */
export function useRowHold(open: (at: { x: number; y: number }) => void) {
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const opened = useRef(false);
  const cancel = () => {
    window.clearTimeout(press.current?.timer);
    press.current = null;
  };
  useEffect(() => () => window.clearTimeout(press.current?.timer), []);

  return {
    "data-hold-menu": "",
    onPointerDown(event: PointerEvent<HTMLElement>) {
      cancel();
      opened.current = false;
      if (event.pointerType !== "touch" || event.isPrimary === false) return;
      const row = event.currentTarget.getBoundingClientRect();
      press.current = {
        x: event.clientX,
        y: event.clientY,
        timer: window.setTimeout(() => {
          press.current = null;
          opened.current = true;
          open({ x: row.left + 12, y: row.bottom });
        }, 500),
      };
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const start = press.current;
      if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onClickCapture(event: MouseEvent<HTMLElement>) {
      // Lifting off a held row must not open it. Keyboard clicks have no pointer.
      if (!opened.current || event.detail === 0) return;
      opened.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };
}
