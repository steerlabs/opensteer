import "./pc.css";
import { fileKeyframes, pointerClicks, pointerPath } from "./pointer.js";
import { off, on, stack, svg, typed } from "./window.js";

/** The beats of the reorder, in order (fractions of the work). */
const A = {
  item: { at: 0.07, d: 0.1 },
  find: 0.22,
  record: 0.29,
  qty: { at: 0.4, d: 0.07 },
  order: 0.56,
  created: 0.64,
};

/** Where the agent's pointer goes, in the window's ems: each field and button it uses. */
const AT = {
  rest: [8.6, 9.15],
  item: [3.9, 2.67],
  find: [6.55, 2.67],
  qty: [9.5, 6.47],
  order: [10.6, 7.47],
  ok: [6.95, 7.25],
} as const;
fileKeyframes(
  "pc-stock",
  [
    pointerPath("pc-stock-cursor", AT.rest, [
      [0.005, 0.05, ...AT.item],
      [0.175, 0.215, ...AT.find],
      [0.305, 0.37, ...AT.qty],
      [0.48, 0.55, ...AT.order],
      [0.69, 0.8, ...AT.ok],
    ]),
    pointerClicks("pc-stock-click", "pc-stock-press", [0.055, A.find, 0.375, A.order], 0.02),
  ].join("\n"),
);

/** Position a control in the native window. Its label has its own type size. */
const put = (x: number, y: number, body: string, cls: string, w?: number): string =>
  `<span class="pc-stock__${cls}" style="left:${x}em;top:${y}em${w === undefined ? "" : `;width:${w}em`}">${body}</span>`;
const lbl = (x: number, y: number, text: string): string =>
  put(x, y, `<span>${text}</span>`, "lbl");
/** A sunken white field; `ro` is one the program fills in itself (grey). */
const fld = (x: number, y: number, w: number, body: string, cls = ""): string =>
  put(x, y, `<span>${body}</span>`, `fld${cls ? ` pc-stock__fld--${cls}` : ""}`, w);
const btn = (x: number, y: number, w: number, text: string, cls = ""): string =>
  put(x, y, `<span>${text}</span>`, `btn${cls ? ` pc-stock__btn--${cls}` : ""}`, w);
/** A value the record brings back. */
const got = (body: string): string => on(body, A.record);

const STOCK_Y = 5.47;
const stockRow = (i: number, name: string, value: string, cls = ""): string =>
  `${lbl(0.8, STOCK_Y + i * 0.62, name)}${fld(4, STOCK_Y + i * 0.62 - 0.1, 1.9, value, `num ro${cls ? ` pc-stock__fld--${cls}` : ""}`)}`;

const winIcon = `<i class="pc-stock__ico"></i>`;
const toolbar = ["new", "open", "save", "", "print", "find", "", "cut", "copy", "paste", "", "help"]
  .map((name) =>
    name ? `<i class="pc-stock__tb pc-stock__tb--${name}"></i>` : `<i class="pc-stock__sep"></i>`,
  )
  .join("");

const legacy = `<div class="pc-stock">
    <div class="pc-stock__title">${winIcon}<span>StockMaster 4.2 - [Item Inquiry]</span><span class="pc-stock__caps"><i class="pc-stock__min"></i><i class="pc-stock__max"></i><i class="pc-stock__x"></i></span></div>
    <div class="pc-stock__menu"><span><u>F</u>ile</span><span><u>E</u>dit</span><span><u>V</u>iew</span><span><u>I</u>nventory</span><span><u>P</u>urchasing</span><span><u>R</u>eports</span><span><u>W</u>indow</span><span><u>H</u>elp</span></div>
    <div class="pc-stock__tools">${toolbar}</div>
    ${lbl(0.6, 2.47, "Item No:")}${fld(3.1, 2.37, 2.5, typed("4471", A.item), "in")}${btn(5.8, 2.35, 1.5, "<u>F</u>ind")}
    ${lbl(8.2, 2.47, "Whse:")}${fld(9.6, 2.37, 1.1, "01")}
    ${lbl(0.6, 3.27, "Description:")}${fld(3.1, 3.17, 9.5, got("HYD FITTING 3/4 NPT"), "ro")}
    ${lbl(0.6, 4.07, "Vendor:")}${fld(3.1, 3.97, 9.5, got("100482 &nbsp;KESSLER INDUSTRIAL SUPPLY"), "ro")}
    ${put(0.4, 4.97, `<b><span>Stock</span></b>`, "grp", 7.9)}
    ${stockRow(0, "On hand:", stack(got(`<span class="pc-stock__low">12</span>`)))}
    ${put(6.06, STOCK_Y, `<span>${got("LOW STOCK")}</span>`, "flag")}
    ${stockRow(1, "Allocated:", got("0"))}
    ${stockRow(2, "On order:", got(stack(off("0", A.created), on("200", A.created))))}
    ${stockRow(3, "Reorder point:", got("50"))}
    ${put(8.6, 4.97, `<b><span>Reorder</span></b>`, "grp pc-stock__grp--side", 4.1)}
    ${lbl(8.9, 5.57, "Order qty:")}${fld(8.9, 6.15, 2.2, typed("200", A.qty), "in num")}
    ${btn(8.9, 7.13, 3.5, "<u>C</u>reate PO", "wide")}
    ${btn(8.9, 8.67, 1.7, "C<u>l</u>ear")}${btn(10.75, 8.67, 1.7, "Clo<u>s</u>e")}
    ${put(0.4, 8.77, `<i><span>|◄</span></i><i><span>◄</span></i><b><span>${stack(off("0 of 0", A.record), on("1 of 1", A.record))}</span></b><i><span>►</span></i><i><span>►|</span></i>`, "nav")}
    <div class="pc-stock__msg film-on" style="--at:${A.created}">
      <div class="pc-stock__title pc-stock__title--msg"><span>Purchasing</span><span class="pc-stock__caps"><i class="pc-stock__x"></i></span></div>
      <div class="pc-stock__msgbody"><i class="pc-stock__info"><span>i</span></i><p>Purchase order 88213 created.<br>200 EA ordered from vendor 100482.</p></div>
      <span class="pc-stock__btn pc-stock__btn--ok"><span>OK</span></span>
    </div>
    <div class="pc-stock__status"><span>${stack(
      off("Ready", A.find),
      on(off("Searching…", A.record), A.find),
      on(off("1 record found", A.order), A.record),
      on(off("Creating purchase order…", A.created), A.order),
      on("PO 88213 created", A.created),
    )}</span><span>WHSE 01</span><span>ALEX</span></div>
    <span class="pc-stock__cursor"><i class="pc-stock__ring"></i>${svg("0 0 12 19", `<path d="M1 1v15.2l3.6-3.4 2.5 5.6 2.2-1-2.5-5.5h5.1z" fill="#fff" stroke="#000" stroke-width="1" stroke-linejoin="round"/>`)}</span>
</div>`;

// The blue folds on the desktop catch the light on one edge and fall back into shadow.
const wallpaper = svg(
  "0 0 440 275",
  `<defs>
  <linearGradient id="pc-sky" x2=".9" y2="1" gradientUnits="objectBoundingBox"><stop stop-color="#718ebe"/><stop offset=".48" stop-color="#94bfed"/><stop offset="1" stop-color="#4679b9"/></linearGradient>
  <linearGradient id="pc-fold" x1=".18" y1=".1" x2=".78" y2=".98"><stop stop-color="#082653"/><stop offset=".24" stop-color="#165eb4"/><stop offset=".43" stop-color="#80c8ff"/><stop offset=".48" stop-color="#369af6"/><stop offset=".71" stop-color="#0943a5"/><stop offset=".94" stop-color="#062b78"/><stop offset="1" stop-color="#3686e4"/></linearGradient>
  <path id="pc-ribbon" d="M170 257C184 208 129 189 162 145C204 89 254 139 309 74C333 47 351 38 380 47C351 59 355 85 329 105C283 143 235 123 222 166C211 203 242 224 229 257Z"/></defs>
  <rect width="440" height="275" fill="url(#pc-sky)"/><g fill="url(#pc-fold)" transform="translate(7 7) scale(1.12)">
  ${[38, 28, 18, 8, -2, -12, -22, -32].map((a) => `<use href="#pc-ribbon" transform="rotate(${a} 230 221)"/>`).join("")}</g>`,
  "pc-wallpaper",
);

const bin = svg(
  "0 0 24 24",
  '<path d="M4 5h16l-2 16H6Z" fill="#dcecff" stroke="#617b9a"/><path d="M4 5q8-4 16 0q-8 4-16 0" fill="#fff"/><path d="m9 10 3-2 3 3-2 1-1-1-2 3-2-1z" fill="#4b9c80"/>',
);
const folder = svg(
  "0 0 24 24",
  '<path d="M2 6h8l2 2h10v12H2z" fill="#de9e27"/><path d="M2 10h20l-1 10H3z" fill="#ffce55"/><path d="M3 9h18" stroke="#fff0ae"/>',
);
const edge = svg(
  "0 0 24 24",
  '<path d="M22 13C23 2 9-2 4 6c-3 4-2 11 3 14-3-4-2-8 1-10 4-3 9-1 9 2 0 1-1 2-3 2 3 2 7 1 8-1Z" fill="#168ad8"/><path d="M22 15c-2 6-10 9-15 5-4-4-2-10 3-11-3 2-2 6 1 7 4 2 8 2 11-1Z" fill="#12b6a2"/>',
);
const tray = svg(
  "0 0 55 16",
  '<g fill="none" stroke="currentColor" stroke-width="1.3"><path d="m1 10 4-4 4 4M13 5q7-6 14 0m-12 2q5-4 10 0m-8 2q3-2 6 0"/><circle cx="20" cy="12" r=".6"/><path d="M30 7h2l4-3v9l-4-3h-2zM38 6q3 2 0 5"/><rect x="43" y="5" width="10" height="6" rx="1"/><path d="M45 8h6m3-1v2"/></g>',
);
const taskbar = `<div class="pc-task"><i class="pc-start"></i><span class="pc-search">${svg("0 0 16 16", '<g fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="6" cy="6" r="4"/><path d="m9 9 4 4"/></g>')}Search</span>${folder}${edge}<i class="pc-running"><i class="pc-stock__ico"></i></i><div class="pc-tray">${tray}<span>7:45 PM<br/>12/11/2026</span></div></div>`;

const keyRows = [
  ["Esc", ...Array.from({ length: 12 }, (_, i) => `F${i + 1}`), "Home", "End", "Del"],
  [..."`1234567890-=", "Backspace"],
  ["Tab", ..."QWERTYUIOP[]\\"],
  ["Caps Lock", ..."ASDFGHJKL;'", "Enter"],
  ["Shift", ..."ZXCVBNM,./", "Shift", "↑"],
  ["Ctrl", "Fn", "Win", "Alt", "", "Alt", "PrtSc", "Ctrl", "←", "↓", "→"],
];
const keyboard = keyRows
  .map(
    (row) =>
      `<div class="pc-keyrow">${row.map((key) => `<i class="pc-key" style="flex:${key === "" ? 6 : key.length > 1 ? 1.45 : 1}"><span>${key}</span></i>`).join("")}</div>`,
  )
  .join("");
const tag = '<span class="pc-tag"><b>IT ASSET</b><i></i><small>WH • 04172</small></span>';
const VEIL = `<i class="fl-veil" aria-hidden="true"></i>`;
export const PC = `<div class="pc-hinge">
  <div class="pc-shell"><span class="pc-badge">PRO 14</span>${VEIL}</div>
  <div class="pc-rim">${VEIL}</div><div class="pc-rim pc-rim--left">${VEIL}</div><div class="pc-rim pc-rim--right">${VEIL}</div>
  <div class="pc-lid"><i class="pc-camera"></i><div class="pc-screen"><i class="pc-glass"></i>
    <div class="pc-desktop">${wallpaper}<div class="pc-shortcuts"><span>${bin}Recycle Bin</span><span>${folder}Warehouse</span></div>
    ${legacy}${taskbar}</div>
  </div><span class="pc-model">PRO 14 G6</span>${VEIL}</div>
</div>
<div class="pc-deck"><i class="pc-glow"></i><i class="pc-barrel"></i><i class="pc-barrel pc-barrel--right"></i><i class="pc-speaker"></i><i class="pc-power">⏻</i>
<div class="pc-keys">${keyboard}<i class="pc-stick"></i></div>
<div class="pc-pad"><div class="pc-buttons"><i></i><i></i><i></i></div></div><i class="pc-reader"></i>${tag}${VEIL}</div>
<div class="pc-front"><i></i>${VEIL}</div>
<div class="pc-side"><i class="pc-usbc"></i><i class="pc-usbc"></i><i class="pc-hdmi"></i><i class="pc-usba"></i><i class="pc-jack"></i>${VEIL}</div>
<div class="pc-side pc-side--right"><i class="pc-vent"></i><i class="pc-usba"></i><i class="pc-slot"></i>${VEIL}</div>`;
