import { reducedMotion } from "../../dom.js";
import { Film, type Chapter, type Ctx, type Shot } from "./engine.js";
import { YOU_CURSOR } from "./moves.js";
import "./styles.js";

export function mountScene(
  host: HTMLElement,
  opts: {
    label: string;
    width: number;
    height: number;
    compactWidth?: number;
    render(): string;
    chapters: Chapter[];
  },
): Film {
  host.innerHTML = `<div class="film-view scene" role="img" aria-label="${opts.label}"></div>`;
  const viewport = host.firstElementChild as HTMLElement;
  const film = new Film({
    viewport,
    layout: (width) => (width < (opts.compactWidth ?? 480) ? "narrow" : "wide"),
    width: opts.width,
    height: opts.height,
    render: opts.render,
    chapters: opts.chapters,
    reducedMotion,
  });
  // In development every scene's film is reachable by its host's id, to step through it by hand.
  if (import.meta.env.DEV)
    ((window as unknown as { films?: Record<string, Film> }).films ??= {})[host.id] = film;
  const first = reducedMotion ? opts.chapters.length - 1 : 0;
  void film.seek(first, { thenPause: reducedMotion || film.paused });

  return film;
}

export const windowStage = (window: string): string =>
  `<div class="sc sc--latest">${window}${YOU_CURSOR}</div>`;

export function isCompact(ctx: Ctx): boolean {
  return ctx.layout === "narrow";
}

/** Keep the center of each shot in view when the viewport changes shape. */
export function frame(ctx: Ctx, wide: Shot, compact: Shot, ms = 0): Promise<void> {
  return ctx.frame(isCompact(ctx) ? compact : wide, ms);
}

/** Share keyboard navigation and the associated captions with continuous scenes. */
export function bindSceneTabs(
  host: HTMLElement,
  tablist: HTMLElement,
  go: (index: number) => void,
): (index: number) => void {
  const buttons = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  host.setAttribute("role", "tabpanel");
  const caption = document.getElementById(host.getAttribute("aria-describedby") ?? "");
  let previous = -1;
  const select = (active: number): void => {
    if (active === previous) return;
    previous = active;
    buttons.forEach((button, index) => {
      button.setAttribute("aria-selected", String(index === active));
      button.setAttribute("aria-controls", host.id);
      button.tabIndex = index === active ? 0 : -1;
      caption?.children[index]?.setAttribute("aria-hidden", String(index !== active));
    });
    host.setAttribute("aria-labelledby", buttons[active]!.id);
  };
  select(0);
  buttons.forEach((button, index) => button.addEventListener("click", () => go(index)));
  tablist.addEventListener("keydown", (event) => {
    const current = buttons.findIndex((button) => button === event.target);
    if (current === -1) return;
    const next = {
      ArrowRight: (current + 1) % buttons.length,
      ArrowLeft: (current + buttons.length - 1) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    go(next);
    buttons[next]?.focus();
  });
  return select;
}
