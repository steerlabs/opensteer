import * as T from "three";
import type { Frame } from "./parts.js";
import type { ResponseField } from "./response.js";

// A disturbance at either roof sets the nearest birds in motion first.
// Climb, bank across the valley, then land on the other roof. Each bird
// carries its momentum when a second sweep disturbs it in flight.
export function flight(site: Frame) {
  const flock = [-1, 1].flatMap((side) =>
    Array.from({ length: 10 }, (_, i) => ({
      side,
      x: side * (18.3 + i * 2.2 + 0.6 * Math.cos(i * 5)),
      y: side < 0 ? 7.02 : 7.86,
      span: 0.46 + 0.11 * Math.cos(i * 4),
      duration: 6.5 + 0.32 * i + 0.47 * Math.sin(i * 4),
      speed: 0,
      climb: 0,
      bank: 0,
      time: Infinity,
      ready: true,
    })),
  );
  const geometry = new T.BufferGeometry();
  const vertices = new T.BufferAttribute(new Float32Array(flock.length * 18 * 3), 3);
  vertices.setUsage(T.DynamicDrawUsage);
  geometry.setAttribute("position", vertices);
  const birds = new T.Mesh(
    geometry,
    new T.MeshBasicMaterial({ color: 0xb0a290, side: T.DoubleSide, toneMapped: false }),
  );
  birds.frustumCulled = false;
  site.add(birds);
  const heading = new T.Vector3(),
    right = new T.Vector3(),
    up = new T.Vector3();
  const centre = new T.Vector3(),
    joint = new T.Vector3(),
    tip = new T.Vector3(),
    tail = new T.Vector3();
  return (field: ResponseField, dt: number, turn: number) => {
    let n = 0;
    function vertex(p: T.Vector3) {
      vertices.setXYZ(n++, p.x, p.y, p.z);
    }
    for (const [i, b] of flock.entries()) {
      const near = Math.max(
        field.near(b.x, b.y + 1.88, -10, 0.23, 0.155),
        b.x > 16 && b.x < 24 ? turn * 0.36 : 0,
      );
      if (near < 0.12) b.ready = true;
      if (b.ready && near > 0.24 && b.time > b.duration) {
        b.time = -0.45 * (1 - near) - 0.04 * (i % 3);
        b.ready = false;
        b.climb = b.speed = b.bank = 0;
      }
      if (b.time <= b.duration && b.time + dt > b.duration) {
        b.x = -b.x;
        b.side = -b.side;
        b.y = b.side < 0 ? 7.02 : 7.86;
      }
      b.time += dt;
      if (b.time <= 0 || b.time >= b.duration) continue;
      const t = b.time / b.duration;
      const a = Math.PI * t;
      const arc = Math.sin(a);
      const depth = 9 + 5 * Math.sin(i * 1.42);
      const height = 5.7 + 1.52 * Math.sin(i * 4.5);
      const x = b.x * (1 - 2 * t);
      const z = -10 + depth * arc;
      const y = b.y - 0.84 * b.side * t + height * arc;
      const startle = field.near(x, y, z, 0.19, 0.16);
      b.speed += (42 * startle - 13 * b.climb - 4 * b.speed) * dt;
      b.climb += b.speed * dt;
      b.bank += (field.wind * 0.68 - b.bank) * (1 - Math.exp(-dt * 5));
      centre.set(x, y + b.climb * arc, z);
      heading
        .set(
          -2 * b.x,
          Math.PI * height * Math.cos(a) + b.speed * b.duration * arc,
          Math.PI * depth * Math.cos(a),
        )
        .normalize();
      right
        .set(heading.z, 0, -heading.x)
        .normalize()
        .applyAxisAngle(heading, -0.44 * b.side * arc + b.bank);
      up.crossVectors(heading, right);
      const beat = 26 * b.time + i * 1.7;
      const glide = 1 - 0.85 * Math.pow(arc, 5);
      const size = b.span * Math.min(1, 13 * arc);
      const inner = 0.34 + 0.66 * glide * Math.sin(beat);
      const outer = -0.19 + 0.89 * glide * Math.sin(beat - 0.81);
      for (const sign of [-1, 1]) {
        joint
          .copy(centre)
          .addScaledVector(right, sign * size * 0.5 * Math.cos(inner))
          .addScaledVector(up, size * 0.5 * Math.sin(inner));
        tip
          .copy(joint)
          .addScaledVector(right, sign * size * 0.5 * Math.cos(outer))
          .addScaledVector(up, size * 0.5 * Math.sin(outer))
          .addScaledVector(heading, -size * 0.28);
        tail
          .copy(centre)
          .addScaledVector(heading, -size * 0.52)
          .addScaledVector(up, -size * 0.15);
        vertex(centre);
        vertex(tail);
        vertex(joint);
        vertex(joint);
        vertex(tip);
        joint.addScaledVector(heading, -0.31 * size).addScaledVector(up, -0.14 * size);
        vertex(joint);
        vertex(joint);
        vertex(tail);
        vertex(joint.addScaledVector(heading, 0.31 * size).addScaledVector(up, 0.14 * size));
      }
    }
    birds.visible = n > 0;
    geometry.setDrawRange(0, n);
    vertices.needsUpdate = n > 0;
  };
}
