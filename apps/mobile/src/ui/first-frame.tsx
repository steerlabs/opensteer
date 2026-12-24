import { useEffect, useState, type ReactNode } from "react";

/**
 * Draws what is in it from the frame after the screen around it is first drawn.
 *
 * A press is answered by the first commit that follows it: the dock's mark moves, the screen
 * starts to fade in. Whatever that commit has to build, the person waits for with nothing on
 * screen having changed. So a screen draws its frame at once, and what is heavy in it, such as a
 * grid of cards, a frame later, while the UI thread is already running the motion.
 *
 * It is a frame rather than a transition (`useDeferredValue`) because an unfinished transition
 * starts over at every urgent update, and a task streaming its answer sends those without pause.
 */
export function AfterFirstFrame(props: { readonly children: ReactNode }): ReactNode {
  const [drawn, setDrawn] = useState(false);
  useEffect(() => {
    const frame = requestAnimationFrame(() => setDrawn(true));
    return () => cancelAnimationFrame(frame);
  }, []);
  return drawn ? props.children : null;
}
