import { BRAND_SVG } from "../demo/icons/brands.js";
import {
  copilot,
  deepseek,
  excel,
  microsoft,
  salesforce,
  sap,
  slack,
  vercel,
  ycombinator,
} from "../demo/icons/products.js";
import { MARK } from "../demo/marks.js";

const line = (d: string) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;

const windowGlyph = line(
  `<rect x="2.5" y="4" width="19" height="16" rx="3"/><path d="M2.5 8.5h19"/>`,
);
const invoice = line(
  `<path d="M6 2.75h8.5L19 7.25V20a1.25 1.25 0 0 1-1.25 1.25H6A1.25 1.25 0 0 1 4.75 20V4A1.25 1.25 0 0 1 6 2.75Z"/><path d="M14 2.75V7.5h5M8.5 12.5h7M8.5 16.5h4.5"/>`,
);
const people = line(
  `<rect x="3" y="4.5" width="18" height="15" rx="2.5"/><circle cx="9" cy="11" r="2.25"/><path d="M5.75 16.5c.6-1.6 1.8-2.4 3.25-2.4s2.65.8 3.25 2.4M14.5 10h3.5M14.5 13.5h2.5"/>`,
);
const calendar = line(
  `<rect x="3.5" y="5" width="17" height="15.5" rx="2.5"/><path d="M3.5 9.5h17M8 3v4M16 3v4"/><path d="M8 13.5h2.5" stroke-width="2.2"/>`,
);
const database = line(
  `<ellipse cx="12" cy="6" rx="7.5" ry="2.75"/><path d="M4.5 6v12c0 1.5 3.4 2.75 7.5 2.75s7.5-1.25 7.5-2.75V6M4.5 12c0 1.5 3.4 2.75 7.5 2.75s7.5-1.25 7.5-2.75"/>`,
);
// A page with a folded corner and a red band, read as a PDF at any size.
const pdf = `<svg viewBox="0 0 24 24" fill="none"><path d="M6 2.75h8.5L19 7.25V20a1.25 1.25 0 0 1-1.25 1.25H6A1.25 1.25 0 0 1 4.75 20V4A1.25 1.25 0 0 1 6 2.75Z" fill="#f4f1ee"/><path d="M14.5 2.75v4.5H19" fill="#d6d0cb"/><rect x="2.75" y="11.5" width="13" height="6" rx="1.4" fill="#e0574a"/><path d="M5 13.4h1.3a.9.9 0 0 1 0 1.8H5v-1.8Zm0 0v3m3.4-3h1a1.5 1.5 0 0 1 0 3h-1Zm4 3v-3h2" stroke="#fff" stroke-width=".9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const form = `<svg viewBox="0 0 24 24" fill="none"><rect x="3.5" y="2.75" width="17" height="18.5" rx="2.5" fill="#f4f1ee"/><path d="M7 8h10M7 12h10M7 16h6" stroke="#8a8580" stroke-width="1.6" stroke-linecap="round"/></svg>`;

/**
 * Marks for the enterprise page only. Product artwork comes from its own module as named
 * imports, so the home page never loads it and this page bundles only the marks it shows.
 */
export const ENTERPRISE_MARK = {
  ...MARK,
  qwen: () => BRAND_SVG.qwen,
  deepseek: () => deepseek,
  copilot: () => copilot,
  microsoft: () => microsoft,
  salesforce: () => salesforce,
  slack: () => slack,
  excel: () => excel,
  sap: () => sap,
  ycombinator: () => ycombinator,
  vercel: () => vercel,
  window: () => windowGlyph,
  invoice: () => invoice,
  people: () => people,
  calendar: () => calendar,
  database: () => database,
  pdf: () => pdf,
  form: () => form,
} satisfies Record<string, () => string>;
