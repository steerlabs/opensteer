import { BRAND_SVG } from "./icons/brands.js";

/** Standalone artwork for the ribbon's DOM and WebGL renderers. */
export const MARK = {
  claude: () => BRAND_SVG.claude,
  openai: () => BRAND_SVG.openai,
  gemini: () => BRAND_SVG.gemini,
  ollama: () => BRAND_SVG.ollama,
  android: () => BRAND_SVG.android,
  github: () => BRAND_SVG.github,
  apple: () => BRAND_SVG.apple,
  mcp: () => BRAND_SVG.mcp,
  chrome: () => BRAND_SVG.chrome,
};

type Marks = Readonly<Record<string, () => string>>;

let copies = 0;

/**
 * Gives one inline copy of a mark its own gradient, mask and clip ids. Painting the same mark
 * twice would otherwise put duplicate ids in the document, and every copy's `url(#id)` would
 * resolve to whichever copy came first, so hiding that one could blank the others.
 */
function ownIds(svg: string): string {
  const ids = new Set([...svg.matchAll(/\sid="([^"]+)"/gu)].map((m) => m[1]!));
  if (!ids.size) return svg;
  const suffix = `-${(++copies).toString(36)}`;
  return svg.replace(/(\sid="|url\(#|href="#)([^")]+)/gu, (all, lead: string, id: string) =>
    ids.has(id) ? `${lead}${id}${suffix}` : all,
  );
}

/** Fills one mark placeholder from its `data-mark` name. */
export function paintMark(el: HTMLElement, marks: Marks = MARK): void {
  const name = el.dataset["mark"]!;
  if (Object.hasOwn(marks, name)) el.innerHTML = ownIds(marks[name]!());
}

/** Fills mark placeholders in the page's static markup. Pages with more marks pass their own map. */
export function paintMarks(root: ParentNode = document, marks: Marks = MARK): void {
  for (const el of root.querySelectorAll<HTMLElement>("[data-mark]")) paintMark(el, marks);
}
