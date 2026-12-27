import { parse } from "@babel/parser";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

/**
 * How the desktop window moves ("Moving the window", desktop.css). Chromium resolves `app-region`
 * per box, in document order, inherited and whatever the stacking, so a drag region in the wrong
 * place keeps clicks from whatever is drawn over it. These hold the stylesheets and the layers to
 * the rules that make that impossible: only titlebars drag, nothing inherits a region, and every
 * layer over the window is drawn after the app. window-drag-journey.ts checks the live app.
 */

const sourceRoot = fileURLToPath(new URL("..", import.meta.url));
const files = readdirSync(sourceRoot, { recursive: true, encoding: "utf8" });

interface Declaration {
  readonly file: string;
  /** Every enclosing prelude, outermost first: at-rules, then the rule's selector. */
  readonly context: readonly string[];
  readonly property: string;
  readonly value: string;
}

/** Every declaration in the app's stylesheets, with the selectors and at-rules around it. */
const declarations: readonly Declaration[] = files
  .filter((file) => file.endsWith(".css"))
  .flatMap((file) => declarationsOf(file, readFileSync(join(sourceRoot, file), "utf8")));

function declarationsOf(file: string, source: string): Declaration[] {
  const css = source.replace(/\/\*[\s\S]*?\*\//g, "");
  const found: Declaration[] = [];
  const context: string[] = [];
  let buffer = "";
  for (const char of css) {
    if (char === "{") {
      context.push(normal(buffer));
      buffer = "";
    } else if (char === "}") {
      declare(buffer);
      buffer = "";
      context.pop();
    } else if (char === ";") {
      declare(buffer);
      buffer = "";
    } else buffer += char;
  }
  return found;

  function declare(text: string) {
    const match = /^\s*([\w-]+)\s*:\s*([\s\S]*?)\s*$/.exec(text);
    if (match && context.length > 0)
      found.push({
        file,
        context: [...context],
        property: match[1]!.toLowerCase(),
        value: normal(match[2]!),
      });
  }
}

/** One spelling for a selector, whatever the formatter did to its whitespace. */
function normal(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\(\s+/g, "(")
    .replace(/\s+\)/g, ")")
    .replace(/,\s*/g, ", ")
    .trim();
}

const where = (declaration: Declaration) =>
  `${declaration.file}: ${declaration.context.join(" { ")}`;

const regions = declarations.filter(({ property }) => /^(-webkit-)?app-region$/.test(property));

/**
 * Everything that moves a window, each a titlebar. Adding to this list is adding a titlebar:
 * its controls have to be holes in it, and nothing may be drawn over it from earlier in the
 * document.
 */
const titlebars = new Set([
  // The bars along the main window's top edge, standing down under an open drawer or sign-in.
  "html.electron-shell #root :is(.sidebar__header, .topbar, .conv-header, .tab-strip, .place .surface-row)",
  // Where a screen or a scrim with no bar of its own covers the window's titlebar.
  "html.electron-shell :is(.onboarding, .splash, .setup-frame):not(.app-shell *)::before, html.electron-shell :is(.dialog-scrim, .shelf-preview__scrim, .watch-theater, .sidebar-scrim)::before",
  "@media (max-width: 900px) { html.electron-shell .dialog--large:not(:has(.dialog-layer))::after",
  // Panel windows with no titlebar of their own: the card is the whole window.
  ".permission-guide",
  ".point-window .point-card",
]);

describe("the window's drag regions", () => {
  test("only titlebars move the window", () => {
    const drags = regions
      .filter(({ value }) => value === "drag")
      .map(({ context }) => context.join(" { "));
    expect(drags.filter((context) => !titlebars.has(context))).toEqual([]);
    expect(new Set(drags)).toEqual(titlebars);
  });

  test("a region is spelled one way, and `none` is never declared", () => {
    // Chromium reads every declared value but `drag` as no-drag: `none` cuts a hole. Declaring
    // no region is `initial`.
    expect(
      regions
        .filter(
          ({ property, value }) =>
            property !== "app-region" || !/^(drag|no-drag|initial)( !important)?$/.test(value),
        )
        .map(
          (declaration) => `${where(declaration)} { ${declaration.property}: ${declaration.value}`,
        ),
    ).toEqual([]);
  });

  test("nothing in the app inherits a region", () => {
    expect(
      regions.filter(
        ({ context, value }) =>
          value === "initial" &&
          context.join(" { ") ===
            ":where(#root *), :where(#root *)::before, :where(#root *)::after",
      ),
    ).toHaveLength(1);
    // Only one thing outranks every declaration: nothing inert is a region.
    expect(regions.filter(({ value }) => /!important/.test(value)).map(where)).toEqual([
      "styles/desktop.css: :where([inert], [inert] *), :where([inert], [inert] *)::before, :where([inert], [inert] *)::after",
    ]);
    expect(regions.find(({ value }) => /!important/.test(value))?.value).toBe("initial !important");
  });

  test("everything over the window is a hole", () => {
    const holes = new Set(
      regions.filter(({ value }) => value === "no-drag").map(({ context }) => context.join(" { ")),
    );
    expect(holes).toContain(
      "html.electron-shell body > :where(:not(#root)), html.electron-shell body > :where(:not(#root)) *, html.electron-shell body > :where(:not(#root)) *::before, html.electron-shell body > :where(:not(#root)) *::after",
    );
    expect(holes).toContain(
      'html.electron-shell #root :is([role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .sidebar--open)',
    );
    expect(holes).toContain(
      "html.electron-shell #root .seam, html.electron-shell #root .seam::before",
    );
  });
});

describe("layers over the window", () => {
  const sources = files
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => ({ file, text: readFileSync(join(sourceRoot, file), "utf8") }));

  test("are drawn after the app through WindowLayer, never portaled to the body by hand", () => {
    const portals = sources.flatMap(({ file, text }) =>
      [...text.matchAll(/createPortal\(/g)].map((match) => ({
        file,
        target: argumentsOf(text, match.index + match[0].length).at(-1) ?? "",
      })),
    );
    expect(
      portals
        .filter(
          ({ file, target }) => /document\.body/.test(target) && !file.endsWith("window-layer.tsx"),
        )
        .map(({ file }) => file),
    ).toEqual([]);
    expect(portals.filter(({ target }) => /document\.body/.test(target))).toHaveLength(1);
  });

  /**
   * A fixed box floats over the window. One that is not drawn through WindowLayer comes earlier in
   * the document than a titlebar it can cover, and loses its clicks to it, unless it is one of
   * these.
   */
  const drawnInTheApp: Record<string, string> = {
    // The narrow window's drawer and its scrim: the page beneath them is inert while they show,
    // and its titlebars stand down with it.
    sidebar: "the drawer",
    "sidebar-scrim": "the drawer's scrim",
    // The voice cursor's glide is a picture the pointer passes through.
    "voice-glide": "a picture",
    // So is the window's last one while Opensteer switches computers, put at the document's end.
    "still-window": "a picture",
    // An open visual stays where it is in the document, since a frame that moves reloads. The
    // titlebars stand down with it (visuals.css).
    "transcript-visual__layer--open": "in the browser's top layer",
  };

  test("every fixed layer is drawn through WindowLayer", () => {
    const fixed = new Set(
      declarations
        .filter(({ property, value }) => property === "position" && value === "fixed")
        .flatMap(({ context }) => selectorsOf(context.at(-1)!))
        // A pseudo-element is no layer of its own: it is drawn where its element is.
        .filter((selector) => !/::(before|after)$/.test(selector))
        // The class of the box the rule positions: the selector's last compound.
        .map((selector) => /\.([\w-]+)[^\s>+~]*$/.exec(selector)?.[1])
        .filter((name): name is string => name !== undefined),
    );
    // The layers this has to find, so a change in how it reads them cannot pass it empty.
    for (const layer of [
      "dialog-layer",
      "file-viewer-layer",
      "piece-peek",
      "popover",
      "row-tip",
      "shelf-preview",
      "pop-ups",
      "watch-theater",
    ])
      expect(fixed).toContain(layer);
    const outside = [...fixed]
      .filter((name) => !(name in drawnInTheApp))
      .flatMap((name) => {
        const drawers = sources.filter(({ text }) =>
          new RegExp(`className=[^>]*["'\`\\s]${name}["'\`\\s]`).test(text),
        );
        expect(drawers.length, `${name} is drawn somewhere`).toBeGreaterThan(0);
        return drawers.flatMap(({ file, text }) =>
          unwrapped(text, name).map((line) => `${name}: ${file}:${line}`),
        );
      });
    expect(outside).toEqual([]);
  });

  test("finds a layer drawn outside WindowLayer, however it is reached", () => {
    const layer = `className="pop-ups"`;
    expect(
      unwrapped(`const a = () => <WindowLayer><div ${layer} /></WindowLayer>;`, "pop-ups"),
    ).toEqual([]);
    expect(unwrapped(`const a = () => <section><div ${layer} /></section>;`, "pop-ups")).toEqual([
      1,
    ]);
    // Through a component, or a value, every use of which is inside one.
    const through = `function Layer() { return <div ${layer} />; }
      function Shown() { const layer = <Layer />; return <WindowLayer inPlace={false}>{layer}</WindowLayer>; }`;
    expect(unwrapped(through, "pop-ups")).toEqual([]);
    // One use outside is enough to draw it in the app.
    expect(unwrapped(`${through}\nfunction Bare() { return <Layer />; }`, "pop-ups")).toEqual([1]);
    // A component drawn only from another file is not known to be inside one.
    expect(unwrapped(`export function Layer() { return <div ${layer} />; }`, "pop-ups")).toEqual([
      1,
    ]);
  });
});

interface Syntax {
  readonly type: string;
  readonly start?: number | null;
  readonly loc?: { readonly start: { readonly line: number } } | null;
  readonly [key: string]: unknown;
}

/**
 * The lines where a source draws a box with this class outside every WindowLayer. A box is inside
 * one when a <WindowLayer> encloses it, or when the component or value that draws it is only ever
 * used inside one.
 */
function unwrapped(text: string, name: string): number[] {
  const program = parse(text, { sourceType: "module", plugins: ["typescript", "jsx"] }).program;
  const carries = new RegExp(`(^|[^\\w-])${name}([^\\w-]|$)`);
  const carriers: Syntax[][] = [];
  const uses = new Map<string, Syntax[][]>();
  const isSyntax = (value: unknown): value is Syntax =>
    typeof value === "object" && value !== null && typeof (value as Syntax).type === "string";
  const walk = (node: Syntax, path: readonly Syntax[]) => {
    const here = [...path, node];
    const parent = path.at(-1);
    if (node.type === "JSXAttribute") {
      const attribute = node as Syntax & { name: { name: string }; value: Syntax | null };
      const value = attribute.value;
      if (
        attribute.name.name === "className" &&
        value &&
        carries.test(text.slice(value.start ?? 0, (value as { end?: number }).end ?? 0))
      )
        carriers.push(here);
    }
    if (
      (node.type === "Identifier" || node.type === "JSXIdentifier") &&
      parent?.type !== "JSXClosingElement" &&
      parent?.["id"] !== node
    ) {
      const key = node["name"] as string;
      uses.set(key, [...(uses.get(key) ?? []), here]);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "loc" || key === "extra") continue;
      for (const child of Array.isArray(value) ? value : [value])
        if (isSyntax(child)) walk(child, here);
    }
  };
  walk(program as unknown as Syntax, []);
  const inside = (path: readonly Syntax[], seen: ReadonlySet<string>): boolean => {
    for (let index = path.length - 2; index >= 0; index -= 1) {
      const at = path[index]!;
      const opening = at["openingElement"] as { name: { name?: string } } | undefined;
      if (at.type === "JSXElement" && opening?.name.name === "WindowLayer") return true;
      const id = at["id"] as Syntax | null | undefined;
      const named =
        (at.type === "FunctionDeclaration" || at.type === "VariableDeclarator") &&
        id?.type === "Identifier"
          ? (id["name"] as string)
          : null;
      if (named === null) continue;
      if (seen.has(named)) return false;
      const each = uses.get(named) ?? [];
      return each.length > 0 && each.every((use) => inside(use, new Set([...seen, named])));
    }
    return false;
  };
  return carriers
    .filter((path) => !inside(path, new Set()))
    .map((path) => path.at(-1)!.loc?.start.line ?? 0);
}

/** A selector list's selectors, each whole: commas inside `:is()` and the like do not part it. */
function selectorsOf(list: string): string[] {
  const selectors = [""];
  let depth = 0;
  for (const char of list) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) selectors.push("");
    else selectors[selectors.length - 1] += char;
  }
  return selectors.map((selector) => selector.trim());
}

/** The top-level arguments of the call whose `(` ends just before `start`, as source text. */
function argumentsOf(text: string, start: number): string[] {
  const parts: string[] = [];
  let depth = 0;
  let part = "";
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]!;
    if ("([{".includes(char)) depth += 1;
    if (")]}".includes(char)) {
      if (depth === 0) {
        parts.push(part.trim());
        return parts.filter(Boolean);
      }
      depth -= 1;
    }
    if (char === "," && depth === 0) {
      parts.push(part.trim());
      part = "";
    } else part += char;
  }
  return parts;
}
