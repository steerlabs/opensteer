import * as T from "three";
import { Reflector } from "three/addons/objects/Reflector.js";
import { spring, type ResponseField } from "./response.js";
import { Frame, steel, dark, rail, yellow, quarter } from "./parts.js";

// A shallow, rough reflection gives moving vehicles contact with the wet pavement.
// Sample in world space so the asphalt stays still when the camera moves.
function asphalt(site: Frame) {
  const surface = new T.PlaneGeometry(130, 48);
  const ground = new Reflector(surface, {
    textureWidth: 640,
    textureHeight: 256,
    multisample: 0,
    shader: {
      uniforms: {
        tDiffuse: { value: null },
        color: { value: null },
        drops: { value: Array.from({ length: 6 }, () => new T.Vector3(0, 0, 3)) },
        textureMatrix: { value: null },
      },
      vertexShader: `
      uniform mat4 textureMatrix;
      varying vec4 projection;
      varying vec2 pavement;
      void main(){
        projection=textureMatrix*vec4(position,1.);
        pavement=position.xy;
        gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);
      }`,
      fragmentShader: `
      uniform sampler2D tDiffuse;
      uniform vec3 drops[6];
      varying vec4 projection;
      varying vec2 pavement;
      float grit(vec2 p){
        vec3 a=fract(p.xyx*.1031);
        a+=dot(a,a.yzx+33.33);
        return fract((a.x+a.y)*a.z);
      }
      void main(){
        vec2 uv=projection.xy/projection.w;
        float noise=grit(floor(pavement*28.));
        float streak=grit(floor(pavement*vec2(5.,24.)));
        uv+=vec2(noise-.5,streak-.5)*vec2(.005,.024);
        // The wave front disturbs the reflected scene, leaving the road paint fixed.
        float slope=0.;
        for(int i=0;i<6;i++){
          float age=drops[i].z;
          if(age>1.35)continue;
          vec2 d=pavement-drops[i].xy;
          float r=length(d);
          float front=r-4.4*age;
          float tilt=sin(front*7.)*exp(-front*front*1.6)
                    *smoothstep(0.,.14,age)*(1.-smoothstep(.1,1.35,age));
          uv+=d/max(.1,r)*tilt*vec2(.008,.048);
          slope+=tilt;
        }
        vec3 reflection=vec3(0.);
        for(int i=-4;i<=4;i++){
          float dy=float(i);
          reflection+=min(texture2D(tDiffuse,uv+vec2(0.,dy*.009)).rgb,vec3(2.))*(5.-abs(dy))/25.;
        }
        vec3 base=vec3(.016,.018,.023)*(.64+noise*.35+streak*.19);
        gl_FragColor=vec4((base+reflection*(.10+streak*.09))*clamp(1.+.45*slope,.5,1.5),1.);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>
      }`,
    },
  });
  ground.rotation.x = -quarter;
  ground.position.set(0, -0.004, 11);
  site.add(ground);
  const shadows = new T.Mesh(surface, new T.ShadowMaterial({ opacity: 0.45, depthWrite: false }));
  shadows.rotation.x = -quarter;
  shadows.position.set(0, 0, 11);
  shadows.receiveShadow = true;
  site.add(shadows);
  const drops = (ground.material as T.ShaderMaterial).uniforms.drops!.value as T.Vector3[];
  let next = 0,
    last = drops[0]!;
  return (field: ResponseField, dt: number) => {
    for (const d of drops) d.z += dt;
    const hit = field.ground;
    if (!hit || hit.z < 6.5 || hit.z > 17 || last.z < 0.11) return;
    const y = 11 - hit.z;
    if (last.z < 1.5 && Math.hypot(last.x - hit.x, last.y - y) < 1.05) return;
    last = drops[next]!.set(hit.x, y, 0);
    next = (next + 1) % drops.length;
  };
}

// Layered pine silhouettes around the office courtyard.
function trees(site: Frame) {
  const canvas = document.createElement("canvas");
  canvas.width = 256;
  canvas.height = 512;
  const ctx = canvas.getContext("2d")!;
  let seed = 61;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  ctx.fillStyle = "#1b1814";
  ctx.fillRect(124, 10, 8, 501);
  for (let i = 0; i < 155; i++) {
    const y = 406 - i * 2.56,
      w = (y * 0.21 + 9) * (0.23 + random() * 0.79) * (0.8 + 0.2 * Math.sin(i * 0.42));
    for (const side of [-1, 1]) {
      const end = 128 + side * w;
      ctx.strokeStyle = ["#101819", "#18211e", "#0b1011", "#101512"][i % 4]!;
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(128, y);
      ctx.lineTo(end, y + w * 0.53);
      for (let t = 0; t <= 1; t += 0.04) {
        const x = 128 + side * w * t,
          h = y + t * w * 0.53;
        ctx.moveTo(x, h);
        ctx.lineTo(x + side * (random() + 0.2) * w * 0.22, h + (random() - 0.38) * w * 0.48);
      }
      ctx.stroke();
    }
  }
  const texture = new T.CanvasTexture(canvas);
  texture.colorSpace = T.SRGBColorSpace;
  const foliage = new T.MeshBasicMaterial({ map: texture, alphaTest: 0.38, toneMapped: false });
  const pines: { x: number; z: number; h: number; lean: ReturnType<typeof spring> }[] = [];
  function row(start: number, end: number, z: number) {
    for (let x = start; x < end; x += 0.85 + random()) {
      const h = 1.7 + random() * 3.2;
      pines.push({ x, h, z: z + random() * 1.7, lean: spring() });
      site.footprint(x, 0.024, z + 0.8, 5, 4);
    }
  }
  row(-47, -17, -8);
  row(-40, -18, 16);
  row(18, 40, 16);
  row(-40, -18, 18);
  row(18, 40, 18);
  const forest = new T.InstancedMesh(
    new T.PlaneGeometry().translate(0, 0.5, 0),
    foliage,
    pines.length,
  );
  forest.frustumCulled = false;
  site.add(forest);
  const matrix = new T.Matrix4(),
    size = new T.Vector3();
  return (field: ResponseField, dt: number, seconds: number) => {
    const wind = field.wind;
    pines.forEach(({ x, z, h, lean }, i) => {
      const gust = field.near(x, h * 0.75, z, 0.21, 0.22);
      const phase = seconds * 2.8 + x * 0.57 + z;
      const bend = lean.step(
        (gust * 0.23 + 0.08) * wind + 0.045 * gust * Math.sin(phase),
        dt,
        13 - h,
      );
      const angle = -bend + 0.018 * Math.sin(phase);
      matrix
        .makeRotationZ(angle)
        .scale(size.set(h * 0.67, h, 1))
        .setPosition(x, 0.29, z);
      forest.setMatrixAt(i, matrix);
    });
    forest.instanceMatrix.needsUpdate = true;
  };
}

function silo(site: Frame, x: number) {
  const z = -6;
  site.footprint(x, 0.021, z, 7, 8);
  site.cylinder(0x747d81, x, 3.3, z, 1.2, 6.6);
  for (let y = 0.34; y < 7; y += 1.51) site.cylinder(steel, x, y, z, 1.24, 0.086);
  site.cylinder(dark, x, 6.7, z, 1.16, 0.17);
  site.cylinder(steel, x, 6.9, z, 0.32, 0.62);
  for (const dx of [0.39, 0.87]) site.cylinder(rail, x + dx, 3.6, z + 1.17, 0.04, 7.2);
  for (let y = 0.22; y < 7.2; y += 0.35)
    site.cylinder(steel, x + 0.63, y, z + 1.17, 0.037, 0.48, "x");
  site.rod(rail, [x, 7.2, z], [x, 7.2, -8.5], 0.18);
  site.cylinder(rail, x, 3.5, -8.5, 0.09, 7.4);
}

export function yard(site: Frame) {
  const water = asphalt(site);
  const forest = trees(site);
  silo(site, -17.48);
  const chalk = 0xbeb398;
  for (const z of [9.2, 15.5]) site.box(chalk, 0, z === 9.2 ? 0.008 : 0.009, z, 92, 0.01, 0.1);
  for (let x = -46; x < 46; x += 5) site.box(chalk, x, 0.009, 12.4, 2.6, 0.01, 0.1);
  for (let z = 9.6; z < 15.5; z += 0.82) site.box(chalk, -12, 0.01, z, 2.3, 0.01, 0.4);
  for (const z of [0.58, 6.48]) {
    site.box(0xcb8b34, 0, 0.012, z, 44, 0.013, 0.11);
  }
  for (let x = -19; x < 21; x += 1.2)
    site.rod(0xcb8b34, [x, 0.015, 0.58], [x + 0.58, 0.015, 1.15], 0.089, false);
  site.box(0x464344, 33, 0.08, -10.68, 24, 0.18, 0.44);
  for (let x = 16.55; x < 44; x += 5.7) {
    site.rod(chalk, [x, 0.016, -10], [x + 3.32, 0.016, -0.63], 0.074, false);
    site.box(chalk, x + 3.77, 0.016, -0.63, 0.91, 0.027, 0.075);
  }
  const verge = new T.MeshBasicMaterial();
  for (const x of [-31, 31]) {
    site.box(0x141719, x, 0.15, 18, 27, 0.32, 4.7, verge);
    site.box(steel, x, 0.22, 15.77, 27, 0.29, 0.2);
  }
  site.box(0x343934, -31, 0.18, -6, 29, 0.38, 7);
  site.metal(steel, -31, 0.48, -2.55, 29, 0.23, 0.22);
  for (let x = -44; x < -17; x += 2.4) {
    site.light(0xffcb81, x, 0.56, -2.4, 0.45, 0.05, 0.08);
    site.footprint(x, 0.04, -2.17, 3.1, 3.6, 0xbd753d);
  }
  for (const x of [-34, -23, -17, 45.5]) {
    const z = x > 18 ? -0.4 : -1;
    site.cylinder(dark, x, 2.79, z, 0.085, 5.58);
    site.cylinder(steel, x, 0.55, z, 0.2, 1.1);
    site.rod(dark, [x, 5.5, z], [x, 5.95, z + 1.55], 0.1);
    site.box(dark, x, 5.97, z + 1.45, 0.52, 0.14, 0.85);
    site.light(0xffe6b1, x, 5.87, z + 1.49, 0.45, 0.11, 0.77);
    site.lamp(x, 5.8, z + 1.91, 2.3);
    site.footprint(x, 0.04, z + 1.9, 9, 9, 0xb46c36);
    for (const dx of [-0.82, 0.82]) {
      site.cylinder(yellow, x + dx, 0.55, z, 0.13, 1.1);
      site.cylinder(dark, x + dx, 0.77, z, 0.14, 0.14);
    }
  }
  return (field: ResponseField, dt: number, seconds: number) => {
    water(field, dt);
    forest(field, dt, seconds);
  };
}
