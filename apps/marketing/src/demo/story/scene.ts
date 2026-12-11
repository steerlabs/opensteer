import { reducedMotion } from "../../dom.js";
import { Film, type Chapter, type Ctx, type Shot } from "./engine.js";
import { YOU_CURSOR } from "./moves.js";
import "./styles.js";

const COMPACT_WIDTH = 480;

export function mountScene(
  host: HTMLElement,
  opts: {
    label: string;
    width: number;
    height: number;
    render(): string;
    chapters: Chapter[];
    initialChapter?: number;
    onProgress?(index: number, progress: number): void;
  },
): Film {
  host.innerHTML = `<div class="film-view scene" role="img" aria-label="${opts.label}"></div>`;
  const viewport = host.firstElementChild as HTMLElement;
  const film = new Film({
    root: viewport,
    viewport,
    width: opts.width,
    height: opts.height,
    render: opts.render,
    chapters: opts.chapters,
    reducedMotion,
    onProgress: opts.onProgress,
  });
  // In development every scene's film is reachable by its host's id, to step through it by hand.
  if (import.meta.env.DEV)
    ((window as unknown as { films?: Record<string, Film> }).films ??= {})[host.id] = film;
  const first = opts.initialChapter ?? (reducedMotion ? opts.chapters.length - 1 : 0);
  void film.seek(first, { thenPause: reducedMotion });

  let compact = viewport.clientWidth < COMPACT_WIDTH;
  new ResizeObserver(() => {
    const next = viewport.clientWidth < COMPACT_WIDTH;
    if (compact === next) return;
    compact = next;
    viewport.classList.remove("is-rewinding");
    void film.seek(film.chapter, { thenPause: reducedMotion || film.paused });
  }).observe(viewport);
  return film;
}

export const windowStage = (window: string): string =>
  `<div class="sc sc--latest">${window}${YOU_CURSOR}</div>`;

type Crop = [x: number, y: number, width: number];

export function isCompact(ctx: Ctx): boolean {
  return ctx.root.clientWidth < COMPACT_WIDTH;
}

/** Keep the center of each shot in view when the viewport changes shape. */
export function frame(ctx: Ctx, wide: Shot, compact: Shot, ms = 0): Promise<void> {
  return ctx.frame(isCompact(ctx) ? compact : wide, ms);
}

/** Fill the frame while keeping its top edge and width fixed. */
export function crop(ctx: Ctx, wide: Crop, compact: Crop, ms = 0): Promise<void> {
  const [x, y, w] = isCompact(ctx) ? compact : wide;
  const h = (w * ctx.root.clientHeight) / Math.max(1, ctx.root.clientWidth);
  return ctx.frame({ x, y, w, h }, ms);
}

export function mountSceneTabs(
  host: HTMLElement,
  tablist: HTMLElement,
  options: Parameters<typeof mountScene>[1],
  { progress = false } = {},
): void {
  const buttons = [...tablist.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
  host.setAttribute("role", "tabpanel");
  const select = (active: number, fraction: number): void => {
    buttons.forEach((button, index) => {
      button.setAttribute("aria-selected", String(index === active));
      button.setAttribute("aria-controls", host.id);
      button.tabIndex = index === active ? 0 : -1;
      if (progress) button.style.setProperty("--p", index === active ? fraction.toFixed(3) : "0");
    });
    host.setAttribute("aria-labelledby", buttons[active]!.id);
  };
  select(0, 0);
  // While the film moves through the tabs on its own, the chosen tab fills a bar as it plays.
  tablist.classList.toggle("is-auto", progress && !reducedMotion);
  const film = mountScene(host, { ...options, initialChapter: 0, onProgress: select });
  let selection = 0;
  let pending = Promise.resolve();
  // Picking a tab plays that one and stays on it, so a choice is never taken away mid-read.
  const go = (index: number): void => {
    const request = ++selection;
    tablist.classList.remove("is-auto");
    film.hold(index);
    select(index, 0);
    pending = pending.then(async () => {
      if (request !== selection) return;
      host.firstElementChild?.classList.remove("is-rewinding");
      await film.seek(index, { thenPause: reducedMotion });
    });
  };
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
}
