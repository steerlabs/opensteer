import { useEffect, useMemo, useRef } from "react";
import { noteScrollActivity } from "../platform/scroll-activity.js";

/** Owns the drag until the native gesture ends and reports activity independently. */
export function useListScrolling() {
  const dragging = useRef(false);
  useEffect(
    () => () => {
      dragging.current = false;
    },
    [],
  );

  return useMemo(() => {
    const endDrag = () => {
      dragging.current = false;
      noteScrollActivity();
    };
    return {
      dragging,
      onScroll: noteScrollActivity,
      onScrollBeginDrag: () => {
        dragging.current = true;
        noteScrollActivity();
      },
      onScrollEndDrag: endDrag,
      onTouchCancel: endDrag,
    };
  }, []);
}
