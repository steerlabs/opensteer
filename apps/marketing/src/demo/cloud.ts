import { cloudPainter } from "./scenes/cloud-painter.js";
import { HOME } from "./scenes/cloud-stack.js";
import { Spring } from "./scenes/spring.js";

const clamp = (n: number) => Math.max(-1, Math.min(1, n));
const TURN = Math.PI * 1.6;

export function mountCloud(host: HTMLElement, showArtwork: () => void): void {
  const canvas = document.createElement("canvas");
  const control = document.createElement("button");
  control.className = "cloud__object";
  control.type = "button";
  control.setAttribute(
    "aria-description",
    "Drag or use the left and right arrow keys to rotate. Press Home to reset.",
  );
  control.setAttribute("aria-keyshortcuts", "ArrowLeft ArrowRight Home");
  control.setAttribute("aria-label", "Assemble Cloud Computer");
  const hint = document.createElement("span");
  hint.setAttribute("aria-hidden", "true");
  hint.className = "cloud__gesture";
  hint.textContent = matchMedia("(pointer: fine)").matches
    ? "Drag to rotate · Click to assemble"
    : "Drag to rotate · Tap to assemble";
  canvas.setAttribute("aria-hidden", "true");
  control.append(canvas, hint);
  host.append(control);
  let width = 0;
  let height = 0;

  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const turn = new Spring();
  const tilt = new Spring();
  const lamp = new Spring();
  const lower = new Spring();
  const upper = new Spring();
  const power = new Spring();
  let angle = HOME;
  let x = 0;
  let y = 0;
  let assembled = false;
  let active = false;
  let started = false;
  let frame = 0;
  let previous = 0;
  let blockClick = false;
  let grab: {
    id: number;
    origin: number;
    top: number;
    start: number;
    gap: number;
    lift: number;
    last: number;
    time: number;
    speed: number;
    axis: "turn" | "lift" | null;
  } | null = null;

  function animate(time: number) {
    frame = 0;
    if (!active || document.hidden) return;
    const dt = reduced.matches
      ? Infinity
      : previous
        ? Math.min(0.05, (time - previous) / 1000)
        : 1 / 60;
    previous = time;
    const pressed = grab && !grab.axis && !reduced.matches;
    const lift = grab?.axis === "lift" ? grab.lift : null;
    const space = lift ?? (assembled ? 0 : 1);
    const pose = {
      angle: turn.step(angle + x * 0.095, dt, grab ? 31 : 10, 0.87),
      tilt: 0.278 + tilt.step(y, dt, 10) * 0.051,
      light: lamp.step(x, dt, 11),
      power: power.step(pressed ? 1 : 0, dt, 12, 0.7),
      lower: lower.step(space - (pressed ? 0.07 : 0), dt, lift !== null ? 28 : 12, 0.76),
      upper: upper.step(space - (pressed ? 0.19 : 0), dt, lift !== null ? 35 : 9, 0.71),
    };
    try {
      draw({ width, height, pose });
    } catch {
      fallback();
      return;
    }
    if (!reduced.matches && [turn, tilt, lamp, power, lower, upper].some((s) => s.velocity !== 0)) {
      request();
    } else previous = 0;
  }
  function request() {
    if (active && !frame && !document.hidden) frame = requestAnimationFrame(animate);
  }
  function resize() {
    const ratio = Math.min(devicePixelRatio, 2.5, 1700 / Math.max(1, host.clientWidth));
    const nextWidth = Math.round(host.clientWidth * ratio);
    const nextHeight = Math.round(host.clientHeight * ratio);
    if (width === nextWidth && height === nextHeight) return;
    width = nextWidth;
    height = nextHeight;
    request();
  }
  function show(visible: boolean) {
    active = visible && control.parentElement === host;
    previous = 0;
    if (!started && active) {
      started = true;
      turn.position = HOME - 0.32;
      upper.position = 0.45;
      lower.position = 0.38;
    }
    request();
  }
  const size = new ResizeObserver(resize);
  const visibility =
    "IntersectionObserver" in window
      ? new IntersectionObserver(([entry]) => show(!!entry?.isIntersecting))
      : null;
  function fallback() {
    active = false;
    cancelAnimationFrame(frame);
    size.disconnect();
    visibility?.disconnect();
    document.removeEventListener("visibilitychange", request);
    reduced.removeEventListener("change", request);
    showArtwork();
  }
  const draw = cloudPainter(
    canvas,
    () => {
      if (!host.classList.contains("is-live")) host.classList.add("is-live");
    },
    fallback,
  );
  resize();
  size.observe(host);
  if (visibility) visibility.observe(host);
  else show(true);
  document.addEventListener("visibilitychange", request);
  reduced.addEventListener("change", request);

  function update() {
    host.classList.add("is-used");
    control.setAttribute(
      "aria-label",
      assembled ? "Separate Cloud Computer layers" : "Assemble Cloud Computer",
    );
    power.position = 1;
    request();
  }
  control.addEventListener("click", (event) => {
    if (blockClick && event.detail) {
      blockClick = false;
      return;
    }
    assembled = !assembled;
    update();
  });
  control.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      angle += ((event.key === "ArrowLeft" ? -1 : 1) * Math.PI) / 6;
    } else if (event.key === "Home") {
      assembled = false;
      angle = HOME + Math.round((turn.position - HOME) / (2 * Math.PI)) * 2 * Math.PI;
      x = y = 0;
    } else return;
    event.preventDefault();
    update();
  });
  control.addEventListener("pointerdown", (event) => {
    if (!event.isPrimary || event.button !== 0 || grab) return;
    blockClick = false;
    // Catch a turn in flight at the angle currently under the pointer.
    angle = turn.position - x * 0.095;
    turn.velocity = 0;
    grab = {
      id: event.pointerId,
      origin: event.clientX,
      top: event.clientY,
      start: angle,
      gap: upper.position,
      lift: upper.position,
      last: event.clientX,
      time: event.timeStamp,
      speed: 0,
      axis: null,
    };
    control.setPointerCapture(event.pointerId);
    request();
  });
  control.addEventListener("pointermove", (event) => {
    if (!event.isPrimary || (grab && event.pointerId !== grab.id)) return;
    const rect = control.getBoundingClientRect();
    if (event.pointerType !== "touch" && !reduced.matches) {
      x = clamp((2 * (event.clientX - rect.left)) / rect.width - 1);
      y = clamp(1 - (2 * (event.clientY - rect.top)) / rect.height);
    }
    if (grab) {
      const distance = event.clientX - grab.origin;
      const up = grab.top - event.clientY;
      if (!grab.axis) {
        // A finger can always scroll the page vertically. A mouse can also
        // pull the lid up or push it down and let it settle into either stop.
        const lift = event.pointerType === "mouse" && Math.abs(up) > Math.abs(distance);
        if (Math.abs(lift ? up : distance) < 5) return;
        grab.axis = lift ? "lift" : "turn";
        blockClick = true;
        host.classList.add("is-used");
      }
      if (grab.axis === "lift") {
        grab.lift = Math.max(0, Math.min(1, grab.gap + up / (rect.height * 0.35)));
        request();
        return;
      }
      const factor = TURN / rect.width;
      angle = grab.start + distance * factor;
      const elapsed = Math.max(1, event.timeStamp - grab.time);
      const velocity = ((event.clientX - grab.last) * factor * 1000) / elapsed;
      grab.speed += (velocity - grab.speed) * (1 - Math.exp(-elapsed / 46));
      grab.last = event.clientX;
      grab.time = event.timeStamp;
    }
    request();
  });
  function release(event: PointerEvent) {
    if (!grab || grab.id !== event.pointerId) return;
    if (grab.axis === "lift" && event.type === "pointerup") {
      assembled = grab.lift < 0.5;
      update();
    }
    if (grab.axis === "turn" && event.type === "pointerup" && !reduced.matches) {
      const momentum = grab.speed * Math.exp(-(event.timeStamp - grab.time) / 80);
      angle += clamp(momentum / 12) * 1.2;
    }
    grab = null;
    request();
  }
  control.addEventListener("pointerup", release);
  control.addEventListener("pointercancel", release);
  control.addEventListener("lostpointercapture", release);
  control.addEventListener("pointerleave", () => {
    if (!grab) {
      x = y = 0;
      request();
    }
  });
}
