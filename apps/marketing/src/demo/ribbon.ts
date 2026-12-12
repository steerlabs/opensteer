import { MARK } from "./marks.js";
import "./ribbon.css";

// The 3D scene and the static fallback share their layout.
type RibbonKind = "model" | "tool" | "device";

export type RibbonThing = {
  id: string;
  name: string;
  kind: RibbonKind;
  /** An inline SVG or the local URL of an app icon. */
  mark: string;
  /** The colour a one colour mark is printed in on glass. */
  ink: string;
  /** The printed mark's size as a share of the slab's face. */
  logo: number;
  /** Resting offsets from the pearl, in fractions of the stage. */
  wide: [number, number];
  compact: [number, number];
};

export const THINGS: RibbonThing[] = [
  {
    id: "claude",
    name: "Claude",
    kind: "model",
    mark: MARK.claude(),
    ink: "#e69573",
    logo: 0.44,
    wide: [-0.204, 0.294],
    compact: [-0.115, 0.325],
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    kind: "model",
    mark: MARK.openai(),
    ink: "#f1efec",
    logo: 0.46,
    wide: [-0.362, 0.089],
    compact: [-0.296, 0.195],
  },
  {
    id: "gemini",
    name: "Gemini",
    kind: "model",
    mark: MARK.gemini(),
    ink: "#ffffff",
    logo: 0.42,
    wide: [-0.182, -0.009],
    compact: [0.29, 0.2],
  },
  {
    id: "local",
    name: "Local models",
    kind: "model",
    mark: MARK.ollama(),
    ink: "#f1efec",
    logo: 0.46,
    wide: [-0.3, -0.265],
    compact: [0.12, 0.33],
  },
  {
    id: "chrome",
    name: "Chrome",
    kind: "tool",
    mark: MARK.chrome(),
    ink: "#ffffff",
    logo: 0.62,
    wide: [0.132, 0.225],
    compact: [-0.14, -0.171],
  },
  {
    id: "preview",
    name: "Preview",
    kind: "tool",
    mark: "/demo/Preview.webp",
    ink: "#ffffff",
    logo: 0.66,
    wide: [0.317, 0.267],
    compact: [0.014, -0.309],
  },
  {
    id: "keynote",
    name: "Keynote",
    kind: "tool",
    mark: "/demo/Keynote.webp",
    ink: "#ffffff",
    logo: 0.6,
    wide: [0.217, -0.014],
    compact: [0.145, -0.155],
  },
  {
    id: "iphone",
    name: "iPhone",
    kind: "device",
    mark: MARK.apple(),
    ink: "#f1efec",
    logo: 0.4,
    wide: [0.37, -0.055],
    compact: [0.359, -0.045],
  },
  {
    id: "photos",
    name: "Photos",
    kind: "tool",
    mark: "/demo/Photos.webp",
    ink: "#ffffff",
    logo: 0.6,
    wide: [0.09, -0.264],
    compact: [-0.283, -0.285],
  },
  {
    id: "android",
    name: "Android",
    kind: "device",
    mark: MARK.android(),
    ink: "#3ddc84",
    logo: 0.5,
    wide: [0.273, -0.274],
    compact: [0.278, -0.305],
  },
  {
    id: "mcp",
    name: "MCP",
    kind: "tool",
    mark: MARK.mcp(),
    ink: "#e6beb0",
    logo: 0.5,
    wide: [-0.109, -0.299],
    compact: [-0.35, -0.047],
  },
];

// Three requires WebGL 2. Reuse the checked context so a second GPU context
// is never needed, even while the renderer chunk is loading.
function sceneContext(): WebGL2RenderingContext | null {
  try {
    return document.createElement("canvas").getContext("webgl2", {
      antialias: true,
      alpha: true,
      premultipliedAlpha: true,
      powerPreference: "high-performance",
    });
  } catch {
    return null;
  }
}

function mountTiles(el: HTMLElement): void {
  const icons = THINGS.map(({ wide, compact, ink, mark, logo, kind }) => {
    const art = mark.startsWith("/") ? `<img src="${mark}" alt="">` : mark;
    return `<span class="rib__tile rib__tile--${kind}" style="--x:${wide[0]};--y:${wide[1]};--sx:${compact[0]};--sy:${compact[1]};color:${ink};--logo:${logo * 100}%">${art}</span>`;
  }).join("");
  el.innerHTML = `<div class="rib" aria-hidden="true"><span class="orb"></span>${icons}</div>`;
}

export function mountRibbon(el: HTMLElement): void {
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", `Opensteer surrounded by ${THINGS.map((t) => t.name).join(", ")}.`);
  const gl = sceneContext();
  if (!gl) return mountTiles(el);
  const tiles = (): void => mountTiles(el);
  void import("./ribbon3d.js")
    .then(({ mountFloating }) => mountFloating(el, tiles, gl))
    .catch(tiles);
}
