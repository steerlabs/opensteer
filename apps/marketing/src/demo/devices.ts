import { reducedMotion } from "../dom.js";
import { phonePair } from "./scenes/device-pages.js";
import { pose, resist } from "./scenes/phone-motion.js";
import { Spring } from "./scenes/spring.js";
import { Clock } from "./story/engine.js";
import { keyGap, seeded } from "./story/hand.js";
import { bindSceneTabs } from "./story/scene.js";
import "./devices.css";

const note = "First light on the east ridge. Clouds below.";
const random = seeded(91);
let nextKey = 2.45;
const strikes = [...note].map((letter) => {
  const at = nextKey;
  nextKey += keyGap(letter, 12, random) / 1000;
  return { at, letter: letter.toLowerCase() };
});
const clamp = (n: number) => Math.max(0, Math.min(1, n));

function mountEdit(root: HTMLElement) {
  const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const photo = find(".edit__photo");
  const image = find(".edit__photo img");
  const done = find(".edit__done");
  const tools = find(".edit__tools");
  const saved = find(".edit__saved");
  const label = find(".edit__photo small");
  const controls = find(".edit__controls");
  const ruler = find(".edit__scale i");
  const value = find(".edit__value");
  const dial = new Spring();
  const press = new Spring();
  const expand = new Spring();
  let initialized = false;

  return (time: number, dt: number) => {
    // Pull through the scale, coast on release, then trim the highlights.
    const pull = clamp((time - 0.7) / 0.78);
    const target = time >= 1.98 ? 34 : 43 * pull * pull * (3 - 2 * pull);
    const previousAmount = dial.position;
    const amount = dial.step(target, dt, 13, 0.66);
    if (!initialized || amount !== previousAmount) {
      const light = amount / 34;
      const reading = String(Math.round(amount));
      if (value.textContent !== reading) value.textContent = reading;
      ruler.style.transform = `translateX(${-4 * amount}px)`;
      image.style.filter = `brightness(${0.57 + light * 0.43}) saturate(${0.6 + light * 0.4})`;
    }
    const previousPress = press.position;
    const down = press.step(+(time >= 3 && time < 3.16), dt, 34, 0.68);
    if (!initialized || down !== previousPress) {
      done.style.transform = `scale(${1 - down * 0.17})`;
      done.style.opacity = String(1 - down * 0.38);
    }
    const previousExpansion = expand.position;
    const open = expand.step(+(time >= 3.16), dt, 10, 0.86);
    if (!initialized || open !== previousExpansion) {
      const crop = 1 - clamp(open);
      controls.style.transform = `translateY(${115 * open}px)`;
      tools.style.opacity =
        controls.style.opacity =
        label.style.opacity =
          String(clamp(1 - 2 * open));
      saved.style.opacity = String(clamp(2 * open - 1));
      photo.style.transform = `translateY(${89 * open}px) scale(${1 + 0.09 * open})`;
      photo.style.clipPath = `inset(${39 * crop}px 0 ${40 * crop}px round ${5 * crop}px)`;
    }
    initialized = true;
    if (open > 0.95) return "Photo saved";
    return time >= 3 ? "Saving photo" : "Editing photo";
  };
}

function mountDraft(root: HTMLElement) {
  const find = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const icon = find(".droid__journal");
  const home = find(".droid__home");
  const post = find(".post");
  const field = find(".post__text");
  const board = find(".droid__keyboard");
  const keys = new Map(
    [...board.querySelectorAll<HTMLElement>("[data-key]")].map((key) => [key.dataset["key"], key]),
  );
  const press = new Spring();
  const launch = new Spring();
  const keyboard = new Spring();
  let activeKey: HTMLElement | undefined;
  let initialized = false;

  return (time: number, dt: number) => {
    const previousPress = press.position;
    const down = press.step(+(time >= 1.04 && time < 1.2), dt, 32, 0.68);
    if (!initialized || down !== previousPress) icon.style.transform = `scale(${1 - down * 0.16})`;

    // The window starts as the launcher icon's 62px circle, then opens to
    // the full screen. A rounded clip preserves the photo's aspect ratio.
    const previousLaunch = launch.position;
    const open = launch.step(+(time >= 1.2), dt, 11, 0.9);
    const closed = 1 - clamp(open);
    if (!initialized || open !== previousLaunch) {
      home.style.transform = `scale(${1 - open * 0.07})`;
      home.style.opacity = String(clamp(2 * closed));
      post.style.transform = `translate(${-112 * closed}px, ${81 * closed}px) scale(${1 - 0.843 * closed})`;
      post.style.clipPath = `inset(${233 * closed}px 0 round ${197 * closed}px)`;
      post.style.opacity = String(clamp(5 * open));
    }
    const writing = time >= 1.98 && time < nextKey + 0.58;
    const previousLift = keyboard.position;
    const lift = keyboard.step(+writing, dt, 15, 0.86);
    if (!initialized || lift !== previousLift)
      board.style.transform = `translateY(${100 * (1 - lift)}%)`;
    initialized = true;
    post.classList.toggle("is-writing", writing);
    // Keep the draft intact as it collapses back into the launcher.
    if (time >= 1.2 || closed === 1) {
      const index = strikes.findLastIndex((key) => key.at <= time);
      const last = strikes[index];
      const key = last && time - last.at < 0.075 ? keys.get(last.letter) : undefined;
      if (key !== activeKey) {
        activeKey?.classList.remove("is-pressed");
        key?.classList.add("is-pressed");
        activeKey = key;
      }
      const text = note.slice(0, index + 1);
      if (field.textContent !== text) field.textContent = text;
    }
    if (time >= nextKey) return "Draft ready";
    return writing ? "Typing field note" : "Opening app";
  };
}

export function mountDevices(host: HTMLElement, tablist: HTMLElement): void {
  const label =
    "Claude adjusts Brilliance in iPhone Photos, saves the shot, then opens an offline field journal on Android and types a photo note. You decide when to save it.";
  host.innerHTML = `<div class="film-view scene" role="img" aria-label="${label}"><div class="film" aria-hidden="true" style="width:1000px;height:725px">${phonePair()}</div></div>`;
  const canvas = host.querySelector<HTMLElement>(".film")!;
  const bodies = [...canvas.querySelectorAll<HTMLElement>(".handset")];
  const edit = mountEdit(canvas);
  const draft = mountDraft(canvas);
  const resize = () => {
    const scale = Math.min(host.clientWidth / 1000, host.clientHeight / 725);
    canvas.style.transform = `translateX(${(host.clientWidth - 1000 * scale) / 2}px) scale(${scale})`;
  };
  resize();
  new ResizeObserver(resize).observe(host);

  // Keep both screens mounted during the handoff. One clock drives the glass, the
  // on-screen controls and the typing, so a pause freezes the whole scene.
  const clock = new Clock();
  const focus = new Spring();
  const bank = new Spring();
  // Begin with both screens in view, then bring Photos to the foreground.
  focus.position = bank.position = 0.45;
  const activity = document.getElementById("phone-action");
  let visible = false;
  let pinned = false;
  let active = 0;
  let elapsed = 0;
  let previous = 0;
  let lastDepth: number | undefined;
  let lastRoll: number | undefined;
  let drag:
    | {
        id: number;
        start: number;
        width: number;
        from: number;
        target: number;
        phone: number;
        moved: boolean;
      }
    | undefined;
  const select = bindSceneTabs(host, tablist, pin);
  function pin(index: number): void {
    drag = undefined;
    pinned = true;
    choose(index);
    sync();
  }

  // A tap picks the glass. A horizontal pull steers the same spring as the
  // autoplay handoff. Vertical gestures are reserved for scrolling the page.
  canvas.addEventListener("pointerdown", (event) => {
    const phone = bodies.indexOf(event.target as HTMLElement);
    if (phone < 0 || !event.isPrimary || event.button !== 0) return;
    canvas.setPointerCapture(event.pointerId);
    drag = {
      id: event.pointerId,
      start: event.clientX,
      width: canvas.getBoundingClientRect().width,
      from: focus.position,
      target: focus.position,
      phone,
      moved: false,
    };
  });
  canvas.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId || reducedMotion) return;
    const pull = drag.start - event.clientX;
    if (!drag.moved && Math.abs(pull) < 6) return;
    drag.moved = true;
    drag.target = clamp(drag.from + pull / (0.43 * drag.width));
    sync();
  });
  canvas.addEventListener("pointerup", (event) => {
    if (drag?.id !== event.pointerId) return;
    // Carry the release velocity into the decision, so a short flick works.
    const landing = drag.target + 0.09 * focus.velocity;
    pin(drag.moved ? +(landing >= 0.5) : drag.phone);
  });
  canvas.addEventListener("lostpointercapture", (event) => {
    if (drag?.id !== event.pointerId) return;
    drag = undefined;
    sync();
  });

  function draw(dt: number, poster = false): void {
    const target = drag?.moved ? drag.target : active;
    const depth = resist(focus.step(target, dt, drag?.moved ? 19 : 5.25, 0.81));
    const roll = resist(bank.step(target, dt, drag?.moved ? 13 : 4.55, 0.73));
    if (depth !== lastDepth || roll !== lastRoll) {
      lastDepth = depth;
      lastRoll = roll;
      bodies.forEach((body, index) => {
        const back = index === 0 ? depth : 1 - depth;
        body.style.transform = index === 0 ? pose(-1, back, roll) : pose(1, back, 1 - roll);
        body.style.zIndex = back < 0.5 ? "2" : "1";
        const glass = body.lastElementChild as HTMLElement;
        glass.style.setProperty("--glint", `${-14 + 54 * back}%`);
        glass.style.backgroundColor = `rgba(8, 5, 4, ${0.31 * clamp(back)})`;
      });
    }
    const time = poster ? (active === 0 ? 2.8 : nextKey) : elapsed;
    const photoAction = edit(active === 0 ? time : 5, dt);
    const postAction = draft(active === 1 ? time : 0, dt);
    const action = active === 0 ? photoAction : postAction;
    if (activity && activity.textContent !== action) activity.textContent = action;
  }

  function choose(index: number): void {
    active = index;
    elapsed = 0;
    select(index);
    if (reducedMotion) draw(Infinity, true);
  }
  function depthSettled(): boolean {
    return focus.position === active && bank.position === active;
  }
  function sync(): void {
    if (visible && !document.hidden && !reducedMotion) clock.play();
    else clock.pause();
  }
  clock.onTick((now) => {
    const dt = (now - previous) / 1000;
    previous = now;
    if (!drag) elapsed += dt;
    draw(dt);
    if (drag) return;
    if (elapsed < (active === 0 ? 4.85 : nextKey + 2.2)) return;
    if (pinned) {
      if (depthSettled()) clock.pause();
    } else choose(1 - active);
  });
  if (reducedMotion) draw(Infinity, true);
  else draw(0);
  document.addEventListener("visibilitychange", sync);
  new IntersectionObserver(
    ([entry]) => {
      visible = !!entry && entry.intersectionRatio >= 0.4;
      sync();
    },
    { threshold: 0.4 },
  ).observe(host);
}
