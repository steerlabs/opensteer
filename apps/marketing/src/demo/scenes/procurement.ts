import { brandIcon } from "../icons/brands.js";
import arrowLogo from "../assets/arrow-logo.svg";
import mouserLogo from "../assets/mouser-logo.svg";
import { ic, type StoryTask } from "../story/kit.js";
import { agentPointer } from "../story/sites.js";

/** Three sample quotes, stored in the buyer’s internal portal, for the same eight parts. */
export type SupplierId = "dk" | "mo" | "ar";
export const SUPPLIERS: SupplierId[] = ["dk", "mo", "ar"];
export const SUPPLIER_NAME: Record<SupplierId, string> = {
  dk: "DigiKey",
  mo: "Mouser",
  ar: "Arrow",
};
/** The workbook's column for each supplier. */
export const SUPPLIER_COL: Record<SupplierId, string> = { dk: "B", mo: "C", ar: "D" };

interface Part {
  mpn: string;
  mfr: string;
  /** Unit prices at DigiKey, Mouser and Arrow, for 500 and for 2,500 of each. */
  at500: [number, number, number];
  at2500: [number, number, number];
}

/** Line 4's controller board. Price breaks differ by supplier, so the cheapest one changes with quantity. */
export const PARTS: Part[] = [
  { mpn: "G2R-1-S DC24(S)", mfr: "Omron", at500: [9.14, 9.86, 10.41], at2500: [8.52, 7.95, 7.12] },
  {
    mpn: "LM2596S-5.0/NOPB",
    mfr: "Texas Instruments",
    at500: [4.12, 3.64, 4.35],
    at2500: [3.48, 3.29, 2.91],
  },
  { mpn: "ATMEGA328P-AU", mfr: "Microchip", at500: [2.47, 2.69, 2.18], at2500: [2.21, 1.98, 2.06] },
  {
    mpn: "ESP32-WROOM-32E",
    mfr: "Espressif",
    at500: [3.62, 3.31, 3.88],
    at2500: [3.05, 3.12, 2.74],
  },
  {
    mpn: "TPS54331DR",
    mfr: "Texas Instruments",
    at500: [1.38, 1.52, 1.19],
    at2500: [1.11, 0.97, 1.04],
  },
  { mpn: "MCP2551-I/SN", mfr: "Microchip", at500: [1.21, 1.08, 1.33], at2500: [0.98, 0.91, 1.02] },
  { mpn: "B3F-1000", mfr: "Omron", at500: [0.24, 0.21, 0.29], at2500: [0.19, 0.15, 0.17] },
  {
    mpn: "SN74LVC1G14DBVR",
    mfr: "Texas Instruments",
    at500: [0.22, 0.27, 0.19],
    at2500: [0.14, 0.16, 0.11],
  },
];
/** The workbook's first part row. */
export const FIRST_ROW = 5;
export const LAST_ROW = FIRST_ROW + PARTS.length - 1;
export const TOTAL_ROW = LAST_ROW + 1;
export const SAVED_ROW = LAST_ROW + 2;

export const usd = (n: number, cents = true): string =>
  n.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: cents ? 2 : 0,
    maximumFractionDigits: cents ? 2 : 0,
  });

// ---------------------------------------------------------------------------
// These are saved documents on one private site. The quote carries the vendor’s mark.
const vendorLogo: Record<SupplierId, string> = {
  dk: brandIcon("digikey"),
  mo: `<img src="${mouserLogo}" alt="Mouser Electronics">`,
  ar: `<img src="${arrowLogo}" alt="Arrow Electronics">`,
};

const listRows = (i: number): string =>
  PARTS.map(
    (p, r) =>
      `<tr data-r="${r}"><td><b>${p.mpn}</b><small>${p.mfr}</small></td><td>500</td><td class="sp__price">${usd(p.at500[i]!)}</td><td class="sp__price sp__break">${usd(p.at2500[i]!)}</td></tr>`,
  ).join("");

const listTable = (i: number, priceHead: string): string =>
  `<table class="sp__table"><thead><tr><th>Part</th><th>Qty</th><th class="sp__priceHead">${priceHead}<small>500+</small></th><th>${priceHead}<small>2,500+</small></th></tr></thead><tbody>${listRows(i)}</tbody></table>`;

export function quote(id: SupplierId, task: StoryTask): string {
  const index = SUPPLIERS.indexOf(id);
  const ref = ["42176", "42182", "42209"][index];
  return `<div class="site sp sp--${id}">
   <header class="sp__mast">${brandIcon("quotes")}<b>Purchasing</b><span>Requests</span><span class="sp__current">Quotes</span><span>Orders</span><i>MC</i>Maya Chen</header>
   <div class="sp__path">Quotes ${ic("ui-chevron-right")} Line 4 restock ${ic("ui-chevron-right")} <b>${SUPPLIER_NAME[id]}–${ref}.pdf</b> <span>${ic("ui-download")} Download</span></div>
   <div class="sp__paper">
     <div class="sp__heading"><div class="sp__logo">${vendorLogo[id]}</div><div><b>Quotation</b><small>Ref. ${ref}</small></div></div>
     <div class="sp__meta"><b>Line 4 restock</b><span>8 items</span><span>Currency USD</span></div>
     ${listTable(index, "Unit price")}
   </div>
   ${agentPointer(task.tone, task.glyph, "Gemini")}
 </div>`;
}
// ---------------------------------------------------------------------------
// The buyer’s local bid sheet. Cell selection and the incoming values show the work.

const COLS = ["A", "B", "C", "D", "E", "F", "G", "H"];
const ROWS = SAVED_ROW + 4;

const cell = (ref: string, text = "", cls = ""): string =>
  `<span class="xl__c${cls ? ` ${cls}` : ""}" data-cell="${ref}">${text}</span>`;

function sheetCells(): string {
  const out: string[] = [];
  const header = ["Part", ...SUPPLIERS.map((id) => SUPPLIER_NAME[id]), "Best price", "Buy from"];
  for (let r = 1; r <= ROWS; r++) {
    out.push(`<b class="xl__rh" data-row="${r}">${r}</b>`);
    for (const c of COLS) {
      const ref = `${c}${r}`;
      const p = PARTS[r - FIRST_ROW];
      if (r === 1 && c === "A") out.push(cell(ref, "Line 4 restock · price check", "xl__title"));
      else if (r === 2 && c === "A") out.push(cell(ref, "Order quantity"));
      else if (r === 2 && c === "B") out.push(cell(ref, "500", "xl__input xl__qty"));
      else if (r === 4 && COLS.indexOf(c) < header.length)
        out.push(cell(ref, header[COLS.indexOf(c)], "xl__th"));
      else if (p && c === "A") out.push(cell(ref, p.mpn, "xl__part"));
      else if (p && "BCDE".includes(c)) out.push(cell(ref, "", "xl__num"));
      else if (r === TOTAL_ROW && c === "A") out.push(cell(ref, "Order total", "xl__sum"));
      else if (r === TOTAL_ROW && "BCDE".includes(c)) out.push(cell(ref, "", "xl__num xl__sum"));
      else if (r === TOTAL_ROW && c === "F") out.push(cell(ref, "", "xl__sum"));
      else if (r === SAVED_ROW && c === "A") out.push(cell(ref, "Best mix saves", "xl__saved"));
      else if (r === SAVED_ROW && c === "E") out.push(cell(ref, "", "xl__num xl__saved xl__win"));
      else if (r === SAVED_ROW && c === "F") out.push(cell(ref, "", "xl__saved xl__vs"));
      else out.push(cell(ref));
    }
  }
  return out.join("");
}

const ribbonTabs = ["Price comparison", "Supplier quotes", "Delivery", "Purchase orders"];

export const workbook = (): string => `<div class="site xl">
  <header class="xl__bar">
    <span class="nm__lights"><i></i><i></i><i></i></span>
    <span class="xl__save"><small>On this Mac</small><i class="xl__toggle"></i></span>
    <span class="xl__quick">${ic("ui-home")}${ic("ui-download")}${ic("ui-undo")}</span>
    <b class="xl__name">Line 4 Restock · Draft</b>
    <span class="xl__find">${ic("ui-search")}Find a part</span>
  </header>
  <nav class="xl__tabs">${ribbonTabs.map((t, i) => `<span${i ? "" : ' class="is-on"'}>${t}</span>`).join("")}<span class="xl__share">${ic("ui-file")}Save PDF</span></nav>
  <div class="xl__terms">
    <span>Buyer<b>Maya Chen</b></span>
    <span>Deliver to<b>Reno · Line 4</b></span>
    <span>Currency<b>USD ${ic("ui-chevron-down")}</b></span>
    <span>Compare by<b>Unit price ${ic("ui-chevron-down")}</b></span>
    <span>Quote basis<b>Contract rates</b></span>
  </div>
  <div class="xl__formula"><span class="xl__ref">B2${ic("ui-chevron-down")}</span><span class="xl__fx"><i>${ic("ui-close")}</i><i>${ic("ui-check")}</i><em>fx</em></span><span class="xl__f">500</span></div>
  <div class="xl__sheet">
    <div class="xl__grid">
      <b class="xl__corner"></b>${COLS.map((c) => `<b class="xl__ch" data-col="${c}">${c}</b>`).join("")}
      ${sheetCells()}
      <span class="xl__sel" aria-hidden="true"><i></i></span>
    </div>
  </div>
  <footer class="xl__foot">
    <span class="xl__sheets"><b>Restock</b><span>Suppliers</span>${ic("ui-plus")}</span>
    <span class="xl__status"><span class="xl__ready">Ready</span><span class="xl__sumText"></span><span class="xl__zoom">${ic("ui-minus")}<i></i>${ic("ui-plus")}125%</span></span>
  </footer>
</div>`;
