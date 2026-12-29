/**
 * Where the desktop window moves, and where it never may.
 *
 * The packaged app is a frameless window that moves by the `app-region` boxes the page declares.
 * Chromium resolves those its own way: every box with a region adds (drag) or cuts (no-drag) its
 * border box, in document order, whatever the stacking, unclipped by scrollers, inherited into
 * every descendant and pseudo-element. A press over a drag region never reaches the page, so a
 * drag region under a control, a dialog or a menu silently takes its clicks (desktop.css, "Moving
 * the window").
 *
 * This resolves the live app's regions as Chromium does, in each of the app's states that can
 * cover a titlebar, and holds them to three rules over the whole window:
 *   - nothing the person can use is under a drag region;
 *   - only a titlebar (a bar along the window's top, or the band a screen or scrim keeps where
 *     the titlebar would be) drags;
 *   - every titlebar drags everywhere but its holes, unless a menu needs the outside press.
 * On a Mac with Electron installed (apps/desktop), the same states run again in a real frameless
 * Electron window, and its draggable-region debugger has to report the regions this resolved:
 * the same boxes, the same region and the same bounds. `OPENSTEER_WINDOW_DRAG_ELECTRON=0` skips
 * that pass, `=1` requires it.
 */
import { createRequire } from "node:module";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import {
  expectThat,
  finishJourney,
  journeyChecks,
  openMockWeb,
  type MockWeb,
} from "./mock-web-journey.js";

const directory = process.env.OPENSTEER_WINDOW_DRAG_EVIDENCE_DIR
  ? path.resolve(process.env.OPENSTEER_WINDOW_DRAG_EVIDENCE_DIR)
  : await mkdtemp("/tmp/opensteer-window-drag-evidence-");
await mkdir(directory, { recursive: true });
const { checks, check, abort } = journeyChecks();
const desktopRoot = path.resolve(import.meta.dirname, "../../desktop");

/** The app's titlebars, and the box each band of a titlebar-less screen or scrim belongs to. */
const bars = "#root :is(.sidebar__header, .topbar, .conv-header, .tab-strip, .place .surface-row)";
const bandOwners =
  ".onboarding, .splash, .setup-frame, .dialog-scrim, .shelf-preview__scrim, .watch-theater, .sidebar-scrim, .dialog--large";
/** What a person presses, types into or picks. A scrim is pressed too, and gives its band away. */
const controls = [
  "a[href]",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "label",
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[role="switch"]',
  '[role="checkbox"]',
  '[role="slider"]',
  '[role="separator"][tabindex]',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"])',
].join(", ");
const scrims = ".dialog-scrim, .shelf-preview__scrim, .sidebar-scrim";

interface Box {
  readonly drag: boolean;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly owner: string;
}

interface Resolved {
  readonly drag: number;
  readonly noDrag: number;
  /** The drag region as Electron builds it: one rect per run of each band of rows. */
  readonly rects: number;
  readonly bounds: string;
  readonly unsupported: readonly string[];
  readonly topLayer: number;
  /** A control under a drag region: the control, where, and the box that drags there. */
  readonly stolen: readonly string[];
  /** A drag region over what is no titlebar. */
  readonly stray: readonly string[];
  /** A titlebar cut where it should drag, by a box that is not one of its own holes. */
  readonly dead: readonly string[];
  /** Each titlebar shown, with how much of it drags. */
  readonly titlebars: readonly {
    readonly bar: string;
    readonly drag: number;
    readonly points: number;
  }[];
  /** Whether the window's top-right corner, inside any titlebar band, moves the window. */
  readonly corner: boolean;
  /** Every box with a region, in the order Electron applies them. */
  readonly boxes: readonly Box[];
}

/**
 * Resolves the window's drag region as Chromium and Electron do (checked against
 * ELECTRON_DEBUG_DRAGGABLE_REGIONS). Every box in Chromium's layout tree whose computed
 * `app-region` is drag or no-drag is a region: an element's own box, its pseudo-elements, the
 * parts a form field draws for itself (its editor, its placeholder), and the anonymous boxes that
 * wrap loose text, which take their container's region. Chromium sends them in tree order, top
 * layer last, each as its unclipped border box snapped to device pixels; Electron keeps the whole
 * points inside each, and unions the drag ones and cuts the no-drag ones in that order. Then this
 * presses points across the window, hit-testing as a press would, against the rules.
 */
function resolveRegions(options: {
  readonly bars: string;
  readonly bandOwners: string;
  readonly controls: string;
  readonly scrims: string;
  readonly step: number;
}): Resolved {
  interface Rect {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  }
  /** How a box sits among its siblings: on its own line, in a line, or out of the flow. */
  type Level = "block" | "inline" | "out";
  /** One of a container's layout children, or loose text an anonymous box may wrap. */
  type Item =
    | {
        readonly kind: "element";
        readonly element: Element;
        readonly style: CSSStyleDeclaration;
        readonly level: Level;
      }
    | {
        readonly kind: "pseudo";
        readonly host: Element;
        readonly which: "::before" | "::after" | "::marker";
        readonly style: CSSStyleDeclaration;
        readonly level: Level;
      }
    | { readonly kind: "text"; readonly node: Node; readonly blank: boolean };

  const boxes: Box[] = [];
  /** The element each box belongs to: its own, its pseudo-element's, or its anonymous box's. */
  const owners: Element[] = [];
  const unsupported: string[] = [];
  const name = (element: Element, pseudo = "") =>
    `${element.tagName.toLowerCase()}${element.id ? `#${element.id}` : ""}${[...element.classList]
      .slice(0, 3)
      .map((value) => `.${value}`)
      .join("")}${pseudo}`;
  const region = (style: CSSStyleDeclaration) => style.getPropertyValue("app-region").trim();
  const hasRegion = (style: CSSStyleDeclaration) =>
    region(style) === "drag" || region(style) === "no-drag";
  const px = (value: string) => Number.parseFloat(value) || 0;
  const scale = devicePixelRatio;
  /** A border box as Electron gets it: snapped to device pixels, then the whole points inside. */
  const snap = (rect: Rect): Rect => {
    const device = (value: number) => Math.round(value * scale * 64) / 64;
    const edges = (start: number, size: number) => {
      const from = Math.round(device(start));
      let to = Math.round(device(start + size));
      // A box too thin to reach a pixel's middle still covers one.
      if (to === from && Math.abs(device(size)) > 4 / 64) to = from + Math.sign(size);
      return [Math.ceil(from / scale), Math.floor(to / scale)] as const;
    };
    const [left, right] = edges(rect.x, rect.width);
    const [top, bottom] = edges(rect.y, rect.height);
    return { x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
  };
  const add = (owner: Element, style: CSSStyleDeclaration, rect: Rect, label: string) => {
    if (!hasRegion(style) || style.visibility !== "visible") return;
    boxes.push({ drag: region(style) === "drag", ...snap(rect), owner: label });
    owners.push(owner);
  };
  const borderBox = (node: Element | Range): Rect => {
    const rect = node.getBoundingClientRect();
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  };
  const levelOf = (style: CSSStyleDeclaration): Level =>
    style.position === "absolute" || style.position === "fixed" || style.float !== "none"
      ? "out"
      : /^(inline|ruby)/u.test(style.display)
        ? "inline"
        : "block";

  /** Replaced elements and form fields lay out none of their children, nor a ::before or ::after. */
  const opaque = (element: Element) =>
    /^(input|textarea|select|img|video|audio|iframe|canvas|object|embed|svg)$/u.test(
      element.localName,
    );
  const summaryOf = (details: HTMLDetailsElement): Element | null =>
    [...details.children].find((child) => child.localName === "summary") ?? null;
  /** A closed <details> lays out only its first <summary>; open, its summary then its contents. */
  const detailsChildren = (details: HTMLDetailsElement): Node[] => {
    const summary = summaryOf(details);
    if (!details.open) return summary ? [summary] : [];
    return summary
      ? [summary, ...[...details.childNodes].filter((node) => node !== summary)]
      : [...details.childNodes];
  };
  const generated = (element: Element, which: "::before" | "::after"): Item | null => {
    const checkable =
      element instanceof HTMLInputElement &&
      (element.type === "checkbox" || element.type === "radio");
    if (opaque(element) && !checkable) return null;
    const style = getComputedStyle(element, which);
    if (style.content === "none" || style.content === "normal" || style.display === "none")
      return null;
    return { kind: "pseudo", host: element, which, style, level: levelOf(style) };
  };
  const marker = (element: Element, style: CSSStyleDeclaration): Item | null => {
    if (!style.display.includes("list-item")) return null;
    if (style.listStyleType === "none" && style.listStyleImage === "none") return null;
    const own = getComputedStyle(element, "::marker");
    if (own.content === "none") return null;
    const level = style.listStylePosition === "inside" ? "inline" : "out";
    return { kind: "pseudo", host: element, which: "::marker", style: own, level };
  };
  /** An element's layout children: its own, and its display: contents children's, in order. */
  const flatten = (element: Element, items: Item[]) => {
    const before = generated(element, "::before");
    if (before) items.push(before);
    if (!opaque(element))
      for (const node of element instanceof HTMLDetailsElement
        ? detailsChildren(element)
        : element.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
          const text = node.textContent ?? "";
          if (text) items.push({ kind: "text", node, blank: !/\S/u.test(text) });
          continue;
        }
        if (!(node instanceof Element)) continue;
        // A line break is text to Chromium, with no box of its own.
        if (node.localName === "br" || node.localName === "wbr") {
          items.push({ kind: "text", node, blank: false });
          continue;
        }
        // Inside an <svg> nothing is a box of its own.
        if (node instanceof SVGElement && !(node instanceof SVGSVGElement)) continue;
        const style = getComputedStyle(node);
        if (style.display === "none") continue;
        if (style.display === "contents") flatten(node, items);
        else items.push({ kind: "element", element: node, style, level: levelOf(style) });
      }
    const after = generated(element, "::after");
    if (after) items.push(after);
  };

  /**
   * A container's children, each run that Chromium wraps in an anonymous box as an array. A flex
   * or grid container wraps each run of loose text; a block wraps each run of inline content
   * once it holds a block, as Blink's tree builder does; an inline wraps each run of blocks.
   */
  const group = (display: string, items: readonly Item[]) => {
    const groups: (Item | Item[])[] = [];
    const wrap = (item: Item) => {
      const last = groups.at(-1);
      if (Array.isArray(last)) last.push(item);
      else groups.push([item]);
    };
    if (/(^|-)(flex|grid|box)$/u.test(display)) {
      for (const item of items)
        if (item.kind !== "text") groups.push(item);
        else if (!item.blank) wrap(item);
      return groups;
    }
    if (display === "inline") {
      for (const item of items)
        if (item.kind !== "text" && item.level === "block") wrap(item);
        else if (!(item.kind === "text" && item.blank && Array.isArray(groups.at(-1))))
          groups.push(item);
      return groups;
    }
    let inline = true;
    let previous: Item | undefined;
    for (const item of items) {
      const level: Level = item.kind === "text" ? "inline" : item.level;
      // Blank text is laid out only after inline content, where it is a space between words.
      const afterInline = previous?.kind === "text" || previous?.level === "inline";
      if (item.kind === "text" && item.blank && !afterInline) continue;
      if (level !== "out") previous = item;
      if (inline) {
        if (level === "block") {
          inline = false;
          if (
            groups.some(
              (entry) =>
                !Array.isArray(entry) && (entry.kind === "text" || entry.level === "inline"),
            )
          )
            groups.push(groups.splice(0) as Item[]);
        }
        groups.push(item);
      } else if (level === "block") groups.push(item);
      else if (Array.isArray(groups.at(-1)) || level === "inline") wrap(item);
      else groups.push(item);
    }
    return groups;
  };
  /** Where an anonymous box lies: around its run, across its block's content box. */
  const anonymous = (
    style: CSSStyleDeclaration,
    rect: Rect,
    run: readonly Item[],
    flex: boolean,
  ) => {
    const edges = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
    for (const item of run) {
      if (item.kind === "pseudo") continue;
      const range = document.createRange();
      if (item.kind === "text") range.selectNode(item.node);
      const box = borderBox(item.kind === "element" ? item.element : range);
      if (box.width === 0 && box.height === 0) continue;
      edges.left = Math.min(edges.left, box.x);
      edges.top = Math.min(edges.top, box.y);
      edges.right = Math.max(edges.right, box.x + box.width);
      edges.bottom = Math.max(edges.bottom, box.y + box.height);
    }
    if (edges.right < edges.left) return { x: rect.x, y: rect.y, width: 0, height: 0 };
    const height = edges.bottom - edges.top;
    if (flex) return { x: edges.left, y: edges.top, width: edges.right - edges.left, height };
    const left = rect.x + px(style.borderLeftWidth) + px(style.paddingLeft);
    const right = rect.x + rect.width - px(style.borderRightWidth) - px(style.paddingRight);
    return { x: left, y: edges.top, width: right - left, height };
  };

  /** The parts a form field draws itself, in its user-agent shadow tree, each with its region. */
  const parts = (element: Element, style: CSSStyleDeclaration) => {
    const placeholder = (field: HTMLInputElement | HTMLTextAreaElement) =>
      field.hasAttribute("placeholder") && field.value === "" ? 1 : 0;
    if (element instanceof HTMLTextAreaElement) return 2 + placeholder(element);
    if (element instanceof HTMLSelectElement)
      return element.multiple || element.size > 1 ? null : 1;
    if (element instanceof HTMLInputElement) {
      const editor = { text: 1, email: 1, url: 1, tel: 1, password: 1, search: 4, number: 4 }[
        element.type
      ];
      if (editor) return editor + placeholder(element);
      return element.type === "checkbox" || element.type === "radio" ? 0 : null;
    }
    if (element instanceof HTMLImageElement && element.complete && element.naturalWidth === 0)
      return null;
    if (element instanceof HTMLDetailsElement)
      return region(style) === "drag" || !summaryOf(element) ? null : element.open ? 1 : 0;
    if (/^(video|audio)$/u.test(element.localName) || style.display.includes("table")) return null;
    return 0;
  };

  const pseudoBox = (item: Extract<Item, { kind: "pseudo" }>, host: Rect) => {
    const { style } = item;
    if (!hasRegion(style)) return;
    const label = name(item.host, item.which);
    if (style.position !== "fixed" && style.position !== "absolute") {
      // In the flow it lies in its host's box: with its host's region it changes nothing there.
      if (item.which === "::marker" || region(style) === region(getComputedStyle(item.host)))
        add(item.host, style, host, label);
      else unsupported.push(label);
      return;
    }
    const establishes = (block: Element) => {
      const own = getComputedStyle(block);
      return (
        (style.position === "absolute" && own.position !== "static") ||
        own.transform !== "none" ||
        own.translate !== "none" ||
        own.filter !== "none" ||
        own.backdropFilter !== "none" ||
        own.perspective !== "none" ||
        own.containerType !== "normal" ||
        /transform|filter|perspective/u.test(own.willChange) ||
        /paint|layout|strict|content/u.test(own.contain)
      );
    };
    let block: Element | null = item.host;
    while (block && !establishes(block)) block = block.parentElement;
    let origin = { x: 0, y: 0 };
    if (block) {
      const rect = block.getBoundingClientRect();
      const blockStyle = getComputedStyle(block);
      origin = {
        x: rect.left + px(blockStyle.borderLeftWidth) - block.scrollLeft,
        y: rect.top + px(blockStyle.borderTopWidth) - block.scrollTop,
      };
    }
    const matrix = style.transform === "none" ? null : new DOMMatrixReadOnly(style.transform);
    const moved = matrix && (matrix.a !== 1 || matrix.b !== 0 || matrix.c !== 0 || matrix.d !== 1);
    if (moved || (matrix && !matrix.is2D) || /%/u.test(style.translate)) {
      unsupported.push(`${label} (transformed)`);
      return;
    }
    const [shiftX = "0", shiftY = "0"] =
      style.translate === "none" ? [] : style.translate.split(" ");
    add(
      item.host,
      style,
      {
        x: origin.x + px(style.left) + (matrix?.e ?? 0) + px(shiftX),
        y: origin.y + px(style.top) + (matrix?.f ?? 0) + px(shiftY),
        width: px(style.width),
        height: px(style.height),
      },
      label,
    );
  };

  const visit = (element: Element, style: CSSStyleDeclaration) => {
    const rect = borderBox(element);
    add(element, style, rect, name(element));
    const count = parts(element, style);
    if (count === null) {
      if (hasRegion(style)) unsupported.push(`${name(element)} (draws parts of its own)`);
    } else
      for (let index = 0; index < count; index += 1)
        add(element, style, rect, `${name(element)} (part)`);
    const items: Item[] = [];
    const own = marker(element, style);
    if (own) items.push(own);
    flatten(element, items);
    const flex = /(^|-)(flex|grid|box)$/u.test(style.display);
    const emit = (item: Item) => {
      if (item.kind === "element") visit(item.element, item.style);
      else if (item.kind === "pseudo") pseudoBox(item, rect);
    };
    for (const entry of group(style.display, items))
      if (Array.isArray(entry)) {
        add(element, style, anonymous(style, rect, entry, flex), `${name(element)} (anonymous)`);
        entry.forEach(emit);
      } else emit(entry);
  };
  visit(document.documentElement, getComputedStyle(document.documentElement));
  const topLayer = document.querySelectorAll(":modal, :popover-open").length;

  // The last box over each pixel, on a grid over the window and whatever drags beyond it: a
  // no-drag box only matters where something drags.
  const dragging = boxes.filter((box) => box.drag);
  const left = Math.min(0, ...dragging.map((box) => box.x));
  const top = Math.min(0, ...dragging.map((box) => box.y));
  const right = Math.max(innerWidth, ...dragging.map((box) => box.x + box.width));
  const bottom = Math.max(innerHeight, ...dragging.map((box) => box.y + box.height));
  const width = right - left;
  const grid = new Int32Array(width * (bottom - top)).fill(-1);
  boxes.forEach((box, index) => {
    const x0 = Math.max(box.x, left) - left;
    const x1 = Math.min(box.x + box.width, right) - left;
    if (x1 <= x0) return;
    const y1 = Math.min(box.y + box.height, bottom) - top;
    for (let y = Math.max(box.y, top) - top; y < y1; y += 1)
      grid.fill(index, y * width + x0, y * width + x1);
  });
  const last = (x: number, y: number) =>
    grid[(Math.floor(y) - top) * width + (Math.floor(x) - left)] ?? -1;
  const dragsAt = (index: number) => index >= 0 && boxes[index]!.drag;

  let rects = 0;
  let previous = "";
  let bounds = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (let y = 0; y < bottom - top; y += 1) {
    const runs: number[] = [];
    let before = false;
    for (let x = 0; x < width; x += 1) {
      const on = dragsAt(grid[y * width + x]!);
      if (on !== before) runs.push(x);
      before = on;
    }
    if (runs.length % 2) runs.push(width);
    const key = runs.join(",");
    if (key !== previous && runs.length) rects += runs.length / 2;
    previous = key;
    if (runs.length)
      bounds = {
        left: Math.min(bounds.left, runs[0]! + left),
        top: Math.min(bounds.top, y + top),
        right: Math.max(bounds.right, runs.at(-1)! + left),
        bottom: Math.max(bounds.bottom, y + top + 1),
      };
  }

  // The rules, pressed at points across the window. The first point of each finding is kept.
  const stolen = new Map<string, string>();
  const stray = new Map<string, string>();
  const at = (x: number, y: number) => `${Math.round(x)},${Math.round(y)}`;
  const titlebarHeight =
    px(getComputedStyle(document.documentElement).getPropertyValue("--desktop-titlebar-height")) ||
    52;
  // A drag box is a titlebar's own, or the band a screen or scrim keeps where the titlebar is.
  boxes.forEach((box, index) => {
    const owner = owners[index]!;
    const band = box.owner.endsWith("::before") || box.owner.endsWith("::after");
    const titlebar = band
      ? owner.matches(options.bandOwners) && box.y <= 0 && box.height <= titlebarHeight + 1
      : owner.matches(options.bars);
    if (box.drag && !titlebar) stray.set(box.owner, `${box.owner} drags, and is no titlebar`);
  });
  for (let y = options.step / 2; y < innerHeight; y += options.step)
    for (let x = options.step / 2; x < innerWidth; x += options.step) {
      const index = last(x, y);
      if (!dragsAt(index)) continue;
      const hit = document.elementFromPoint(x, y);
      if (!hit) continue;
      const by = boxes[index]!.owner;
      // Electron keeps only the whole points inside a box, so a hole edged between two points
      // gives up the point along that edge to whatever lies under it. Only a press further in
      // than that is held to the rules.
      const within = (element: Element) => {
        const rect = element.getBoundingClientRect();
        return x >= rect.left + 1 && x < rect.right - 1 && y >= rect.top + 1 && y < rect.bottom - 1;
      };
      const control = hit.closest(options.controls);
      if (
        control &&
        !control.matches(options.scrims) &&
        within(control) &&
        !stolen.has(name(control))
      )
        stolen.set(name(control), `${name(control)} at ${at(x, y)}, under ${by}`);
      // The press lands on the titlebar, or on the frame it is drawn in (its own corner or
      // border, where its rectangle meets a rounded sheet), and not on something else drawn
      // over it that leaves it its region.
      const owner = owners[index]!;
      if (
        !owner.contains(hit) &&
        !hit.contains(owner) &&
        within(hit) &&
        !stray.has(`${name(hit)} ${by}`)
      )
        stray.set(`${name(hit)} ${by}`, `${name(hit)} at ${at(x, y)}, over ${by}`);
    }

  const dead = new Map<string, string>();
  const titlebars = [...document.querySelectorAll(options.bars)]
    .filter((bar) => !bar.closest("[inert]"))
    .flatMap((bar) => {
      const rect = bar.getBoundingClientRect();
      const box = {
        left: Math.max(0, rect.left),
        top: Math.max(0, rect.top),
        right: Math.min(innerWidth, rect.right),
        bottom: Math.min(innerHeight, rect.bottom),
      };
      if (box.right - box.left < 1 || box.bottom - box.top < 1) return [];
      let points = 0;
      let dragging = 0;
      const step = Math.max(2, options.step / 2);
      for (let y = box.top + step / 2; y < box.bottom; y += step)
        for (let x = box.left + step / 2; x < box.right; x += step) {
          const hit = document.elementFromPoint(x, y);
          if (!hit || !bar.contains(hit) || hit.closest(options.controls)) continue;
          points += 1;
          const index = last(x, y);
          if (dragsAt(index)) {
            dragging += 1;
            continue;
          }
          // Cut by one of its own holes, a control whose rounded corner this press missed, or
          // by a hole the bar's own content declares: the bar's to cut. Anything else is not.
          if (index >= 0 && bar.contains(owners[index]!)) continue;
          const by = index >= 0 ? boxes[index]!.owner : "nothing";
          if (!dead.has(`${name(bar)} ${by}`))
            dead.set(`${name(bar)} ${by}`, `${name(bar)} at ${at(x, y)}, cut by ${by}`);
        }
      return [{ bar: name(bar), drag: dragging, points }];
    });

  return {
    drag: boxes.filter((box) => box.drag).length,
    noDrag: boxes.filter((box) => !box.drag).length,
    rects,
    bounds:
      bounds.right > bounds.left
        ? `${bounds.left},${bounds.top} ${bounds.right - bounds.left}x${bounds.bottom - bounds.top}`
        : "0,0 0x0",
    unsupported,
    topLayer,
    stolen: [...stolen.values()],
    stray: [...stray.values()],
    dead: [...dead.values()],
    titlebars,
    corner: dragsAt(last(innerWidth - 24, 12)),
    boxes,
  };
}

interface Window {
  readonly page: Page;
  resize(width: number, height: number): Promise<void>;
}

interface Scenario {
  readonly name: string;
  /** The titlebars it shows, each of which has to drag. */
  readonly titlebars: readonly string[];
  /** A floating menu takes the first press on a titlebar. */
  readonly menu?: boolean;
  /** Whether a band (a screen's or a scrim's) keeps the window's top-right corner dragging. */
  readonly band?: boolean;
  readonly open: (window: Window, origin: string) => Promise<void>;
}

const wide = { width: 1440, height: 900 };

async function load(window: Window, url: string) {
  await window.resize(wide.width, wide.height);
  // Each state starts from a fresh app: what the last one put away is forgotten before it boots.
  await window.page.evaluate(() => {
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {
      // Not on the app's origin yet: there is nothing of it to forget.
    }
  });
  await window.page.goto(url);
  await window.page.evaluate(() => {
    Reflect.set(globalThis, "__name", (value: unknown) => value);
    // The packaged app's window chrome, as initializeDesktopWindowChrome marks it on a Mac.
    document.documentElement.classList.add("electron-shell", "electron-shell--macos");
  });
}

async function openWork(window: Window, origin: string) {
  await load(window, origin);
  const tab = window.page.locator('.side-tab[data-kind="page"]').first();
  await tab.waitFor();
  await tab.locator(".side-tab__main").click();
  await window.page.locator(".workspace--work .place .surface-row").waitFor();
}

/** Settings, as a signed-in person opens it: from their account menu at the sidebar's foot. */
async function openSettings(page: Page) {
  await page.locator(".sidebar__me[aria-haspopup='menu']").click();
  await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
}

/** Settings' Devices, with Also signed in opened by one press. */
async function openDevicesDetails(
  window: Window,
  origin: string,
  size: { readonly width: number; readonly height: number },
) {
  await load(window, `${origin}/settings/devices`);
  await window.resize(size.width, size.height);
  const details = window.page.locator(".dialog--large details.agent-options").first();
  await details.waitFor();
  const startedClosed = await details.evaluate((el) => !(el as HTMLDetailsElement).open);
  if (!startedClosed) throw new Error("details.agent-options did not start closed");
  await details.locator("summary").first().click();
  const opened = await details.evaluate((el) => (el as HTMLDetailsElement).open);
  if (!opened) throw new Error("one press on details.agent-options did not open it");
}

/** Settings' Devices, and the dialog that adds one, drawn inside Settings. */
async function openAddDevice(
  window: Window,
  origin: string,
  size: { readonly width: number; readonly height: number },
) {
  await load(window, `${origin}/settings/devices`);
  await window.resize(size.width, size.height);
  await window.page.locator(".dialog--large .devices__add button").click();
  await window.page.locator(".dialog--large .dialog-layer [role='dialog']").waitFor();
}

async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    // Every entrance and slide that ends; a spinner never does.
    await Promise.all(
      document
        .getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined)),
    );
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}

async function openWorkMenu(window: Window, origin: string) {
  await openWork(window, origin);
  await window.page
    .locator(".side-tab[data-kind=page] .side-tab__main")
    .first()
    .click({ button: "right" });
  await window.page.locator("body > .popover").first().waitFor();
}

const scenarios: readonly Scenario[] = [
  {
    name: "work: the place beside the conversation",
    titlebars: [".sidebar__header", ".place .surface-row", ".conv-header"],
    open: openWork,
  },
  {
    name: "a menu open over the sidebar",
    titlebars: [],
    menu: true,
    open: openWorkMenu,
  },
  {
    name: "a titlebar press dismisses the menu and restores dragging",
    titlebars: [".sidebar__header", ".place .surface-row", ".conv-header"],
    async open(window, origin) {
      await openWorkMenu(window, origin);
      const { page } = window;
      const point = await page.locator(".conv-header").evaluate((bar, controls) => {
        const rect = bar.getBoundingClientRect();
        const y = rect.top + rect.height / 2;
        for (let x = rect.left + 5; x < rect.right; x += 5) {
          const hit = document.elementFromPoint(x, y);
          if (hit && bar.contains(hit) && !hit.closest(controls)) return { x, y };
        }
        throw new Error("No blank titlebar space");
      }, controls);
      await page.mouse.click(point.x, point.y);
      await page.locator("body > .popover").waitFor({ state: "detached" });
    },
  },
  {
    name: "Settings over the window",
    titlebars: [],
    band: true,
    async open(window, origin) {
      await openWork(window, origin);
      await openSettings(window.page);
      await window.page.locator(".dialog--large").waitFor();
    },
  },
  {
    name: "Settings filling a narrow window",
    titlebars: [],
    band: true,
    async open(window, origin) {
      await openWork(window, origin);
      await window.resize(860, 760);
      await window.page
        .getByRole("button", { name: /^Open (sidebar|navigation)/u })
        .first()
        .click();
      await window.page.locator(".sidebar--open").waitFor();
      await openSettings(window.page);
      await window.page.locator(".dialog--large").waitFor();
    },
  },
  {
    name: "Settings Devices over the window: Also signed in opens",
    titlebars: [],
    band: true,
    open: (window, origin) => openDevicesDetails(window, origin, wide),
  },
  {
    name: "Settings Devices filling a narrow window: Also signed in opens",
    titlebars: [],
    band: true,
    open: (window, origin) => openDevicesDetails(window, origin, { width: 860, height: 760 }),
  },
  {
    name: "a dialog opened from Settings",
    titlebars: [],
    band: true,
    open: (window, origin) => openAddDevice(window, origin, wide),
  },
  {
    // Short enough that the dialog reaches up into the band Settings keeps at the window's top.
    name: "a dialog opened from Settings filling a short, narrow window",
    titlebars: [],
    band: true,
    open: (window, origin) => openAddDevice(window, origin, { width: 860, height: 340 }),
  },
  {
    name: "the drawer over a narrow window",
    titlebars: [".sidebar__header"],
    band: true,
    async open(window, origin) {
      await openWork(window, origin);
      await window.resize(1000, 760);
      await window.page
        .getByRole("button", { name: /^Open (sidebar|navigation)/u })
        .first()
        .click();
      await window.page.locator(".sidebar--open").waitFor();
    },
  },
  {
    name: "the sidebar put away: the tabs are the titlebar",
    titlebars: [".tab-strip", ".place .surface-row", ".conv-header"],
    async open(window, origin) {
      await openWork(window, origin);
      await window.page.getByRole("button", { name: "Collapse sidebar", exact: true }).click();
      await window.page.locator(".tab-strip").waitFor();
    },
  },
  {
    name: "talk: the conversation as the sheet",
    titlebars: [".sidebar__header", ".conv-header"],
    async open(window, origin) {
      await load(window, origin);
      await window.page.locator(".side-task[data-thread-id] .side-task__main").first().click();
      await window.page.locator(".workspace--talk .conv-header").waitFor();
    },
  },
  {
    name: "setting up, before the shell",
    titlebars: [],
    band: true,
    async open(window, origin) {
      await load(window, `${origin}/?mock-desktop=new-mac`);
      await window.page.locator(".onboarding, .setup-frame").first().waitFor();
    },
  },
];

async function resolve(page: Page): Promise<Resolved> {
  await settle(page);
  return page.evaluate(resolveRegions, { bars, bandOwners, controls, scrims, step: 6 });
}

function judge(scenario: Scenario, resolved: Resolved) {
  const observed = { ...resolved } as Record<string, unknown>;
  expectThat(observed, resolved.unsupported.length === 0, "a pseudo-element region with no band");
  expectThat(observed, resolved.topLayer === 0, "a top-layer element: its ::backdrop covers all");
  expectThat(observed, resolved.stolen.length === 0, "a control is under a drag region");
  expectThat(observed, resolved.stray.length === 0, "a drag region outside a titlebar");
  if (scenario.menu) {
    expectThat(observed, resolved.drag === 0, "a titlebar steals the menu's outside press");
    return;
  }
  expectThat(observed, resolved.dead.length === 0, "a titlebar does not drag where it should");
  for (const titlebar of scenario.titlebars)
    expectThat(
      observed,
      resolved.titlebars.some(
        ({ bar, drag }) => bar.includes(titlebar.split(" ").at(-1)!) && drag > 0,
      ),
      `${titlebar} is not shown dragging`,
    );
  expectThat(observed, resolved.drag > 0, "nothing moves the window");
  if (scenario.band) expectThat(observed, resolved.corner, "no band where the titlebar would be");
}

async function shot(page: Page, file: string) {
  await page.screenshot({ path: path.join(directory, file), animations: "disabled" });
}

const slug = (text: string) => text.replace(/[^a-z0-9]+/giu, "-").toLowerCase();

/** Mirror desktopWindowChromeOptions("darwin") on the mock web, without network access. */
const electronMain = `
const { app, BrowserWindow, session } = require("electron");
const origin = process.env.OPENSTEER_WINDOW_DRAG_ORIGIN;
app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    const local = details.url.startsWith(origin) || /^(data|blob|devtools|chrome):/u.test(details.url);
    callback({ cancel: !local });
  });
  const window = new BrowserWindow({
    width: ${wide.width},
    height: ${wide.height},
    useContentSize: true,
    titleBarStyle: "hiddenInset",
    trafficLightPosition: { x: 16, y: 18 },
    show: false,
  });
  // Shown, so the window has regions, but never seen.
  window.setOpacity(0);
  window.showInactive();
  void window.loadURL(origin);
});
app.on("window-all-closed", () => app.quit());
`;

let web: MockWeb | undefined;
let electron: ElectronApplication | undefined;
const electronResults: Record<string, unknown>[] = [];
try {
  web = await openMockWeb("opensteer-window-drag");
  const origin = web.origin;
  const context = await web.browser.newContext({ viewport: wide });
  context.setDefaultTimeout(8000);
  await context.route(
    (url) => url.origin !== origin,
    (route) => route.fulfill({ body: "", status: 204 }),
  );
  await context.addInitScript("globalThis.__name = (value) => value;");
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const chromium: Window = {
    page,
    resize: (width, height) => page.setViewportSize({ width, height }),
  };
  for (const scenario of scenarios)
    await check(scenario.name, async () => {
      await scenario.open(chromium, origin);
      const resolved = await resolve(page);
      await shot(page, `${slug(scenario.name)}.png`);
      judge(scenario, resolved);
      return { ...resolved };
    });
  await check("no page errors", async () => {
    expectThat({ errors }, errors.length === 0, "the page threw");
    return { errors };
  });

  const executable = electronExecutable();
  if (executable) {
    const lines: string[] = [];
    const main = path.join(directory, "electron-window.cjs");
    await writeFile(main, electronMain);
    electron = await _electron.launch({
      executablePath: executable,
      args: [main],
      env: {
        ...process.env,
        ELECTRON_ENABLE_LOGGING: "1",
        ELECTRON_DEBUG_DRAGGABLE_REGIONS: "1",
        OPENSTEER_WINDOW_DRAG_ORIGIN: origin,
      },
    });
    electron.process().stderr?.on("data", (data: Buffer) => {
      for (const line of String(data).split("\n"))
        if (line.includes("renderer sent")) lines.push(line);
    });
    const window = await electron.firstWindow();
    window.setDefaultTimeout(8000);
    const app = electron;
    const framed: Window = {
      page: window,
      async resize(width, height) {
        await app.evaluate(
          ({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0]?.setContentSize(...size),
          [width, height] as [number, number],
        );
        await window.waitForFunction(
          (size) => innerWidth === size[0] && innerHeight === size[1],
          [width, height],
        );
      },
    };
    for (const scenario of scenarios)
      await check(`Electron: ${scenario.name}`, async () => {
        const before = lines.length;
        await scenario.open(framed, origin);
        const resolved = await resolve(window);
        judge(scenario, resolved);
        // The debugger reports each update; the last one, once it stops changing, is the window's.
        const reported = await settledReport(lines, before);
        const observed = { model: pick(resolved), electron: reported };
        electronResults.push({ scenario: scenario.name, ...observed });
        expectThat(observed, reported !== null, "Electron reported no regions");
        expectThat(
          observed,
          reported!.drag === resolved.drag && reported!.noDrag === resolved.noDrag,
          "Electron's boxes are not the ones resolved here",
        );
        expectThat(observed, reported!.bounds === resolved.bounds, "Electron's drag bounds differ");
        expectThat(observed, reported!.rects === resolved.rects, "Electron's drag region differs");
        return observed;
      });
  } else
    await check("Electron: skipped", async () => ({
      reason:
        process.env.OPENSTEER_WINDOW_DRAG_ELECTRON === "0"
          ? "OPENSTEER_WINDOW_DRAG_ELECTRON=0"
          : "not a Mac, or Electron is not installed in apps/desktop",
    }));
} catch (error) {
  abort(error);
} finally {
  await electron?.close().catch(() => undefined);
  await web?.close();
}
await finishJourney(directory, checks, { electron: electronResults });

function pick(resolved: Resolved) {
  const { drag, noDrag, rects, bounds } = resolved;
  return { drag, noDrag, rects, bounds };
}

/** The draggable-region debugger's last report for this state, once a second passes without one. */
async function settledReport(lines: string[], before: number) {
  let seen = lines.length;
  let quiet = 0;
  for (let waited = 0; waited < 8000; waited += 250) {
    if (lines.length > before && quiet >= 1000) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
    quiet = lines.length === seen ? quiet + 250 : 0;
    seen = lines.length;
  }
  if (lines.length <= before) return null;
  const last = lines.at(-1);
  const match = last
    ? /renderer sent (\d+) region\(s\) \((\d+) drag, (\d+) no-drag\); hit-test region computed in [\d.]+ us: (\d+) rect\(s\), bounds (-?\d+),(-?\d+) (\d+)x(\d+)/u.exec(
        last,
      )
    : null;
  if (!match) return null;
  return {
    drag: Number(match[2]),
    noDrag: Number(match[3]),
    rects: Number(match[4]),
    bounds: `${match[5]},${match[6]} ${match[7]}x${match[8]}`,
  };
}

/** The Electron apps/desktop runs, on a Mac, unless this pass is turned off. */
function electronExecutable(): string | null {
  const wanted = process.env.OPENSTEER_WINDOW_DRAG_ELECTRON;
  if (wanted === "0") return null;
  try {
    const found = createRequire(path.join(desktopRoot, "package.json"))("electron") as string;
    if (process.platform === "darwin" || wanted === "1") return found;
  } catch (error) {
    if (wanted === "1") throw error;
  }
  return null;
}
