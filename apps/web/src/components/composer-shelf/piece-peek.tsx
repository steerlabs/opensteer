import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type PointerEvent,
  type RefObject,
} from "react";
import { WindowLayer } from "../window-layer.js";

/** How long a pointer rests on a page's piece before its preview shows. */
const peekDelayMs = 420;
const peekWidth = 260;
const edge = 8;

/**
 * Whether a piece's preview is showing, from the pointer resting on it or
 * keyboard focus inside it. Anything that moves the piece — a scroll anywhere,
 * a press, the window losing focus, the piece leaving — puts it away, so it
 * never outlives what it points at.
 */
export function usePeek(enabled: boolean): {
  readonly open: boolean;
  readonly targetProps: {
    readonly onBlur: () => void;
    readonly onFocus: (event: FocusEvent<HTMLElement>) => void;
    readonly onPointerDown: () => void;
    readonly onPointerEnter: (event: PointerEvent<HTMLElement>) => void;
    readonly onPointerLeave: () => void;
  };
} {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancel = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const hide = useCallback(() => {
    cancel();
    setOpen(false);
  }, [cancel]);
  useEffect(() => {
    if (!enabled) hide();
  }, [enabled, hide]);
  useEffect(() => cancel, [cancel]);
  useEffect(() => {
    if (!open) return;
    window.addEventListener("scroll", hide, true);
    window.addEventListener("blur", hide);
    window.addEventListener("resize", hide);
    return () => {
      window.removeEventListener("scroll", hide, true);
      window.removeEventListener("blur", hide);
      window.removeEventListener("resize", hide);
    };
  }, [hide, open]);
  return {
    open: enabled && open,
    targetProps: {
      onBlur: hide,
      onFocus: (event) => {
        if (enabled && focusVisible(event.target)) setOpen(true);
      },
      onPointerDown: hide,
      onPointerEnter: (event) => {
        if (!enabled || event.pointerType !== "mouse") return;
        cancel();
        timer.current = setTimeout(() => setOpen(true), peekDelayMs);
      },
      onPointerLeave: hide,
    },
  };
}

/**
 * A page's piece, larger: the picture taken when it was added, its whole
 * title and its address. It hangs above the piece, never takes the pointer,
 * and stays inside the window.
 */
export function PiecePeek({
  anchor,
  thumbnail,
  title,
  url,
}: {
  readonly anchor: RefObject<HTMLElement | null>;
  readonly thumbnail: string | null;
  readonly title: string;
  readonly url: string | null;
}) {
  const [place, setPlace] = useState<
    | { readonly bottom: number; readonly left: number }
    | { readonly left: number; readonly top: number }
    | null
  >(null);
  useLayoutEffect(() => {
    const box = anchor.current?.getBoundingClientRect();
    if (!box) return;
    const room = document.documentElement.clientWidth || window.innerWidth;
    const left = Math.max(edge, Math.min(box.left, room - peekWidth - edge));
    const neededAbove = thumbnail ? 228 : 84;
    if (box.top >= neededAbove + edge || box.top >= window.innerHeight - box.bottom) {
      setPlace({ bottom: window.innerHeight - box.top + edge, left });
    } else {
      setPlace({ left, top: box.bottom + edge });
    }
  }, [anchor, thumbnail]);
  if (place === null) return null;
  return (
    <WindowLayer>
      <div aria-hidden className="piece-peek" style={place}>
        {thumbnail ? <img alt="" className="piece-peek__shot" src={thumbnail} /> : null}
        <p className="piece-peek__title">{title}</p>
        {url ? <p className="piece-peek__address">{shownAddress(url)}</p> : null}
      </div>
    </WindowLayer>
  );
}

/** Focus a keyboard put there, which shows; a click's focus does not open a preview. */
function focusVisible(element: Element): boolean {
  try {
    return element.matches(":focus-visible");
  } catch {
    return false;
  }
}

/** An address as a person reads it: no scheme, no trailing slash on a bare host. */
function shownAddress(url: string): string {
  return url.replace(/^https?:\/\//iu, "").replace(/^([^/]+)\/$/u, "$1");
}
