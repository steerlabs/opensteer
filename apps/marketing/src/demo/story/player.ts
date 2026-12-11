import { reducedMotion } from "../../dom.js";
import { Film, type Chapter } from "./engine.js";

/** Plays the film on its own, with one quiet control to pause it. */
export function mountFilm(opts: {
  viewport: HTMLElement;
  toggle: HTMLButtonElement;
  width: number;
  height: number;
  render(): string;
  script: Chapter[];
}): Film {
  const { script } = opts;
  const film = new Film({
    root: opts.viewport,
    viewport: opts.viewport,
    width: opts.width,
    height: opts.height,
    render: opts.render,
    chapters: script,
    reducedMotion,
  });

  const paint = (): void => {
    opts.toggle.classList.toggle("is-paused", film.paused);
    opts.toggle.setAttribute(
      "aria-label",
      film.paused ? "Play the animation" : "Pause the animation",
    );
  };
  opts.toggle.addEventListener("click", () => {
    film.setPaused(!film.paused);
    paint();
  });

  if (reducedMotion) {
    film.setPaused(true);
    opts.toggle.hidden = true;
    void film.seek(script.length - 1, { thenPause: true });
  } else {
    void film.seek(0);
  }
  paint();
  return film;
}
