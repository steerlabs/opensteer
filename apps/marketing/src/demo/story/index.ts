import { byId } from "../../dom.js";
import { mountFilm } from "./player.js";
import { SCRIPT, bindViewport } from "./script.js";
import { SPRITE } from "./sprite.js";
import { WORLD, world } from "./world.js";
import "./styles.js";

/** The hero: one continuous film of Opensteer at work, told without words. */
export function mountStory(): void {
  if (!document.getElementById("os-sprite")) {
    const holder = document.createElement("div");
    holder.id = "os-sprite";
    holder.innerHTML = SPRITE;
    document.body.prepend(holder);
  }
  const viewport = byId("film-view");
  bindViewport(viewport);
  const film = mountFilm({
    viewport,
    toggle: byId<HTMLButtonElement>("film-toggle"),
    width: WORLD.width,
    height: WORLD.height,
    render: world,
    script: SCRIPT,
  });
  if (import.meta.env.DEV) (window as unknown as { film: typeof film }).film = film;
}
