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
  excel: () => BRAND_SVG.excel,
  slack: () => BRAND_SVG.slack,
};

type MarkName = keyof typeof MARK;

/** Fills mark placeholders in the page's static markup. */
export function paintMarks(root: ParentNode = document): void {
  for (const el of root.querySelectorAll<HTMLElement>("[data-mark]")) {
    const name = el.dataset["mark"] as MarkName;
    if (Object.hasOwn(MARK, name)) el.innerHTML = MARK[name]();
  }
}
