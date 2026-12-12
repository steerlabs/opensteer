import { byId, reducedMotion } from "../../dom.js";
import { Film, type Chapter } from "./engine.js";
import "./player.css";

export interface StoryChapter extends Chapter {
  caption: string;
}

export function mountFilm(opts: {
  viewport: HTMLElement;
  toggle: HTMLButtonElement;
  width: number;
  height: number;
  render(): string;
  script: StoryChapter[];
}): Film {
  const { script, toggle, viewport } = opts;
  const caption = byId("film-caption");
  let current = -1;
  const film = new Film({
    viewport,
    layout(width, height) {
      if (width <= 555 || width < 0.9 * height) return "narrow";
      return width < 1.45 * height ? "mid" : "wide";
    },
    width: opts.width,
    height: opts.height,
    render: opts.render,
    chapters: script,
    reducedMotion,
    onChapter(index) {
      if (index === current) return;
      current = index;
      caption.textContent = script[index]!.caption;
    },
  });

  function step(direction: number) {
    const next = (film.chapter + direction + script.length) % script.length;
    void film.seek(next, { thenPause: film.paused });
  }

  function setPaused(paused: boolean) {
    film.setPaused(paused);
    toggle.classList.toggle("is-paused", paused);
    toggle.setAttribute("aria-label", paused ? "Play demo" : "Pause demo");
  }
  if (reducedMotion) {
    // Still frames advance only on request.
    toggle.classList.add("is-next");
    toggle.setAttribute("aria-label", "Next scene");
    caption.setAttribute("aria-live", "polite");
    toggle.addEventListener("click", () => step(1));
  } else {
    toggle.addEventListener("click", () => setPaused(!film.paused));
  }
  toggle.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    step(event.key === "ArrowLeft" ? -1 : 1);
  });

  // A horizontal swipe skips a scene. Vertical scrolling and pinch zoom stay native.
  let start: PointerEvent | undefined;
  viewport.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    start = event;
    viewport.setPointerCapture(event.pointerId);
  });
  viewport.addEventListener("pointerup", (event) => {
    if (start?.pointerId !== event.pointerId) return;
    const dx = event.clientX - start.clientX;
    const dy = event.clientY - start.clientY;
    start = undefined;
    if (Math.abs(dx) > Math.max(36, Math.abs(dy) * 1.5)) step(-Math.sign(dx));
  });
  viewport.addEventListener("pointercancel", () => {
    start = undefined;
  });

  void film.seek(0);
  return film;
}
