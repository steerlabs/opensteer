import { doorXs, doorZ, fleet, turnaround, type TruckPose } from "./routes.js";
import { spring, type ResponseField } from "./response.js";
import type { makeCamera } from "./camera.js";
import * as T from "three";
import { Frame, enamel, steel, dark, rail, halfTurn, yellow } from "./parts.js";
import { carton } from "./line.js";
import { type Dispatch, departure, dockZ, palletY } from "./dispatch.js";

const rubber = 0x0c0d0e,
  glass = 0x13202b;

function wheels(vehicle: Frame, axles: number[], radius: number, track: number) {
  const groups = axles.map((x) => {
    const steering = vehicle.child(x, radius, 0);
    const axle = steering.child();
    for (const side of [-1, 1]) {
      const z = side * track;
      axle.cylinder(rubber, 0, 0, z, radius, radius * 0.64, "z");
      axle.cylinder(steel, 0, 0, z + side * radius * 0.3, radius * 0.62, 0.08, "z");
      axle.cylinder(rail, 0, 0, z + side * radius * 0.35, radius * 0.35, 0.12, "z");
      for (let j = 0; j < 7; j++) {
        const a = (j * 2 * halfTurn) / 7;
        axle.cylinder(
          dark,
          radius * 0.491 * Math.cos(a),
          radius * 0.491 * Math.sin(a),
          z + side * (radius * 0.3 + 0.04),
          radius * 0.081,
          0.012,
          "z",
        );
      }
      vehicle.footprint(x, 0.022, z, 2, 1.5);
    }
    return { axle, steering, front: x > 0 };
  });
  return (distance: number, angle = 0) => {
    for (const { axle, steering, front } of groups) {
      axle.rotation.z = -distance / radius;
      if (front) steering.rotation.y = -angle;
    }
  };
}

// The roof fairing and sloping windscreen share a curved cross section.
function profile(van: Frame, color: number, outline: T.Shape, width: number) {
  const shape = new T.ExtrudeGeometry(outline, {
    depth: width,
    bevelSize: 0.038,
    bevelThickness: 0.04,
    bevelSegments: 3,
    curveSegments: 7,
  });
  van.part(shape, enamel, color, 0, 0, -width / 2, 1, 1, 1);
}
function livery() {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 256;
  const ctx = canvas.getContext("2d")!;
  ctx.font = "600 150px Inter Variable, sans-serif";
  ctx.letterSpacing = "-5px";
  ctx.fillStyle = "#191d25";
  ctx.fillText("opensteer", 214, 178, 772);
  const glow = ctx.createLinearGradient(0, 35, 45, 212);
  glow.addColorStop(0, "#fbebdf");
  glow.addColorStop(0.55, "#f2b399");
  glow.addColorStop(1, "#b56047");
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(120, 126, 76, 0, Math.PI * 2);
  ctx.fill();
  const map = new T.CanvasTexture(canvas);
  map.colorSpace = T.SRGBColorSpace;
  return new T.MeshStandardMaterial({ map, transparent: true, depthWrite: false, roughness: 0.59 });
}
function truck(site: Frame, side: number, paint: number, logo: T.Material) {
  const van = site.child(0, 0, 12.75 + side * 1.48);
  const brake = van.child();
  const turn = van.child();
  // Wet tyres throw fine mist to the outside of the bend.
  const spray = van.child(-3.4, 0, 0);
  const mist = new T.MeshBasicMaterial({ transparent: true, opacity: 0.43, depthWrite: false });
  for (let i = 0; i < 34; i++) {
    const t = (i + 0.5) / 34;
    spray.box(
      i % 3 === 0 ? 0xc4cbd1 : 0x949eac,
      -1.9 * t,
      0.1 + 1.7 * t * (1 - t) * (0.6 + 0.4 * Math.cos(i * 3.4)),
      -1.07 - t * (0.26 + 0.69 * Math.cos(i * 1.87) ** 2),
      0.075 + 0.045 * t,
      0.035,
      0.038,
      mist,
    );
  }
  spray.visible = false;
  turn.light(0xffae2a, 4.89, 0.92, 1.05, 0.2, 0.19, 0.28);
  turn.lamp(4.99, 0.92, 1.13, 1.06, 0xff9a1a);
  turn.light(0xff9c18, -5.19, 1.04, 1.17, 0.12, 0.22, 0.24);
  turn.lamp(-5.24, 1.06, 1.26, 1.03, 0xff841a);
  turn.visible = false;
  if (side < 0) van.rotation.y = halfTurn;
  const roll = wheels(van, [-3.47, -2.29, 3.62], 0.51, 1.0);
  van.footprint(0, 0.026, 0, 15, 5);
  van.box(dark, 0, 0.91, 0, 9.86, 0.49, 2.0);
  van.metal(steel, -1.32, 1.17, 0, 7.64, 0.23, 2.44);
  van.box(0xd7dcdf, -1.32, 2.55, 0, 7.6, 2.58, 2.38);
  for (const z of [-1.19, 1.19]) {
    const decal = new T.Mesh(new T.PlaneGeometry(4.95, 1.24), logo);
    decal.position.set(-1.32, 2.55, z * 1.013);
    if (z < 0) decal.rotation.y = halfTurn;
    van.add(decal);
    for (let x = -5; x < 2.44; x += 0.23) van.metal(rail, x, 2.53, z, 0.021, 2.51, 0.012);
    for (const y of [1.32, 3.81]) van.metal(rail, -1.32, y, z, 7.61, 0.056, 0.062);
    for (let x = -4.91; x < 2.48; x += 0.85) van.light(0xda9b53, x, 1.21, z, 0.14, 0.055, 0.11);
    van.metal(steel, 0.05, 0.62, z, 2.92, 0.58, 0.17);
    van.metal(rail, 0.05, 0.62, z, 2.95, 0.23, 0.22);
    van.box(dark, -4.22, 0.56, z, 0.08, 0.87, 0.12);
    van.light(0xff391d, -5.16, 0.94, z, 0.13, 0.17, 0.15);
    van.lamp(-5.25, 0.94, z, 1.0, 0xff2910);
    brake.light(0xff3520, -5.18, 1.26, z, 0.12, 0.42, 0.15);
    brake.lamp(-5.27, 1.21, z, 1.84, 0xff3916);
    brake.footprint(-6, 0.04, z, 5, 2, 0xd6280d);
    van.footprint(-5.72, 0.035, z, 3.6, 1.5, 0x9a2013);
    // Door, intake, mirror, steps and side glass.
    van.box(paint, 3.49, 1.7, z, 1.49, 1.05, 0.09);
    van.box(glass, 3.62, 2.49, z, 1.32, 0.86, 0.1);
    van.rod(paint, [4.22, 2.07, z], [4.04, 3.14, z], 0.11, false);
    van.box(dark, 3.06, 1.9, z, 0.23, 0.09, 0.13);
    van.box(dark, 4.21, 2.55, z * 1.13, 0.17, 0.46, 0.2);
    van.rod(dark, [4.24, 2.82, z], [4.24, 2.82, z * 1.14], 0.047);
    van.box(steel, 4.48, 0.73, z, 0.51, 0.58, 0.11);
    for (let i = 0; i < 3; i++) van.metal(rail, 4.48, 0.56 + i * 0.17, z, 0.52, 0.038, 0.14);
  }
  van.box(paint, 3.7, 1.58, 0, 2.16, 1.06, 2.34);
  van.box(paint, 3.5, 2.59, 0, 1.77, 1.33, 2.34);
  const roof = new T.Shape();
  roof.moveTo(2.64, 3.09);
  roof.lineTo(4.42, 3.09);
  roof.bezierCurveTo(4.38, 3.75, 3.12, 3.75, 2.64, 3.74);
  roof.closePath();
  profile(van, paint, roof, 2.17);
  const windshield = new T.Shape();
  windshield.moveTo(4.22, 2.11);
  windshield.lineTo(4.73, 2.11);
  windshield.lineTo(4.41, 3.06);
  windshield.lineTo(4.22, 3.06);
  windshield.closePath();
  profile(van, glass, windshield, 2.14);
  for (const side of [-1, 1]) {
    const z = 1.13 * side;
    van.rod(paint, [4.71, 2.08, z], [4.44, 3.12, z], 0.14, false);
    van.light(0xfff8db, 4.95, 0.89, z * 0.84, 0.095, 0.2, 0.41);
    van.lamp(5.03, 0.9, z * 0.87, 1.7, 0xffebca);
    van.footprint(7.5, 0.036, z, 9, 2.7, 0xecba81);
  }
  van.box(dark, 4.5, 2.04, 0, 0.52, 0.08, 2.3);
  van.box(paint, 4.79, 0.94, 0, 0.29, 0.84, 2.36);
  van.box(dark, 4.92, 1.3, 0, 0.13, 1.12, 1.42);
  for (let y = 0.85; y < 1.94; y += 0.18) van.metal(steel, 4.99, y, 0, 0.06, 0.07, 1.43);
  van.metal(steel, 4.94, 0.51, 0, 0.13, 0.19, 2.42);
  for (const z of [-1, -0.5, 0.5, 1]) van.cylinder(rail, -5.16, 2.52, z, 0.033, 2.42);
  let distance = side > 0 ? 92 : 59;
  const cruise = side > 0 ? 4.6 : 4.2;
  let speed = cruise,
    stopped = false;
  return {
    van,
    place(p: TruckPose | undefined, blink: boolean) {
      van.visible = !!p;
      if (!p) return;
      van.scale.setScalar(p.scale);
      van.rotation.y = -p.angle;
      van.position.set(p.x, 0, p.z);
      brake.visible = p.distance < 0 && p.distance > -2.65;
      spray.visible = p.steer > 0.02;
      spray.scale.set(
        1 + 0.12 * Math.sin(p.distance * 9),
        p.steer * 2.6 * (0.76 + 0.23 * Math.cos(p.distance * 8)),
        1,
      );
      turn.visible = blink;
      roll(p.distance / p.scale, p.steer);
    },

    toggle() {
      stopped = !stopped;
    },
    step(dt: number, crossing: number | undefined, proximity: number, wait: boolean) {
      // Stop short of a crossing. Hovering on a moving trailer slows it to a crawl.
      const gap = crossing === undefined ? Infinity : side * (crossing - van.position.x) - 5;
      const target = stopped
        ? 0
        : gap < 0
          ? cruise * (1 - 0.9 * proximity)
          : Math.min(cruise, Math.sqrt(2 * 3.8 * Math.max(0, gap - 0.85)));
      brake.visible = target < cruise * 0.86;
      speed += T.MathUtils.clamp(target - speed, -7 * dt, 3.2 * dt);
      // A passing lorry waits offstage while the smaller trucks merge.
      if (!wait || van.position.x < 39) distance += speed * dt;
      van.position.x = side * ((distance % 96) - 48);
      roll(distance);
    },
  };
}

function carrier(site: Frame, side: number, z: number, express = false) {
  const cart = site.child(0, 0, z);
  if (side < 0) cart.rotation.y = halfTurn;
  const roll = wheels(cart, [-0.61, 0.61], 0.22, 0.65);
  cart.footprint(0, 0.025, 0, 4, 2.7);
  cart.box(dark, 0, 0.31, 0, 2.16, 0.36, 1.31);
  cart.box(express ? 0xf17d38 : yellow, 0, 0.52, 0, 2.21, 0.23, 1.52);
  cart.metal(steel, 0, 0.66, 0, 1.88, 0.1, 1.46);
  for (const z of [-0.52, 0.52]) {
    cart.light(0xffe8b5, 1.113, 0.43, z, 0.06, 0.11, 0.18);
    cart.light(0xff5634, -1.113, 0.43, z, 0.06, 0.11, 0.18);
  }
  cart.box(yellow, -1.01, 1.08, 0, 0.16, 0.94, 1.2);
  cart.cylinder(dark, -1.01, 1.69, 0, 0.058, 0.33);
  cart.light(0xff962b, -1.01, 1.89, 0, 0.17, 0.21, 0.17);
  cart.lamp(-1.01, 1.95, 0, 1.15);
  cart.footprint(1.72, 0.035, 0, 3.2, 2, 0xb28257);
  for (const x of [-0.62, 0, 0.62]) cart.box(0x997044, x, 0.77, 0, 0.15, 0.12, 1.26);
  cart.box(0xc7996b, 0, 0.87, 0, 1.6, 0.08, 1.27);
  if (!express) {
    carton(cart, 0, palletY, 0);
    if (side === 1) carton(cart, 0, palletY + 0.94, 0);
  }
  return {
    cart,
    place(x: number, depth = z, angle = 0, distance = x) {
      cart.position.set(x, 0, depth);
      cart.rotation.y = angle;
      roll(distance);
      cart.visible = Math.abs(x) < 44 && depth > -12.5;
    },
  };
}

// Each through bay has two distinct vehicles and a roll up door.
function loadingBays(site: Frame, logo: T.Material) {
  const wall = site.child();
  wall.box(0x444347, 32, 5.17, -10.78, 33, 2.28, 0.32);
  for (let i = 16; i < 48; i += 0.32) {
    wall.metal(0x474543, i, 5.17, -10.55, 0.048, 2.28, 0.04);
    if (doorXs.every((x) => Math.abs(x - i) > 1.88))
      wall.metal(0x474543, i, 2, -10.55, 0.048, 4, 0.04);
  }
  for (const x of doorXs) wall.box(0x444347, x + 2.85, 2, -10.78, 1.93, 4, 0.32);
  wall.box(0x444347, 46.6, 2, -10.78, 5.2, 4, 0.32);
  wall.metal(steel, 32, 6.26, -10.29, 33, 0.17, 0.82);
  const yard = fleet();
  const bays = doorXs.map((x, i) => {
    const z = doorZ;
    wall.box(0x100f10, x, 1.98, -10.96, 3.88, 4, 0.02);
    for (const side of [-1, 1]) {
      const post = x + side * 1.96;
      wall.metal(steel, post, 2, z + 0.18, 0.15, 4, 0.31);
      wall.box(yellow, post, 0.52, z + 0.49, 0.18, 1.04, 0.19);
      wall.box(dark, post, 0.72, z + 0.49, 0.2, 0.14, 0.21);
    }
    wall.box(dark, x, 4.08, z + 0.56, 4.42, 0.18, 1.97);
    wall.light(0xffe1a5, x, 4, z + 1.55, 2.72, 0.084, 0.13);
    wall.lamp(x, 3.99, z + 1.64, 3.25, 0xffb15e);
    wall.footprint(x, 0.04, z + 1.65, 7, 6, 0xa05a28);
    const shutter = wall.child(x, 3.83, z + 0.29);
    shutter.metal(0x7b7b74, 0, -1.85, 0, 3.67, 3.7, 0.09);
    for (let j = 0; j < 15; j++) shutter.metal(0x30363b, 0, -0.23 * j, 0.07, 3.67, 0.043, 0.04);
    const vehicles = [
      truck(site, 1, [0xd5d7d5, 0x67809e, 0xc19063, 0x9caba2, 0x9b6c56][i]!, logo),
      truck(site, 1, [0xbe602f, 0x91b9af, 0x53677c, 0xd19a43, 0xd3d7db][i]!, logo),
    ];
    const door = spring(1);
    const ready = wall.child(x + 1.51, 3.49, z + 0.46);
    ready.light(0x98ffce, 0, 0, 0, 0.17, 0.24, 0.08);
    ready.lamp(0, 0, 0.05, 0.78, 0x86ffd0);
    return (dt: number) => {
      const { elapsed, leaving, queued } = yard.bays[i]!;
      const blink = elapsed % 0.69 < 0.34;
      vehicles.forEach((truck, j) =>
        truck.place(yard.pose(i, j), blink && leaving === j && elapsed < 4),
      );
      shutter.scale.y = door.step(elapsed > 2.55 && elapsed < 7.46 ? 0.012 : 1, dt, 6.5);
      ready.visible = queued || elapsed < 7.46;
    };
  });
  let shipped = 0;
  let sample: ResponseField["cursor"];
  return (dt: number, field: ResponseField, delivered: number) => {
    const cursor = field.cursor;
    // Dolly motion alone must never dispatch another vehicle.
    if (
      cursor !== sample &&
      (!cursor || !sample || Math.hypot(sample.u - cursor.u, sample.v - cursor.v) > 0.008)
    ) {
      yard.visit((p) => field.near(p.x, 1.5, p.z, 0.152, 0.108));
      sample = cursor;
    }
    if (delivered > shipped) {
      const next = yard.bays.findIndex((b) => b.leaving < 0 && !b.queued);
      if (next >= 0) yard.request(next);
      shipped = delivered;
    }
    yard.step(dt);
    for (const bay of bays) bay(dt);
    return Math.min(...yard.bays.map((b) => b.elapsed));
  };
}

export function traffic(site: Frame) {
  const logo = livery();
  const docks = loadingBays(site, logo);
  const trucks = [truck(site, -1, 0xa6b4bf, logo), truck(site, 1, 0xefe8da, logo)];
  const routeLength = (44 + 11.46) * 2 + Math.PI * 1.02;
  const shuttles = [32.806, routeLength - 20.6464].map((distance) => ({
    vehicle: carrier(site, 1, 5.52),
    distance,
  }));
  const incoming = Array.from({ length: 3 }, () => carrier(site, 1, dockZ, true));
  const loaded = Array.from({ length: 3 }, () => {
    const driver = carrier(site, 1, dockZ, true);
    carton(driver.cart, 0, palletY, 0, true);
    return driver;
  });
  // Park the next cart under the crane before another load can be released.
  const delay = 3.68;
  const pace = spring(1);
  let elapsed = Infinity;
  return {
    trucks,
    get turn() {
      return Math.min(1, Math.max(0, (3.65 - elapsed) / 1.65));
    },
    update(
      field: ResponseField,
      dt: number,
      state: Dispatch,
      view: ReturnType<typeof makeCamera>,
      pointer?: { u: number; v: number },
    ) {
      // Trigger the dock when the cart reaches the passage, not on pickup.
      elapsed = docks(dt, field, state.delivered - Number(state.sinceRelease(0) < 3.78));
      for (const truck of trucks) {
        const z = truck.van.position.z;
        const onRoad = pointer && Math.abs(pointer.v - view.project(0, 0.65, z).v) < 0.055;
        truck.step(
          dt,
          onRoad ? view.worldX(pointer.u, pointer.v, z) : undefined,
          field.near(truck.van.position.x, 2, z, 0.276, 0.161),
          z < 12 && elapsed < 7,
        );
      }
      const close = Math.max(
        ...shuttles.map(({ vehicle }) => {
          const { x, z } = vehicle.cart.position;
          return field.near(x, 1.35, z, 0.14, 0.084);
        }),
      );
      const advance = dt * pace.step(2.68 - 2.12 * close, dt, 7);
      for (const shuttle of shuttles) {
        shuttle.distance = (shuttle.distance + advance) % routeLength;
        const { x, z, angle } = turnaround(shuttle.distance);
        shuttle.vehicle.place(x, z, angle, shuttle.distance);
      }
      const gap = departure(delay - state.sinceRelease(0));
      incoming.forEach((cart, index) => cart.place(-gap - index * departure(delay)));
      loaded.forEach((cart, index) => {
        // The loaded pallet takes the service passage behind the loading bays.
        const since = state.sinceRelease(index);
        if (since > 7) {
          cart.cart.visible = false;
          return;
        }
        const distance = departure(since - 0.14);
        const radius = 1.6,
          corner = 15.32;
        const angle = T.MathUtils.clamp((distance - corner) / radius, 0, Math.PI / 2);
        const x = Math.min(corner, distance) + radius * Math.sin(angle);
        const z =
          dockZ -
          radius * (1 - Math.cos(angle)) -
          Math.max(0, distance - corner - (radius * Math.PI) / 2);
        cart.place(x, z, angle, distance);
      });
    },
  };
}
