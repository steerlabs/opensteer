import type { Target } from "./factory/camera.js";
import backdrop from "./campus.webp";

export async function mountCampus(scene: HTMLElement) {
  const canvas = scene.querySelector("canvas")!;
  const gl = canvas.getContext("webgl2", {
    antialias: true,
    alpha: false,
    powerPreference: "low-power",
  });
  if (!gl) return;
  // Only the full scene's own opening frame is shown while the 3D bundle loads.
  // Honour a tap on the poster even when the engine is still downloading.
  let earlyTap: { u: number; v: number } | undefined;
  const rememberTap = (event: MouseEvent) => {
    earlyTap = { u: event.offsetX / scene.clientWidth, v: event.offsetY / scene.clientHeight };
  };
  scene.addEventListener("click", rememberTap);
  const image = new Image();
  image.src = backdrop;
  const [{ createFactory }] = await Promise.all([
    import("./factory/create.js"),
    image.decode(),
  ]).finally(() => scene.removeEventListener("click", rememberTap));
  const factory = createFactory(canvas, gl, image);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  let paused = reduced.matches,
    visible = false,
    lost = false,
    frame = 0,
    previous = 0;
  let hover: Target;
  let mouse: { u: number; v: number } | undefined;
  let pointer: { id: number; x: number; y: number; target: Target; dragged: boolean } | undefined;
  let keyboardX = 0;
  function request() {
    if (frame || lost || !visible || document.hidden) return;
    frame = requestAnimationFrame(tick);
  }
  function canGrab(target: Target) {
    return target?.kind === "carton" || target?.kind === "crane";
  }
  function describe() {
    if (!scene.hasAttribute("tabindex")) return;
    const phase = paused
      ? "paused"
      : factory.state.job
        ? "loading"
        : factory.state.sinceRelease(0) < 3.8
          ? "sent"
          : "ready";
    if (scene.dataset.phase !== phase) scene.dataset.phase = phase;
    const mode =
      pointer?.dragged && canGrab(pointer.target)
        ? "grabbing"
        : hover?.kind === "crane" && !factory.state.job
          ? "grab"
          : hover || paused
            ? "pointer"
            : "";
    if (scene.style.cursor !== mode) scene.style.cursor = mode;
  }
  function tick(now: number) {
    frame = 0;
    if (lost || !visible || document.hidden) return;
    if (!paused && previous && now - previous < 1000 / (factory.active ? 60 : 30) - 1) {
      request();
      return;
    }
    const dt = previous ? Math.min((now - previous) / 1000, 0.08) : 0;
    previous = now;
    factory.draw(paused ? 0 : dt);
    if (!scene.hasAttribute("tabindex")) {
      scene.tabIndex = 0;
      scene.setAttribute("role", "group");
      scene.setAttribute(
        "aria-label",
        "Interactive factory. Use the arrow keys to move the crane and Enter to ship a carton. Space pauses or plays.",
      );
      if (earlyTap) {
        activate(factory.hit(earlyTap.u, earlyTap.v));
        earlyTap = undefined;
      }
    }
    if (mouse) hover = factory.hit(mouse.u, mouse.v);
    describe();
    if (!paused) request();
  }
  function resume() {
    previous = 0;
    request();
  }
  new IntersectionObserver(([entry]) => {
    visible = !!entry?.isIntersecting;
    resume();
  }).observe(scene);
  document.addEventListener("visibilitychange", resume);
  reduced.addEventListener("change", () => {
    paused = reduced.matches;
    resume();
  });
  canvas.addEventListener("webglcontextlost", () => {
    lost = true;
    delete scene.dataset.phase;
    scene.style.cursor = "";
    scene.removeAttribute("tabindex");
    scene.removeAttribute("role");
    scene.removeAttribute("aria-label");
  });
  canvas.addEventListener("webglcontextrestored", () => {
    lost = false;
    resume();
  });
  const resize = () => {
    factory.resize(scene.clientWidth, scene.clientHeight);
    request();
  };
  new ResizeObserver(resize).observe(scene);
  resize();

  function activate(target: Target) {
    paused = false;
    keyboardX = 0;
    factory.choose(target);
    request();
  }
  scene.addEventListener("pointerdown", (e) => {
    if (lost || !e.isPrimary || e.button !== 0) return;
    factory.leave();
    const target = factory.hit(e.offsetX / scene.clientWidth, e.offsetY / scene.clientHeight);
    mouse = undefined;
    pointer = { id: e.pointerId, x: e.clientX, y: e.clientY, target, dragged: false };
    scene.setPointerCapture(e.pointerId);
  });
  scene.addEventListener("pointermove", (e) => {
    if (lost || !e.isPrimary) return;
    const u = e.offsetX / scene.clientWidth,
      v = e.offsetY / scene.clientHeight;
    if (!pointer) {
      if (e.pointerType === "mouse" || e.pointerType === "pen") {
        if (!paused && !keyboardX) factory.aim(u, v);
        mouse = { u, v };
        hover = factory.hit(u, v);
        describe();
      }
      return;
    }
    if (pointer.id !== e.pointerId) return;
    if (!pointer.dragged && Math.abs(pointer.x - e.clientX) < 6) return;
    pointer.dragged = true;
    if (!paused) factory.aim(u, v, canGrab(pointer.target) ? "grab" : "explore");
    request();
  });
  scene.addEventListener("pointerup", (e) => {
    if (!pointer || pointer.id !== e.pointerId) return;
    const { dragged, target, x, y } = pointer;
    pointer = undefined;
    hover = undefined;
    if (dragged) {
      factory.leave();
      if (!paused && !factory.state.job && canGrab(target)) activate({ kind: "crane" });
    } else if (Math.hypot(e.clientX - x, e.clientY - y) < 8) {
      activate(target);
      if (!target)
        factory.aim(e.offsetX / scene.clientWidth, e.offsetY / scene.clientHeight, "explore");
    }
  });
  scene.addEventListener("pointerleave", (e) => {
    // Touch emits leave immediately after up. Give a tap time to animate.
    if (e.pointerType === "touch") return;
    mouse = undefined;
    if (!keyboardX) factory.leave();
    hover = undefined;
    describe();
  });
  scene.addEventListener("lostpointercapture", () => {
    if (pointer) {
      factory.cancel();
      factory.leave();
      pointer = undefined;
      request();
    }
  });
  scene.addEventListener("blur", () => {
    if (keyboardX) {
      keyboardX = 0;
      factory.cancel();
      factory.leave();
      request();
    }
  });
  scene.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey || lost) return;
    mouse = undefined;
    hover = undefined;
    switch (e.key) {
      case "ArrowLeft":
      case "ArrowRight":
        if (factory.state.job) break;
        keyboardX = Math.min(
          0.97,
          Math.max(
            0.03,
            (keyboardX || 0.5) + ((e.key === "ArrowLeft" ? -1 : 1) * 32) / scene.clientWidth,
          ),
        );
        factory.aim(keyboardX, 0.6, "grab");
        break;
      case "Enter":
        if (!e.repeat) {
          factory.leave();
          activate({ kind: "crane" });
        }
        keyboardX = 0;
        break;
      case "Escape":
        factory.cancel();
        factory.leave();
        keyboardX = 0;
        break;
      case " ":
        if (!e.repeat) paused = !paused;
        break;
      default:
        return;
    }
    e.preventDefault();
    request();
  });
}
