import * as T from "three";

export const steel = 0x515960,
  dark = 0x191e22,
  rail = 0xbcc1bd,
  yellow = 0xffae16;
export const halfTurn = Math.PI,
  quarter = Math.PI / 2;
const cube = new T.BoxGeometry();
const barrel = new T.CylinderGeometry(0.5, 0.5, 1, 24);
const metal = new T.MeshStandardMaterial({ metalness: 0.62, roughness: 0.36 });
export const enamel = new T.MeshStandardMaterial({ metalness: 0.15, roughness: 0.5 });
const lit = new T.MeshBasicMaterial({ toneMapped: false });
const axis = new T.Vector3(0, 1, 0);
type XYZ = [number, number, number];

function gradient() {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 128;
  const c = canvas.getContext("2d")!;
  const g = c.createRadialGradient(64, 64, 0, 64, 64, 64);
  g.addColorStop(0, "#fff");
  g.addColorStop(0.34, "#ffffff86");
  g.addColorStop(0.7, "#ffffff19");
  g.addColorStop(1, "#ffffff00");
  c.fillStyle = g;
  c.fillRect(0, 0, 128, 128);
  return new T.CanvasTexture(canvas);
}
export const falloff = gradient();
const plane = new T.PlaneGeometry();
const shadow = new T.MeshBasicMaterial({ map: falloff, transparent: true, depthWrite: false });
const spill = new T.MeshBasicMaterial({
  map: falloff,
  transparent: true,
  depthWrite: false,
  blending: T.AdditiveBlending,
  toneMapped: false,
});

// Each rigid assembly moves as one. Group repeated parts by shape and finish
// so the hundreds of bolts, rollers and roof ribs share a few draw calls.
export class Frame extends T.Group {
  private batches = new Map<
    T.Material,
    Map<T.BufferGeometry, { matrix: T.Matrix4; color: T.Color }[]>
  >();
  child(x = 0, y = 0, z = 0) {
    const g = new Frame();
    g.position.set(x, y, z);
    this.add(g);
    return g;
  }
  part(
    geometry: T.BufferGeometry,
    material: T.Material,
    color: number,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    rotation?: T.Quaternion,
  ) {
    const matrix = new T.Matrix4();
    if (rotation) matrix.makeRotationFromQuaternion(rotation);
    matrix.scale(new T.Vector3(w, h, d)).setPosition(x, y, z);
    if (!this.batches.has(material)) this.batches.set(material, new Map());
    const batch = this.batches.get(material)!;
    if (!batch.has(geometry)) batch.set(geometry, []);
    batch.get(geometry)!.push({ matrix, color: new T.Color(color) });
  }
  box(
    color: number,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    d: number,
    material: T.Material = enamel,
  ) {
    this.part(cube, material, color, x, y, z, w, h, d);
  }
  metal(color: number, x: number, y: number, z: number, w: number, h: number, d: number) {
    this.box(color, x, y, z, w, h, d, metal);
  }
  light(color: number, x: number, y: number, z: number, w: number, h: number, d: number) {
    this.box(color, x, y, z, w, h, d, lit);
  }
  cylinder(
    color: number,
    x: number,
    y: number,
    z: number,
    r: number,
    length: number,
    along: "x" | "y" | "z" = "y",
    material: T.Material = metal,
  ) {
    const rotation =
      along === "y"
        ? undefined
        : new T.Quaternion().setFromAxisAngle(
            along === "x" ? new T.Vector3(0, 0, 1) : new T.Vector3(1, 0, 0),
            quarter,
          );
    this.part(barrel, material, color, x, y, z, 2 * r, length, 2 * r, rotation);
  }
  rod(color: number, a: XYZ, b: XYZ, size: number, round = true) {
    const dir = new T.Vector3(...b).sub(new T.Vector3(...a));
    const mid = new T.Vector3(...a).addScaledVector(dir, 0.5);
    const height = dir.length();
    this.part(
      round ? barrel : cube,
      metal,
      color,
      mid.x,
      mid.y,
      mid.z,
      size,
      height,
      size,
      new T.Quaternion().setFromUnitVectors(axis, dir.normalize()),
    );
  }
  footprint(x: number, y: number, z: number, w: number, d: number, color = 0) {
    this.part(
      plane,
      color ? spill : shadow,
      color,
      x,
      y,
      z,
      w,
      d,
      1,
      new T.Quaternion().setFromAxisAngle(new T.Vector3(1, 0, 0), -quarter),
    );
  }
  lamp(x: number, y: number, z: number, size: number, color = 0xffbb72) {
    const sprite = new T.Sprite(
      new T.SpriteMaterial({
        map: falloff,
        color,
        opacity: 0.55,
        blending: T.AdditiveBlending,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    sprite.position.set(x, y, z);
    sprite.scale.set(size, size, 1);
    this.add(sprite);
  }
  finish() {
    this.traverse((group) => {
      if (!(group instanceof Frame)) return;
      for (const [material, batch] of group.batches) {
        for (const [shape, parts] of batch) {
          const mesh = new T.InstancedMesh(shape, material, parts.length);
          mesh.castShadow = mesh.receiveShadow = material === metal || material === enamel;
          parts.forEach(({ matrix, color }, i) => {
            mesh.setMatrixAt(i, matrix);
            mesh.setColorAt(i, color);
          });
          group.add(mesh);
        }
      }
      group.batches.clear();
    });
  }
}
