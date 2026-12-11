/**
 * A tiny film engine for the page's films: chapters are plain async scripts that change the drawing with
 * classes, attributes and text, and CSS transitions do the motion. One clock drives every wait, so
 * the film pauses whole (waits, transitions and cursor flights) when it scrolls away, the tab hides,
 * or the person presses pause. Seeking rebuilds the drawing, replays the earlier chapters with
 * motion off, and plays on from the chosen chapter, so every chapter starts from a true state.
 */

import { keyGap, reach, seeded } from "./hand.js";

export class Aborted extends Error {
  constructor() {
    super("Film moved on");
  }
}

interface Waiter {
  at: number;
  gen: number;
  resolve: () => void;
  reject: (error: Error) => void;
}

/** Story time: advances only while the film plays. */
class Clock {
  now = 0;
  gen = 0;
  private playing = false;
  private last = 0;
  private frame = 0;
  private waiters: Waiter[] = [];
  private listeners = new Set<(t: number) => void>();

  onTick(fn: (t: number) => void): void {
    this.listeners.add(fn);
  }

  play(): void {
    if (this.playing) return;
    this.playing = true;
    this.last = performance.now();
    const loop = (stamp: number): void => {
      if (!this.playing) return;
      // A long gap (a frozen tab) never jumps the story forward.
      this.now += Math.min(64, Math.max(0, stamp - this.last));
      this.last = stamp;
      this.flush();
      for (const fn of this.listeners) fn(this.now);
      this.frame = requestAnimationFrame(loop);
    };
    this.frame = requestAnimationFrame(loop);
  }

  pause(): void {
    this.playing = false;
    cancelAnimationFrame(this.frame);
  }

  get isPlaying(): boolean {
    return this.playing;
  }

  wait(ms: number): Promise<void> {
    const gen = this.gen;
    return new Promise<void>((resolve, reject) => {
      this.waiters.push({ at: this.now + ms, gen, resolve, reject });
    });
  }

  /** Abandons every pending wait: the scripts waiting on them unwind with Aborted. */
  cut(): void {
    this.gen += 1;
    const stale = this.waiters;
    this.waiters = [];
    for (const w of stale) w.reject(new Aborted());
  }

  private flush(): void {
    if (this.waiters.length === 0) return;
    const due = this.waiters.filter((w) => w.at <= this.now);
    if (due.length === 0) return;
    this.waiters = this.waiters.filter((w) => w.at > this.now);
    for (const w of due) {
      if (w.gen === this.gen) w.resolve();
      else w.reject(new Aborted());
    }
  }
}

export interface Point {
  x: number;
  y: number;
}

/*
 * Agents' pointers move as the product moves them (apps/web cursor-motion.tsx): a critically damped
 * spring at 17 rad/s, a quick approach that never overshoots, solved exactly each frame. A new
 * target keeps the velocity, which bends the path instead of restarting it. The film's clock drives
 * it, so a paused film holds every pointer where it is.
 */
const GLIDE_STIFFNESS = 17;
/** Closer than this (px) the eye has it there, long before the spring's tail settles. */
const GLIDE_LANDED = 3;
/** Closer than this (px) and slower than this (px/s), a pointer is at rest. */
const GLIDE_REST = 0.25;
const GLIDE_REST_SPEED = 6;

/** One step of a critically damped spring, the product's exact solution. */
function spring(offset: number, velocity: number, dt: number): [number, number] {
  const decay = Math.exp(-GLIDE_STIFFNESS * dt);
  const drift = velocity + GLIDE_STIFFNESS * offset;
  return [(offset + drift * dt) * decay, (velocity - GLIDE_STIFFNESS * drift * dt) * decay];
}

interface Glide {
  x: number;
  y: number;
  vx: number;
  vy: number;
  tx: number;
  ty: number;
  last: number;
}

/** Every agent pointer on the canvas: where it is, where it is going, and how fast. */
class Glider {
  private states = new WeakMap<HTMLElement, Glide>();
  private moving = new Set<HTMLElement>();

  has(el: HTMLElement): boolean {
    return this.states.has(el);
  }

  /** A new canvas has new pointers. */
  clear(): void {
    this.moving.clear();
  }

  /** Puts a pointer at a point at once, at rest. */
  place(el: HTMLElement, to: Point): void {
    this.states.set(el, { x: to.x, y: to.y, vx: 0, vy: 0, tx: to.x, ty: to.y, last: 0 });
    this.moving.delete(el);
    render(el, to.x, to.y);
  }

  /** Sends a pointer toward a point; returns how long (ms) until it has landed there. */
  to(el: HTMLElement, to: Point, now: number): number {
    const g = this.states.get(el);
    if (!g) {
      this.place(el, to);
      return 0;
    }
    g.tx = to.x;
    g.ty = to.y;
    if (!this.moving.has(el)) g.last = now;
    this.moving.add(el);
    // The same spring, run ahead to the frame where it lands.
    let ox = g.x - g.tx;
    let oy = g.y - g.ty;
    let vx = g.vx;
    let vy = g.vy;
    let ms = 0;
    while (Math.hypot(ox, oy) >= GLIDE_LANDED && ms < 3000) {
      [ox, vx] = spring(ox, vx, 1 / 60);
      [oy, vy] = spring(oy, vy, 1 / 60);
      ms += 1000 / 60;
    }
    return ms;
  }

  step(now: number): void {
    for (const el of this.moving) {
      const g = this.states.get(el);
      if (!g || !el.isConnected) {
        this.moving.delete(el);
        continue;
      }
      // Story time, which the clock already caps per frame; the spring is exact at any step, so a
      // pointer lands when its glide's wait says it has.
      const dt = Math.max(0, (now - g.last) / 1000);
      g.last = now;
      const [ox, vx] = spring(g.x - g.tx, g.vx, dt);
      const [oy, vy] = spring(g.y - g.ty, g.vy, dt);
      if (
        Math.abs(ox) < GLIDE_REST &&
        Math.abs(oy) < GLIDE_REST &&
        Math.hypot(vx, vy) < GLIDE_REST_SPEED
      ) {
        Object.assign(g, { x: g.tx, y: g.ty, vx: 0, vy: 0 });
        this.moving.delete(el);
      } else Object.assign(g, { x: g.tx + ox, y: g.ty + oy, vx, vy });
      render(el, g.x, g.y);
    }
  }
}

function render(el: HTMLElement, x: number, y: number): void {
  el.style.translate = `${x.toFixed(2)}px ${y.toFixed(2)}px`;
}

export interface Ctx {
  /** True while replaying earlier chapters to rebuild a state: no waiting, no motion. */
  readonly instant: boolean;
  readonly root: HTMLElement;
  readonly canvas: HTMLElement;
  wait(ms: number): Promise<void>;
  /** Every match inside the film, so a live mirror (the phone's view) changes with its source. */
  all<T extends HTMLElement = HTMLElement>(sel: string): T[];
  one<T extends HTMLElement = HTMLElement>(sel: string): T;
  /** Sets or clears a data attribute on every match. */
  set(sel: string, key: string, value: string | null): void;
  /** Toggles a class on every match. */
  cls(sel: string, name: string, on?: boolean): void;
  /** Types text into every match, a character at a time. */
  type(sel: string, text: string, opts?: { cps?: number }): Promise<void>;
  /** Where an element's centre (or a point inside it, as fractions) sits on the canvas. */
  at(sel: string | HTMLElement, fx?: number, fy?: number): Point;
  /**
   * Moves the person's pointer to a point the way a hand does: a quick curved sweep, then a small
   * correction onto the mark. `ms` overrides how long the reach takes; 0 places it at once.
   */
  fly(cursor: string | HTMLElement, to: Point, opts?: { ms?: number }): Promise<void>;
  /** Presses and releases: the pointer dips, and a ring marks where it landed. */
  click(cursor: string | HTMLElement): Promise<void>;
  /**
   * Moves an agent's pointer to a point in its own page's pixels, as the product moves one, and
   * resolves once it has landed. `snap` (or a pointer not yet shown) places it there at once.
   */
  glide(pointer: HTMLElement, to: Point, opts?: { snap?: boolean }): Promise<void>;
  /** A random number from the film's own seeded source, the same on every loop. */
  rand(): number;
  /**
   * Sends a comet of light from one point to another, or along an SVG path, and flashes where it
   * lands: the film's way of showing a command crossing from one device to another.
   */
  beam(
    route: { from: Point; to: Point; bend?: number } | { path: string; reverse?: boolean },
    opts?: { ms?: number; land?: boolean },
  ): Promise<void>;
  /** Moves the camera to frame a canvas rectangle, or the whole canvas. */
  frame(shot: Shot, ms?: number): Promise<void>;
}

/** A canvas rectangle the camera frames. */
export interface Shot {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Chapter {
  id: string;
  /** About how long the chapter plays, for a progress bar (the gallery's tabs show one). */
  ms: number;
  run(ctx: Ctx): Promise<void>;
}

interface FilmOptions {
  root: HTMLElement;
  /** Where the canvas lives; its size is the film's viewport. */
  viewport: HTMLElement;
  /** The canvas's design size. */
  width: number;
  height: number;
  render(): string;
  chapters: Chapter[];
  /** Called as the film moves between chapters, with the chapter's progress 0 to 1. */
  onProgress?: ((index: number, progress: number) => void) | undefined;
  /** Shows each chapter's finished state instead of playing it. */
  reducedMotion: boolean;
}

export class Film {
  readonly clock = new Clock();
  private readonly glider = new Glider();
  private canvas!: HTMLElement;
  private index = 0;
  private seekToken = 0;
  /** A chapter the film stops at the end of instead of moving on, once someone picked it. */
  private holdAt: number | null = null;
  private chapterStart = 0;
  private visible = false;
  private userPaused = false;
  /** On a still or held frame with nothing left to play, so the clock stays stopped. */
  private resting = false;
  private shot: Shot;
  private running = false;
  /** Every loop and every seek moves the hand the same way. */
  private rng = seeded(7);

  private readonly opts: FilmOptions;

  constructor(opts: FilmOptions) {
    this.opts = opts;
    this.shot = { x: 0, y: 0, w: opts.width, h: opts.height };
    this.clock.onTick((t) => this.glider.step(t));
    this.clock.onTick((t) => {
      const ch = this.opts.chapters[this.index];
      if (ch) this.opts.onProgress?.(this.index, Math.min(1, (t - this.chapterStart) / ch.ms));
    });
    new ResizeObserver(() => this.applyCamera(false)).observe(opts.viewport);
    new IntersectionObserver(
      ([entry]) => {
        this.visible = entry?.isIntersecting ?? false;
        this.sync();
      },
      { threshold: 0.15 },
    ).observe(opts.viewport);
    document.addEventListener("visibilitychange", () => this.sync());
  }

  get paused(): boolean {
    return this.userPaused;
  }

  get chapter(): number {
    return this.index;
  }

  /** Plays only this chapter from now on and stays on its last frame; null resumes the loop. */
  hold(index: number | null): void {
    this.holdAt = index;
  }

  setPaused(paused: boolean): void {
    this.userPaused = paused;
    // A film paused onto a still frame picks up at the next chapter.
    if (!paused && this.resting && !this.opts.reducedMotion && this.holdAt !== this.index) {
      this.resting = false;
      void this.play(this.index + 1);
    }
    this.sync();
  }

  /** Plays the film from a chapter, rebuilding the state the earlier chapters leave. */
  async seek(index: number, { thenPause = false }: { thenPause?: boolean } = {}): Promise<void> {
    // Only the newest seek may publish its state or start playback; an older one still replaying
    // unwinds at its next wait and only ever touched the canvas it built.
    const token = ++this.seekToken;
    this.opts.viewport.classList.remove("is-rewinding");
    this.clock.cut();
    this.resting = false;
    this.drive();
    this.rng = seeded(7 + index);
    this.build();
    const ctx = this.ctx(true, token);
    this.canvas.classList.add("is-snap");
    try {
      for (let i = 0; i < index; i += 1) await this.opts.chapters[i]!.run(ctx);
    } catch (error) {
      if (!(error instanceof Aborted)) throw error;
    }
    if (token !== this.seekToken) return;
    void this.canvas.offsetWidth;
    this.canvas.classList.remove("is-snap");
    this.index = index;
    if (this.opts.reducedMotion || thenPause) {
      // Show the chapter's finished state instead of playing it.
      this.canvas.classList.add("is-snap");
      await this.opts.chapters[index]!.run(ctx).catch(() => undefined);
      if (token !== this.seekToken) return;
      void this.canvas.offsetWidth;
      this.canvas.classList.remove("is-snap");
      this.opts.onProgress?.(index, 1);
      this.rest();
      return;
    }
    void this.play(index);
  }

  private async play(from: number): Promise<void> {
    const gen = this.clock.gen;
    const ctx = this.ctx(false);
    try {
      for (let i = from; i < this.opts.chapters.length; i += 1) {
        this.index = i;
        this.chapterStart = this.clock.now;
        this.opts.onProgress?.(i, 0);
        await this.opts.chapters[i]!.run(ctx);
        if (this.holdAt === i) {
          if (gen !== this.clock.gen) return;
          this.opts.onProgress?.(i, 1);
          this.rest();
          return;
        }
      }
      await ctx.wait(2600);
      if (gen !== this.clock.gen) return;
      // Fade to the top and begin again.
      this.opts.viewport.classList.add("is-rewinding");
      await ctx.wait(700);
      this.opts.viewport.classList.remove("is-rewinding");
      void this.seek(0);
    } catch (error) {
      if (!(error instanceof Aborted)) throw error;
    }
  }

  private sync(): void {
    const run = this.visible && !document.hidden && !this.userPaused;
    if (run !== this.running) {
      this.running = run;
      for (const a of this.canvas?.getAnimations({ subtree: true }) ?? []) {
        if (run) a.play();
        else a.pause();
      }
    }
    this.drive();
  }

  /** The clock ticks only while the film is seen and has something left to play. */
  private drive(): void {
    if (this.running && !this.resting) this.clock.play();
    else this.clock.pause();
  }

  /** Stops the clock on the frame the film ends on. Transitions already under way still finish. */
  private rest(): void {
    this.resting = true;
    this.drive();
  }

  private build(): void {
    const { viewport, width, height } = this.opts;
    viewport.innerHTML = `<div class="film" style="width:${width}px;height:${height}px">${this.opts.render()}</div>`;
    this.canvas = viewport.firstElementChild as HTMLElement;
    this.glider.clear();
    this.shot = { x: 0, y: 0, w: width, h: height };
    this.applyCamera(false);
    if (!this.running) for (const a of this.canvas.getAnimations({ subtree: true })) a.pause();
  }

  /** The canvas scale the current shot plays at. */
  get scale(): number {
    const { viewport } = this.opts;
    const s = this.shot;
    return Math.min(viewport.clientWidth / s.w, viewport.clientHeight / s.h);
  }

  private applyCamera(animate: boolean, ms = 1200): void {
    if (!this.canvas) return;
    const { viewport } = this.opts;
    const s = this.shot;
    const scale = this.scale;
    const x = viewport.clientWidth / 2 - (s.x + s.w / 2) * scale;
    const y = viewport.clientHeight / 2 - (s.y + s.h / 2) * scale;
    this.canvas.style.transitionDuration = animate ? `${ms}ms` : "0ms";
    this.canvas.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
  }

  private ctx(instant: boolean, token = this.seekToken): Ctx {
    // Arrow functions keep the film in reach from the ctx's own methods.
    const clock = this.clock;
    const glider = this.glider;
    // A replay stays on the canvas it was built for, and stops once a newer seek begins.
    const own = this.canvas;
    const canvas = (): HTMLElement => (instant ? own : this.canvas);
    const stale = (): boolean => instant && token !== this.seekToken;
    const replayWait = (): Promise<void> =>
      stale() ? Promise.reject(new Aborted()) : Promise.resolve();
    const running = (): boolean => this.running;
    const camera = (shot: Shot, ms: number): void => {
      if (stale()) return;
      this.shot = shot;
      this.applyCamera(!instant, ms);
    };
    const pick = (target: string | HTMLElement): HTMLElement =>
      typeof target === "string" ? ctx.one(target) : target;
    const rand = (): number => this.rng();
    const ctx: Ctx = {
      instant,
      root: this.opts.root,
      get canvas() {
        return canvas();
      },
      wait: instant ? replayWait : (ms) => clock.wait(ms),
      rand,
      all: <T extends HTMLElement>(sel: string) => [...canvas().querySelectorAll<T>(sel)],
      one: <T extends HTMLElement>(sel: string) => {
        const el = canvas().querySelector<T>(sel);
        if (!el) throw new Error(`Film is missing ${sel}`);
        return el;
      },
      set(sel, key, value) {
        for (const el of ctx.all(sel)) {
          if (value === null) delete el.dataset[key];
          else el.dataset[key] = value;
        }
      },
      cls(sel, name, on = true) {
        for (const el of ctx.all(sel)) el.classList.toggle(name, on);
      },
      async type(sel, text, { cps = 36 } = {}) {
        const els = ctx.all(sel);
        if (instant) {
          for (const el of els) el.textContent = text;
          return;
        }
        for (const el of els) el.classList.add("is-typing");
        for (let n = 1; n <= text.length; n += 1) {
          for (const el of els) el.textContent = text.slice(0, n);
          await clock.wait(keyGap(text[n - 1], cps, rand));
        }
        for (const el of els) el.classList.remove("is-typing");
      },
      at(target, fx = 0.5, fy = 0.5) {
        const el = pick(target);
        const c = canvas().getBoundingClientRect();
        const r = el.getBoundingClientRect();
        const k = c.width / canvas().offsetWidth || 1;
        return { x: (r.left - c.left + r.width * fx) / k, y: (r.top - c.top + r.height * fy) / k };
      },
      async fly(cursor, to, { ms } = {}) {
        const el = pick(cursor);
        const from = { x: Number(el.dataset["x"] ?? to.x), y: Number(el.dataset["y"] ?? to.y) };
        el.dataset["x"] = String(to.x);
        el.dataset["y"] = String(to.y);
        const end = `${to.x}px ${to.y}px`;
        const dist = Math.hypot(to.x - from.x, to.y - from.y);
        if (instant || dist < 1 || ms === 0) {
          el.style.translate = end;
          return;
        }
        const path = reach(from, to, rand, ms);
        const flight = el.animate(
          path.frames.map((p) => ({ translate: `${p.x}px ${p.y}px` })),
          { duration: path.duration, easing: "linear" },
        );
        if (!running()) flight.pause();
        el.style.translate = end;
        await clock.wait(path.duration);
      },
      async glide(pointer, to, { snap = false } = {}) {
        if (stale()) throw new Aborted();
        if (instant || snap || !glider.has(pointer)) {
          glider.place(pointer, to);
          return;
        }
        const ms = glider.to(pointer, to, clock.now);
        if (ms > 0) await clock.wait(ms);
      },
      async click(cursor) {
        const el = pick(cursor);
        if (instant) return;
        el.classList.remove("is-click", "is-down");
        void el.offsetWidth;
        el.classList.add("is-down", "is-click");
        await clock.wait(90);
        el.classList.remove("is-down");
        await clock.wait(110);
      },
      async beam(route, { ms = 900, land = true } = {}) {
        if (instant) return;
        let d: string;
        let end: Point;
        let reverse = false;
        if ("path" in route) {
          d = route.path;
          reverse = route.reverse ?? false;
          const probe = document.createElementNS("http://www.w3.org/2000/svg", "path");
          probe.setAttribute("d", d);
          const p = probe.getPointAtLength(reverse ? 0 : probe.getTotalLength());
          end = { x: p.x, y: p.y };
        } else {
          const { from, to, bend = 0.22 } = route;
          const mx = (from.x + to.x) / 2 - (to.y - from.y) * bend;
          const my = (from.y + to.y) / 2 + (to.x - from.x) * bend;
          d = `M${from.x} ${from.y} Q${mx} ${my} ${to.x} ${to.y}`;
          end = to;
        }
        const comet = document.createElement("span");
        comet.className = "beam";
        comet.style.offsetPath = `path("${d}")`;
        canvas().append(comet);
        const run = comet.animate(
          { offsetDistance: reverse ? ["100%", "0%"] : ["0%", "100%"] },
          { duration: ms, easing: "cubic-bezier(0.55, 0, 0.25, 1)", fill: "forwards" },
        );
        if (reverse) comet.style.offsetRotate = "auto 180deg";
        if (!running()) run.pause();
        await clock.wait(ms);
        comet.remove();
        if (!land) return;
        const hit = document.createElement("span");
        hit.className = "beam-hit";
        hit.style.translate = `${end.x}px ${end.y}px`;
        canvas().append(hit);
        const flash = hit.animate(
          [
            { opacity: 1, scale: 0.3 },
            { opacity: 0, scale: 1.6 },
          ],
          { duration: 650, easing: "cubic-bezier(0.22, 1, 0.36, 1)", fill: "forwards" },
        );
        if (!running()) flash.pause();
        void flash.finished.then(
          () => hit.remove(),
          () => hit.remove(),
        );
      },
      async frame(shot, ms = 1300) {
        camera(shot, ms);
        if (!instant) await clock.wait(ms * 0.6);
      },
    };
    return ctx;
  }
}
