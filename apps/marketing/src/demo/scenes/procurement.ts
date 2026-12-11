import { brandIcon } from "../icons/brands.js";
import { ic, type StoryTask } from "../story/kit.js";
import { agentPointer } from "../story/sites.js";
import arrowLogo from "../assets/arrow-logo.svg";
import mouserLogo from "../assets/mouser-logo.svg";

/**
 * One restock, priced three ways: the same eight parts in Maya's signed-in lists at DigiKey, Mouser
 * and Arrow, where her account's prices show, and the Excel workbook the agent fills from them.
 */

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
// Favicons, drawn as each site's own mark at tab size.

export const dkFav = `<span class="fav fav--dk" aria-hidden="true">DK</span>`;
export const moFav = `<span class="fav fav--mo" aria-hidden="true"><img src="${mouserLogo}" alt="" /></span>`;
export const arFav = `<span class="fav fav--ar" aria-hidden="true">A</span>`;

// ---------------------------------------------------------------------------
// The suppliers' saved lists, each in its own site's dress, signed in as Maya.

/** Each list shows the account's price at 500 and its next break at 2,500, as these sites list
 * price breaks, so the workbook can price either quantity. */
const listRows = (i: number): string =>
  PARTS.map(
    (p, r) =>
      `<tr data-r="${r}"><td><b>${p.mpn}</b><small>${p.mfr}</small></td><td>500</td><td class="sp__price">${usd(p.at500[i]!)}</td><td class="sp__price sp__break">${usd(p.at2500[i]!)}</td></tr>`,
  ).join("");

const listTable = (i: number, priceHead: string): string =>
  `<table class="sp__table"><thead><tr><th>Part</th><th>Qty</th><th class="sp__priceHead">${priceHead}<small>500+</small></th><th>${priceHead}<small>2,500+</small></th></tr></thead><tbody>${listRows(i)}</tbody></table>`;

export const digikey = (task: StoryTask): string => `<div class="site sp sp--dk">
  <header class="sp__mast">
    <span class="sp__logo">${brandIcon("digikey")}</span>
    <span class="sp__search">${ic("ui-search")}Enter keyword or part #</span>
    <span class="sp__acct"><small>Hello, Maya</small><b>myDigiKey</b></span>
    <span class="sp__cart">${ic("ui-package")}<i>0</i></span>
  </header>
  <nav class="sp__nav"><span>Products</span><span>Manufacturers</span><span>Resources</span><b>myLists</b></nav>
  <div class="sp__body">
    <div class="sp__crumb">myLists <i>›</i> Bracken Supply</div>
    <div class="sp__head"><h3>Line 4 restock</h3><span class="sp__tag">${ic("ui-check")}Your pricing · Net 30</span></div>
    ${listTable(0, "Your price")}
  </div>
  ${agentPointer(task.tone, task.glyph, task.title)}
</div>`;

export const mouser = (task: StoryTask): string => `<div class="site sp sp--mo">
  <header class="sp__mast">
    <img class="sp__logo" src="${mouserLogo}" alt="Mouser Electronics" />
    <span class="sp__search">All<i></i>Part # / Keyword${ic("ui-search")}</span>
    <span class="sp__acct"><small>Hello Maya</small><b>My Mouser</b></span>
    <span class="sp__cart">${ic("ui-package")}<i>0</i></span>
  </header>
  <nav class="sp__nav"><span>Products</span><span>Manufacturers</span><span>Applications</span><b>Projects</b></nav>
  <div class="sp__body">
    <div class="sp__crumb">My Mouser <i>›</i> Projects</div>
    <div class="sp__head"><h3>Line 4 restock</h3><span class="sp__tag">${ic("ui-check")}Account pricing</span></div>
    ${listTable(1, "Unit price")}
  </div>
  ${agentPointer(task.tone, task.glyph, task.title)}
</div>`;

export const arrow = (task: StoryTask): string => `<div class="site sp sp--ar">
  <header class="sp__mast">
    <img class="sp__logo" src="${arrowLogo}" alt="Arrow Electronics" />
    <span class="sp__search">Search parts${ic("ui-search")}</span>
    <span class="sp__acct"><small>Signed in</small><b>Maya Chen</b></span>
    <span class="sp__cart">${ic("ui-package")}<i>0</i></span>
  </header>
  <nav class="sp__nav"><span>Products</span><span>Manufacturers</span><span>Research</span><b>BOM Tool</b></nav>
  <div class="sp__body">
    <div class="sp__crumb">BOM Tool <i>›</i> Saved BOMs</div>
    <div class="sp__head"><h3>Line 4 restock</h3><span class="sp__tag">${ic("ui-check")}Contract price</span></div>
    ${listTable(2, "Your price")}
  </div>
  ${agentPointer(task.tone, task.glyph, task.title)}
</div>`;

// ---------------------------------------------------------------------------
// Excel for Mac, the workbook open on Maya's Mac, streamed as it is: no pointer is drawn over a Mac
// app, so what the agent does shows as Excel's own selection and the values arriving.

const COLS = ["A", "B", "C", "D", "E", "F", "G", "H"];
const ROWS = SAVED_ROW + 4;

const cell = (ref: string, text = "", cls = ""): string =>
  `<span class="xl__c${cls ? ` ${cls}` : ""}" data-cell="${ref}">${text}</span>`;

function sheetCells(): string {
  const out: string[] = [];
  const header = ["Part", "DigiKey", "Mouser", "Arrow", "Best price", "Buy from"];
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

const ribbonTabs = [
  "Home",
  "Insert",
  "Draw",
  "Page Layout",
  "Formulas",
  "Data",
  "Review",
  "View",
  "Automate",
];

export const workbook = (): string => `<div class="site xl">
  <header class="xl__bar">
    <span class="nm__lights"><i></i><i></i><i></i></span>
    <span class="xl__save"><small>AutoSave</small><i class="xl__toggle"></i></span>
    <span class="xl__quick">${ic("ui-home")}${ic("ui-download")}${ic("ui-undo")}</span>
    <b class="xl__name">Line 4 Restock</b>
    <span class="xl__find">${ic("ui-search")}Search (⌘ + ⌃ + U)</span>
  </header>
  <nav class="xl__tabs">${ribbonTabs.map((t, i) => `<span${i ? "" : ' class="is-on"'}>${t}</span>`).join("")}<span class="xl__share">${ic("ui-share")}Share</span></nav>
  <div class="xl__ribbon">
    <span class="xl__grp xl__paste">${ic("ui-clipboard")}<small>Paste</small></span>
    <span class="xl__grp xl__font"><span class="xl__drop">Aptos (Body)${ic("ui-chevron-down")}</span><span class="xl__drop xl__size">12${ic("ui-chevron-down")}</span><span class="xl__fmt">${ic("ui-bold")}${ic("ui-italic")}${ic("ui-underline")}</span></span>
    <span class="xl__grp xl__num"><span class="xl__drop">Currency${ic("ui-chevron-down")}</span><span class="xl__fmt"><b>$</b><b>%</b><b>,</b></span></span>
    <span class="xl__grp xl__styles"><span>${ic("ui-layout")}<small>Conditional<br>Formatting</small></span><span>${ic("ui-table")}<small>Format<br>as Table</small></span><span>${ic("ui-grid")}<small>Cell<br>Styles</small></span></span>
    <span class="xl__grp xl__edit"><span><b>Σ</b><small>AutoSum</small></span><span>${ic("ui-list")}<small>Sort &amp;<br>Filter</small></span></span>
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
