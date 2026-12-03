import "@fontsource-variable/inter";
import "@fontsource-variable/fraunces/opsz.css";
import "../../styles/tokens.css";
import "../../styles/base.css";
import "../../styles/site.css";
import { type FilmOptions, mountFleet } from "../fleet.js";
import { PHONE } from "./iphone.js";
import { MAC } from "./mac.js";
import { PACER } from "./pages/pacer.js";
import { POWERPOINT } from "./pages/powerpoint.js";
import { RETAILLINK } from "./pages/retaillink.js";

/**
 * A work bench for the film, never built into the site. Two ways to look:
 *
 * The film itself, held on one story:
 *   preview.html?story=0..8                 0 wake, 1 sales, 2 slide, 3 phone, 4 Mac SAP,
 *                                           5 airline, 6 vacuum, 7 doorbell, 8 Windows StockMaster
 *     &hold=closed|idle|work|done           closed: the opening's first frame, with the lid down.
 *                                           idle: the camera has arrived and nothing has begun.
 *                                           work (default): the story plays once and stops at
 *                                           its end. done: the end state, with no motion.
 *     &x=&y=&z=&zoom=&pitch=&swing=&ox=&oy= look from a shot of your own (any subset): the point
 *                                           looked at in stage units, how close, degrees looking
 *                                           down, degrees swung round, and the subject's offset
 *                                           from the centre of the frame.
 *
 * One thing, flat and large, for working on what is on a display:
 *   preview.html?flat=mac|iphone|page       page: one web page of an Opensteer scene, on its own
 *     &page=powerpoint|retaillink|pacer
 *     &device=os-sales|os-deck|os-ask|browser|terminal|phone
 *                                           which story the device is in (a page defaults to its
 *                                           own scene; the Mac to SAP; the phone to the airline app)
 *     &state=idle|play|done                 play: the work starts after 300ms
 *     &work=3200                            how long the work lasts, in milliseconds
 *     &from=0                               start the work part-way through, as a share of it (0 to 1)
 *     &size=24                              pixels per unit
 */
const query = new URLSearchParams(location.search);
const stage = document.getElementById("stage");
if (!stage) throw new Error("Missing #stage");

const flat = query.get("flat");
if (flat) {
  const state = query.get("state") ?? "play";
  const pages: Record<string, readonly [string, string]> = {
    pacer: [PACER, "os-ask"],
    powerpoint: [POWERPOINT, "os-deck"],
    retaillink: [RETAILLINK, "os-sales"],
  };
  const page = flat === "page" ? pages[query.get("page") ?? "powerpoint"] : undefined;
  const device = query.get("device") ?? page?.[1] ?? (flat === "mac" ? "browser" : "phone");
  const work = Number(query.get("work") ?? "3200");
  const from = Number(query.get("from") ?? "0");
  stage.style.cssText = "display: grid; place-items: center; min-height: 100vh; padding: 40px";
  stage.innerHTML = `<div class="fleet" data-device="${device}" data-part="${device.startsWith("os-") ? "own" : "connected"}" style="--work: ${work}ms; width: auto; margin: 0; container-type: normal">
    <div class="fl-world" style="position: static; width: auto; height: auto; font-size: ${query.get("size") ?? "24"}px">
      ${
        page
          ? page[0]
          : `<div class="fl-obj fl-obj--${flat === "mac" ? "mac" : "phone"} is-focus" style="position: relative">${flat === "mac" ? MAC : PHONE}</div>`
      }
    </div>
  </div>
  <style>.mac__deck { transform: none !important; margin-top: 2em; } .fl-obj--mac { margin-bottom: 33em; }</style>`;
  const film = stage.firstElementChild as HTMLElement;
  if (state === "done") film.classList.add("is-still", "is-working", "is-done");
  else if (state === "play")
    window.setTimeout(() => {
      film.classList.add("is-working");
      // To look at a late moment without waiting: every animation is moved on by that share.
      if (from > 0)
        requestAnimationFrame(() => {
          for (const animation of film.getAnimations({ subtree: true }))
            animation.currentTime = from * work;
        });
      window.setTimeout(() => film.classList.add("is-done"), work * (1 - from));
    }, 300);
} else {
  const number = (name: string): number | undefined => {
    const value = query.get(name);
    return value === null || value === "" ? undefined : Number(value);
  };
  const shot: Record<string, number> = {};
  for (const name of ["x", "y", "z", "zoom", "pitch", "swing", "ox", "oy"]) {
    const value = number(name);
    if (value !== undefined) shot[name] = value;
  }
  const hold = query.get("hold");
  const options: FilmOptions = {
    story: number("story") ?? 0,
    hold: hold === "closed" || hold === "idle" || hold === "done" ? hold : "work",
    shot,
  };
  stage.style.cssText = "padding: 24px 0";
  stage.innerHTML = `<div class="fleet" id="fleet"></div>`;
  mountFleet(stage.firstElementChild as HTMLElement, options);
}
