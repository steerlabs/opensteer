import "./vacuum.css";

type Point = { x: number; y: number };
type Pose = Point & { heading: number };
type Leg = {
  length: number;
  draw: string;
  pose: (share: number) => Pose;
};

const start = { x: 30, y: 75 };

/** The floor coordinates are also the viewBox of the grain, mess, and swept finish. */
function kitchenRoute() {
  const legs: Leg[] = [];
  let from = start;

  const line = (x: number, y: number) => {
    const { x: x0, y: y0 } = from;
    const dx = x - x0;
    const dy = y - y0;
    const heading = Math.atan2(dy, dx);
    legs.push({
      length: Math.hypot(dx, dy),
      draw: `L ${x} ${y}`,
      pose: (share) => ({ x: x0 + dx * share, y: y0 + dy * share, heading }),
    });
    from = { x, y };
  };

  const turn = (cx: number, cy: number, degrees: number) => {
    const radius = Math.hypot(from.x - cx, from.y - cy);
    const angle = Math.atan2(from.y - cy, from.x - cx);
    const sweep = (degrees * Math.PI) / 180;
    const pose = (share: number): Pose => {
      const current = angle + sweep * share;
      return {
        x: cx + radius * Math.cos(current),
        y: cy + radius * Math.sin(current),
        heading: current + (Math.sign(sweep) * Math.PI) / 2,
      };
    };
    from = pose(1);
    legs.push({
      length: radius * Math.abs(sweep),
      draw: `A ${radius} ${radius} 0 0 ${degrees > 0 ? 1 : 0} ${from.x} ${from.y}`,
      pose,
    });
  };

  line(162, 75);
  turn(162, 59, -180);
  line(52, 43);
  turn(52, 59, -90);
  line(36, 92);
  turn(52, 92, -90);
  line(163, 108);
  turn(163, 91.5, -180);

  const sweepLength = legs.reduce((sum, leg) => sum + leg.length, 0);
  const sweepPath = `M ${start.x} ${start.y} ${legs.map((leg) => leg.draw).join(" ")}`;

  // Reuse the center lane, then turn to back into the charger.
  line(53, 75);
  legs.push({
    length: 28,
    draw: "",
    pose: (share) => ({ x: 53, y: 75, heading: Math.PI * (1 - share) }),
  });
  legs.push({
    length: 34,
    draw: "",
    pose: (share) => ({ x: 53 - 23 * share ** 2 * (3 - 2 * share), y: 75, heading: 0 }),
  });

  const length = legs.reduce((sum, leg) => sum + leg.length, 0);
  const pose = (distance: number): Pose => {
    for (const leg of legs) {
      if (distance <= leg.length) return leg.pose(distance / leg.length);
      distance -= leg.length;
    }
    return { ...start, heading: 0 };
  };
  return { length, sweepLength, sweepPath, pose };
}

const route = kitchenRoute();

/** Seeded so the same floor and spills are present every time the story starts. */
function textureRandom(seed: number) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

const round = (number: number) => number.toFixed(2);

function oakBoards() {
  const random = textureRandom(887);
  const shades = ["#966745", "#ad8058", "#a0744f", "#b4865c", "#9b6c49", "#ab7951"];
  const boards: string[] = [];
  for (let y = 0, row = 0; y < 150; y += 10, row++) {
    for (let x = -((row * 37) % 71); x < 220;) {
      const width = 53 + Math.floor(random() * 57);
      const left = Math.max(0, x);
      const right = Math.min(220, x + width);
      const color = shades[Math.floor(random() * shades.length)];
      const fibers = Array.from({ length: 16 }, (_, index) => {
        const y0 = 0.38 + index * 0.55 + random() * 0.5;
        const bend = (random() - 0.5) * 3.3;
        const span = (right - left) * (0.38 + random() * 0.6);
        const offset = left + (right - left - span) * random();
        const waist = offset + span * 0.52;
        return `<path d="M ${round(offset)} ${round(y0)} q ${round(span * 0.27)} ${round(bend)} ${round(waist - offset)} 0 t ${round(offset + span - waist)} 0"
          stroke="${index % 4 === 0 ? "#f7d6a1" : "#3d2317"}" stroke-width="${round(0.07 + random() * 0.17)}" opacity="${round(0.13 + random() * 0.21)}"/>`;
      }).join("");

      const knotX = left + (right - left) * 0.62;
      const knot =
        random() > 0.53 && right - left > 32
          ? `<g fill="none" transform="translate(${round(knotX)} 5) rotate(-4)">
            <path d="M-13 0Q-5-3.5 2-1.6T13 0Q6 .2 1 1.3T-13 0Z M-9 0Q-3-1.6 2-.7T8 0Q3 .15 0 .55T-9 0Z"
              stroke="#553322" stroke-width=".14" opacity=".56"/>
            <path d="M-4 0Q-.5-.55 2-.08T-4 0Z" fill="#5f3b26" opacity=".6"/>
          </g>`
          : "";
      boards.push(`<g transform="translate(0 ${y})">
        <rect x="${left}" width="${right - left}" height="10" fill="${color}"/>
        <rect x="${left}" width="${right - left}" height="10" fill="url(#vac-board-lacquer)"/>
        <g fill="none">${fibers}</g>${knot}
        <path d="M${left} .12H${right} M${left} 0V10" fill="none" stroke="#281710" stroke-width=".23" opacity=".64"/>
        <path d="M${left + 0.2} .31H${right}" stroke="#ffdda5" stroke-width=".11" opacity=".36"/>
      </g>`);
      x += width;
    }
  }
  return boards.join("");
}

function oakFloorDataUri(): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 220 150"><defs><linearGradient id="l" x2=".12" y2="1"><stop stop-color="#2b1810" stop-opacity=".18"/><stop offset=".44" stop-color="#ffdfb2" stop-opacity=".1"/><stop offset=".86" stop-color="#f1bc85" stop-opacity=".03"/><stop offset="1" stop-color="#452b19" stop-opacity=".14"/></linearGradient></defs>${oakBoards().replaceAll("url(#vac-board-lacquer)", "url(#l)")}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function spilledCrumbs() {
  const random = textureRandom(622);
  const spills = [
    { x: 66, y: 72, width: 14, depth: 11, count: 20, coffee: false },
    { x: 108, y: 78, width: 21, depth: 11, count: 27, coffee: true },
    { x: 155, y: 67, width: 17, depth: 14, count: 20, coffee: false },
    { x: 142, y: 43, width: 20, depth: 9, count: 21, coffee: false },
    { x: 80, y: 46, width: 21, depth: 12, count: 24, coffee: true },
    { x: 54, y: 104, width: 18, depth: 13, count: 24, coffee: false },
    { x: 117, y: 110, width: 24, depth: 12, count: 27, coffee: false },
    { x: 159, y: 111, width: 14, depth: 12, count: 23, coffee: true },
  ];
  // Group crumb polygons into a few merged <path> strings per pickup bucket so ~180 crumbs
  // take ~40 SVG nodes instead of 740+.
  const dust = new Map<number, Map<string, string[]>>();
  const sampleStep = 3;
  const centers = Array.from({ length: Math.ceil(route.sweepLength / sampleStep) + 1 }, (_, i) =>
    route.pose(i * sampleStep),
  );
  const pts: readonly (readonly [number, number])[] = [
    [-0.72, 0.03],
    [-0.42, -0.47],
    [0.14, -0.52],
    [0.61, -0.17],
    [0.64, 0.18],
    [0.28, 0.43],
    [-0.32, 0.34],
  ];

  for (const spill of spills) {
    for (let i = 0; i < spill.count; i++) {
      const angle = random() * Math.PI * 2;
      const spread = Math.sqrt(random());
      const x = spill.x + Math.cos(angle) * spill.width * spread;
      const y = spill.y + Math.sin(angle) * spill.depth * spread;
      // First contact with the intake area, inside the outer bumper.
      const pickUp = centers.findIndex((center) => Math.hypot(center.x - x, center.y - y) < 18);
      if (pickUp < 0) continue;
      const bucket = Math.max(1, Math.ceil((pickUp * sampleStep) / 8)) * 8;
      const size = spill.coffee ? 0.29 + random() * 0.84 : 0.34 + random() ** 1.8 * 1.66;
      const color = spill.coffee
        ? random() < 0.56
          ? "#382116"
          : "#5c3826"
        : random() < 0.7
          ? "#ecc28b"
          : "#d29754";
      const rot = random() * Math.PI * 2;
      const cos = Math.cos(rot) * size;
      const sin = Math.sin(rot) * size;
      let d = "";
      for (let j = 0; j < pts.length; j++) {
        const [px, py] = pts[j]!;
        const rx = x + px * cos - py * sin;
        const ry = y + px * sin + py * cos;
        d += `${j === 0 ? "M" : "L"}${rx.toFixed(1)} ${ry.toFixed(1)}`;
      }
      d += "Z";
      let byColor = dust.get(bucket);
      if (!byColor) {
        byColor = new Map();
        dust.set(bucket, byColor);
      }
      const list = byColor.get(color) ?? [];
      list.push(d);
      byColor.set(color, list);
    }
  }

  return [...dust.entries()]
    .sort(([a], [b]) => a - b)
    .map(([distance, byColor]) => {
      const paths = [...byColor.entries()]
        .map(([fill, ds]) => `<path fill="${fill}" d="${ds.join("")}"/>`)
        .join("");
      return `<g data-vac-pickup="${distance}">${paths}</g>`;
    })
    .join("");
}

const facets = Array.from({ length: 36 }, (_, index) => {
  const degrees = index * 10;
  const nose = degrees >= 250 && degrees <= 290;
  const tank = degrees >= 65 && degrees <= 115;
  const vent = degrees >= 120 && degrees <= 150;
  const detail = nose
    ? " vac-face--sensor"
    : tank
      ? " vac-face--tank"
      : vent
        ? " vac-face--vent"
        : "";
  return `<div class="vac-facet" style="--vac-face:${degrees}deg">
    <div class="vac-face${detail} fl-shade">${degrees === 270 ? '<i class="vac-lenses"></i>' : ""}</div>
  </div>`;
}).join("");

const lidarFacets = Array.from(
  { length: 18 },
  (_, index) =>
    `<div class="vac-lidar-wall" style="--vac-face:${index * 20}deg"><i class="vac-lidar-window fl-shade"></i></div>`,
).join("");

// Roborock's lid lettering, drawn as paths to keep the small print independent of fonts.
const wordmark = `<path d="M0 4V1.7Q0 .2 1.7 .2H3.5
  M10 2.1Q10 .15 7.75 .15T5.5 2.1Q5.5 4 7.75 4T10 2.1Z
  M12-1.3V2.05Q12 4 14.25 4T16.5 2.05Q16.5 .15 14.25 .15T12 2.05
  M23 2.1Q23 .15 20.75 .15T18.5 2.1Q18.5 4 20.75 4T23 2.1Z
  M25 4V1.7Q25 .2 26.7 .2H28.5
  M35 2.1Q35 .15 32.75 .15T30.5 2.1Q30.5 4 32.75 4T35 2.1Z
  M41.2 .2H39Q37 .2 37 2.1T39 4H41.2
  M43.1-1.3V4M47.25 .1 43.1 2M44.6 1.3 47.5 4"
  fill="none" stroke="currentColor" stroke-width=".64" stroke-linecap="round" stroke-linejoin="round"/>`;

export const VACUUM: string = `<div class="vac-set" aria-hidden="true">
  <div class="vac-floor fl-coarse fl-shade">
    <img src="${oakFloorDataUri()}" alt="" decoding="async" style="display:block;width:100%;height:100%;pointer-events:none"/>
  </div>
  <div class="vac-floor-details fl-coarse">
    <svg class="vac-cleaning fl-shade" viewBox="0 0 220 150" width="100%" height="100%">
      <defs>
        <linearGradient id="vac-clean-oak" gradientUnits="userSpaceOnUse" x1="0" y1="9" x2="165" y2="150">
          <stop stop-color="#ffe4b8" stop-opacity=".34"/>
          <stop offset=".54" stop-color="#ffe8c7" stop-opacity=".19"/>
          <stop offset="1" stop-color="#eac39b" stop-opacity=".09"/>
        </linearGradient>
      </defs>
      ${[38, 32]
        .map(
          (width) =>
            `<path class="vac-swath" d="${route.sweepPath}" pathLength="1" fill="none" stroke="url(#vac-clean-oak)" stroke-width="${width}" stroke-linecap="round" stroke-dasharray="1 2" stroke-dashoffset="1" opacity=".5"/>`,
        )
        .join("")}
      ${spilledCrumbs()}
    </svg>
  </div>
  <div class="vac-cabinets fl-coarse">
    <div class="vac-kick-shadow fl-shade"></div>
    <div class="vac-kick"><div class="vac-kick-surface fl-shade"></div></div>
    <div class="vac-cabinet-bottom"><div class="vac-cabinet-underside fl-shade"></div></div>
    <div class="vac-cabinet-front">
      <div class="vac-cabinet-finish fl-shade">
        <i class="vac-cabinet-panel"></i><i class="vac-cabinet-panel"></i><i class="vac-cabinet-panel"></i>
      </div>
    </div>
  </div>
  <div class="vac-dock">
    <div class="vac-dock-shadow fl-shade"></div>
    <div class="vac-dock-shoe"><div class="vac-dock-shoe-finish fl-shade"></div></div>
    <div class="vac-dock-cap"><div class="vac-dock-cap-finish fl-shade"><i class="vac-dock-light"></i></div></div>
    <div class="vac-dock-front"><div class="vac-dock-housing fl-shade"></div></div>
    <div class="vac-dock-back"><div class="vac-dock-housing fl-shade"></div></div>
    <div class="vac-dock-end"><div class="vac-dock-end-finish fl-shade"></div></div>
  </div>
  <div class="vac-contact"><div class="vac-contact-shadow fl-shade"></div></div>
  <div class="vac-robot">
    <div class="vac-model fl-half">
      <div class="vac-brush">
        <div class="vac-brush-surface fl-shade">
          <svg class="vac-brush-rotor" viewBox="0 0 18 18" width="100%" height="100%">
            <g fill="#312e2a">
              <path id="vac-bristle" d="M8 8.8Q9.4 5.7 8.2 2.5L7.8.4 8.3.3l.75 2.45L8.8.21 9.28.12l.49 2.46L9.7.13l.5.05.26 2.42.22-2.37.49.15-.12 2.22.62-2.15.47.17-.56 3.12Q11 6.9 10.4 9.4Z"/>
              <use href="#vac-bristle" transform="rotate(120 9 9)"/>
              <use href="#vac-bristle" transform="rotate(240 9 9)"/>
              <circle cx="9" cy="9" r="1.9" fill="#55504a" stroke="#242321" stroke-width=".35"/>
            </g>
          </svg>
        </div>
      </div>
      ${facets}
      <div class="vac-lid">
        <div class="vac-lid-finish fl-shade">
          <svg class="vac-lid-etching" viewBox="0 0 50 50" width="100%" height="100%">
            <g transform="rotate(90 25 25)">
              <path d="M.55 26.7Q5 24.4 11.5 24.5H17.6C20.5 24.5 20 27.2 25 27.2S29.6 24.5 32.4 24.5H38.5Q45 24.4 49.45 26.7"
                fill="none" stroke="#827b70" stroke-opacity=".63" stroke-width=".13"/>
              <path d="M.61 26.9Q5 24.6 11.5 24.7H17.6C20.5 24.7 20 27.4 25 27.4S29.6 24.7 32.4 24.7H38.5Q45 24.6 49.39 26.9"
                fill="none" stroke="#fff" stroke-opacity=".74" stroke-width=".15"/>
              <path d="M20.35 7.45Q21.65 6.55 23.7 6.55H26.3Q28.35 6.55 29.65 7.45L29.16 8.17Q28.7 8.7 27.4 8.7H22.6Q21.3 8.7 20.84 8.17Z"
                fill="#cdc8bd" stroke="#9d998f" stroke-width=".09"/>
              <path d="M23.4 6.6L23.55 8.65M26.6 6.6L26.45 8.65" stroke="#847f76" stroke-width=".09"/>
              <path d="M21.8 7.25h.69v.7h-.69zM27.4 7.95v-.45l.36-.31.36.31v.45z" fill="none" stroke="#5b5954" stroke-width=".075"/>
              <path class="vac-status" d="M24.73 7.43a.38.38 0 1 0 .54 0M25 7.2v.48" fill="none" stroke-width=".12" stroke-linecap="round"/>
              <g class="vac-wordmark" transform="translate(21.65 39.1) scale(.141)">${wordmark}</g>
            </g>
          </svg>
        </div>
      </div>
      <div class="vac-lidar">
        <div class="vac-lidar-bezel"><div class="vac-lidar-bezel-finish fl-shade"></div></div>
        ${lidarFacets}
        <div class="vac-lidar-rotor">
          <div class="vac-lidar-aperture"><div class="vac-lidar-glint fl-shade"></div></div>
        </div>
        <div class="vac-lidar-cap">
          <div class="vac-lidar-cap-finish fl-shade">
            <svg viewBox="0 0 12 12" width="100%" height="100%">
              <path transform="rotate(90 6 6)" d="M4.2 4.7h3.7L4.15 8h3.7L6.44 6.55" fill="none" stroke="currentColor" stroke-width=".43" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </div>
        </div>
      </div>
    </div>
  </div>
</div>`;

/** Seek by distance so playback, replay and the reduced-motion end frame use the same scene. */
export function vacuumRun(root: ParentNode): (share: number) => void {
  const robot = root.querySelector<HTMLElement>(".vac-robot");
  const contact = root.querySelector<HTMLElement>(".vac-contact");
  // The cleaned swath is three strokes of the same path, each a little narrower, which gives it a
  // soft edge without a blur filter (a filter there is redrawn over the whole floor every frame).
  const trail = [...root.querySelectorAll<SVGPathElement>(".vac-swath")];
  const crumbs = [...root.querySelectorAll<SVGGElement>("[data-vac-pickup]")].map((pile) => ({
    pile,
    distance: Number(pile.dataset["vacPickup"]),
  }));

  let swept = 0;
  let lastShare = -1;
  return (share) => {
    const progress = Math.max(0, Math.min(1, share));
    if (progress === lastShare) return;
    lastShare = progress;

    // Accelerate away from the charger while the camera starts its pullback.
    const ramp = 0.19;
    const travel = progress < ramp ? progress ** 2 / (2 * ramp) : progress - ramp / 2;
    const distance = (travel / (1 - ramp / 2)) * route.length;
    const { x, y, heading } = route.pose(distance);
    const position = `${x}em ${y}em`;
    if (robot) {
      robot.style.translate = position;
      robot.style.setProperty("--vac-heading", `${heading}rad`);
    }
    if (contact) contact.style.translate = position;
    const left = String(1 - Math.min(1, distance / route.sweepLength));
    for (const stroke of trail) stroke.style.strokeDashoffset = left;

    // Only update the batches of crumbs that the robot reached since the last seek.
    while (swept < crumbs.length) {
      const entry = crumbs[swept];
      if (!entry || entry.distance > distance) break;
      entry.pile.setAttribute("visibility", "hidden");
      swept++;
    }
    while (swept > 0) {
      const entry = crumbs[swept - 1];
      if (!entry || entry.distance <= distance) break;
      entry.pile.removeAttribute("visibility");
      swept--;
    }
  };
}
