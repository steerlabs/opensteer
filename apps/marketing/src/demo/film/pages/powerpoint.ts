import "./powerpoint.css";
import { AGENT_MARK } from "../../logos.js";
import { shareOf } from "../clock.js";
import { fileKeyframes, pointerPath } from "../pointer.js";
import { agentCursor, youCursor } from "./cursor.js";

/**
 * Chapter 3, "Work alongside your agents", as it happens on the slide. It is told the way a
 * shared document tells it: everyone in the file has a name on their pointer, a frame in their
 * own colour round what they are editing, and a face in the header.
 *
 *   Alex is working: typing the slide's second point, alone in the file.
 *   Alex asks, in the task's thread beside the slide (workspace.ts), for a chart, and goes back
 *     to the slide and carries on with the third point.
 *   The agent joins: its face comes into the header beside Alex's, "Deck agent joined", and its
 *     pointer comes in from the thread's side. It opens Insert, puts in a chart and plots it
 *     bar by bar inside its own frame, while Alex is still typing a hand's width away.
 *   Alex jumps in: takes the chart the agent made (the frame turns Alex's) and lines it up.
 *   The agent answers that: it comes back to the chart where Alex left it and adds the labels.
 *
 * Every moment below is in milliseconds from the start of the chapter's work.
 */
const at = (ms: number): number => shareOf("deck", ms);
const pct = (ms: number): string => `${Number((at(ms) * 100).toFixed(3))}%`;
export const DECK = {
  /** Alex's second point is typed, and the caret rests after it. */
  second: [1400, 3100, 3300],
  /** Alex's pointer leaves the slide for the thread, and comes back from it. */
  leaves: [3450, 3850],
  returns: [9100, 9600],
  third: [10000, 11600, 11800],
  /** The agent is in the file. */
  joins: 9050,
  insert: 10000,
  chart: 10950,
  bars: [11600, 12100, 12600, 13100],
  title: 13450,
  /** Alex takes the chart, drags it into line, and lets go. */
  grab: 14250,
  drop: 15400,
  labels: [15850, 16000, 16150, 16300],
  done: 16500,
} as const;

/** Where things are on the page, in its ems: the chart's corner as dropped, and as lined up. */
const DROPPED = [13.41, 10.05] as const;
const ALIGNED = [12.65, 9.47] as const;
const place = (x: string, y: string): string => `transform: translate(${x}, ${y})`;
const show = (name: string, ...spans: (readonly [number, number])[]): string =>
  `@keyframes ${name} { 0% { opacity: 0; } ${spans
    .map(
      ([from, to]) =>
        `${pct(from)} { opacity: 0; } ${pct(from + 150)}, ${pct(to)} { opacity: 1; } ${pct(to + 150)} { opacity: 0; }`,
    )
    .join(" ")} 100% { opacity: 0; } }`;

fileKeyframes(
  "pp-deck",
  [
    // Alex's pointer: resting by the text, off to the thread, back to start the third point, and
    // at the end to the chart's corner and along with it as it is dragged into line.
    pointerPath(
      "pp-person-deck",
      [11.4, 13.9],
      [
        [at(DECK.leaves[0]), at(DECK.leaves[1]), 23.3, 16.4],
        [at(DECK.returns[0] - 10), at(DECK.returns[0]), 23.3, 14.4, 0],
        [at(DECK.returns[0]), at(DECK.returns[1]), 6.3, 14.62],
        [at(9780), at(10050), 10.9, 15.75],
        [at(13650), at(14150), DROPPED[0], DROPPED[1]],
        [at(DECK.grab + 50), at(DECK.drop), ALIGNED[0], ALIGNED[1], 0],
        // Let go, and out of the chart's way: what the agent does next is not to be covered.
        [at(DECK.drop + 180), at(DECK.drop + 520), 10.6, 16.1],
      ],
      place,
    ),
    `@keyframes pp-presence-deck { 0%, ${pct(3760)} { opacity: 1; } ${pct(3890)}, ${pct(9080)} { opacity: 0; } ${pct(9200)}, ${pct(16600)} { opacity: 1; } ${pct(16750)}, 100% { opacity: 0; } }`,
    // The agent's pointer: in from the thread's side to Insert, to Chart, along the bars as each
    // one is plotted, out of Alex's way, and back across the chart to label it.
    pointerPath(
      "pp-agent-deck",
      [23.4, 8.6],
      [
        [at(9200), at(9850), 3.54, 2.17],
        [at(10150), at(10650), 15.36, 3.32],
        [at(10950), at(11450), 15.18, 14.79],
        [at(11850), at(12030), 17.43, 14.79, 0.25],
        [at(12350), at(12530), 19.68, 14.79, 0.25],
        [at(12850), at(13030), 21.93, 14.79, 0.25],
        [at(13300), at(13650), 22.7, 16.5],
        [at(15450), at(15850), 13.6, 10.9],
        [at(15850), at(16350), 20.9, 12.6, 0.12],
      ],
      place,
    ),
    show("pp-agent-show", [9100, 16600]),
    // The name tag keeps clear of the page's edges and of what the pointer is working on.
    `@keyframes pp-label-deck { 0%, ${pct(10050)} { top: 1.45em; left: 1.02em; } ${pct(10300)}, ${pct(11000)} { top: 1.45em; left: -5.8em; } ${pct(11200)}, 100% { top: 2.4em; left: -7.8em; } }`,
    // Alex's frame round the text while typing in it, and the "You · Typing" tag under it.
    `@keyframes pp-editframe { 0%, ${pct(3500)} { opacity: 1; } ${pct(3600)}, ${pct(9650)} { opacity: 0; } ${pct(9750)}, ${pct(12050)} { opacity: 1; } ${pct(12200)}, 100% { opacity: 0; } }`,
    show("pp-you-edit", [1200, 3400], [9850, 11900]),
    // The agent's frame round the chart: while it builds it, and again when it labels it.
    show("pp-aiframe", [DECK.chart, DECK.grab - 150], [15600, 16400]),
    `@keyframes pp-joined { 0%, ${pct(DECK.joins)} { opacity: 0; transform: translateY(-0.5em); } ${pct(DECK.joins + 260)}, ${pct(10750)} { opacity: 1; transform: none; } ${pct(11000)}, 100% { opacity: 0; transform: translateY(-0.3em); } }`,
    `@keyframes pp-face { 0%, ${pct(DECK.joins)} { opacity: 0; scale: 0.4; } ${pct(DECK.joins + 160)} { opacity: 1; scale: 1.16; } ${pct(DECK.joins + 340)}, 100% { opacity: 1; scale: 1; } }`,
    // When the ribbon turns to Insert, and when the chart is taken, dragged and let go.
    `.pp { --deck-insert: ${at(DECK.insert)}; --deck-caret: ${at(DECK.second[0])}; --deck-grab: ${at(DECK.grab)}; --deck-drag: ${at(DECK.drop - DECK.grab - 50)}; --deck-held: ${at(DECK.drop + 250 - DECK.grab)}; }`,
  ].join("\n"),
);

// Coordinates are in page em. The phone uses the exact same path as the pointer on the Mac so
// remote touch control from the iPhone moves in 1:1 lockstep on both screens.
export const DECK_START: readonly [x: number, y: number] = [19.4, 10.6];
export const DECK_SPOT: readonly [x: number, y: number] = [14.425, 13.45];

const paths = {
  slide: "M2 5h16v11H2z M2 8h16 M12 2v5 M9.5 4.5h5",
  layout: "M2 3h16v14H2z M4.5 6h11 M4.5 9h4v5h-4z M11 9h4.5v5H11z",
  undo: "M7 3 3 7l4 4 M3 7h8a5 5 0 0 1 0 10",
  table: "M2 3h16v14H2z M2 7h16 M2 12h16 M7 3v14 M13 3v14",
  image: "M2 3h16v14H2z M3 15l5-5 3 3 3-5 4 6 M6 7h1",
  shape: "M2 3h10v9H2z M17 10a5 5 0 1 1-9 5 5 5 0 0 1 9-5Z",
  chart: "M2 17h16 M4 14V8h2v6z M9 14V3h2v11z M14 14V6h2v8z",
  text: "M1 3h18v14H1z M6 7V6h8v1 M10 6v8 M8 14h4",
  link: "M8 7l3-3a4 4 0 0 1 6 6l-3 3 M12 13l-3 3a4 4 0 0 1-6-6l3-3 M7 13l6-6",
  notes: "M2 3h16v10l-4 4H2z M14 17v-4h4 M5 7h10 M5 10h7",
  share: "M3 9v8h14V9 M10 13V2 M6 6l4-4 4 4",
  search: "M13 7a5.5 5.5 0 1 1-11 0 5.5 5.5 0 0 1 11 0z M11.5 11.5l6 6",
  cloud: "M9 15H5a3.5 3.5 0 0 1-1-7 5.5 5.5 0 0 1 10.5-1A4 4 0 0 1 18 12 M10 14l2.5 2.5L18 11",
  list: "M2 5h1 M6 5h12 M2 10h1 M6 10h12 M2 15h1 M6 15h12",
};
const icon = (name: keyof typeof paths) =>
  `<svg class="pp-icon" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
const mark = `<svg class="pp-mark" viewBox="0 0 32 32" aria-hidden="true"><circle cx="18" cy="16" r="13" fill="#d35230"/><path d="M18 3a13 13 0 0 1 13 13H18Z" fill="#ff906a"/><path d="M18 3A13 13 0 0 0 5 16h13Z" fill="#ee6f48"/><rect x="1" y="8" width="17" height="17" rx="2" fill="#b93416"/><path d="M6.5 21V12h4a3 3 0 1 1 0 6H8.6v3Zm2.1-5h1.7c1.7 0 1.7-2.2 0-2.2H8.6Z" fill="white"/></svg>`;

const handles = `<i class="pp-handles">${Array.from({ length: 9 }, (_, i) => (i === 4 ? "" : `<i style="left:${(i % 3) * 50}%;top:${Math.floor(i / 3) * 50}%"></i>`)).join("")}</i>`;
const regions = [
  ["West", 4.2],
  ["East", 3.1],
  ["Central", 2.4],
  ["South", 1.9],
] as const;

const bars = regions
  .map(
    ([name, value], i) =>
      `<div class="pp-series" style="--pp-at:${at(DECK.bars[i] ?? 0)};--pp-height:${value * 0.8}em">
     <div class="pp-column"><i class="pp-ink${i === 0 ? " pp-west" : ""}"></i>
       <span class="pp-value pp-reveal" style="--pp-at:${at(DECK.labels[i] ?? 0)}">$${value.toFixed(1)}M</span>
       ${i === 0 ? handles + '<b class="pp-gain">+31%</b>' : ""}
     </div><span class="pp-region">${name}</span>
   </div>`,
  )
  .join("");

// Give punctuation and spaces more time. Word wrappers keep the developing lines stable.
function bullet(line: string, start: number, end: number, release: number) {
  const weights = Array.from(
    line,
    (ch, i) =>
      (ch === " " ? 1.35 : 0.88 + (i % 4) * 0.06) + (/[.,]/.test(line[i - 1] ?? "") ? 2.4 : 0),
  );
  const scale = (end - start) / weights.slice(1).reduce((sum, n) => sum + n, 0);
  let at = start;
  let i = 0;
  const words = line.split(/( )/).map((word) => {
    const glyphs = Array.from(word, (ch) => {
      const next = i + 1 === line.length ? release : at + weights[i + 1]! * scale;
      const glyph = `<span class="pp-glyph pp-reveal" style="--pp-at:${at.toFixed(5)};--pp-beat:${(next - at).toFixed(5)}">${ch === " " ? "&nbsp;" : ch}</span>`;
      at = next;
      i++;
      return glyph;
    }).join("");
    return word === " " ? glyphs + "<wbr>" : `<span class="pp-word">${glyphs}</span>`;
  });
  return `<div class="pp-bullet"><i class="pp-dot pp-reveal" style="--pp-at:${start}"></i>${words.join("")}</div>`;
}

const chart = `<div class="pp-chart pp-reveal" style="--pp-at:${at(DECK.chart)}">
  <b class="pp-chart-title pp-reveal" style="--pp-at:${at(DECK.title)}">Q4 revenue by region</b>
  <i class="pp-aiframe"><span>${AGENT_MARK}Deck agent</span></i>
  ${handles}<div class="pp-plot">${[4, 2, 0].map((v) => `<i class="pp-gridline" style="bottom:${v * 0.8}em"><span>$${v}M</span></i>`).join("")}${bars}</div>
</div>`;
const slide = `<div class="pp-slide">
  <div class="pp-kicker">Financial performance</div>
  <div class="pp-title">Revenue by region</div>
  <div class="pp-copy">
    <i class="pp-editframe">${handles}<span class="pp-you-edit"><i></i>You · Typing</span></i>
    <div class="pp-bullet"><i class="pp-dot"></i>West grew 31%, our best quarter.</div>
    ${bullet("Central is flat. Plan a push in Q1.", at(DECK.second[0]), at(DECK.second[1]), at(DECK.second[2]))}
    ${bullet("East held steady.", at(DECK.third[0]), at(DECK.third[1]), at(DECK.third[2]))}
  </div>${chart}<i class="pp-guide"></i>
  <div class="pp-folio"><span>Q4 Board Deck</span><span>03</span></div>
</div>`;

const otherSlides = [
  ["Q4 Business Review", "Quarterly operating results"],
  ["Quarter at a glance", "Q4 highlights"],
  ["Revenue by region", "Financial performance"],
  ["Product mix", "Share of net sales"],
  ["Operating margin", "Quarterly trend"],
  ["Q1 priorities", "Commercial outlook"],
];
const miniFigures = [
  "",
  "<strong>$11.6M</strong><strong>+12%</strong><strong>24%</strong>",
  '<svg viewBox="0 0 70 22"><rect x="34" y="4" width="6" height="16" fill="#dc6428"/><rect x="43" y="8" width="6" height="12" fill="#52767b"/><rect x="52" y="11" width="6" height="9" fill="#52767b"/><rect x="61" y="13" width="6" height="7" fill="#52767b"/><path d="M2 7h22M2 12h18M2 17h20" stroke="#90a4a8" stroke-width="1.6"/></svg>',
  '<i class="pp-donut"></i>',
  '<svg viewBox="0 0 70 20"><path d="M1 18 15 14 28 15 42 9 54 10 69 3" fill="none" stroke="#52767b" stroke-width="2.5"/></svg>',
  '<i class="pp-mini-list"></i>',
];
const thumbs = otherSlides
  .map(
    ([name, sub], i) =>
      `<div class="pp-thumb pp-thumb-${i + 1}"><span class="pp-index">${i + 1}</span><div class="pp-paper"><b>${name}</b><small>${sub}</small><div class="pp-mini-figure">${miniFigures[i]}</div></div></div>`,
  )
  .join("");

const command = (name: keyof typeof paths, label: string) =>
  `<span class="pp-command">${icon(name)}${label}</span>`;
const tabs = [
  "File",
  "Home",
  "Insert",
  "Draw",
  "Design",
  "Transitions",
  "Animations",
  "Slide Show",
  "Review",
  "View",
];
export const POWERPOINT: string = `<div class="pp" style="--pp-start-x:${DECK_START[0]}em;--pp-start-y:${DECK_START[1]}em;--pp-touch-x:${DECK_SPOT[0]}em;--pp-touch-y:${DECK_SPOT[1]}em">
  <div class="pp-header"><i class="pp-launcher"></i>${mark}<b>PowerPoint</b><span class="pp-file">Q4 Board Deck</span><span class="pp-saved">${icon("cloud")}Saved</span><span class="pp-search">${icon("search")}</span><span class="pp-joined"><i></i>Deck agent joined</span><span class="pp-faces"><span class="pp-avatar pp-avatar--ai">${AGENT_MARK}</span><span class="pp-avatar">A</span></span></div>
  <div class="pp-tabs">${tabs.map((t) => `<span class="pp-tab pp-tab-${t.toLowerCase().replace(" ", "-")}">${t}</span>`).join("")}<span class="pp-share">${icon("share")}Share</span></div>
  <div class="pp-ribbon"><div class="pp-home">${icon("undo")}<i></i>${command("slide", "New Slide")}${icon("layout")}<i></i><span class="pp-select">Aptos</span><span class="pp-select">18</span><b>B</b><em>I</em><u>U</u><i></i>${icon("list")}<span>···</span></div>
  <div class="pp-insert pp-reveal" style="--pp-at:${at(DECK.insert)}">${command("slide", "New Slide")}${command("table", "Table")}${command("image", "Pictures")}${command("shape", "Shapes")}${command("chart", "Chart")}${command("text", "Text Box")}${icon("link")}<span>···</span></div></div>
  <div class="pp-rail">${thumbs}</div>${slide}
  <div class="pp-status"><span>Slide 3 of 9</span><span>${icon("notes")} Notes</span>${icon("layout")}<span>−</span><i class="pp-zoom"></i><span>+</span><span>75%</span></div>
  ${youCursor(
    [at(9690), at(DECK.grab)],
    [{ at: at(14150), to: at(DECK.drop + 160), text: "Aligning chart" }],
    at(14150),
    "fc--deck",
  )}${agentCursor(
    "deck",
    [at(DECK.insert), at(10800)],
    [
      { at: at(9300), to: at(DECK.insert), text: "Opening Insert" },
      { at: at(DECK.insert), to: at(DECK.chart), text: "Inserting chart" },
      { at: at(DECK.chart), to: at(13500), text: "Plotting Q4 revenue" },
      { at: at(15550), to: at(16450), text: "Adding labels" },
    ],
    "fc--deck",
  )}${youCursor(
    [0.245],
    [{ at: 0.02, text: "from iPhone", phone: true }],
    undefined,
    "fc--phone",
  )}${agentCursor("deck", [0.785], [{ at: 0.71, text: "Highlighting West" }], "fc--phone")}
</div>`;
