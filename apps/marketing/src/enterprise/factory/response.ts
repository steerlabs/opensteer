import type { makeCamera } from "./camera.js";
export type Pointer = { u: number; v: number };

// Exact critically damped response. Reversing the pointer preserves velocity.
export function spring(initial = 0) {
  let value = initial,
    speed = 0;
  return {
    step(goal: number, dt: number, rate: number) {
      const offset = value - goal;
      const c = speed + offset * rate;
      const decay = Math.exp(-rate * dt);
      value = goal + (offset + c * dt) * decay;
      speed = (speed - rate * c * dt) * decay;
      return value;
    },
    get velocity() {
      return speed;
    },
  };
}

// Sample in screen space, so a bay or arm stays sensitive as the camera glides.
export function response(view: ReturnType<typeof makeCamera>) {
  const x = spring(),
    y = spring(),
    elevation = spring();
  let cursor: Pointer | undefined;
  return {
    update(dt: number, pointer?: Pointer, turning = 0) {
      cursor = pointer;
      const across = x.step(pointer ? Math.max(-1, Math.min(1, 2 * pointer.u - 1)) : 0, dt, 6.5);
      const rise = y.step(pointer ? Math.max(-1, Math.min(1, (pointer.v - 0.52) * 3)) : 0, dt, 6);
      view.shift(across, rise, elevation.step(turning, dt, 4.4));
    },
    near(x: number, y: number, z: number, w: number, h: number) {
      if (!cursor) return 0;
      const point = view.project(x, y, z);
      const dx = ((point.u - cursor.u) * view.camera.aspect) / w;
      const dy = (point.v - cursor.v) / h;
      return Math.exp(-dx * dx - dy * dy);
    },
    get cursor() {
      return cursor;
    },
    get ground() {
      return cursor && view.ground(cursor.u, cursor.v);
    },
    get wind() {
      return Math.tanh(x.velocity * 0.66);
    },
  };
}
export type ResponseField = ReturnType<typeof response>;
