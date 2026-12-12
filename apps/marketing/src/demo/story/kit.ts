import { brandIcon, type BrandIcon } from "../icons/brands.js";

/** The colour a task wears on its tile, its pointer and its touches. */
export type TaskTone = "sky" | "green" | "purple" | "magenta" | "amber" | "ink";

/** A Lucide or agent symbol from the shared demo sprite. */
export const ic = (name: string, cls = ""): string =>
  `<svg class="ic${cls ? ` ${cls}` : ""}" aria-hidden="true"><use href="#os-${name}"/></svg>`;

/** A task's identity tile: its glyph on its colour wash, or an outside agent's own mark. */
export const mark = (tone: TaskTone | "neutral" | "agent", glyph: string, cls = ""): string =>
  `<span class="tm tm--${tone}${cls ? ` ${cls}` : ""}">${ic(glyph)}</span>`;

export interface StoryTask {
  id: string;
  tone: TaskTone;
  glyph: string;
  title: string;
  ask?: string;
}

/** The hero's tasks: the board deck the film follows, and the work already running beside it. */
export const TASKS: Record<string, StoryTask> = {
  deck: {
    id: "deck",
    tone: "sky",
    glyph: "task-chart",
    title: "Build the Q3 board deck",
    ask: "Send the deck to the board?",
  },
  support: {
    id: "support",
    tone: "green",
    glyph: "task-document",
    title: "Answer 40 support tickets",
  },
  forecast: {
    id: "forecast",
    tone: "purple",
    glyph: "task-document",
    title: "Update the Q4 forecast",
  },
  leads: {
    id: "leads",
    tone: "magenta",
    glyph: "task-rocket",
    title: "Follow up with webinar leads",
  },
};

export const favicon = (name: BrandIcon, style = ""): string =>
  `<span class="fav${style ? ` fav--${style}` : ""}">${brandIcon(name)}</span>`;

export const bulletinFav = favicon("bulletin", "app");
export const sheetFav = favicon("quotes", "app");

/** A profile marker on a favicon, as the Tabs list draws it. */
export const profile = (letter: string, tone: "p" | "w"): string =>
  `<i class="pf pf--${tone}">${letter}</i>`;
