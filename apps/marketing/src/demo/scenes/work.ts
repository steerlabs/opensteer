import { brandIcon, type BrandIcon } from "../icons/brands.js";
import type { Ctx } from "../story/engine.js";
import { mark, profile, type StoryTask } from "../story/kit.js";
import { desktopWindow, sidebar, webPlace, type TabSpec } from "../story/mac.js";
import { occupy, YOU } from "../story/moves.js";
import "./work.css";

export const studio = "Studio Mac";

export const appLogo = (name: BrandIcon): string =>
  `<span class="demo-logo demo-logo--brand">${brandIcon(name)}</span>`;

export const previewLogo = `<img class="os-app-art" src="/demo/Preview.webp" alt="">`;

export const workTab = (id: string, icon: string, title: string): TabSpec => ({
  id,
  icon: icon + profile("W", "w"),
  title,
});

export const workPage = (
  id: string,
  host: string,
  path: string,
  fav: string,
  page: string,
): string => webPlace(id, { host, path, profile: "Work", fav, page });

export function workspace({
  tasks,
  tabs,
  place,
  places,
  docks = "",
}: {
  tasks: Parameters<typeof sidebar>[0]["tasks"];
  tabs: TabSpec[];
  place: string;
  places: string;
  docks?: string;
}): string {
  return desktopWindow({
    side: sidebar({
      tasks,
      tabs: tabs.map((tab) => ({ ...tab, on: tab.id === place })),
      me: "Maya",
    }),
    places,
    docks,
    place,
  });
}

export function identify(ctx: Ctx, tab: string, task: StoryTask, asking = false): void {
  occupy(ctx, tab, mark(task.tone, task.glyph, "tm--xs"), asking);
}

export async function enterHand(ctx: Ctx, start: string, fx = 0.8, fy = 0.9): Promise<void> {
  await ctx.fly(YOU, ctx.at(start, fx, fy), { ms: 0 });
  ctx.cls(YOU, "is-on");
}

export const pill = (label: string, tone = "green"): string =>
  `<span class="demo-pill demo-pill--${tone}">${label}</span>`;
