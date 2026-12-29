import { useEffect, useRef } from "react";
import type { PopUp, PopUps } from "../feedback/pop-ups.js";

/**
 * A pop-up that stands for as long as something is so, such as a question that waits. It changes
 * in place while what it says changes. Closed by the person, it stays away until it says
 * something else.
 */
export function useStandingPopUpIn<Icon extends string>(
  { show }: Pick<PopUps<Icon>, "show">,
  key: string,
  popUp: PopUp<Icon> | null,
): void {
  const latest = useRef(popUp);
  latest.current = popUp;
  const said = popUp
    ? JSON.stringify([
        popUp.title,
        popUp.layout,
        popUp.detail,
        popUp.tone,
        popUp.icon,
        Boolean(popUp.onOpen),
        popUp.action?.label,
        popUp.action?.busy,
      ])
    : null;
  const close = useRef<(() => void) | null>(null);
  useEffect(() => {
    const now = latest.current;
    if (said === null || !now) {
      close.current?.();
      close.current = null;
      return;
    }
    close.current = show(key, {
      ...now,
      stays: true,
      onClose: () => latest.current?.onClose?.(),
      ...(now.onOpen ? { onOpen: () => latest.current?.onOpen?.() } : {}),
      ...(now.action
        ? { action: { ...now.action, run: () => latest.current?.action?.run() } }
        : {}),
    });
  }, [key, said, show]);
  useEffect(() => () => close.current?.(), [key, show]);
}
