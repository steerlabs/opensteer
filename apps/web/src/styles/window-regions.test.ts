import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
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
  ".full-access-panel",
  ".cu-panel",
  ".cas-panel",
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
      "toast-layer",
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
        return drawers
          .filter(
            ({ text }) =>
              !/from "\.{1,2}\/(\.\.\/)*window-layer\.js"|from "\.\/window-layer\.js"/.test(text),
          )
          .map(({ file }) => `${name}: ${relative(sourceRoot, join(sourceRoot, file))}`);
      });
    expect(outside).toEqual([]);
  });
});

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
