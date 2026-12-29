/** Whether a key press would write in a page. Any other key is the app's to act on. */
export function writes(event: Pick<KeyboardEvent, "ctrlKey" | "key" | "metaKey">) {
  if (event.ctrlKey || event.metaKey) return event.key.toLowerCase() === "v";
  return (
    event.key.length === 1 ||
    ["Backspace", "Delete", "Enter", "Dead", "Process"].includes(event.key)
  );
}

/** How a hold ends, once: a pause with the page there, a letter, or the keyboard gone elsewhere. */
export type HoldEnd = "paused" | "written" | "left";

export interface LetterHold {
  tabId: string;
  /** The page is there to take the keyboard, `atOnce` where it had it just before. */
  arrived(atOnce?: boolean): void;
  end(): void;
}

const pauseMs = 500;
/** A press that brings the window back comes this long after the window's own focus, at most. */
const returnMs = 100;

/**
 * Keeps the keyboard, once `keeper` has it, for the page of `tabId`, which the page before it opened.
 * That page gets it after a pause of half a second, when it has arrived and the window is in front.
 */
export function holdLetters(
  keeper: HTMLElement,
  tabId: string,
  over: (how: HoldEnd) => void,
): LetterHold {
  const listening = new AbortController();
  const { signal } = listening;
  let paused = false;
  let arrived = false;
  let settling: number | undefined;
  const end = (how: HoldEnd) => {
    if (signal.aborted) return;
    listening.abort();
    window.clearTimeout(pause);
    window.clearTimeout(settling);
    over(how);
  };
  const hand = () => {
    if (!paused || !arrived || !document.hasFocus()) return;
    const kept =
      document.activeElement === keeper && !document.querySelector('[aria-modal="true"]');
    end(kept ? "paused" : "left");
  };
  const written = (event: Event) => {
    event.preventDefault();
    end("written");
  };
  const due = performance.now() + pauseMs;
  let pause: number | undefined;
  const wait = (ms: number) => {
    window.clearTimeout(pause);
    paused = false;
    pause = window.setTimeout(() => {
      paused = true;
      hand();
    }, ms);
  };
  wait(pauseMs);
  keeper.addEventListener("keydown", (event) => writes(event) && written(event), { signal });
  keeper.addEventListener("compositionstart", written, { signal });
  keeper.addEventListener("paste", written, { signal });
  // A window going to the back blurs it too, and gives the focus back as it returns.
  keeper.addEventListener(
    "blur",
    () => {
      window.clearTimeout(settling);
      settling = window.setTimeout(() => {
        if (document.activeElement !== keeper) end("left");
      }, 0);
    },
    { signal },
  );
  window.addEventListener("focus", () => wait(Math.max(due - performance.now(), returnMs)), {
    signal,
  });
  return {
    tabId,
    arrived(atOnce = false) {
      arrived = true;
      if (atOnce) {
        window.clearTimeout(pause);
        paused = true;
      }
      hand();
    },
    end: () => end("left"),
  };
}
