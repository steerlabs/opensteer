import { mountTabs, type Tabs } from "./tabs.js";

export type Pattern = "licenses" | "hybrid" | "switch";
export const PATTERNS: readonly Pattern[] = ["licenses", "hybrid", "switch"];

const LICENSED = ["copilot", "openai", "claude", "gemini"];
const OPEN = ["ollama", "qwen", "deepseek"];
const APPS = ["salesforce", "slack", "excel", "sap", "chrome", "window"];
/** The switch pattern moves one job between these models, in this order. */
export const CYCLE = ["gemini", "claude", "qwen"];
const CYCLE_MS = 2400;
const SVG = "http://www.w3.org/2000/svg";

/** Which nodes carry the light in each pattern. `step` picks the model while switching. */
export function litNodes(pattern: Pattern, step = 0, still = false): Set<string> {
  if (pattern === "licenses") return new Set([...LICENSED, ...APPS]);
  if (pattern === "hybrid") return new Set([...OPEN, "claude", "sap", "excel"]);
  return new Set([...(still ? CYCLE : [CYCLE[step % CYCLE.length]!]), ...APPS]);
}

/** A closed outline through the corners, each corner rounded to at most `radius`. */
export function rounded(points: readonly (readonly [number, number])[], radius: number): string {
  const n = points.length;
  let d = "";
  points.forEach(([x, y], i) => {
    const [px, py] = points[(i + n - 1) % n]!;
    const [nx, ny] = points[(i + 1) % n]!;
    const r = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2);
    const toward = (tx: number, ty: number) => {
      const len = Math.hypot(tx - x, ty - y) || 1;
      return `${x + ((tx - x) / len) * r} ${y + ((ty - y) / len) * r}`;
    };
    d += `${i ? "L" : "M"}${toward(px, py)}Q${x} ${y} ${toward(nx, ny)}`;
  });
  return `${d}Z`;
}

const reducedMotion = () =>
  typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;

export interface Models extends Tabs {
  readonly pattern: () => Pattern;
  /** Advances the switch pattern by one model, as the timer does while the section is in view. */
  readonly advance: () => void;
}

export function mountModels(section: HTMLElement): Models {
  const arch = section.querySelector<HTMLElement>(".arch")!;
  const nodes = [...arch.querySelectorAll<HTMLElement>(".node")];
  const spine = arch.querySelector<HTMLElement>(".arch__spine")!;
  const svg = arch.querySelector<SVGSVGElement>(".arch__wires")!;
  const group = svg.querySelector<SVGGElement>(".wires")!;
  const network = arch.querySelector<HTMLElement>(".arch__network")!;
  const wires = new Map<string, SVGPathElement[]>();
  const sides = [
    nodes.filter((n) => n.closest(".arch__models")),
    nodes.filter((n) => n.closest(".arch__apps")),
  ];
  const openOutline = nodes.filter((n) => OPEN.includes(n.dataset["node"]!));
  let pattern: Pattern = "licenses";
  let step = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let inView = false;
  let paused = false;

  const paint = () => {
    const lit = litNodes(pattern, step, pattern === "switch" && reducedMotion());
    arch.dataset["pattern"] = pattern;
    for (const node of nodes) {
      const on = lit.has(node.dataset["node"]!);
      node.toggleAttribute("data-lit", on);
      node.toggleAttribute("data-dim", !on);
      if (on) node.setAttribute("aria-current", "true");
      else node.removeAttribute("aria-current");
      for (const path of wires.get(node.dataset["node"]!) ?? [])
        path.toggleAttribute("data-lit", on);
    }
  };

  // Cubic wires from each node's inner edge to the spine, fanned across the middle of the spine.
  // Every rect is read before anything is written, so one draw costs one layout, not one per node.
  const draw = () => {
    const box = arch.getBoundingClientRect();
    const s = spine.getBoundingClientRect();
    // Stacked on small screens, the wires are hidden: there is nothing to measure or draw.
    if (!box.width || !s.width || !svg.getBoundingClientRect().width) {
      if (wires.size) group.replaceChildren();
      wires.clear();
      return;
    }
    const rects = new Map(nodes.map((node) => [node, node.getBoundingClientRect()]));
    const open = openOutline.map((el) => el.getBoundingClientRect());

    const paths: SVGPathElement[] = [];
    wires.clear();
    let index = 0;
    sides.forEach((side, sideIndex) => {
      side.forEach((node, i) => {
        const r = rects.get(node)!;
        const fan = s.top + s.height * (0.2 + (0.6 * (i + 0.5)) / side.length) - box.top;
        const fromModel = sideIndex === 0;
        const x1 = (fromModel ? r.right : s.right) - box.left;
        const x2 = (fromModel ? s.left : r.left) - box.left;
        const nodeY = r.top + r.height / 2 - box.top;
        let y1 = fromModel ? nodeY : fan;
        const y2 = fromModel ? fan : nodeY;
        // A perfectly flat wire has no height, and a bounding box gradient would not paint it.
        if (Math.abs(y2 - y1) < 0.5) y1 += 0.5;
        const k = 0.5 * Math.abs(x2 - x1);
        const d = `M${x1} ${y1}C${x1 + k} ${y1} ${x2 - k} ${y2} ${x2} ${y2}`;
        const base = document.createElementNS(SVG, "path");
        base.setAttribute("d", d);
        base.dataset["dir"] = fromModel ? "in" : "out";
        // Every wire runs on a normalised length, so the pulse is the same dot on short and long wires.
        base.setAttribute("pathLength", "100");
        const packet = document.createElementNS(SVG, "path");
        packet.setAttribute("d", d);
        packet.setAttribute("pathLength", "100");
        packet.setAttribute("class", "packet");
        packet.style.animationDelay = `${-index * 0.41}s`;
        paths.push(base, packet);
        wires.set(node.dataset["node"]!, [base, packet]);
        index++;
      });
    });
    // "Your network" hugs the open models and the spine as one rounded L, so it never takes in
    // the licensed cloud models stacked above the open ones.
    const pad = 16;
    const o = {
      left: Math.min(...open.map((r) => r.left)) - box.left - pad,
      top: Math.min(...open.map((r) => r.top)) - box.top - pad,
      bottom: Math.max(...open.map((r) => r.bottom)) - box.top + pad,
    };
    const sp = {
      left: s.left - box.left - pad,
      right: s.right - box.left + pad,
      top: s.top - box.top - pad,
      bottom: s.bottom - box.top + pad,
    };
    const bottom = Math.max(o.bottom, sp.bottom);
    const corners: [number, number][] =
      o.top > sp.top
        ? [
            [o.left, o.top],
            [sp.left, o.top],
            [sp.left, sp.top],
            [sp.right, sp.top],
            [sp.right, bottom],
            [o.left, bottom],
          ]
        : [
            [o.left, sp.top],
            [sp.right, sp.top],
            [sp.right, bottom],
            [o.left, bottom],
          ];
    const outline = document.createElementNS(SVG, "path");
    outline.setAttribute("class", "network");
    outline.setAttribute("d", rounded(corners, 16));
    group.replaceChildren(outline, ...paths);
    Object.assign(network.style, { left: `${o.left + 20}px`, top: `${bottom - 10}px` });
    paint();
  };

  const stop = () => {
    if (timer !== undefined) clearInterval(timer);
    timer = undefined;
  };
  const sync = () => {
    const run = pattern === "switch" && inView && !paused && !reducedMotion();
    if (run && timer === undefined) timer = setInterval(advance, CYCLE_MS);
    if (!run) stop();
  };
  function advance() {
    step = (step + 1) % CYCLE.length;
    paint();
  }

  const tabs = mountTabs(section.querySelector<HTMLElement>(".captabs")!, (index) => {
    pattern = PATTERNS[index]!;
    step = 0;
    stop();
    arch.setAttribute("aria-labelledby", tabs.tabs[index]!.id);
    paint();
    sync();
  });

  section.addEventListener("pointerenter", () => ((paused = true), sync()));
  section.addEventListener("pointerleave", () => ((paused = false), sync()));
  section.addEventListener("focusin", () => ((paused = true), sync()));
  section.addEventListener("focusout", (event) => {
    if (section.contains(event.relatedTarget as Node | null)) return;
    paused = false;
    sync();
  });
  if (typeof matchMedia === "function") {
    matchMedia("(prefers-reduced-motion: reduce)").addEventListener("change", () => {
      paint();
      sync();
    });
  }

  if (typeof IntersectionObserver === "function") {
    new IntersectionObserver(
      ([entry]) => {
        inView = !!entry?.isIntersecting;
        arch.toggleAttribute("data-live", inView);
        sync();
      },
      { threshold: 0.2 },
    ).observe(arch);
  }
  // The observer draws after layout, once per frame, including the first time it observes, and
  // again whenever the diagram resizes. Font loading changes node widths without resizing it.
  if (typeof ResizeObserver === "function") new ResizeObserver(draw).observe(arch);
  else draw();
  void document.fonts?.ready.then(draw);
  paint();
  return { ...tabs, pattern: () => pattern, advance };
}
