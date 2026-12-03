import "./iphone.css";
import { AGENT_MARK, LOGOS } from "../logos.js";
import { PACER } from "./pages/pacer.js";
import { DECK_SPOT, DECK_START, POWERPOINT } from "./pages/powerpoint.js";

/**
 * The hero film's iPhone. In the opening scenes it runs the Opensteer app, and in the docket
 * scene the agent asks the person a question on it. Later, an agent checks in from the TAP Air Portugal app's My Trips tab.
 */

/** A boarding pass code: three finder squares and a fixed scatter of modules. Not a real code. */
function code(): string {
  const size = 21;
  const finder = (x: number, y: number): string =>
    `<path d="M${x} ${y}h7v7h-7z"/><path fill="#fff" d="M${x + 1} ${y + 1}h5v5h-5z"/><path d="M${x + 2} ${y + 2}h3v3h-3z"/>`;
  let seed = 7;
  let cells = "";
  for (let y = 0; y < size; y += 1)
    for (let x = 0; x < size; x += 1) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const corner = (x < 8 && y < 8) || (x > 12 && y < 8) || (x < 8 && y > 12);
      if (!corner && seed % 5 < 2) cells += `M${x} ${y}h1v1h-1z`;
    }
  return `<svg viewBox="-1 -1 23 23" aria-hidden="true"><path d="${cells}"/>${finder(0, 0)}${finder(14, 0)}${finder(0, 14)}</svg>`;
}

/* ---------- iOS ---------- */
const SIGNAL = `<svg class="ph__sig" viewBox="0 0 18 12" aria-hidden="true"><rect x="0" y="7.6" width="3.3" height="4.4" rx="1"/><rect x="4.9" y="5.2" width="3.3" height="6.8" rx="1"/><rect x="9.8" y="2.6" width="3.3" height="9.4" rx="1"/><rect x="14.7" y="0" width="3.3" height="12" rx="1"/></svg>`;
const WIFI = `<svg class="ph__wifi" viewBox="0 0 16 12" aria-hidden="true"><path d="M8 2.4c2.4 0 4.6.9 6.2 2.5.2.2.5.2.7 0l.9-.9c.2-.2.2-.5 0-.7A11.2 11.2 0 0 0 8 .1C5 .1 2.3 1.2.2 3.3c-.2.2-.2.5 0 .7l.9.9c.2.2.5.2.7 0A8.8 8.8 0 0 1 8 2.4z"/><path d="M8 6c1.4 0 2.6.5 3.6 1.4.2.2.5.2.7 0l.9-.9c.2-.2.2-.5 0-.7A7.5 7.5 0 0 0 8 3.7c-2 0-3.8.8-5.2 2.1-.2.2-.2.5 0 .7l.9.9c.2.2.5.2.7 0C5.4 6.5 6.6 6 8 6z"/><path d="M10.4 9.1c.2-.2.2-.5 0-.7A3.6 3.6 0 0 0 8 7.5c-.9 0-1.8.3-2.4.9-.2.2-.2.5 0 .7l2.1 2.1c.2.2.5.2.7 0z"/></svg>`;
const BATTERY = `<svg class="ph__bat" viewBox="0 0 27 13" aria-hidden="true"><rect x="0.5" y="0.5" width="23" height="12" rx="3.8" fill="none" stroke="currentColor" stroke-opacity="0.38"/><rect x="2" y="2" width="20" height="9" rx="2.4"/><path d="M25 4.3v4.4c.9-.3 1.5-1.2 1.5-2.2S25.9 4.6 25 4.3z" fill-opacity="0.4"/></svg>`;

/* ---------- TAP Air Portugal ---------- */
/** TAP's wordmark, drawn after its shapes: a green T, an A where the green meets the red, a red P. */
const TAP = `<svg class="ph__tap-logo" viewBox="0 0 44 20" aria-hidden="true">
  <path fill="#8dc63f" d="M0 0h16v5.4h-5V20H5V5.4H0z"/>
  <path fill="#5bb431" d="M5 5.4h6V20H5z" opacity="0.8"/>
  <path fill="#e30613" d="M16.6 0h6.6L29 20h-6l-.9-3.6h-5.4L15.8 20H10z"/>
  <path fill="#8dc63f" d="M16.6 0h3.3L14.6 20H10z"/>
  <path fill="#fff" d="m19.4 6.6-1.7 5.6h3.2z"/>
  <path fill="#e30613" d="M28 0h8.6c4.8 0 7.4 2.3 7.4 6.4 0 4.3-2.8 6.8-7.6 6.8h-2.4V20h-6zm6 5v3.4h1.8c1.3 0 2-.6 2-1.7S37.1 5 35.8 5z"/>
</svg>`;
const PIN = `<svg viewBox="0 0 10 12" aria-hidden="true"><path d="M5 0a4.6 4.6 0 0 0-4.6 4.6C.4 8 5 12 5 12s4.6-4 4.6-7.4A4.6 4.6 0 0 0 5 0zm0 6.3a1.7 1.7 0 1 1 0-3.4 1.7 1.7 0 0 1 0 3.4z"/></svg>`;
const TICKET = `<svg viewBox="0 0 20 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M2.6 5.2 14.2 1l1.1 3a2 2 0 0 0 1.4 3.9l1.1 3L6.2 15l-1.1-3a2 2 0 0 0-1.4-3.9z"/><path d="M7.6 6.8l4.6-1.7M8.6 9.4l3.4-1.2" stroke-linecap="round"/></svg>`;
const BELL = `<svg viewBox="0 0 16 18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M3 12.6V8a5 5 0 0 1 10 0v4.6l1.4 1.6H1.6z"/><path d="M6.2 16.2a1.9 1.9 0 0 0 3.6 0" stroke-linecap="round"/></svg>`;
const GEAR = `<svg viewBox="0 0 18 18" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6"><circle cx="9" cy="9" r="2.6"/><path d="M9 1.4v2.2M9 14.4v2.2M1.4 9h2.2M14.4 9h2.2M3.6 3.6l1.6 1.6M12.8 12.8l1.6 1.6M3.6 14.4l1.6-1.6M12.8 5.2l1.6-1.6" stroke-linecap="round"/></svg>`;
const FLAG = `<svg viewBox="0 0 20 20" aria-hidden="true"><clipPath id="ph-flag"><circle cx="10" cy="10" r="10"/></clipPath><g clip-path="url(#ph-flag)"><path fill="#012169" d="M0 0h20v20H0z"/><path stroke="#fff" stroke-width="4" d="m0 0 20 20M20 0 0 20"/><path stroke="#c8102e" stroke-width="1.4" d="m0 0 20 20M20 0 0 20"/><path stroke="#fff" stroke-width="6" d="M10 0v20M0 10h20"/><path stroke="#c8102e" stroke-width="3.4" d="M10 0v20M0 10h20"/></g></svg>`;
const PLANE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/></svg>`;
const CHECK = `<svg viewBox="0 0 14 12" aria-hidden="true"><path d="M1.6 6.4 5.2 10 12.4 1.8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const CLOSE = `<svg viewBox="0 0 10 10" aria-hidden="true"><path d="m1.5 1.5 7 7m0-7-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;

/** The tab bar, as in the app: Home (the logo), Book, Check-in, My Trips, More. */
const TAB_BOOK = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M20.6 3.4c-.9-.9-2.4-.8-3.4.2l-3.3 3.3-8.1-2.3-1.6 1.6 6.4 3.6-3.2 3.3-2.6-.4-1.2 1.2 3.4 1.8 1.8 3.4 1.2-1.2-.4-2.6 3.3-3.2 3.6 6.4 1.6-1.6-2.3-8.1 3.3-3.3c1-1 1.1-2.5.2-3.4z"/></svg>`;
const TAB_CHECK = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8.2 12.2 2.6 2.6 5-5.4"/></svg>`;
const TAB_MORE = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M4.5 6.5h15M4.5 12h15M4.5 17.5h15"/></svg>`;
const TAB_TRIPS = TICKET;

/** The trip's photo: Lisbon at dusk from across the Tagus, with the red suspension bridge. */
const LISBON = `<svg class="ph__photo" viewBox="0 0 110 74" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
  <defs>
    <linearGradient id="ph-sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1d2a55"/><stop offset="0.45" stop-color="#5a4a7a"/><stop offset="0.78" stop-color="#d98a6a"/><stop offset="1" stop-color="#f2b880"/></linearGradient>
    <linearGradient id="ph-river" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#b9786a"/><stop offset="1" stop-color="#2a2744"/></linearGradient>
    <radialGradient id="ph-sun" cx="0.72" cy="0.7" r="0.4"><stop offset="0" stop-color="#ffd7a0" stop-opacity="0.9"/><stop offset="1" stop-color="#ffd7a0" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="110" height="74" fill="url(#ph-sky)"/>
  <rect width="110" height="74" fill="url(#ph-sun)"/>
  <path fill="#3a3354" d="M0 50c10-3 20-4 30-3l14-6 12 3 16-2 14 3 24-2v12H0z"/>
  <rect y="54" width="110" height="20" fill="url(#ph-river)"/>
  <g fill="#b3392b">
    <rect x="58" y="22" width="1.8" height="36"/><rect x="86" y="22" width="1.8" height="36"/>
    <path d="M30 51h80v1.6H30z"/>
  </g>
  <path d="M30 50.5Q45 49 58.9 23M58.9 23Q73 44 86.9 23M86.9 23Q99 47 110 49" fill="none" stroke="#b3392b" stroke-width="0.6"/>
  <path d="M0 74V48l4-1 2-4 3 .5 1 3 4-.8 2-5 3 1.2 1 4 5-1.2 3 1 4-.6 2 2 3-.2 2 2.4L42 74z" fill="#141a33"/>
  <g fill="#ffcf8a" opacity="0.85"><rect x="5" y="50" width="0.8" height="0.8"/><rect x="12" y="47" width="0.8" height="0.8"/><rect x="16" y="52" width="0.8" height="0.8"/><rect x="22" y="49" width="0.8" height="0.8"/><rect x="28" y="51" width="0.8" height="0.8"/><rect x="33" y="53" width="0.8" height="0.8"/><rect x="9" y="55" width="0.8" height="0.8"/><rect x="25" y="56" width="0.8" height="0.8"/></g>
  <path d="M42 62h68v12H42z" fill="#1c1a33" opacity="0.4"/>
</svg>`;

/* ---------- Opensteer ---------- */
const PHO_BACK = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M10.5 2.5 5 8l5.5 5.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const PHO_LOCK = `<svg viewBox="0 0 16 16" aria-hidden="true" fill="currentColor"><path d="M4.4 7V5.2a3.6 3.6 0 0 1 7.2 0V7h.3c.7 0 1.2.5 1.2 1.2v5.4c0 .7-.5 1.2-1.2 1.2H4.1c-.7 0-1.2-.5-1.2-1.2V8.2C2.9 7.5 3.4 7 4.1 7zm1.6 0h4V5.2a2 2 0 0 0-4 0z"/></svg>`;
const PHO_EYE = `<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.4"><path d="M1.2 8S3.6 3.4 8 3.4 14.8 8 14.8 8 12.4 12.6 8 12.6 1.2 8 1.2 8z"/><circle cx="8" cy="8" r="2.1"/></svg>`;
const PHO_PLUS = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
const PHO_SEND = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3.4M3.8 7.4 8 3.2l4.2 4.2" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const PHO_CHECK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5.4 12.6 10 17.2 18.8 7.4" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** One task on the app's list: the agent's mark, its title, and where it stands. */
const task = (mark: string, tone: string, title: string, note: string): string =>
  `<div class="pho-task"><span class="pho-task-mark pho-task-mark--${tone}">${mark}</span><div class="pho-task-name"><b>${title}</b><small>${note}</small></div></div>`;

/** A task's header: back to the list, its title, and the agent working on it. */
const head = (
  title: string,
  agent: string,
  mark: string,
  byline: string,
): string => `<div class="pho-thread-head">
  <span class="pho-back">${PHO_BACK}</span>
  <div class="pho-head-text">
    <b>${title}</b>
    <span class="pho-byline"><i class="pho-agent pho-agent--${agent}">${mark}</i>${byline}</span>
  </div>
</div>`;

/** The Mac's browser, live and scaled down: the page module itself, in a clipped rounded frame. */
const watch = (
  address: string,
  page: string,
  over = "",
  controllable = false,
): string => `<div class="pho-watch">
  <div class="pho-address">
    <span>${PHO_LOCK}${address}</span>
    <b class="pho-live-mark"><i></i>Live</b>
  </div>
  <div class="pho-picture"><div class="pho-page">${page}</div>${over}${
    controllable ? `<span class="pho-ctrl-pill"><i></i>Controlling Mac live</span>` : ""
  }</div>
</div>`;

/**
 * The phone chapter's screen: the Q4 Board Deck task in the Opensteer app, drawn at an iPhone's
 * true measure. Every length is in points (`--pt`, iphone.css), on the 402 by 874 point screen of
 * an iPhone 16 Pro, and the sizes are the app's own (apps/mobile/src/theme.ts): 17 point body
 * and titles, 13 point captions, a 48 point composer capsule with 24 point corners, 44 point
 * touch targets, a bubble with 20 point corners. Nothing is enlarged to be read: the camera
 * comes to the phone instead.
 *
 * What happens on it, as shares of the chapter's work: a finger on the live picture steers the
 * Mac (to 0.36); a tap in the message box brings up the keyboard and opens the composer to its
 * two-row shape (0.37); the message is typed a key at a time (0.41 to 0.565); Send is tapped
 * (0.598), the keyboard goes down and the message joins the thread; the agent works and is done.
 */
const MESSAGE = "Highlight West.";
const TYPING = [0.41, 0.565] as const;

/** When each character is typed. A thumb's rhythm: quicker inside a word, a beat longer after a space. */
const strokes = ((): readonly (readonly [ch: string, at: number])[] => {
  const gaps = [...MESSAGE].map((ch, i) =>
    i === 0 ? 0 : MESSAGE[i - 1] === " " ? 1.5 : ch === "." ? 1.3 : 1 + (i % 3) * 0.15,
  );
  const total = gaps.reduce((sum, gap) => sum + gap, 0);
  let at = 0;
  return [...MESSAGE].map((ch, i) => {
    at += gaps[i] ?? 0;
    return [ch, TYPING[0] + ((TYPING[1] - TYPING[0]) * at) / total] as const;
  });
})();
const typedText = strokes
  .map(([ch, at]) => `<span style="--at: ${at.toFixed(4)}">${ch === " " ? "&nbsp;" : ch}</span>`)
  .join("");

/**
 * The iOS keyboard, in points from its own top left: ten keys across with 6 between them and 3 at
 * the sides, rows 54 apart, each key 42 tall. Under the keys is the strip with the emoji and
 * dictation glyphs, and under that the home indicator.
 */
const KEY = { w: 34.2, h: 42, gap: 6, pitch: 54, top: 8 } as const;
type Slot = readonly [label: string, x: number, y: number, w: number, kind?: string];
const letterRow = (letters: string, x0: number, row: number): Slot[] =>
  [...letters].map((ch, i) => [ch, x0 + i * (KEY.w + KEY.gap), KEY.top + row * KEY.pitch, KEY.w]);
const ROW3_X = (402 - (7 * KEY.w + 6 * KEY.gap)) / 2;
const SHIFT_GLYPH = `<svg viewBox="0 0 20 18" aria-hidden="true"><path d="M10 1.6 2.2 9.4h4.1v6.4h7.4V9.4h4.1z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/></svg>`;
const DELETE_GLYPH = `<svg viewBox="0 0 24 18" aria-hidden="true"><path d="M8.2 1.6h12.6a1.6 1.6 0 0 1 1.6 1.6v11.6a1.6 1.6 0 0 1-1.6 1.6H8.2L1.4 9z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="m11.4 6 6 6m0-6-6 6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>`;
const EMOJI_GLYPH = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7"><circle cx="12" cy="12" r="9.6"/><path d="M7.6 14.2a5 5 0 0 0 8.8 0" stroke-linecap="round"/><circle cx="8.6" cy="9.4" r=".9" fill="currentColor"/><circle cx="15.4" cy="9.4" r=".9" fill="currentColor"/></svg>`;
const MIC_GLYPH = `<svg viewBox="0 0 18 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="5.6" y="1.6" width="6.8" height="13" rx="3.4"/><path d="M2 11.4a7 7 0 0 0 14 0M9 18.4v4"/></svg>`;
const SLOTS: readonly Slot[] = [
  ...letterRow("qwertyuiop", 3, 0),
  ...letterRow("asdfghjkl", 3 + (KEY.w + KEY.gap) / 2, 1),
  [SHIFT_GLYPH, 3, KEY.top + 2 * KEY.pitch, ROW3_X - 3 - 13, "mod"],
  ...letterRow("zxcvbnm", ROW3_X, 2),
  [DELETE_GLYPH, 402 - 3 - (ROW3_X - 3 - 13), KEY.top + 2 * KEY.pitch, ROW3_X - 3 - 13, "mod"],
  ["123", 3, KEY.top + 3 * KEY.pitch, 92, "mod word"],
  ["space", 101, KEY.top + 3 * KEY.pitch, 200, "word"],
  ["return", 307, KEY.top + 3 * KEY.pitch, 92, "mod word"],
];
const pt = (n: number): string => `calc(${Number(n.toFixed(2))} * var(--pt))`;
const keyAt = ([label, x, y, w, kind]: Slot): string =>
  `<span class="pk-key${kind ? ` ${kind.replace(/(\w+)/g, "pk-key--$1")}` : ""}" style="left:${pt(x)};top:${pt(y)};width:${pt(w)}">${label}</span>`;
/**
 * Each character as the keyboard shows it: its key lights, and a letter's key throws up the
 * enlarged copy iOS shows over a thumb. A capital is its lower-case key. The full stop is the
 * double tap on the space bar that iOS turns into one.
 */
const taps = strokes
  .map(([ch, at]) => {
    const letter = ch.toLowerCase();
    const slot = SLOTS.find(([label]) => label === (/[a-z]/.test(letter) ? letter : "space"));
    if (!slot) return "";
    const [, x, y, w] = slot;
    const pop = /[a-z]/.test(letter) ? `<b>${ch}</b>` : "";
    return `<i class="pk-tap" style="--at:${at.toFixed(4)};left:${pt(x)};top:${pt(y)};width:${pt(w)}">${pop}</i>`;
  })
  .join("");
const KEYBOARD = `<div class="pk">
  ${SLOTS.map(keyAt).join("")}${taps}
  <span class="pk-foot pk-foot--emoji">${EMOJI_GLYPH}</span><span class="pk-foot pk-foot--mic">${MIC_GLYPH}</span>
</div>`;

const MORE_GLYPH = `<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>`;

/** The touch on the live picture glides from DECK_START onto the West bar, matching the Mac cursor 1:1. */
const SPOT = `<i class="pho-touch pho-touch--spot" style="--sx: ${DECK_START[0]}; --sy: ${DECK_START[1]}; --x: ${DECK_SPOT[0]}; --y: ${DECK_SPOT[1]}"><b></b></i>`;

/**
 * The deck scene's task: the person carries on from the phone. The slide is live from the Mac;
 * they glide directly on the phone screen to select the West bar on the Mac in real time, then
 * ask the deck's agent to make it stand out.
 */
const DECK = `<div class="pho-deck">
  <div class="pd-nav">
    <span class="pd-glass pd-nav__back">${PHO_BACK}</span>
    <div class="pd-nav__title"><b><i class="pd-mark">${AGENT_MARK}</i>Q4 Board Deck</b><small>Deck agent · Opus 5.5</small></div>
    <span class="pd-glass pd-nav__more">${MORE_GLYPH}</span>
  </div>
  <div class="pho-watch">
    <div class="pho-address">
      <span>${PHO_LOCK}powerpoint.cloud.microsoft</span>
      <b class="pho-live-mark"><i></i>Live on MacBook Pro</b>
    </div>
    <div class="pho-picture"><div class="pho-page">${POWERPOINT}</div>${SPOT}<span class="pho-ctrl-pill"><i></i>Controlling Mac live</span></div>
  </div>
  <div class="pho-feed"><div class="pd-thread">
    <div class="pd-then"><p class="pho-bubble pd-earlier">Chart Q4 revenue here.</p></div>
    <p class="pd-step">${PHO_CHECK}Built the chart · slide 3</p>
    <p class="pho-line pho-line--first"><span class="pho-line-chart">Chart’s in. Numbers match the sheet.</span></p>
    <div class="pho-bubble-row"><p class="pho-bubble pd-now">${MESSAGE}</p></div>
    <div class="pho-line-row"><p class="pho-line pho-line--last"><span class="pho-line-working"><i class="pho-spinner"></i>Highlighting West</span><span class="pho-line-done"><i class="pho-done-mark">${PHO_CHECK}</i>Done. West is highlighted.</span></p></div>
  </div></div>
  <div class="pho-composer">
    <span class="pho-field"><span class="pho-placeholder">Message</span><span class="pho-typed">${typedText}</span><i class="pho-caret"></i></span>
    <div class="pd-tools">
      <span class="pho-composer-plus">${PHO_PLUS}</span>
      <span class="pd-pill">${LOGOS.claude}Opus 5.5</span>
      <span class="pd-mic">${MIC_GLYPH}</span>
      <span class="pho-send">${PHO_SEND}</span>
    </div>
  </div>
  <i class="pd-lift"></i>
  ${KEYBOARD}
  <i class="pd-thumb pd-thumb--field"></i><i class="pd-thumb pd-thumb--send"></i>
</div>`;

/**
 * The Opensteer phone app in the opening scenes. On Frame 1 it mirrors the exact four jobs living
 * on your Mac; during Beat 4 (Phone) it opens Q4 Board Deck live so you steer your Mac from iPhone.
 */
const OPENSTEER_PHONE = `<div class="pho-app" aria-hidden="true" inert>
  <div class="pho-list">
    <div class="pho-brand"><i class="orb"></i>Opensteer</div>
    <div class="pho-list-head"><b>Tasks</b><span>${PHO_PLUS}</span></div>
    <div class="pho-section">Active</div>
    <div class="pho-task pho-task--watch">
      <span class="pho-task-mark pho-task-mark--deck">${AGENT_MARK}</span>
      <div class="pho-task-name">
        <b>Q4 Board Deck</b>
        <small class="pho-note"><span class="pho-note-watch">Live on MacBook Pro</span><span class="pho-note-needs">Needs you</span></small>
      </div>
      <i class="pho-pulse"></i>
    </div>
    <div class="pho-section">On your Mac</div>
    ${task(AGENT_MARK, "sales", "Sales report", "Daily · 7:00 AM")}
    ${task(AGENT_MARK, "invoice", "SAP Invoice", "Needs approval")}
    ${task(AGENT_MARK, "door", "Front door", `${PHO_EYE}Watching`)}
  </div>
  <div class="pho-thread">
    ${head("Kessler v. Dunmore docket", "claude", LOGOS.claude, "Claude · Opus 5.5")}
    <div class="pho-thread-body">
      ${watch("ecf.cand.uscourts.gov", PACER)}
      <div class="pho-ask">
        <div class="pho-ask-body">
          <p class="pho-found">New filing: Motion to Compel. Response due Dec 22.</p>
          <p class="pho-question">Add the Dec 22 deadline to the calendar and tell Dana?</p>
          <div class="pho-answer">
            <div class="pho-btns">
              <span class="pho-btn">Not now</span>
              <span class="pho-btn pho-btn--yes">Add it<i class="pho-touch pho-touch--yes"></i></span>
            </div>
            <div class="pho-adding"><i class="pho-spinner"></i>Adding the deadline…</div>
          </div>
        </div>
        <div class="pho-finished">
          <span class="pho-check">${PHO_CHECK}</span>
          <b>Done.</b>
          <span>The Dec 22 deadline is on the calendar.</span>
        </div>
      </div>
    </div>
  </div>
  ${DECK}
  <div class="pho-banner">
    <span class="pho-banner-icon"><i class="orb"></i></span>
    <div class="pho-banner-text">
      <span class="pho-banner-app"><span>Opensteer</span><time>now</time></span>
      <b>Needs you</b>
      <span class="pho-banner-body">New filing in Kessler v. Dunmore. Add the Dec 22 deadline?</span>
    </div>
  </div>
  <i class="pho-touch pho-touch--banner"></i>
</div>`;

/** Wrap a continuous metal band around the two rounded faces, including the four bends. */
function rails(): string {
  const radius = 2.15;
  const corners = [
    [12.6 - radius, radius, -90, "right"],
    [12.6 - radius, 26.4 - radius, 0, "bottom"],
    [radius, 26.4 - radius, 90, "left"],
    [radius, radius, 180, "top"],
  ] as const;
  const points = corners.flatMap(([cx, cy, start, side]) =>
    Array.from({ length: 9 }, (_, i) => {
      const angle = ((start + (90 * i) / 8) * Math.PI) / 180;
      return {
        x: cx + radius * Math.cos(angle),
        y: cy + radius * Math.sin(angle),
        side: i === 8 ? side : "bend",
      };
    }),
  );
  return points
    .map((point, i) => {
      const next = points[(i + 1) % points.length]!;
      const dx = next.x - point.x;
      const dy = next.y - point.y;
      const angle = Math.atan2(dy, dx);
      // The window lights the left side. Each bend turns a little farther from it.
      const tone = Math.round(57 - 20 * Math.sin(angle) + 8 * Math.cos(angle));
      const style = `left:${point.x.toFixed(3)}em;top:${point.y.toFixed(3)}em;width:${(Math.hypot(dx, dy) + 0.055).toFixed(3)}em;--rail-tone:${tone}%;transform:rotateZ(${angle.toFixed(5)}rad) rotateX(90deg)`;
      const detail =
        point.side === "bottom"
          ? '<b class="ph__port"></b>'
          : point.side === "left"
            ? '<b class="ph__key ph__key--action"></b><b class="ph__key ph__key--up"></b><b class="ph__key ph__key--down"></b>'
            : point.side === "right"
              ? '<b class="ph__key ph__key--side"></b>'
              : "";
      return `<i class="ph__rail ph__rail--${point.side}" style="${style}">${detail}</i>`;
    })
    .join("");
}

export const PHONE: string = `<div class="ph">
  <i class="ph__contact" aria-hidden="true"></i>
  <div class="ph__shell">
    <div class="ph__back" aria-hidden="true"></div>
    <div class="ph__camera" aria-hidden="true"><i></i><i></i><i></i></div>
    ${rails()}
    <div class="ph__body fl-shade"><div class="ph__glass"><div class="ph__scr">
    <div class="ph__st">
      <span class="ph__time">9:41</span>
      <span class="ph__sys">${SIGNAL}${WIFI}${BATTERY}</span>
    </div>
    <i class="ph__isl"></i>
    <div class="ph__hdr">
      <span class="ph__av">AM</span>
      <span class="ph__miles"><b>TAP Miles&amp;Go</b><span>12.480 <i>M</i></span></span>
      <span class="ph__pill">${FLAG}EN</span>
      <span class="ph__icon">${GEAR}</span>
      <span class="ph__icon ph__icon--bell">${BELL}</span>
    </div>
    <div class="ph__seg"><span class="is-on">Upcoming</span><span>Past</span></div>
    <div class="ph__trip">
      ${LISBON}
      <span class="ph__city">Lisbon</span>
      <span class="ph__land">${PIN}Portugal</span>
      <span class="ph__date"><b>18</b><span>DEC</span><i>Fri.</i></span>
      <span class="ph__fno">${TICKET}TP238</span>
      <span class="ph__corner"></span>
      <span class="ph__av ph__av--card">AM</span>
    </div>
    <div class="ph__ci">
      <div class="ph__ci-row">
        <span class="ph__ok">${TAB_CHECK}</span>
        <span class="ph__ci-txt"><b>Check-in is now open</b><span>SFO ${PLANE} LIS · Departs 4:10 PM</span></span>
      </div>
      <div class="ph__facts">
        <span><i>Boarding</i><b>3:25 PM</b></span>
        <span><i>Gate</i><b>B7</b></span>
        <span class="ph__r"><i>Cabin</i><b>Economy</b></span>
      </div>
      <div class="ph__btn">
        <span class="ph__lbl ph__lbl--go">Check-in</span>
        <span class="ph__lbl ph__lbl--busy"><i class="ph__spin"></i>Checking in</span>
        <i class="ph__touch"></i>
      </div>
    </div>
    <nav class="ph__tabs">
      <span><i class="ph__tab-logo">${TAP}</i>Home</span>
      <span>${TAB_BOOK}Book</span>
      <span>${TAB_CHECK}Check-in</span>
      <span class="is-on">${TAB_TRIPS}My Trips</span>
      <span>${TAB_MORE}More</span>
    </nav>
    <i class="ph__dim"></i>
    <div class="ph__sheet">
      <i class="ph__grab"></i>
      <div class="ph__sh-top"><span>Boarding pass</span><i class="ph__x">${CLOSE}</i></div>
      <div class="ph__done"><span class="ph__done-mark">${CHECK}</span>You're checked in</div>
      <div class="ph__bp">
        <div class="ph__bp-head">${TAP}<span class="ph__bp-ap">AIR PORTUGAL</span><span class="ph__bp-fl">TP 238</span></div>
        <div class="ph__bp-rt">
          <span><b>SFO</b><i>San Francisco</i></span>
          <span class="ph__bp-pl">${PLANE}</span>
          <span class="ph__r"><b>LIS</b><i>Lisbon</i></span>
        </div>
        <div class="ph__bp-who"><i>Passenger</i><b>ALEX MORGAN</b></div>
        <div class="ph__bp-grid">
          <span><i>Gate</i><b>B7</b></span>
          <span class="ph__seat"><i>Seat</i><b>14A</b></span>
          <span><i>Group</i><b>2</b></span>
          <span class="ph__r"><i>Boards</i><b>3:25 PM</b></span>
        </div>
        <div class="ph__bp-perf"></div>
        <div class="ph__bp-code">${code()}<span>Fri, 18 Dec · Economy</span></div>
      </div>
      <span class="ph__wallet">
        <svg class="ph__wallet-icon" viewBox="0 0 28 22" aria-hidden="true">
          <rect x="0.5" y="0.5" width="27" height="21" rx="4.2" fill="#1c1c1e" stroke="#a6a6a6" stroke-width="0.6"/>
          <rect x="3" y="2.6" width="22" height="7" rx="1.6" fill="#3a9ad9"/>
          <rect x="3" y="5.4" width="22" height="7" rx="1.6" fill="#f2b636"/>
          <rect x="3" y="8.2" width="22" height="7" rx="1.6" fill="#62bb46"/>
          <rect x="3" y="11" width="22" height="7" rx="1.6" fill="#ee4337"/>
          <path d="M0.8 13.4h7.4c1 0 1.6.5 2 1.3a4 4 0 0 0 7.6 0c.4-.8 1-1.3 2-1.3h7.4v4.2a3.6 3.6 0 0 1-3.6 3.6H4.4a3.6 3.6 0 0 1-3.6-3.6z" fill="#d5d5d0"/>
        </svg>
        <span class="ph__wallet-txt"><span class="ph__wallet-add">Add to</span><span class="ph__wallet-added">Added to</span><b>Apple Wallet</b></span>
        <i class="ph__wallet-ok">${CHECK}</i>
        <i class="ph__touch ph__touch--wallet"></i>
      </span>
    </div>
    ${OPENSTEER_PHONE}
    <i class="ph__home"></i>
    <i class="ph__sheen"></i>
  </div></div></div>
  </div>
</div>`;
