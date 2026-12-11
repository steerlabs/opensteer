import * as CANNON from "cannon-es";
import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import { OPENSTEER, THINGS, type RibbonThing } from "./ribbon.js";

/**
 * Dark lacquered glass slabs, shaped like app icons, floating in slow water-like drag around a
 * heavy iridescent pearl. Grab a slab by any point and it swings around that point, brush a face
 * and it tips away, and everything drifts home and turns back to face you.
 */

/* Tuning, in units, seconds and unit masses. */
const HOME_K = 0.9; // the spring holding each object near its resting place (1/s²)
const HOME_C = 0.85; // the water's drag on that drift (1/s)
const TURN_K = 1.5; // how firmly each object turns back to face you (1/s²)
const TURN_C = 1.5; // drag on turning (1/s)
const GRAB_K = 28; // the hand's spring when holding something (1/s²)
const GRAB_C = 5.5; // its damping (1/s)
const BRUSH = 0.22; // how much of the hand's speed a brushed object picks up
/** Where the outer ring's apps and devices rest, in degrees, in THINGS order. */
const REST_ANGLES = [90, 160, 200, 252, 288, 340, 20];

type Body = {
  id: string;
  name: string;
  kind: RibbonThing["kind"] | "pearl";
  home: CANNON.Vec3;
  /** Its current size, and its size and depth as built (resizes scale from these). */
  s: number;
  s0: number;
  d0: number;
  mesh: THREE.Mesh;
  body: CANNON.Body;
  held: { local: CANNON.Vec3; target: CANNON.Vec3 } | null;
  ph: number[];
  fr: number[];
};

const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v));
const phases = (n: number, lo: number, span: number): { ph: number[]; fr: number[] } => ({
  ph: Array.from({ length: n }, () => Math.random() * Math.PI * 2),
  fr: Array.from({ length: n }, () => lo + Math.random() * span),
});

/** A squircle slab with a rounded bevel, the shape of a real app icon cut from dark glass. */
function slabGeometry(s: number): { geo: THREE.BufferGeometry; depth: number } {
  const bevel = s * 0.05;
  const e = s / 2 - bevel;
  const n = 4.6;
  const pts: THREE.Vector2[] = [];
  for (let i = 0; i < 128; i++) {
    const a = (i / 128) * Math.PI * 2;
    const c = Math.cos(a);
    const si = Math.sin(a);
    pts.push(
      new THREE.Vector2(
        e * Math.sign(c) * Math.abs(c) ** (2 / n),
        e * Math.sign(si) * Math.abs(si) ** (2 / n),
      ),
    );
  }
  let g: THREE.BufferGeometry = new THREE.ExtrudeGeometry(new THREE.Shape(pts), {
    depth: s * 0.16,
    bevelEnabled: true,
    bevelThickness: s * 0.07,
    bevelSize: bevel,
    bevelSegments: 8,
    curveSegments: 1,
  });
  g.deleteAttribute("normal");
  g.deleteAttribute("uv");
  g = mergeVertices(g, 1e-5);
  g.computeVertexNormals();
  g.center();
  // The faces are perfectly flat; only the bevel and the sides curve.
  g.computeBoundingBox();
  const box = g.boundingBox!;
  const zMax = box.max.z;
  const zMin = box.min.z;
  const pos = g.getAttribute("position");
  const nor = g.getAttribute("normal") as THREE.BufferAttribute;
  for (let i = 0; i < pos.count; i++) {
    const z = pos.getZ(i);
    if (Math.abs(z - zMax) < 1e-5) nor.setXYZ(i, 0, 0, 1);
    else if (Math.abs(z - zMin) < 1e-5) nor.setXYZ(i, 0, 0, -1);
  }
  nor.needsUpdate = true;
  return { geo: g, depth: zMax - zMin };
}

/** Rasters the sourced SVG for the mark printed on the glass. */
function svgTexture(
  svg: string,
  ink: string,
  renderer: THREE.WebGLRenderer,
): Promise<THREE.CanvasTexture | null> {
  const s = svg
    .replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" ')
    .replaceAll("currentColor", ink);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = c.height = 512;
      const g = c.getContext("2d");
      if (!g) return resolve(null);
      g.drawImage(img, 0, 0, 512, 512);
      const tex = new THREE.CanvasTexture(c);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = renderer.capabilities.getMaxAnisotropy();
      resolve(tex);
    };
    img.onerror = () => resolve(null);
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(s);
  });
}

export function mountFloating(el: HTMLElement, fallback: () => void): void {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const coarse = matchMedia("(pointer: coarse)").matches;
  const sway = reduced ? 0 : 1;

  // Made before anything touches the page, so a failure here falls back to the static tiles.
  const renderer = new THREE.WebGLRenderer({
    antialias: true,
    alpha: true,
    premultipliedAlpha: true,
    powerPreference: "high-performance",
  });
  let ratio = Math.min(window.devicePixelRatio || 1, coarse ? 1.75 : 2);
  renderer.setPixelRatio(ratio);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.VSMShadowMap;
  // Clear, so the slabs float on the pane itself rather than on a backdrop of their own.
  renderer.setClearColor(0x000000, 0);

  // Keyboard and screen reader users pick from a list of the same things; each pick nudges its
  // slab.
  el.innerHTML = `<div class="rib3d"></div>
    <ul class="rib3d__list" aria-label="Models, apps, and devices">${[
      ...THINGS,
      { id: "opensteer", ...OPENSTEER },
    ]
      .map(({ id, name }) => `<li><button type="button" data-rib="${id}">${name}</button></li>`)
      .join("")}</ul>`;
  const stage = el.querySelector<HTMLElement>(".rib3d")!;
  const canvas = renderer.domElement;
  canvas.setAttribute("aria-hidden", "true");
  stage.appendChild(canvas);

  const scene = new THREE.Scene();
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();

  const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 100);
  camera.position.set(0, 0.5, 16);
  camera.lookAt(0, 0, 0);

  // An invisible wall behind everything that only catches shadows: the slabs cast soft shadows
  // onto the pane they float over, with no lit surface of their own behind them.
  const wall = new THREE.Mesh(
    new THREE.PlaneGeometry(90, 60),
    new THREE.ShadowMaterial({ color: 0x000000, opacity: 0.3 }),
  );
  wall.position.z = -2;
  wall.receiveShadow = true;
  scene.add(wall);

  const key = new THREE.SpotLight(0xfff1e8, 700, 0, 0.5, 0.95, 2);
  key.position.set(-5, 8.5, 12);
  key.target.position.set(0.4, -0.6, 0);
  key.castShadow = true;
  key.shadow.mapSize.set(coarse ? 1024 : 2048, coarse ? 1024 : 2048);
  key.shadow.bias = -0.0003;
  key.shadow.normalBias = 0.02;
  key.shadow.camera.near = 6;
  key.shadow.camera.far = 40;
  // Soft, wide penumbras like a big softbox, never hard cut-outs.
  key.shadow.radius = coarse ? 10 : 16;
  key.shadow.blurSamples = coarse ? 12 : 24;
  scene.add(key, key.target);
  const rim = new THREE.DirectionalLight(0xf3c9b8, 2.2);
  rim.position.set(7, 3, -6);
  scene.add(rim);
  scene.add(new THREE.HemisphereLight(0xfff4ee, 0x120d0b, 0.3));
  // A second, shadowless source from the other side, so the slabs' shaded faces aren't black.
  const bounce = new THREE.SpotLight(0xffe9df, 210, 0, 0.7, 1, 2);
  bounce.position.set(6, 1, 13);
  bounce.target.position.set(0, 0, -2);
  scene.add(bounce, bounce.target);

  /* Physics. */
  const world = new CANNON.World({ gravity: new CANNON.Vec3(0, 0, 0) });
  (world.solver as CANNON.GSSolver).iterations = 14;
  world.allowSleep = false;
  const mObj = new CANNON.Material("obj");
  const mWall = new CANNON.Material("wall");
  world.addContactMaterial(
    new CANNON.ContactMaterial(mObj, mObj, {
      friction: 0.3,
      restitution: 0.22,
      contactEquationStiffness: 5e6,
      contactEquationRelaxation: 4,
    }),
  );
  world.addContactMaterial(
    new CANNON.ContactMaterial(mObj, mWall, {
      friction: 0.1,
      restitution: 0.12,
      contactEquationStiffness: 5e6,
      contactEquationRelaxation: 4,
    }),
  );

  /* Layout. */
  let W = 1;
  let S = 1.1;
  const frame = { w: 10, h: 8 };
  const narrow = (): boolean => W < 560;
  function measure(): void {
    const r = stage.getBoundingClientRect();
    W = Math.max(1, r.width);
    const H = Math.max(1, r.height);
    renderer.setSize(W, H, false);
    camera.aspect = W / H;
    camera.updateProjectionMatrix();
    frame.h = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camera.position.z;
    frame.w = frame.h * camera.aspect;
  }
  measure();
  // A phone's stage is tall and thin, so its slabs are smaller and its rings taller than wide.
  const scaleFor = (): number =>
    narrow()
      ? Math.min(frame.w * 0.13, 0.9)
      : clamp(Math.min(frame.w, frame.h * 1.6) * 0.085, 0.85, 1.25);
  S = scaleFor();
  const S0 = S;
  const PR = S * 0.74;
  const sizeOf = (t: RibbonThing): number =>
    S * (t.kind === "model" ? 1.12 : t.kind === "device" ? 0.92 : 1);

  const homes = new Map<string, CANNON.Vec3>();
  function placeHomes(): void {
    const ax = narrow() ? frame.w * 0.36 : Math.min(frame.w * 0.33, frame.h * 0.78);
    const ay = frame.h * (narrow() ? 0.36 : 0.31);
    const cy = narrow() ? 0 : frame.h * 0.03;
    const models = THINGS.filter((t) => t.kind === "model");
    const rest = THINGS.filter((t) => t.kind !== "model");
    const set = (id: string, x: number, y: number, z: number): void => {
      const v = homes.get(id);
      if (v) v.set(x, y, z);
      else homes.set(id, new CANNON.Vec3(x, y, z));
    };
    models.forEach((t, i) => {
      const th = Math.PI / 4 + (i / models.length) * Math.PI * 2;
      set(t.id, Math.cos(th) * ax * 0.64, cy + Math.sin(th) * ay * 0.64, 0.35);
    });
    rest.forEach((t, i) => {
      // Spread so no outer slab sits straight above or below an inner one.
      const th = ((REST_ANGLES[i] ?? (i / rest.length) * 360) * Math.PI) / 180;
      set(
        t.id,
        Math.cos(th) * ax * 1.04,
        cy + Math.sin(th) * ay * 1.04,
        -0.25 + ((i * 0.37) % 0.6),
      );
    });
    set("opensteer", 0, cy, 0);
  }

  // Six invisible panes of glass keep everything inside the picture.
  const panes: CANNON.Body[] = [];
  function placeBounds(): void {
    for (const p of panes) world.removeBody(p);
    panes.length = 0;
    const hx = frame.w / 2 - S * 0.5;
    const hy = frame.h / 2 - S * 0.5;
    const hz = 1.5;
    const add = (pos: [number, number, number], euler: [number, number, number]): void => {
      const b = new CANNON.Body({ mass: 0, material: mWall, shape: new CANNON.Plane() });
      b.position.set(...pos);
      b.quaternion.setFromEuler(...euler);
      world.addBody(b);
      panes.push(b);
    };
    add([0, 0, -hz], [0, 0, 0]);
    add([0, 0, hz], [0, Math.PI, 0]);
    add([-hx, 0, 0], [0, Math.PI / 2, 0]);
    add([hx, 0, 0], [0, -Math.PI / 2, 0]);
    add([0, -hy, 0], [-Math.PI / 2, 0, 0]);
    add([0, hy, 0], [Math.PI / 2, 0, 0]);
  }
  placeHomes();
  placeBounds();

  /* Objects. */
  const slabMat = new THREE.MeshPhysicalMaterial({
    color: 0x151312,
    roughness: 0.28,
    metalness: 0,
    clearcoat: 1,
    clearcoatRoughness: 0.06,
    envMapIntensity: 0.55,
    specularIntensity: 0.7,
  });
  const geoCache = new Map<string, { geo: THREE.BufferGeometry; depth: number }>();
  const slabFor = (s: number): { geo: THREE.BufferGeometry; depth: number } => {
    const k = s.toFixed(3);
    let g = geoCache.get(k);
    if (!g) geoCache.set(k, (g = slabGeometry(s)));
    return g;
  };

  const objs: Body[] = [];
  for (const t of THINGS) {
    const s = sizeOf(t);
    const { geo, depth } = slabFor(s);
    const mesh = new THREE.Mesh(geo, slabMat);
    mesh.castShadow = true;
    const logoMat = new THREE.MeshPhysicalMaterial({
      transparent: true,
      depthWrite: false,
      roughness: 0.32,
      metalness: 0,
      clearcoat: 0.7,
      clearcoatRoughness: 0.1,
      emissive: 0xffffff,
      emissiveIntensity: 0.16,
      envMapIntensity: 0.3,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
    const logo = new THREE.Mesh(new THREE.PlaneGeometry(s * t.logo, s * t.logo), logoMat);
    logo.position.z = depth / 2 + 0.002;
    logo.visible = false;
    mesh.add(logo);
    scene.add(mesh);
    const home = homes.get(t.id)!;
    const body = new CANNON.Body({
      mass: t.kind === "model" ? 1.3 : 1,
      material: mObj,
      shape: new CANNON.Box(new CANNON.Vec3(s * 0.48, s * 0.48, depth / 2)),
      linearDamping: 0.05,
      angularDamping: 0.08,
    });
    body.position.copy(home);
    world.addBody(body);
    const o: Body = {
      ...t,
      home,
      s,
      s0: s,
      d0: depth,
      mesh,
      body,
      held: null,
      ...phases(6, 0.7, 0.6),
    };
    mesh.userData["o"] = o;
    objs.push(o);
    void svgTexture(t.mark, t.ink, renderer).then((tex) => {
      if (!tex) return;
      logoMat.map = tex;
      logoMat.emissiveMap = tex;
      logoMat.needsUpdate = true;
      logo.visible = true;
    });
  }

  // Opensteer is a heavy pearl. It can be pushed, but it takes real effort and always drifts home.
  const pearl = new THREE.Mesh(
    new THREE.SphereGeometry(PR, coarse ? 64 : 96, coarse ? 48 : 64),
    new THREE.MeshPhysicalMaterial({
      color: 0xd6bbb0,
      roughness: 0.14,
      metalness: 0.05,
      clearcoat: 1,
      clearcoatRoughness: 0.04,
      iridescence: 1,
      iridescenceIOR: 1.45,
      iridescenceThicknessRange: [260, 720],
      sheen: 0.5,
      sheenRoughness: 0.35,
      sheenColor: new THREE.Color(0xffd8c8),
      envMapIntensity: 1.25,
    }),
  );
  pearl.castShadow = true;
  scene.add(pearl);
  const pearlHome = homes.get("opensteer")!;
  const pearlBody = new CANNON.Body({
    mass: 9,
    material: mObj,
    shape: new CANNON.Sphere(PR),
    linearDamping: 0.05,
    angularDamping: 0.1,
  });
  pearlBody.position.copy(pearlHome);
  world.addBody(pearlBody);
  const pearlObj: Body = {
    id: "opensteer",
    ...OPENSTEER,
    kind: "pearl",
    home: pearlHome,
    s: PR * 2,
    s0: PR * 2,
    d0: PR * 2,
    mesh: pearl,
    body: pearlBody,
    held: null,
    ...phases(6, 0.5, 0.3),
  };
  pearl.userData["o"] = pearlObj;
  objs.push(pearlObj);
  const meshes = objs.map((o) => o.mesh);

  /* Forces. */
  const tmpQ = new CANNON.Quaternion();
  const tq = new CANNON.Quaternion();
  const qe = new CANNON.Quaternion();
  const v3 = new CANNON.Vec3();
  const w3 = new CANNON.Vec3();
  const r3 = new CANNON.Vec3();
  const pull = new CANNON.Vec3();
  let clock = 0;

  world.addEventListener("preStep", () => {
    clock += world.dt;
    const t = clock;
    for (const o of objs) {
      const b = o.body;
      const m = b.mass;
      const { home, ph, fr } = o;
      if (o.held) {
        // Held by a point on its surface: a damped spring pulls that point toward the hand, so the
        // object swings around wherever it was caught, like holding a real thing by its edge.
        b.pointToWorldFrame(o.held.local, w3);
        w3.vsub(b.position, r3);
        b.angularVelocity.cross(r3, v3);
        v3.vadd(b.velocity, v3);
        const target = o.held.target;
        pull.set(
          ((target.x - w3.x) * GRAB_K - v3.x * GRAB_C) * m,
          ((target.y - w3.y) * GRAB_K - v3.y * GRAB_C) * m,
          ((target.z - w3.z) * GRAB_K - v3.z * GRAB_C) * m,
        );
        b.applyForce(pull, r3);
        continue;
      }
      const isPearl = o.kind === "pearl";
      // Drift: a slow current moves each resting place a little, several seconds per sway.
      const k = isPearl ? 0.6 : HOME_K;
      const c = isPearl ? 1.2 : HOME_C;
      const sw = sway * (isPearl ? 0.4 : 1);
      const hx = home.x + Math.sin(t * 0.31 * fr[0]! + ph[0]!) * 0.12 * sw;
      const hy = home.y + Math.sin(t * 0.27 * fr[1]! + ph[1]!) * 0.1 * sw;
      const hz = home.z + Math.sin(t * 0.22 * fr[2]! + ph[2]!) * 0.18 * sw;
      b.force.x += ((hx - b.position.x) * k - b.velocity.x * c) * m;
      b.force.y += ((hy - b.position.y) * k - b.velocity.y * c) * m;
      b.force.z += ((hz - b.position.z) * k - b.velocity.z * c) * m;
      if (isPearl) continue;
      // Turning: a gentle restoring torque back to facing you, with a slow wobble on top.
      tq.setFromEuler(
        Math.sin(t * 0.23 * fr[3]! + ph[3]!) * 0.09 * sw,
        Math.sin(t * 0.19 * fr[4]! + ph[4]!) * 0.12 * sw,
        Math.sin(t * 0.17 * fr[5]! + ph[5]!) * 0.05 * sw,
      );
      b.quaternion.conjugate(tmpQ);
      tq.mult(tmpQ, qe);
      if (qe.w < 0) qe.set(-qe.x, -qe.y, -qe.z, -qe.w);
      const sinHalf = Math.hypot(qe.x, qe.y, qe.z);
      const angle = 2 * Math.atan2(sinHalf, qe.w);
      const ex = sinHalf > 1e-6 ? (qe.x / sinHalf) * angle : 0;
      const ey = sinHalf > 1e-6 ? (qe.y / sinHalf) * angle : 0;
      const ez = sinHalf > 1e-6 ? (qe.z / sinHalf) * angle : 0;
      const I = b.inertia.x;
      b.torque.x += (ex * TURN_K - b.angularVelocity.x * TURN_C) * I;
      b.torque.y += (ey * TURN_K - b.angularVelocity.y * TURN_C) * I;
      b.torque.z += (ez * TURN_K - b.angularVelocity.z * TURN_C) * I;
    }
  });

  /* Hands. */
  const ray = new THREE.Raycaster();
  const ndc = new THREE.Vector2();
  const grabPlane = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  const flat = new THREE.Plane(new THREE.Vector3(0, 0, 1), 0);
  const hit3 = new THREE.Vector3();
  const centre = new THREE.Vector3();
  const closest = new THREE.Vector3();
  let held: Body | null = null;
  // The one pointer holding something; a second finger neither grabs nor lets go for it.
  let owner: number | null = null;
  let hovered: Body | null = null;
  const hand = { p: new THREE.Vector3(), v: new THREE.Vector3(), t: 0, has: false };

  const aimAt = (x: number, y: number): void => {
    const r = canvas.getBoundingClientRect();
    ndc.set(((x - r.left) / r.width) * 2 - 1, -((y - r.top) / r.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
  };
  const cast = (x: number, y: number): THREE.Intersection | null => {
    aimAt(x, y);
    return ray.intersectObjects(meshes, false)[0] ?? null;
  };
  const objOf = (hit: THREE.Intersection | null): Body | null =>
    (hit?.object.userData["o"] as Body | undefined) ?? null;

  // A finger on an object holds it; a finger anywhere else scrolls the page as usual.
  canvas.addEventListener(
    "touchstart",
    (e) => {
      const tch = e.touches[0];
      if (tch && cast(tch.clientX, tch.clientY)) e.preventDefault();
    },
    { passive: false },
  );

  canvas.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || owner !== null) return;
    const hit = cast(e.clientX, e.clientY);
    const o = objOf(hit);
    if (!hit || !o) return;
    owner = e.pointerId;
    canvas.setPointerCapture(e.pointerId);
    const local = new CANNON.Vec3();
    o.body.pointToLocalFrame(new CANNON.Vec3(hit.point.x, hit.point.y, hit.point.z), local);
    grabPlane.set(new THREE.Vector3(0, 0, 1), -hit.point.z);
    o.held = { local, target: new CANNON.Vec3(hit.point.x, hit.point.y, hit.point.z) };
    held = o;
    canvas.style.cursor = "grabbing";
    wake();
  });

  // A quick hand passing through pushes what it touches. It catches the front face, so a brushed
  // slab tips and turns as well as sliding, the way a fingertip catches a floating card.
  const brush = (dt: number): void => {
    const speed = Math.hypot(hand.v.x, hand.v.y);
    if (speed < 1.4) return;
    const vx = clamp(hand.v.x, -9, 9);
    const vy = clamp(hand.v.y, -9, 9);
    for (const o of objs) {
      const b = o.body;
      centre.set(b.position.x, b.position.y, b.position.z);
      ray.ray.closestPointToPoint(centre, closest);
      const d = closest.distanceTo(centre);
      const R = o.s * 0.62;
      if (d > R) continue;
      const f = (1 - d / R) * Math.min(1, dt * 60);
      const front = o.kind === "pearl" ? 0 : o.s * 0.16;
      b.applyImpulse(
        new CANNON.Vec3(
          (vx - b.velocity.x) * BRUSH * f * b.mass,
          (vy - b.velocity.y) * BRUSH * f * b.mass,
          0,
        ),
        new CANNON.Vec3(closest.x - centre.x, closest.y - centre.y, front),
      );
    }
  };

  canvas.addEventListener("pointermove", (e) => {
    if (owner !== null && e.pointerId !== owner) return;
    aimAt(e.clientX, e.clientY);
    if (held?.held) {
      if (ray.ray.intersectPlane(grabPlane, hit3)) held.held.target.set(hit3.x, hit3.y, hit3.z);
      return;
    }
    // The hand's velocity on the plane the objects float in.
    const now = performance.now();
    if (ray.ray.intersectPlane(flat, hit3)) {
      if (hand.has) {
        const dt = Math.max(0.004, (now - hand.t) / 1000);
        const vx = (hit3.x - hand.p.x) / dt;
        const vy = (hit3.y - hand.p.y) / dt;
        hand.v.set(hand.v.x * 0.5 + vx * 0.5, hand.v.y * 0.5 + vy * 0.5, 0);
        if (dt < 0.1 && !reduced) brush(dt);
      }
      hand.p.copy(hit3);
      hand.t = now;
      hand.has = true;
    }
    const o = objOf(ray.intersectObjects(meshes, false)[0] ?? null);
    canvas.style.cursor = o ? "grab" : "";
    hovered = o;
  });

  const release = (e: PointerEvent): void => {
    if (e.pointerId !== owner) return;
    owner = null;
    if (held) held.held = null;
    held = null;
    canvas.style.cursor = hovered ? "grab" : "";
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("lostpointercapture", release);
  canvas.addEventListener("pointerleave", () => {
    hand.has = false;
    hovered = null;
  });

  /* Loop. */
  const sync = (): void => {
    for (const o of objs) {
      o.mesh.position.copy(o.body.position);
      o.mesh.quaternion.copy(o.body.quaternion);
    }
  };

  let visible = false;
  let entered = false;
  let raf = 0;
  let last = 0;
  // A phone that cannot keep up drops to a lower resolution once, instead of stuttering.
  let slowFrames = 0;
  let measured = 0;
  let still = 0;
  let lost = false;

  function enter(): void {
    if (entered || reduced) return;
    entered = true;
    // Everything starts a little scattered and deeper in the room, then drifts into place.
    for (const o of objs) {
      if (o.kind === "pearl") continue;
      const h = o.home;
      const len = Math.hypot(h.x, h.y) || 1;
      o.body.position.set(h.x + (h.x / len) * 1.6, h.y + (h.y / len) * 1.1, -1.3);
      o.body.quaternion.setFromEuler(
        (Math.random() - 0.5) * 1.2,
        (Math.random() - 0.5) * 1.2,
        (Math.random() - 0.5) * 0.8,
      );
    }
  }

  function loop(ts: number): void {
    raf = 0;
    if (!visible || document.hidden || lost) return;
    raf = requestAnimationFrame(loop);
    const ms = last ? ts - last : 16.7;
    last = ts;
    if (measured < 120 && ratio > 1) {
      measured++;
      if (ms > 24) slowFrames++;
      if (measured === 120 && slowFrames > 50) {
        ratio = 1;
        renderer.setPixelRatio(ratio);
        measure();
      }
    }
    world.step(1 / 60, Math.min(0.05, ms / 1000), 4);
    sync();
    renderer.render(scene, camera);
    // With reduced motion nothing sways, so once everything has come to rest the loop sleeps
    // until a hand or a key moves something again.
    if (reduced && !held) {
      const moving = objs.some(
        ({ body: b }) =>
          b.velocity.lengthSquared() > 1e-4 || b.angularVelocity.lengthSquared() > 1e-4,
      );
      still = moving ? 0 : still + 1;
      if (still > 30) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    }
  }
  function wake(): void {
    still = 0;
    if (raf || !visible || document.hidden || lost) return;
    last = 0;
    raf = requestAnimationFrame(loop);
  }

  // Sizes follow the stage: crossing to a phone's layout shrinks every slab and its collision box
  // together, instead of crowding desktop-sized slabs into a narrow room.
  function resize(): void {
    measure();
    const k = scaleFor() / S0;
    S = S0 * k;
    for (const o of objs) {
      o.s = o.s0 * k;
      o.mesh.scale.setScalar(k);
      const b = o.body;
      // removeShape edits b.shapes, so walk a copy.
      for (const shape of b.shapes.slice()) b.removeShape(shape);
      b.addShape(
        o.kind === "pearl"
          ? new CANNON.Sphere((o.s0 / 2) * k)
          : new CANNON.Box(new CANNON.Vec3(o.s * 0.48, o.s * 0.48, (o.d0 * k) / 2)),
      );
    }
    placeHomes();
    placeBounds();
    sync();
    renderer.render(scene, camera);
    wake();
  }
  const resizing = new ResizeObserver(resize);
  resizing.observe(stage);
  const seeing = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        visible = e.isIntersecting;
        if (visible) wake();
      }
    },
    { threshold: 0.05 },
  );
  seeing.observe(stage);
  document.addEventListener("visibilitychange", wake);

  // A lost GPU context (a driver reset, too many tabs) swaps in the static tiles.
  canvas.addEventListener("webglcontextlost", () => {
    lost = true;
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    resizing.disconnect();
    seeing.disconnect();
    document.removeEventListener("visibilitychange", wake);
    renderer.dispose();
    fallback();
  });

  for (const btn of el.querySelectorAll<HTMLButtonElement>(".rib3d__list button")) {
    const o = objs.find((q) => q.id === btn.dataset["rib"]);
    if (!o) continue;
    const pick = (): void => {
      if (reduced || o.kind === "pearl") return;
      // A small turn, as if tapped on its corner, so the picked slab is easy to spot.
      o.body.angularVelocity.set(0.6, -0.9, 0.2);
      wake();
    };
    btn.addEventListener("focus", pick);
    btn.addEventListener("click", pick);
  }

  enter();
  sync();
  renderer.render(scene, camera);
}
