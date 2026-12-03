import "./excel.css";
import { shareOf } from "../clock.js";
import { fileKeyframes, pointerPath } from "../pointer.js";
import { agentCursor } from "./cursor.js";

/**
 * Microsoft Excel on Alex's Mac, with Forecast.xlsx open: where the sales agent goes when it
 * leaves the browser. It is drawn as the Mac app, not a web page, because that is the point of
 * the moment: an agent in Opensteer is not kept inside a browser tab. It brings yesterday's
 * numbers from the file it has just downloaded into the sheet, the days of cover work themselves
 * out beside them, and the three items that will run out this week are flagged.
 *
 * Every moment is in milliseconds from the start of Autopilot's work.
 */
const at = (ms: number): number => shareOf("sales", ms);
export const SHEET = {
  /** The agent's pointer comes onto the sheet and takes the column the numbers go in. */
  enters: 9550,
  selects: 10800,
  /** The first number lands, and the rest follow down the column one after another. */
  pastes: 11850,
  step: 170,
  /** The low rows are flagged. */
  flags: 13350,
  leaves: 14000,
} as const;

const ROWS = [
  ["Ceramic Planter, 8 in", 412, 38, "10.8", false],
  ["Bath Mat, 2-pack", 96, 41, "2.3", true],
  ["LED Desk Lamp", 530, 22, "24.1", false],
  ["Storage Bin, 40 qt", 74, 35, "2.1", true],
  ["Throw Blanket", 288, 19, "15.2", false],
  ["Kitchen Timer", 51, 27, "1.9", true],
  ["Shower Caddy", 340, 16, "21.3", false],
] as const;

/** Where the pointer works, in page ems: the top and the foot of the POS column, and Status. */
const TOP = [14.1, 9.05] as const;
const FOOT = [14.1, 16.3] as const;
fileKeyframes(
  "xl-sales",
  [
    pointerPath(
      "xl-cursor",
      [20.5, 4.6],
      [
        [at(SHEET.enters + 250), at(10550), TOP[0], TOP[1]],
        [at(SHEET.pastes - 80), at(SHEET.pastes + SHEET.step * 6 + 60), FOOT[0], FOOT[1], 0],
        [at(13000), at(13280), 21.3, 12.9],
        [at(13620), at(13960), 22.2, 17.4],
      ],
      (x, y) => `transform: translate(${x}, ${y})`,
    ),
    `@keyframes xl-cursor-show { 0%, ${(at(SHEET.enters) * 100).toFixed(3)}% { opacity: 0; } ${(at(SHEET.enters + 180) * 100).toFixed(3)}%, ${(at(SHEET.leaves - 150) * 100).toFixed(3)}% { opacity: 1; } ${(at(SHEET.leaves) * 100).toFixed(3)}%, 100% { opacity: 0; } }`,
    `.xl { --xl-select: ${at(SHEET.selects)}; --xl-flag: ${at(SHEET.flags)}; --xl-release: ${at(SHEET.flags + 500)}; }`,
  ].join("\n"),
);

const cell = (body: string | number, cls = "", style = ""): string =>
  `<span class="xl-c${cls ? ` ${cls}` : ""}"${style ? ` style="${style}"` : ""}>${body}</span>`;
/** A cell whose value arrives during the work. */
const lands = (body: string | number, ms: number, cls = ""): string =>
  cell(`<span class="xl-in" style="--at:${at(ms)}">${body}</span>`, cls);

const rows = ROWS.map(([item, onHand, pos, cover, low], i) => {
  const when = SHEET.pastes + i * SHEET.step;
  return `<div class="xl-r${low ? " xl-r--low" : ""}">${cell(i + 2, "xl-n")}${cell(item, "xl-c--text")}${cell(onHand)}${lands(pos, when, "xl-c--pos")}${lands(cover, when + 90)}${cell(
    `<span class="xl-in xl-tag${low ? " xl-tag--low" : ""}" style="--at:${at(SHEET.flags + (low ? 0 : 120))}">${low ? "Low" : "OK"}</span>`,
    "xl-c--status",
  )}</div>`;
}).join("");

const blanks = Array.from(
  { length: 3 },
  (_, i) =>
    `<div class="xl-r">${cell(i + 9, "xl-n")}${cell("", "xl-c--text")}${cell("")}${cell("")}${cell("")}${cell("")}</div>`,
).join("");

export const EXCEL: string = `<div class="xl">
  <div class="xl-title"><span class="xl-lights"><i></i><i></i><i></i></span><span class="xl-auto">AutoSave <b></b></span><span class="xl-name"><i class="xl-mark">X</i>Forecast.xlsx</span><span class="xl-who">A</span></div>
  <div class="xl-tabs">${["Home", "Insert", "Draw", "Page Layout", "Formulas", "Data", "Review", "View"].map((tab, i) => `<span${i === 0 ? ` class="is-on"` : ""}>${tab}</span>`).join("")}</div>
  <div class="xl-ribbon"><span class="xl-tool xl-tool--paste">Paste</span><i></i><span class="xl-tool">Aptos Narrow</span><span class="xl-tool xl-tool--sm">11</span><b>B</b><em>I</em><u>U</u><i></i><span class="xl-tool">General</span><span class="xl-tool xl-tool--sm">$</span><span class="xl-tool xl-tool--sm">%</span><i></i><span class="xl-tool">Conditional Formatting</span></div>
  <div class="xl-fx"><span class="xl-ref">D2</span><span class="xl-fxmark">fx</span><span class="xl-formula"><span class="xl-in" style="--at:${at(SHEET.selects)}">='[Daily_POS_by_Store.xlsx]POS'!D2</span></span></div>
  <div class="xl-grid">
    <div class="xl-r xl-r--cols">${cell("", "xl-n")}${["A", "B", "C", "D", "E"].map((c) => cell(c)).join("")}</div>
    <div class="xl-r xl-r--head">${cell(1, "xl-n")}${cell("Item", "xl-c--text")}${cell("On hand")}${cell("POS Qty 12/10", "xl-c--pos")}${cell("Days of cover")}${cell("Status", "xl-c--status")}</div>
    ${rows}${blanks}
    <i class="xl-range"><span>Sales agent</span></i>
  </div>
  <div class="xl-sheets"><span class="is-on">Forecast</span><span>POS import</span><span>Stores</span><i>+</i></div>
  <div class="xl-status"><span>Ready</span><span class="xl-in" style="--at:${at(SHEET.flags)}">3 items below 7 days of cover</span></div>
  ${agentCursor(
    "sales",
    [at(SHEET.selects)],
    [
      { at: at(SHEET.enters + 150), to: at(SHEET.selects), text: "Opening Forecast.xlsx" },
      { at: at(SHEET.selects), to: at(13000), text: "Pasting POS data" },
      { at: at(13050), text: "Flagging low stock" },
    ],
    "fc--xl",
  )}
</div>`;
