import * as T from "three";
import { beltZ, station } from "./motion.js";
import { dockZ } from "./dispatch.js";

// Keep one lens. A short lateral dolly creates real depth between the trees, road and distant buildings.
export function makeCamera() {
  const camera = new T.PerspectiveCamera(26, 2.8, 0.5, 180);
  camera.position.set(0, 16, 50);
  camera.lookAt(0, 4.35, 0);
  camera.updateMatrixWorld();
  const point = new T.Vector3();
  const ray = new T.Raycaster();
  function project(x: number, y: number, z: number) {
    point.set(x, y, z).project(camera);
    return { u: (point.x + 1) / 2, v: (1 - point.y) / 2 };
  }
  function worldX(u: number, v: number, z: number) {
    ray.setFromCamera(new T.Vector2(u * 2 - 1, 1 - v * 2), camera);
    return ray.ray.at((z - camera.position.z) / ray.ray.direction.z, point).x;
  }
  function ground(u: number, v: number) {
    ray.setFromCamera(new T.Vector2(u * 2 - 1, 1 - v * 2), camera);
    if (ray.ray.direction.y >= -0.001) return;
    const { x, z } = ray.ray.at(-camera.position.y / ray.ray.direction.y, point);
    return { x, z };
  }
  function resize(width: number, height: number) {
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  }
  function shift(across: number, rise: number, turn = 0) {
    // A phone crops the dock and office. Reveal those wings at the
    // edges of a swipe, leaving the centre stable for carton pickups.
    const pan = Math.max(0, 1.88 - camera.aspect) * 13.5 * across ** 3;
    const lateral = across * 4.4;
    const follow = turn * Math.max(0, Math.min(3.3, (2.96 - camera.aspect) * 3.4));
    camera.position.set(lateral + pan + follow, 16 + rise * 2.25 + turn * 3.3, 50);
    camera.lookAt(lateral * 0.44 + pan + follow, 4.35 - rise * 0.48, 0);
    camera.updateMatrixWorld();
  }
  return { camera, project, worldX, ground, resize, shift };
}

export type Target =
  { kind: "carton" | "truck"; index: number } | { kind: "crane" | "arms" } | undefined;

type Positions = ReadonlyArray<{ position: T.Vector3 }>;
export function targeting(
  view: ReturnType<typeof makeCamera>,
  boxes: Positions,
  trucks: Positions,
) {
  function nearest(x: number, available: (i: number) => boolean) {
    let gap = Infinity,
      selected: number | undefined;
    boxes.forEach(({ position }, i) => {
      const distance = Math.abs(position.x - x);
      if (distance < gap && available(i)) {
        gap = distance;
        selected = i;
      }
    });
    return selected;
  }

  // Small cartons have a larger touch area. Always resolve overlaps to the nearest centre.
  function hit(u: number, v: number, craneX: number, available: (i: number) => boolean): Target {
    const { worldX, project } = view;
    const x = worldX(u, v, beltZ);
    const arm = project(station, 3.95, -4.35);
    const onArm = Math.abs(Math.abs(x) - station) < 2.35 && Math.abs(v - arm.v) < 0.087;

    if (
      Math.abs(worldX(u, v, dockZ) - craneX) < 1.75 &&
      Math.abs(v - project(0, 5.84, dockZ).v) < 0.059
    )
      return { kind: "crane" };
    const index = nearest(x, available);
    if (index !== undefined) {
      const p = boxes[index]!.position;
      const dy = Math.abs(v - project(p.x, p.y + 0.47, p.z).v);
      if (Math.abs(x - p.x) < 1.9 && dy < (onArm ? 0.032 : 0.052)) return { kind: "carton", index };
    }
    if (onArm) return { kind: "arms" };
    for (const [i, truck] of trucks.entries()) {
      const { x: tx, z } = truck.position;
      if (
        Math.abs(worldX(u, v, z) - tx) < 5.3 &&
        v >= project(tx, 4, z - 1).v &&
        v <= project(tx, 0, z + 1).v
      )
        return { kind: "truck", index: i };
    }
    if (Math.abs(x) < 13 && v >= project(0, 6.45, dockZ).v && v < project(0, 4.9, dockZ).v)
      return { kind: "crane" };
    if (index !== undefined && Math.abs(x) < 13 && Math.abs(v - project(0, 1.3, beltZ).v) < 0.06)
      return { kind: "carton", index };
    return undefined;
  }
  return { nearest, hit };
}
