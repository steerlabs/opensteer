interface Contact {
  /** Native event clock, when supplied. Only differences between samples are used. */
  readonly timeStamp?: number;
  readonly x: number;
  readonly y: number;
}
interface TouchStart<Point> extends Contact {
  readonly point: Point;
  /** Page CSS pixels per local screen point, including the viewer's zoom. */
  readonly scale: number;
  readonly drag: boolean;
}
interface TouchOptions<Point> {
  readonly platform: "ios" | "android";
  readonly usable: () => boolean;
  readonly pointer: (
    point: Point,
    action: "down" | "move" | "up",
    button: "left" | "right" | "none",
  ) => boolean;
  readonly wheel: (point: Point, dx: number, dy: number) => boolean;
  readonly cancelPointer: (point: Point) => void;
  readonly contact: (contact: Contact | null) => void;
  readonly onTap?: () => void;
  readonly onScroll?: () => void;
  /**
   * How far the person's own scrolling carried the page, in local screen points as it goes:
   * each drag sample, then each step of its fling. Positive reads down the page.
   */
  readonly onTravel?: (dy: number) => void;
  readonly onDragEnd?: () => void;
  readonly schedule?: (callback: () => void) => () => void;
}

// Paces 120 Hz ProMotion (8.33 ms) to 60 Hz (16.67 ms) without skipping 90 Hz (11.1 ms) or 60 Hz frames.
const MIN_WHEEL_INTERVAL_MS = 10;
const VELOCITY_WINDOW_MS = 80;
const MAX_VELOCITY_SAMPLES = 6;

interface VelocitySample {
  readonly time: number;
  readonly dt: number;
  readonly dx: number;
  readonly dy: number;
}

/**
 * Allows touch and trackpad scroll runs to coalesce cleanly when the minor axis wobbles
 * slightly (e.g. a finger drifting +/-1..3 px horizontally during a vertical drag) while
 * splitting genuine direction reversals and perpendicular gestures.
 */
export function canMergeWheelDeltas(bx: number, by: number, nx: number, ny: number): boolean {
  if ((bx === 0 && by === 0) || (nx === 0 && ny === 0)) return true;
  // Never merge two perpendicular single-axis gestures (e.g. pure horizontal -> pure vertical).
  const sharedActiveAxis = (bx !== 0 && nx !== 0) || (by !== 0 && ny !== 0);
  if (!sharedActiveAxis) return false;
  const xSame = bx === 0 || nx === 0 || Math.sign(bx) === Math.sign(nx);
  const ySame = by === 0 || ny === 0 || Math.sign(by) === Math.sign(ny);
  if (xSame && ySame) return true;
  if (
    ySame &&
    Math.abs(by) >= 4 &&
    Math.abs(ny) >= 4 &&
    Math.abs(bx) <= Math.max(3, Math.abs(by) * 0.15) &&
    Math.abs(nx) <= Math.max(3, Math.abs(ny) * 0.15)
  ) {
    return true;
  }
  if (
    xSame &&
    Math.abs(bx) >= 4 &&
    Math.abs(nx) >= 4 &&
    Math.abs(by) <= Math.max(3, Math.abs(bx) * 0.15) &&
    Math.abs(ny) <= Math.max(3, Math.abs(nx) * 0.15)
  ) {
    return true;
  }
  return false;
}

/** Finger-only arbitration. OS wheels and the viewer's two-finger transform have other owners. */
export function createBrowserTouchGesture<Point>(options: TouchOptions<Point>) {
  let held:
    | (TouchStart<Point> & {
        lastPoint: Point;
        lastX: number;
        lastY: number;
        time: number;
        received: number;
        mode: "tap" | "scroll" | "menu" | "drag";
        vx: number;
        vy: number;
        samples: VelocitySample[];
      })
    | null = null;
  let blocked = false;
  let generation = 0;
  let longPress: ReturnType<typeof setTimeout> | null = null;
  let stopFrame: (() => void) | null = null;
  let stopMotionFrame: (() => void) | null = null;
  let pendingDrag = false;
  let pendingWheel: { point: Point; dx: number; dy: number; travel?: number[] } | null = null;
  let lastWheelSentAt = -Infinity;
  const schedule =
    options.schedule ??
    ((callback: () => void) => {
      const id = requestAnimationFrame(callback);
      return () => cancelAnimationFrame(id);
    });
  const stopLongPress = () => {
    if (longPress !== null) clearTimeout(longPress);
    longPress = null;
  };
  const discardMotion = () => {
    stopMotionFrame?.();
    stopMotionFrame = null;
    pendingWheel = null;
    pendingDrag = false;
    lastWheelSentAt = -Infinity;
  };
  const flushMotion = (): boolean => {
    const queued = pendingWheel;
    const drag = pendingDrag;
    pendingWheel = null;
    pendingDrag = false;
    if (!held || !options.usable()) {
      cancel();
      return false;
    }
    if (!drag && queued) lastWheelSentAt = performance.now();
    const ok = drag
      ? options.pointer(held.lastPoint, "move", "none")
      : !queued ||
        options.wheel(
          queued.point,
          Math.max(-100000, Math.min(100000, queued.dx)),
          Math.max(-100000, Math.min(100000, queued.dy)),
        );
    if (!ok) cancel();
    // A paced wheel may wait for the next frame, or be discarded before it goes out.
    // Keep its individual screen samples in order, but only count them once accepted.
    else if (queued?.travel && options.onTravel) {
      for (const dy of queued.travel) options.onTravel(dy);
    }
    return ok;
  };
  const sendMotion = () => {
    if (stopMotionFrame) return;
    const paceWheel =
      !pendingDrag &&
      pendingWheel !== null &&
      performance.now() - lastWheelSentAt < MIN_WHEEL_INTERVAL_MS;
    if (!paceWheel && !flushMotion()) return;
    const epoch = generation;
    stopMotionFrame = schedule(() => {
      if (epoch !== generation) return;
      stopMotionFrame = null;
      if (pendingWheel || pendingDrag) sendMotion();
    });
  };
  const cancel = () => {
    generation++;
    stopLongPress();
    discardMotion();
    stopFrame?.();
    stopFrame = null;
    const previous = held;
    held = null;
    options.contact(null);
    if (previous?.mode === "drag") {
      options.cancelPointer(previous.lastPoint);
      options.onDragEnd?.();
    }
  };
  const click = (point: Point, button: "left" | "right") => {
    if (!options.pointer(point, "down", button)) return false;
    if (options.pointer(point, "up", button)) return true;
    options.cancelPointer(point);
    return false;
  };
  /** `scale` turns the page's own pixels back into the screen's points the person travelled. */
  const fling = (point: Point, vx: number, vy: number, scale: number) => {
    if (!Number.isFinite(vx) || !Number.isFinite(vy)) return;
    const speed = Math.hypot(vx, vy);
    if (!Number.isFinite(speed) || speed < 0.05) return;
    const bound = Math.min(1, 6 / speed);
    vx *= bound;
    vy *= bound;
    // Exponential, elapsed-time decay: longer iOS glide, shorter Android release.
    // The duration cap deliberately limits interference with another controller.
    const decayMs = options.platform === "ios" ? 500 : 325;
    const epoch = generation;
    const start = performance.now();
    let previous = start;
    const step = () => {
      if (epoch !== generation) return;
      stopFrame = null;
      const now = performance.now();
      const elapsed = Math.min(1200, now - start);
      // A suspended app must never pay back missed animation frames as wheel input.
      if (!options.usable() || now - previous > 80 || now <= previous) return;
      // Pace 120 Hz ProMotion flings to ~60 Hz while integrating the exact continuous decay curve.
      if (elapsed < 1200 && now - previous < MIN_WHEEL_INTERVAL_MS) {
        stopFrame = schedule(step);
        return;
      }
      const distance =
        decayMs * (Math.exp(-(previous - start) / decayMs) - Math.exp(-elapsed / decayMs));
      if (!options.wheel(point, vx * distance, vy * distance)) return;
      if (scale > 0) options.onTravel?.((vy * distance) / scale);
      previous = now;
      if (elapsed < 1200 && speed * bound * Math.exp(-elapsed / decayMs) >= 0.02)
        stopFrame = schedule(step);
    };
    stopFrame = schedule(step);
  };
  return {
    cancel,
    /** A second contact suppresses one-finger input until every contact has lifted. */
    contacts(count: number) {
      if (count > 1) {
        cancel();
        blocked = true;
      } else if (count === 0) blocked = false;
    },
    start(start: TouchStart<Point>) {
      cancel();
      if (blocked || !options.usable()) return;
      const received = performance.now();
      held = {
        ...start,
        lastPoint: start.point,
        lastX: start.x,
        lastY: start.y,
        time:
          start.timeStamp !== undefined && Number.isFinite(start.timeStamp)
            ? start.timeStamp
            : received,
        received,
        mode: start.drag ? "drag" : "tap",
        vx: 0,
        vy: 0,
        samples: [],
      };
      options.contact({ x: start.x, y: start.y });
      if (start.drag) {
        if (!options.pointer(start.point, "down", "left")) cancel();
      } else {
        longPress = setTimeout(() => {
          longPress = null;
          if (!held || held.mode !== "tap") return;
          if (!options.usable()) {
            cancel();
            return;
          }
          held.mode = "menu";
          options.contact(null);
          // The runtime reports fallback facts only when the site allows contextmenu.
          click(held.point, "right");
        }, 500);
      }
    },
    move(next: Contact & { readonly point: Point }) {
      const current = held;
      if (!current) return;
      if (!options.usable()) {
        cancel();
        return;
      }
      if (current.mode === "menu") return;
      if (current.mode === "drag") {
        current.lastPoint = next.point;
        pendingDrag = true;
        sendMotion();
        return;
      }
      if (current.mode === "tap") {
        if (Math.hypot(next.x - current.x, next.y - current.y) <= 8) return;
        current.mode = "scroll";
        stopLongPress();
        options.contact(null);
        options.onScroll?.();
      }
      const travel = current.lastY - next.y;
      const dx = (current.lastX - next.x) * current.scale;
      const dy = travel * current.scale;
      if (!Number.isFinite(dx) || !Number.isFinite(dy)) {
        cancel();
        return;
      }
      current.received = performance.now();
      // The start sample selects one clock for the entire gesture.
      const now = Number.isFinite(current.timeStamp) ? next.timeStamp : current.received;
      if (now === undefined || !Number.isFinite(now)) {
        current.samples.length = 0;
        current.vx = 0;
        current.vy = 0;
      } else {
        const dt = now - current.time;
        if (dt !== 0) {
          if (
            dt > 0 &&
            dt <= VELOCITY_WINDOW_MS &&
            Number.isFinite(dx / dt) &&
            Number.isFinite(dy / dt)
          ) {
            if (dx !== 0 || dy !== 0) {
              let prevNonZero: VelocitySample | undefined;
              for (let i = current.samples.length - 1; i >= 0; i--) {
                const sample = current.samples[i]!;
                if (sample.dx !== 0 || sample.dy !== 0) {
                  prevNonZero = sample;
                  break;
                }
              }
              if (prevNonZero && !canMergeWheelDeltas(prevNonZero.dx, prevNonZero.dy, dx, dy)) {
                current.samples.length = 0;
              }
            }
            current.samples.push({ time: now, dt, dx, dy });
            while (
              current.samples.length > 1 &&
              (current.samples.length > MAX_VELOCITY_SAMPLES ||
                now - current.samples[0]!.time > VELOCITY_WINDOW_MS)
            ) {
              current.samples.shift();
            }
            let sumDt = 0;
            let sumDx = 0;
            let sumDy = 0;
            for (const s of current.samples) {
              sumDt += s.dt;
              sumDx += s.dx;
              sumDy += s.dy;
            }
            const vx = sumDt > 0 ? sumDx / sumDt : 0;
            const vy = sumDt > 0 ? sumDy / sumDt : 0;
            if (Number.isFinite(vx) && Number.isFinite(vy)) {
              current.vx = vx;
              current.vy = vy;
            } else {
              current.samples.length = 0;
              current.vx = 0;
              current.vy = 0;
            }
          } else {
            current.samples.length = 0;
            current.vx = 0;
            current.vy = 0;
          }
        }
        current.time = now;
      }
      current.lastX = next.x;
      current.lastY = next.y;
      if (dx === 0 && dy === 0) return;
      if (pendingWheel && !canMergeWheelDeltas(pendingWheel.dx, pendingWheel.dy, dx, dy)) {
        if (!flushMotion()) return;
      }
      if (pendingWheel) {
        pendingWheel.dx += dx;
        pendingWheel.dy += dy;
      } else {
        pendingWheel = { point: current.point, dx, dy };
      }
      if (options.onTravel) (pendingWheel.travel ??= []).push(travel);
      sendMotion();
    },
    release() {
      const current = held;
      if ((pendingWheel || pendingDrag) && !flushMotion()) return;
      discardMotion();
      held = null;
      stopLongPress();
      options.contact(null);
      if (!current) return;
      if (!options.usable()) {
        if (current.mode === "drag") {
          options.cancelPointer(current.lastPoint);
          options.onDragEnd?.();
        }
        return;
      }
      if (current.mode === "tap" && click(current.point, "left")) options.onTap?.();
      else if (current.mode === "drag") {
        if (!options.pointer(current.lastPoint, "up", "left"))
          options.cancelPointer(current.lastPoint);
        options.onDragEnd?.();
      } else if (current.mode === "scroll" && performance.now() - current.received <= 80)
        fling(current.point, current.vx, current.vy, current.scale);
    },
  };
}
