import { MARK } from "./marks.js";
import "./ribbon.css";

/**
 * Pane 7: every model, app and device Opensteer works with, as dark glass slabs floating around
 * an Opensteer pearl. The 3D scene (three.js and cannon-es) loads only when WebGL works; without
 * it the same marks sit in two static rows of tiles.
 */

type RibbonKind = "model" | "tool" | "device";

export type RibbonThing = {
  id: string;
  name: string;
  kind: RibbonKind;
  /** The brand mark as an SVG string. */
  mark: string;
  /** The colour a one colour mark is printed in on glass. */
  ink: string;
  /** The printed mark's size as a share of the slab's face. */
  logo: number;
  /** The static tile's colour treatment, used only by the fallback rows. */
  tone: "claude" | "mono" | "app" | "ember";
};

export const THINGS: RibbonThing[] = [
  {
    id: "claude",
    name: "Claude",
    kind: "model",
    mark: MARK.claude(),
    ink: "#e69573",
    logo: 0.44,
    tone: "claude",
  },
  {
    id: "chatgpt",
    name: "ChatGPT",
    kind: "model",
    mark: MARK.openai(),
    ink: "#f1efec",
    logo: 0.46,
    tone: "mono",
  },
  {
    id: "gemini",
    name: "Gemini",
    kind: "model",
    mark: MARK.gemini(),
    ink: "#ffffff",
    logo: 0.42,
    tone: "mono",
  },
  {
    id: "local",
    name: "Local models",
    kind: "model",
    mark: MARK.ollama(),
    ink: "#f1efec",
    logo: 0.46,
    tone: "mono",
  },
  {
    id: "chrome",
    name: "Chrome",
    kind: "tool",
    mark: MARK.chrome(),
    ink: "#ffffff",
    logo: 0.62,
    tone: "app",
  },
  {
    id: "excel",
    name: "Excel",
    kind: "tool",
    mark: MARK.excel(),
    ink: "#ffffff",
    logo: 0.66,
    tone: "app",
  },
  {
    id: "slack",
    name: "Slack",
    kind: "tool",
    mark: MARK.slack(),
    ink: "#ffffff",
    logo: 0.6,
    tone: "app",
  },
  {
    id: "iphone",
    name: "iPhone",
    kind: "device",
    mark: MARK.apple(),
    ink: "#f1efec",
    logo: 0.4,
    tone: "mono",
  },
  {
    id: "github",
    name: "GitHub",
    kind: "tool",
    mark: MARK.github(),
    ink: "#f1efec",
    logo: 0.46,
    tone: "mono",
  },
  {
    id: "android",
    name: "Android",
    kind: "device",
    mark: MARK.android(),
    ink: "#3ddc84",
    logo: 0.5,
    tone: "mono",
  },
  {
    id: "mcp",
    name: "MCP",
    kind: "tool",
    mark: MARK.mcp(),
    ink: "#e6beb0",
    logo: 0.5,
    tone: "ember",
  },
];

export const OPENSTEER = { name: "Opensteer" };

/** WebGL is checked on a throwaway canvas so a missing GPU never loads three.js. */
function hasWebGL(): boolean {
  try {
    const probe = document.createElement("canvas");
    return Boolean(probe.getContext("webgl2") ?? probe.getContext("webgl"));
  } catch {
    return false;
  }
}

const renderTile = ({ id, name, mark, tone }: RibbonThing, active: boolean): string =>
  `<button type="button" class="rib__tile rib__tile--${tone}${active ? " is-on" : ""}" data-rib="${id}" aria-pressed="${active}">
    <span class="rib__mark">${mark}</span>
    <span class="rib__label">${name}</span>
  </button>`;

/** The static rows, for browsers without WebGL. */
function mountTiles(el: HTMLElement): void {
  const models = THINGS.filter((t) => t.kind === "model");
  const rest = THINGS.filter((t) => t.kind !== "model");
  el.innerHTML = `<div class="rib">
    <div class="rib__row rib__row--a">${models.map((t, i) => renderTile(t, i === 0)).join("")}</div>
    <div class="rib__row rib__row--b">${rest.map((t) => renderTile(t, false)).join("")}</div>
  </div>`;

  const buttons = [...el.querySelectorAll<HTMLButtonElement>(".rib__tile")];
  const pick = (id: string): void => {
    const found = THINGS.find((t) => t.id === id) ?? THINGS[0];
    if (!found) return;
    for (const btn of buttons) {
      const active = btn.dataset["rib"] === found.id;
      btn.classList.toggle("is-on", active);
      btn.setAttribute("aria-pressed", String(active));
    }
  };
  for (const btn of buttons) {
    const id = btn.dataset["rib"] ?? "";
    btn.addEventListener("pointerenter", () => pick(id));
    btn.addEventListener("focus", () => pick(id));
    btn.addEventListener("click", () => pick(id));
  }
}

export function mountRibbon(el: HTMLElement): void {
  if (!hasWebGL()) return mountTiles(el);
  const tiles = (): void => mountTiles(el);
  void import("./ribbon3d.js").then(({ mountFloating }) => mountFloating(el, tiles)).catch(tiles);
}
