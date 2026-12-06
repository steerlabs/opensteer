import "./fleet.css";
import { find, icon, reducedMotion, restart as restartClass } from "../dom.js";
import { WORK_MS } from "./film/clock.js";
import { DOORSTEP } from "./film/doorbell.js";
import { PHONE } from "./film/iphone.js";
import { MAC } from "./film/mac.js";
import { PC } from "./film/pc.js";
import { VACUUM, vacuumRun } from "./film/vacuum.js";
import { AGENT_MARK, CURSOR_MARK, GEMINI_PLAIN, LOGOS } from "./logos.js";

/**
 * The hero film: one day on a computer Alex shares with agents, about 90 seconds, looping.
 *
 * One continuous dark studio room with three lit sets drawn to one scale (one unit is 7mm): a
 * walnut desk with a MacBook Pro, a business laptop and an iPhone, a kitchen floor with a robot vacuum, and a front
 * doorstep with a doorbell camera. The camera never cuts; it flies from one to the next.
 *
 * Two different things are shown, and the film keeps them apart. In the first half the agents are
 * Alex's own, inside Opensteer: each is named for its job (Sales agent, Deck agent) and wears
 * Opensteer's agent mark, and the only place an AI maker's name appears is the model picker,
 * where Alex signs in to an AI subscription and chooses what an agent runs on. In the second
 * half the AI is another company's app, drawn as that app, which reaches Alex's devices by
 * calling Opensteer's tools over MCP: the call shows in the app's reply, and waits on one Allow.
 *
 * The cut, in the order the page's hero line is paid off:
 *   1. Wake up (7:00 AM). One take. It starts across the room, the desk small in the dark, and
 *      flies in on a long curve while the MacBook's lid lifts and its display comes on. macOS
 *      comes up and Opensteer opens out of the Dock already at work: four jobs in its sidebar,
 *      real app tabs, three devices, a real site open in the middle. Nothing here is an empty
 *      prompt waiting to be filled: the first thing seen is a computer with agents on it.
 *   2. Your apps (7:00 AM). Nobody asks for anything. The sales report runs every weekday at
 *      7:00, so the sales agent is already in Alex's own signed-in Chrome on Retail Link. "Meet
 *      Opensteer." is read as the camera lands, and "Your agents use your real browser." over the
 *      agent's first moves; it runs the report and brings the file down. Then it opens that
 *      file, which takes it out of the browser: Opensteer's app tabs turn from Chrome to Excel on
 *      the Mac, and "And every app on your computer." is read as it starts on the forecast there.
 *      Alex then turns the same tabs to PowerPoint, and that is the way into chapter 3.
 *   3. Together (9:14 AM). Alex is typing on a slide in PowerPoint and asks the deck agent for a
 *      chart, signing in to an AI subscription in the model picker on the way,
 *      and goes on typing. The deck agent joins the file (its face in the header, its own frame on the
 *      slide) and plots the chart beside Alex; Alex takes the chart and lines it up, and the agent
 *      comes back to it and labels it.
 *   4. Phone (11:30 AM). Back to find the iPhone: a finger moves the Mac's pointer, a message
 *      changes the slide, both screens change together.
 *   5. to 9. Any AI, every device (1:15 PM to 7:45 PM). Opensteer goes down into the Dock; Claude
 *      (SAP), ChatGPT (the phone), Grok (the vacuum), Muse (the doorbell) and a text message (a
 *      legacy program on the Windows laptop) each reach a device by calling Opensteer. The Allow is shown once,
 *      for Claude; the others have been let in already and go straight to work.
 *   Loop. The picture goes to black, and the opening comes up out of it: the room is only ever
 *   put back in the dark, so the lid is never seen to close and open again.
 *
 * The pace is set by what has to be taken in. A line is held for as long as it takes to read
 * once (each chapter's `reads`), and nothing that must be read happens under it. On a screen,
 * every step an agent or Alex takes is given its own moment, and a result is left up before the
 * film moves on (the scores in film/workspace.ts and the pages beside it).
 *
 * How things move is kept in three places: the camera here (`fly` between shots, `shoot` for a
 * take), pointers in film/pointer.ts, and each screen's own steps beside its markup.
 */

type Agent = "claude" | "chatgpt" | "grok" | "muse" | "instinct";
type Thing = "pc" | "mac" | "phone" | "kitchen" | "porch";
type OwnAi = "chatgpt" | "claude" | "gemini" | "grok" | "cursor";
/** Alex's own agents inside Opensteer, named for their jobs (see AGENT_MARK). */
type OwnAgent = "sales" | "deck";
type Carrier = Agent | OwnAi | OwnAgent | "touch" | "approve";

interface Place {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly rx: number;
  readonly ry: number;
}

const FLOOR = 110;

const ROOM: Record<Thing, Place> = {
  // Square to the desk's edge, as a laptop is set down.
  mac: { x: 6, y: -8, z: 0, rx: 0, ry: 0 },
  pc: { x: -48, y: -9.9, z: -8, rx: 0, ry: 9 },
  // Where the iPhone is held up to be watched and touched; it lies on the desk otherwise.
  phone: { x: 43.7, y: -5.6, z: 16.9, rx: 0, ry: -12 },
  kitchen: { x: 190, y: FLOOR - 0.5, z: 170, rx: 90, ry: 0 },
  porch: { x: -400, y: FLOOR - 165, z: -70, rx: 0, ry: 30 },
};

/** The iPhone at rest: face up on the desk to the right of the Mac, a little askew, as put down. */
const PHONE_FLAT: Place = { x: 39.5, y: 7.3, z: 15, rx: 90, ry: -7 };
/** The chapters in which the iPhone is up: from Alex steering with it until ChatGPT is done on it. */
const PHONE_UP: ReadonlySet<string> = new Set(["os-phone", "browser", "phone"]);

interface Shot {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly zoom: number;
  readonly pitch: number;
  readonly swing: number;
  readonly ox: number;
  readonly oy: number;
}

interface Framing {
  readonly zoom: number;
  readonly ox: number;
  readonly oy: number;
  readonly chat: readonly [number, number];
  readonly reach: number;
  readonly at?: readonly [number, number, number?];
}

interface Look {
  /** Where the camera looks, on the thing's own face: across, down, and (optionally) out of it. */
  readonly at: readonly [number, number, number?];
  readonly pitch: number;
  readonly angle: number;
  readonly wide: Framing;
  readonly tall: Framing;
}

interface Story {
  readonly agent: Agent;
  readonly name: string;
  readonly chapter: string;
  /** Optional single direct center line shown cleanly as the camera arrives on this chapter. */
  readonly opening?: string;
  /** Optional single direct center lines timed to exact shares of the chapter's work. */
  readonly beats?: readonly (readonly [share: number, ms: number, text: string])[];
  /**
   * How long the chapter's line stays in the middle of the frame, in milliseconds. It is set line
   * by line: long enough to be read once at an easy pace and then looked away from, and no longer.
   */
  readonly reads?: number;
  /**
   * The one outside app the film shows being let in: Opensteer's ask arrives on its phone and is
   * answered with Allow. It is shown once. The apps after it have been let in the same way, off
   * screen, and are shown simply calling Opensteer and getting to work.
   */
  readonly teaches?: true;
  readonly thing: Thing;
  readonly device:
    | "os-wake"
    | "os-sales"
    | "os-deck"
    | "os-phone"
    | "os-ask"
    | "browser"
    | "phone"
    | "vacuum"
    | "doorbell"
    | "terminal";
  readonly own?: true;
  readonly where: string;
  readonly ask: string;
  readonly wants: string;
  readonly given: string;
  readonly working: string;
  /** The Opensteer tool the outside app calls over MCP (packages/agent-tools), shown in its reply. */
  readonly tool?: string;
  /**
   * Where the outside app is being used. Most are on a phone. The one that works on the iPhone
   * itself is on the web instead, in a browser window: a second phone beside the first would
   * only confuse which of them is whose.
   */
  readonly on?: "web";
  /** What the app's own window is titled: the conversation's name, as the app would have named it. */
  readonly titled?: string;
  readonly done: string;
  readonly look: Look;
  readonly reveal?: Look;
  readonly revealAt?: number;
  readonly revealMs?: number;
  readonly revealAtTall?: number;
  readonly revealUpright?: true;
  readonly also?: Thing;
  readonly work?: number;
  readonly hold?: number;
  readonly startMs?: number;
  readonly alt?: string;
  readonly guides?: readonly (readonly [
    share: number,
    from: string,
    to: string,
    ms?: number,
    carries?: Carrier,
    label?: string,
  ])[];
  readonly moves?: readonly (readonly [
    share: number,
    look: Look,
    ms?: number,
    easing?: string,
    via?: Look,
  ])[];
  /**
   * One unbroken camera move through several looks, each passed at its own moment (milliseconds
   * from the chapter's start). It may run on past the chapter's end: the next chapter then rides
   * it instead of taking the camera for itself.
   */
  readonly take?: readonly (readonly [ms: number, look: Look])[];
}

const TOUCH_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="4" y="1.5" width="8" height="13" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M7 11.8h2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>`;
const APPROVE_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 8.4 6.5 11.6 13 4.6" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
const IMESSAGE_ICON = `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2c-3.5 0-6.2 2.3-6.2 5.2 0 1.6.8 3 2.1 4-.1.9-.6 1.8-1.3 2.3 1.3 0 2.5-.5 3.3-1.1.7.2 1.4.3 2.1.3 3.5 0 6.2-2.3 6.2-5.2S11.5 2.2 8 2.2z"/></svg>`;

const CARRIERS: readonly (readonly [Carrier, string, string, string])[] = [
  ["sales", "Sales agent", AGENT_MARK, "#8f8afb"],
  ["deck", "Deck agent", AGENT_MARK, "#4fb3e8"],
  ["chatgpt", "ChatGPT", LOGOS.chatgpt, "#36c9a0"],
  ["claude", "Claude", LOGOS.claude, "#e08362"],
  ["gemini", "Gemini", GEMINI_PLAIN, "#7ea0ff"],
  ["grok", "Grok", LOGOS.grok, "#e6e4e0"],
  ["muse", "Muse", LOGOS.muse, "#7a92ff"],
  ["instinct", "Instinct", IMESSAGE_ICON, "#349bff"],
  ["cursor", "Cursor", CURSOR_MARK, "#e6e4e0"],
  ["touch", "Live touch", TOUCH_ICON, "#f3cfc2"],
  ["approve", "Add it", APPROVE_ICON, "#71c6a5"],
];

let guideUid = 0;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));
const easeInOut = (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
const easeOut = (t: number): number => 1 - (1 - t) ** 3;

/** Exact quadratic Bézier sub-curve [a, b] via blossom / De Casteljau. */
const subQuad = (
  sx: number,
  sy: number,
  mx: number,
  my: number,
  ex: number,
  ey: number,
  a: number,
  b: number,
): [x0: number, y0: number, cx: number, cy: number, x1: number, y1: number] => {
  const ia = 1 - a;
  const ib = 1 - b;
  const x0 = ia * ia * sx + 2 * ia * a * mx + a * a * ex;
  const y0 = ia * ia * sy + 2 * ia * a * my + a * a * ey;
  const cx = ia * ib * sx + (ia * b + a * ib) * mx + a * b * ex;
  const cy = ia * ib * sy + (ia * b + a * ib) * my + a * b * ey;
  const x1 = ib * ib * sx + 2 * ib * b * mx + b * b * ex;
  const y1 = ib * ib * sy + 2 * ib * b * my + b * b * ey;
  return [x0, y0, cx, cy, x1, y1];
};

const OWN = {
  name: "Opensteer",
  thing: "mac",
  own: true,
  where: "on your Mac",
  wants: "",
  given: "",
  working: "",
} as const;
const NO_CHAT = { chat: [0.5, 0.5], reach: 0 } as const;

/**
 * The opening is one take, and it starts a long way back: the whole dark room, the desk an island
 * of lamp light in it. The camera comes down and in on a long curve while, small in the distance,
 * the MacBook's lid lifts and its screen comes on. It arrives as the lid stops, and keeps going:
 * into the screen, to the window, to the place the first words are typed.
 */
const ROOM_FAR: Look = {
  at: [20, 10, 40],
  pitch: 22,
  angle: -26,
  wide: { ...NO_CHAT, zoom: 0.22, ox: 0, oy: 0 },
  tall: { ...NO_CHAT, zoom: 0.2, ox: 0, oy: 0 },
};

/** Coming down over the desk's near edge: the lid is rising, the display's light is on the keys. */
const DESK_APPROACH: Look = {
  at: [9, 4, 14],
  pitch: 13,
  angle: -12,
  wide: { ...NO_CHAT, zoom: 0.66, ox: 0, oy: 0.4 },
  tall: { ...NO_CHAT, zoom: 0.42, ox: 0, oy: 0 },
};

/** At the desk: the MacBook Pro open and awake, the iPhone beside it waking too. */
const DESK_TWO_UP: Look = {
  at: [8.6, 1.2, 4],
  pitch: 8.5,
  angle: -6,
  wide: { ...NO_CHAT, zoom: 1.14, ox: 0, oy: -1.4 },
  tall: { ...NO_CHAT, zoom: 0.74, ox: 0, oy: -2, at: [10, 0, 4] },
};

/** Square on to the whole display: menu bar, wallpaper, Dock, and Opensteer open in the middle. */
const DESKTOP_HERO: Look = {
  at: [0.3, 0.2],
  pitch: 4.4,
  angle: 0,
  wide: { ...NO_CHAT, zoom: 1.72, ox: 0, oy: -2.9 },
  tall: { ...NO_CHAT, zoom: 1.24, ox: 0, oy: -4, at: [0.2, 0.5] },
};

/**
 * The whole Opensteer window on the Mac's screen, with its app tabs above and the Dock below.
 * The agent's work in the opening is watched from here: close enough to read, far enough that it
 * is plainly a computer with apps on it and not one web page.
 */
const DESK_WORK: Look = {
  at: [0.3, 0],
  pitch: 3.2,
  angle: 0,
  wide: { ...NO_CHAT, zoom: 1.98, ox: 0, oy: -3.3 },
  tall: { ...NO_CHAT, zoom: 1.62, ox: 0, oy: -9, at: [5, -1.2] },
};

/** The whole Opensteer window: sidebar, browser/app, and task thread. */
const WINDOW: Look = {
  at: [0.6, -0.4],
  pitch: 3,
  angle: 0,
  wide: { ...NO_CHAT, zoom: 2.16, ox: 0, oy: -4.2 },
  tall: { ...NO_CHAT, zoom: 1.72, ox: 0, oy: -9, at: [5, -1.2] },
};

/** A little toward the thread: where Alex goes to ask, with the slide still most of the frame. */
const DECK_ASK: Look = {
  at: [4.6, 0.5],
  pitch: 2.4,
  angle: 0,
  wide: { ...NO_CHAT, zoom: 2.36, ox: 0, oy: -4.2 },
  tall: { ...NO_CHAT, zoom: 2.6, ox: 0, oy: -9, at: [12, 1.6] },
};

/**
 * The MacBook Pro and the iPhone side by side. The whole phone is in the frame, top to bottom:
 * its screen is drawn at its true measure, so the frame's height is as large as it can be shown.
 */
const TWO_SHOT: Look = {
  at: [18.4, 1.8],
  pitch: 5,
  angle: 3,
  wide: { ...NO_CHAT, zoom: 1.5, ox: -5, oy: -3 },
  tall: { ...NO_CHAT, zoom: 1.95, ox: -13, oy: -5, at: [33, 2.6] },
};

const STORIES: readonly Story[] = [
  // 01: Wake up (7:00 AM). One take from the far side of the room to the Mac's screen, where
  // Opensteer is already open and a job is already running. It has no line of its own: the
  // film's first words are read over that job, in the next chapter.
  {
    ...OWN,
    agent: "claude",
    chapter: "Wake up",
    device: "os-wake",
    ask: "",
    done: "",
    alt: "A dark room at 7:00 AM, a walnut desk in a pool of lamp light. The camera flies in from across the room as a MacBook Pro's lid lifts and its display comes on beside an iPhone lying on the desk. On the Mac, macOS: Chrome, PowerPoint, Slack, Terminal and Opensteer in the Dock. Opensteer opens from the Dock already at work: four jobs in its sidebar, real app tabs and three connected devices, Walmart Retail Link open in the middle, and the sales job's thread beside it.",
    startMs: 300,
    work: 3090,
    hold: 0,
    look: ROOM_FAR,
    also: "phone",
    take: [
      [0, ROOM_FAR],
      [1300, DESK_APPROACH],
      [2350, DESK_TWO_UP],
      // Arrived, as the window finishes opening (3550 is the chapter's end).
      [3450, DESKTOP_HERO],
      // And on, slowly, through all of the agent's work in the next chapter: the whole window
      // stays in the frame (its app tabs above, the Dock below), because the point is the computer.
      [10200, DESK_WORK],
    ],
  },
  // 02: Autopilot (7:00 AM). The sales job runs on its own; the first three lines are read over it.
  {
    ...OWN,
    agent: "claude",
    chapter: "Your apps",
    beats: [
      // As the camera lands on the open window. Two words: up, read, and away before anything moves.
      [0.0063, 2000, "Meet <em>Opensteer.</em>"],
      // Over the agent's first moves in Retail Link; it clicks Run Now as the line leaves.
      [0.1531, 2600, "Your agents use <em>your real browser.</em>"],
      // As Opensteer's tabs turn from Chrome to Excel: what a browser agent cannot do.
      [0.5781, 2500, "And <em>every app on your computer.</em>"],
    ],
    device: "os-sales",
    ask: "Pull yesterday's sales.",
    done: "Forecast updated. 3 items are running low.",
    alt: "It is 7:00 AM and the sales report runs every weekday at 7:00, so your sales agent is already at work in your own signed-in Chrome on Walmart Retail Link. It checks the dates, runs Daily POS by Store and downloads the Excel report. Then it opens that file: Opensteer turns from Chrome to Microsoft Excel on your Mac, where the agent pastes yesterday's numbers into Forecast.xlsx and flags three items that are running low. You then turn Opensteer's app tabs to PowerPoint.",
    startMs: 150,
    work: WORK_MS.sales,
    hold: 80,
    look: DESK_WORK,
    guides: [
      [
        0.0563,
        ".fl-obj--mac .ws-p--sales .ws-msg",
        ".fl-obj--mac .rl .fc--agent",
        1250,
        "sales",
        "Sales agent",
      ],
    ],
  },
  // 03: Together (9:14 AM). Alex at work on a slide, the deck agent asked for and joining in.
  {
    ...OWN,
    agent: "chatgpt",
    chapter: "Together",
    // The chapter opens without words: Opensteer has just been turned to PowerPoint, and Alex is
    // typing. Its first line is read as Alex comes over to ask, and ends as the model picker
    // opens: the picker, with Alex signing in to a subscription in it, is that line's proof. The
    // second is read when the agent joins Alex on the slide, which is what it is about.
    beats: [
      [0.2101, 2400, "Bring <em>your own AI subscription.</em>"],
      // From the agent joining to its chart going in; it is gone before the bars are plotted.
      [0.5148, 2500, "Work <em>alongside your agents.</em>"],
    ],
    device: "os-deck",
    ask: "Chart Q4 revenue here.",
    done: "Chart's in. Numbers match the sheet.",
    alt: "At 9:14 AM you are typing on a slide of the Q4 Board Deck in PowerPoint, inside Opensteer. You ask your deck agent for a chart in the task's thread and go back to the slide. The agent joins the file: its face appears in the header beside yours and its pointer comes onto the slide, where it inserts a chart and plots it bar by bar inside its own frame while you keep typing. You take the chart and line it up, and the agent comes back to it and adds the labels.",
    startMs: 420,
    work: WORK_MS.deck,
    hold: 200,
    look: DESK_WORK,
    moves: [
      // Toward the thread while Alex asks and picks what the agent runs on, then back to the slide.
      [0.216, DECK_ASK, 950],
      [0.5178, WINDOW, 1050],
    ],
    guides: [
      [
        0.5325,
        ".fl-obj--mac .ws-p--deck .ws-msg",
        ".fl-obj--mac .pp .fc--agent.fc--deck",
        1250,
        "deck",
        "Deck agent",
      ],
    ],
  },
  // 04: Phone (29-39s, 11:30 AM) — Calm pullback to iPhone; 1:1 live touch + ChatGPT update both screens together.
  {
    ...OWN,
    agent: "chatgpt",
    chapter: "From your phone",
    opening: "Steer everything <em>from your phone.</em>",
    reads: 2600,
    device: "os-phone",
    ask: "Highlight West.",
    done: "Done. West is highlighted.",
    alt: "The camera pulls back smoothly to reveal your iPhone beside your Mac. Your finger mirrors and moves the Mac cursor 1:1 to select the West bar, message your deck agent to highlight West, and both screens update together.",
    startMs: 2350,
    work: WORK_MS.phone,
    hold: 450,
    look: TWO_SHOT,
    also: "phone",
    guides: [
      [
        0.045,
        ".fl-obj--phone .pho-watch",
        ".fl-obj--mac .pp > .pp-slide .pp-west",
        1200,
        "touch",
        "Live touch",
      ],
      [
        0.62,
        ".fl-obj--phone .pd-now",
        ".fl-obj--mac .pp > .pp-slide .pp-west",
        1200,
        "deck",
        "Deck agent",
      ],
    ],
  },
  // 05: Mac apps (1:15 PM) — Opensteer minimizes into the Dock; external Claude gets Allow and posts SAP invoice.
  {
    agent: "claude",
    name: "Claude",
    chapter: "Any AI app",
    opening: "Or connect <em>any AI app</em> to your computer.",
    reads: 2900,
    teaches: true,
    thing: "mac",
    device: "browser",
    where: "in SAP",
    ask: "Post the Kessler invoice in SAP. $4,280, net 30.",
    tool: "computer_use",
    titled: "Kessler invoice",
    wants: "use SAP on your Mac",
    given: "SAP on your Mac",
    working: "Working in SAP on your Mac",
    done: "Posted. Document 1900000128.",
    work: 2900,
    hold: 400,
    look: {
      at: [-1, 9],
      pitch: 17,
      angle: -8,
      wide: { zoom: 1.12, ox: 19, oy: 0, chat: [0.14, 0.5], reach: 27 },
      tall: { zoom: 1, ox: -1, oy: 24, chat: [0.5, 0.245], reach: 17 },
    },
    reveal: {
      at: [-0.3, -1.9],
      pitch: 7,
      angle: -6,
      wide: { zoom: 1.8, ox: 18, oy: 0, chat: [0.14, 0.5], reach: 0 },
      tall: { zoom: 2, ox: 0, oy: 26, chat: [0.5, 0.245], reach: 0 },
    },
    revealMs: 1200,
  },
  // 06: iPhone (2:40 PM) — Camera pans to iPhone; external ChatGPT gets Allow and checks into flight.
  {
    agent: "chatgpt",
    name: "ChatGPT",
    chapter: "Your iPhone",
    opening: "Let them use <em>your iPhone.</em>",
    reads: 2300,
    thing: "phone",
    device: "phone",
    where: "on your phone",
    ask: "Check me in for my flight.",
    tool: "computer_use",
    titled: "Flight check-in",
    on: "web",
    wants: "use your phone screen",
    given: "Phone screen",
    working: "Working on your phone",
    done: "Checked in, seat 14A. Your boarding pass is in Wallet.",
    work: 3500,
    hold: 360,
    look: {
      at: [0, 0],
      pitch: 4,
      angle: 16,
      wide: { zoom: 1.6, ox: -20, oy: -1, chat: [0.74, 0.5], reach: 12 },
      tall: { zoom: 1.65, ox: 0, oy: 30, chat: [0.5, 0.245], reach: 23 },
    },
  },
  // 07: Home (4:15 PM) — Camera pans to kitchen; external Grok gets Allow and runs robot vacuum.
  {
    agent: "grok",
    name: "Grok",
    chapter: "Your home",
    opening: "Control <em>your home.</em>",
    reads: 2000,
    thing: "kitchen",
    device: "vacuum",
    where: "on your vacuum",
    ask: "Vacuum the kitchen before I'm home.",
    tool: "plugin_call",
    titled: "Vacuum the kitchen",
    wants: "run your robot vacuum",
    given: "Robot vacuum",
    working: "Running your vacuum",
    done: "The kitchen is clean.",
    work: 2400,
    hold: 360,
    look: {
      at: [-77, 1],
      pitch: 54,
      angle: -26,
      wide: { zoom: 0.72, ox: 17, oy: 5.3, chat: [0.14, 0.5], reach: 21 },
      tall: { zoom: 0.62, ox: 0, oy: 27, chat: [0.5, 0.245], reach: 18 },
    },
    reveal: {
      at: [-12, 0],
      pitch: 54,
      angle: 5,
      wide: { zoom: 0.33, ox: 11, oy: 3, chat: [0.14, 0.5], reach: 0 },
      tall: { zoom: 0.26, ox: 0, oy: 27, chat: [0.5, 0.245], reach: 0 },
    },
    revealMs: 1200,
  },
  // 08: Front door (6:10 PM) — Camera pans to front porch; external Muse watches doorbell camera.
  {
    agent: "muse",
    name: "Muse",
    chapter: "Front door",
    opening: "Watch <em>your front door.</em>",
    reads: 2100,
    thing: "porch",
    device: "doorbell",
    where: "at your door",
    ask: "Tell me when my package arrives.",
    tool: "plugin_call",
    titled: "Package watch",
    wants: "watch your doorbell camera",
    given: "Doorbell camera",
    working: "Watching your front door",
    done: "Your package is at the door.",
    work: 2400,
    hold: 360,
    look: {
      at: [56, -5],
      pitch: 3,
      angle: 13,
      wide: { zoom: 1.95, ox: -22, oy: -1, chat: [0.82, 0.5], reach: 12 },
      tall: { zoom: 1.8, ox: 0, oy: 22, chat: [0.5, 0.245], reach: 20 },
    },
    reveal: {
      at: [10, 68],
      pitch: 16,
      angle: 18,
      wide: { zoom: 0.3, ox: -17, oy: 0, chat: [0.82, 0.5], reach: 0 },
      tall: { zoom: 0.2, ox: 0, oy: 17, chat: [0.5, 0.245], reach: 0 },
    },
    revealMs: 1200,
  },
  // 09: No API (7:45 PM). A text message sends the agent to StockMaster on the Windows laptop.
  {
    agent: "instinct",
    name: "Instinct",
    chapter: "No API",
    opening: "Even text into <em>apps with no API.</em>",
    reads: 2700,
    thing: "pc",
    device: "terminal",
    where: "in StockMaster on the warehouse Windows laptop",
    ask: "Are we low on part 4471? Reorder if we are.",
    wants: "use the warehouse system on your PC",
    given: "Warehouse system on your PC",
    working: "On it. Checking stock now.",
    done: "12 left. Reordered 200. PO 88213.",
    work: 3800,
    hold: 650,
    // Arrive high enough to see the keys and asset tag, then follow the pointer into the form.
    look: {
      at: [0, 6, 10],
      pitch: 22,
      angle: -17,
      wide: { zoom: 1.08, ox: -14, oy: 0, chat: [0.85, 0.5], reach: 18 },
      tall: { zoom: 0.99, ox: 0, oy: 15, chat: [0.5, 0.245], reach: 23 },
    },
    reveal: {
      at: [0, 0.3],
      pitch: 12,
      angle: 5,
      wide: { zoom: 1.54, ox: -14, oy: 0.5, chat: [0.85, 0.5], reach: 18 },
      tall: { zoom: 1.96, ox: 0, oy: 18, chat: [0.5, 0.245], reach: 23 },
    },
    // The move in starts as the call leaves the thread, so the camera is on the screen and
    // still before the pointer makes its first click.
    revealAt: -0.26,
    revealMs: 1050,
  },
];

/** The iPhone status-bar clock, advancing in lockstep with the Mac menu bar all day. */
const TIMES: Partial<Record<Story["device"], string>> = {
  "os-wake": "7:00",
  "os-sales": "7:02",
  "os-deck": "9:14",
  "os-phone": "11:30",
  "os-ask": "11:20",
  browser: "1:15",
  phone: "2:40",
  vacuum: "4:15",
  doorbell: "6:10",
  terminal: "7:45",
};

/**
 * The cut's clock, in milliseconds. A chapter's line comes in as the camera sets off (LINE_AT)
 * and is held for as long as that line needs (`reads`). A connected app's chapter then runs from
 * the moment its line leaves: Opensteer's ask (ASK), a tap on Allow (TAP, or TAP_FIRST the first
 * time it is seen), the card turning to Allowed (ALLOW), the grant travelling to the device
 * (REACH, over REACH_MS), and the work (WORK).
 */
const FLIGHT = 1000;
const LINE_AT = 120;
const READS = 2400;
const ASK = 380;
const TAP_FIRST = 950;
const ALLOW = 230;
/** For an app already let in: from its line leaving to its call reaching the device. */
const CALL = 620;
const REACH = 130;
const REACH_MS = 760;
const WORK = 430;
const WORKING = 2600;
const HOLD = 420;
const FADE = 160;
const OPENING = 520;
const EXIT = 580;
const TURN = 160;
/** How long the picture takes to go to black before the film starts again. */
const REWIND_MS = 620;
/**
 * The opening, in milliseconds from its start. The lid begins to lift while the camera is still
 * far off; the display's light is on the keys before the screen can be seen (WAKE_AT); macOS comes
 * up and Opensteer opens from the Dock as the camera arrives (BOOT_AT); the iPhone wakes beside it.
 */
const LID_AT = 350;
const WAKE_AT = 1000;
const BOOT_AT = 1750;
const PHONE_AT = 2200;

const rad = (degrees: number): number => (degrees * Math.PI) / 180;

function shotOf(of: Thing, look: Look, tall: boolean): Shot {
  const place = ROOM[of];
  const framing = tall ? look.tall : look.wide;
  const [dx, dy, dz = 0] = framing.at ?? look.at;
  const y = dy * Math.cos(rad(place.rx)) - dz * Math.sin(rad(place.rx));
  const depth = dy * Math.sin(rad(place.rx)) + dz * Math.cos(rad(place.rx));
  const x = dx * Math.cos(rad(place.ry)) + depth * Math.sin(rad(place.ry));
  const z = -dx * Math.sin(rad(place.ry)) + depth * Math.cos(rad(place.ry));
  return {
    x: place.x + x,
    y: place.y + y,
    z: place.z + z,
    zoom: framing.zoom,
    pitch: look.pitch,
    swing: place.ry - look.angle,
    ox: framing.ox,
    oy: framing.oy,
  };
}

const DETAIL = 2.4;

const camera = (s: Shot): string =>
  `translate3d(${s.ox / DETAIL}em, ${s.oy / DETAIL}em, 0) scale3d(${s.zoom / DETAIL}, ${s.zoom / DETAIL}, ${s.zoom / DETAIL}) rotateX(${-s.pitch}deg) rotateY(${-s.swing}deg) translate3d(${-s.x}em, ${-s.y}em, ${-s.z}em)`;

const stand = (p: Place): string =>
  `translate3d(${p.x}em, ${p.y}em, ${p.z}em) rotateY(${p.ry}deg) rotateX(${p.rx}deg) translate(-50%, -50%)`;

const logo = (id: Agent, size = ""): string =>
  `<span class="fl-logo${size}" data-brand="${id}">${id === "instinct" ? "I" : LOGOS[id]}</span>`;

/**
 * What sets the second half apart from the first. There, the agents were Alex's own, inside
 * Opensteer, running on whichever AI subscription Alex chose. Here the AI is somebody else's app,
 * drawn as that app on a phone: its own bar, type, bubbles and message box. Opensteer is not in its
 * chrome at all. It appears where an MCP server appears in any of these apps, as a tool call in
 * the reply: the server's name, the tool's own name (`computer_use`, `plugin_call`: Opensteer's
 * real ones), and whether it is waiting, running or done. The call waits while Opensteer asks
 * Alex, which arrives on the same phone as a notification with an Allow on it.
 */
const glyph = (d: string, box = "0 0 16 16"): string =>
  `<svg viewBox="${box}" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`;
const UI = {
  plus: glyph(`<path d="M8 3.2v9.6M3.2 8h9.6"/>`),
  up: glyph(`<path d="M8 12.6V3.6M4.2 7.2 8 3.4l3.8 3.8"/>`),
  down: glyph(`<path d="m4.4 6.4 3.6 3.6 3.6-3.6"/>`),
  right: glyph(`<path d="m6.2 4.2 3.8 3.8-3.8 3.8"/>`),
  tune: glyph(
    `<path d="M2.6 5h5.2M11.4 5h2M2.6 11h2M8.2 11h5.2"/><circle cx="9.6" cy="5" r="1.7"/><circle cx="6.4" cy="11" r="1.7"/>`,
  ),
  mic: glyph(
    `<rect x="5.9" y="2" width="4.2" height="7.4" rx="2.1"/><path d="M3.6 7.6a4.4 4.4 0 0 0 8.8 0M8 12v2"/>`,
  ),
  wave: glyph(`<path d="M3.4 6.6v2.8M5.7 4.6v6.8M8 3v10M10.3 5.4v5.2M12.6 6.8v2.4"/>`),
  clip: glyph(
    `<path d="M12.6 7.4 7.9 12a2.8 2.8 0 0 1-4-4l5-5a1.9 1.9 0 0 1 2.7 2.7l-4.9 4.9a1 1 0 0 1-1.4-1.4L9.6 5"/>`,
  ),
  edit: glyph(
    `<path d="M7 3H4.2A1.2 1.2 0 0 0 3 4.2v7.6A1.2 1.2 0 0 0 4.2 13h7.6a1.2 1.2 0 0 0 1.2-1.2V9M11.6 2.6l1.8 1.8L8.6 9.2 6.6 9.4l.2-2z"/>`,
  ),
  side: glyph(`<rect x="2.2" y="3" width="11.6" height="10" rx="2"/><path d="M6.2 3v10"/>`),
  check: glyph(`<path d="m3.6 8.4 2.9 2.9 6-6.6"/>`),
};
/** One MCP tool call, as an app shows it in a reply. The app's skin decides how it looks. */
const toolCall = (tool: string, state: "asking" | "working" | "done"): string =>
  `<span class="fl-tool" data-state="${state}"><span class="fl-tool__mark"><span class="orb"></span></span><span class="fl-tool__name"><b>Opensteer</b><small>MCP</small></span><code>${tool}</code><i class="fl-tool__end">${state === "done" ? UI.check : state === "working" ? `<span class="fl-spin"></span>` : `<span class="fl-tool__wait"></span>`}</i></span>`;

/** The phone the app is on: its status bar (with the film's own time of day) and home indicator. */
const STATUS_ICONS = `<svg viewBox="0 0 58 12" aria-hidden="true" fill="currentColor"><rect x="0" y="7.4" width="3" height="4.6" rx=".8"/><rect x="4.6" y="5.2" width="3" height="6.8" rx=".8"/><rect x="9.2" y="2.8" width="3" height="9.2" rx=".8"/><rect x="13.8" y="0" width="3" height="12" rx=".8"/><path d="M29.6 2.6c2.2 0 4.2.9 5.7 2.3l-1.3 1.4a6.3 6.3 0 0 0-8.8 0l-1.3-1.4a8.2 8.2 0 0 1 5.7-2.3zm0 3.9c1.2 0 2.3.5 3.1 1.2l-1.3 1.5a2.6 2.6 0 0 0-3.6 0l-1.3-1.5c.8-.7 1.9-1.2 3.1-1.2zm0 3.4 1.3 1.6-1.3 1.2-1.3-1.2z" transform="translate(-1 -1.6)"/><rect x="39.5" y=".5" width="15" height="11" rx="3.2" fill="none" stroke="currentColor" opacity=".45"/><rect x="41" y="2" width="12" height="8" rx="1.8"/><path d="M56 4v4c.9-.3 1.4-1 1.4-2S56.9 4.3 56 4z" opacity=".45"/></svg>`;
const MENU = glyph(`<path d="M2.6 5.4h10.8M2.6 10.6h6.6"/>`);

/**
 * Each app as it is on an iPhone: its navigation bar and its message box. The bar has the app's
 * menu at the left and a new chat at the right, with what that app puts between them.
 */
const APP: Record<Agent, (story: Story) => readonly [bar: string, box: string]> = {
  // Claude: the conversation's name in the middle, a field with a coral button to send.
  claude: ({ titled }) => [
    `<div class="fl-chat__bar"><span class="fl-chat__tool">${MENU}</span><b class="fl-chat__title">${titled ?? "New chat"}${UI.down}</b><span class="fl-chat__tool">${UI.edit}</span></div>`,
    `<div class="fl-chat__box"><span class="fl-chat__ph">Reply to Claude</span><div class="fl-chat__row"><span class="fl-chat__btn">${UI.plus}</span><span class="fl-chat__btn">${UI.tune}</span><span class="fl-chat__model">Opus 5.5</span><span class="fl-chat__send">${UI.up}</span></div></div>`,
  ],
  // ChatGPT: its name and model beside the menu, and a pill to ask in with the voice button.
  chatgpt: () => [
    `<div class="fl-chat__bar"><span class="fl-chat__tool">${MENU}</span><b class="fl-chat__title fl-chat__title--lead">ChatGPT<small>6.2</small>${UI.right}</b><span class="fl-chat__tool">${UI.edit}</span></div>`,
    `<div class="fl-chat__box"><div class="fl-chat__row"><span class="fl-chat__btn">${UI.plus}</span><span class="fl-chat__ph">Ask anything</span><span class="fl-chat__btn">${UI.mic}</span><span class="fl-chat__send">${UI.wave}</span></div></div>`,
  ],
  // Grok: its mark in the middle of a black bar.
  grok: () => [
    `<div class="fl-chat__bar"><span class="fl-chat__tool">${MENU}</span><b class="fl-chat__title"><span class="fl-chat__mark">${LOGOS.grok}</span>Grok</b><span class="fl-chat__tool">${UI.edit}</span></div>`,
    `<div class="fl-chat__box"><div class="fl-chat__row"><span class="fl-chat__btn">${UI.clip}</span><span class="fl-chat__ph">Ask anything</span><span class="fl-chat__btn">${UI.mic}</span><span class="fl-chat__send">${UI.up}</span></div></div>`,
  ],
  // Muse: its maker's blue mark, and a rounded field with a microphone.
  muse: () => [
    `<div class="fl-chat__bar"><span class="fl-chat__tool">${MENU}</span><b class="fl-chat__title"><span class="fl-chat__mark">${LOGOS.muse}</span>Muse</b><span class="fl-chat__tool">${UI.edit}</span></div>`,
    `<div class="fl-chat__box"><div class="fl-chat__row"><span class="fl-chat__btn">${UI.plus}</span><span class="fl-chat__ph">Ask Muse</span><span class="fl-chat__btn">${UI.mic}</span><span class="fl-chat__send">${UI.up}</span></div></div>`,
  ],
  // Messages: the contact in the middle of the bar, and a field that says iMessage.
  instinct: ({ agent, name }) => [
    `<div class="fl-chat__bar"><i class="fl-chat__back"></i><span class="fl-chat__who">${logo(agent)}<b>${name}</b></span><i class="fl-chat__call"></i></div>`,
    `<div class="fl-chat__box"><div class="fl-chat__row"><span class="fl-chat__btn">${UI.plus}</span><span class="fl-chat__ph">iMessage</span><span class="fl-chat__btn">${UI.mic}</span></div></div>`,
  ],
};

/** A browser's frame for an app used on the web: its tab, and the address it is at. */
const NAV = glyph(`<path d="m6.4 4.2-3.8 3.8 3.8 3.8M9.6 4.2l3.8 3.8-3.8 3.8"/>`);
const LOCK = glyph(
  `<rect x="4" y="7.4" width="8" height="5.6" rx="1.4"/><path d="M5.8 7.4V5.6a2.2 2.2 0 0 1 4.4 0v1.8"/>`,
);
const browserOf = (mark: string, tab: string, address: string): string =>
  `<div class="fl-chat__tabs"><i class="fl-chat__lights"><i></i><i></i><i></i></i><span class="fl-chat__tab"><span class="fl-chat__mark">${mark}</span>${tab}</span><span class="fl-chat__newtab">${UI.plus}</span></div>
  <div class="fl-chat__url"><span class="fl-chat__nav">${NAV}</span><span class="fl-chat__addr">${LOCK}${address}</span></div>`;
/** ChatGPT at chatgpt.com: the sidebar's button, its name and model, and the account at the right. */
const CHATGPT_WEB: readonly [bar: string, box: string] = [
  `<div class="fl-chat__bar"><span class="fl-chat__tool">${UI.side}</span><b class="fl-chat__title fl-chat__title--lead">ChatGPT<small>6.2</small>${UI.down}</b><span class="fl-chat__tool">${UI.edit}</span><span class="fl-chat__me">A</span></div>`,
  `<div class="fl-chat__box"><div class="fl-chat__row"><span class="fl-chat__btn">${UI.plus}</span><span class="fl-chat__ph">Ask anything</span><span class="fl-chat__btn">${UI.mic}</span><span class="fl-chat__send">${UI.wave}</span></div></div>`,
];

const chatOf = (story: Story): string => {
  const web = story.on === "web";
  const [bar, box] = web ? CHATGPT_WEB : APP[story.agent](story);
  const frame = web
    ? browserOf(LOGOS.chatgpt, story.titled ?? "ChatGPT", "chatgpt.com")
    : `<div class="fl-chat__status"><b>${TIMES[story.device] ?? "9:41"}</b><i class="fl-chat__island"></i>${STATUS_ICONS}</div>`;
  return `${frame}
    ${bar}
    <div class="fl-chat__body">
      <p class="fl-chat__you">${story.ask}</p>
      ${story.agent === "instinct" ? `<small class="fl-chat__note">Delivered</small>` : ""}
      <div class="fl-chat__it"></div>
    </div>
    ${box}
    ${web ? "" : `<i class="fl-chat__home"></i>`}`;
};

/** The outside apps the first line of the second half is about, shown over it as app icons. */
const APPS = `${(["claude", "chatgpt", "grok", "muse"] as const)
  .map((id) => `<span class="fl-logo" data-brand="${id}">${LOGOS[id]}</span>`)
  .join(
    "",
  )}<span class="fl-logo" data-brand="cursor">${CURSOR_MARK}</span><span class="fl-logo fl-logo--more">+</span>`;

const THINGS: Record<Thing, string> = {
  kitchen: VACUUM,
  mac: MAC,
  pc: PC,
  phone: PHONE,
  porch: DOORSTEP,
};

const plane = (
  name: string,
  at: { x: number; y: number; z: number; w: number; h: number; rx?: number; ry?: number },
  coarse = 4,
): string =>
  `<div class="fl-plane fl-${name}" style="width: ${at.w}em; height: ${at.h}em; font-size: ${1 / coarse}em; transform: translate3d(${at.x * coarse}em, ${at.y * coarse}em, ${at.z * coarse}em) rotateY(${at.ry ?? 0}deg) rotateX(${at.rx ?? 0}deg) scale(${coarse}) translate(-50%, -50%)"></div>`;

const DESK = { x: 30, z: 15, w: 210, d: 100, top: 7.6, thick: 4 };
const leg = (x: number, z: number): string =>
  plane("leg", {
    x,
    y: DESK.top + DESK.thick + (FLOOR - DESK.top - DESK.thick) / 2,
    z,
    w: 5,
    h: FLOOR - DESK.top - DESK.thick,
  });

const STAGE = [
  plane("bokeh", { x: -120, y: -90, z: -900, w: 3600, h: 1500 }, 36),
  plane("floor", { x: -80, y: FLOOR, z: 60, w: 1900, h: 1500, rx: 90 }, 24),
  plane("rug", { x: 30, y: FLOOR - 0.3, z: 40, w: 340, h: 230, rx: 90 }, 12),
  plane("desk", { x: DESK.x, y: DESK.top, z: DESK.z, w: DESK.w, h: DESK.d, rx: 90 }),
  plane("lip", {
    x: DESK.x,
    y: DESK.top + DESK.thick / 2,
    z: DESK.z + DESK.d / 2,
    w: DESK.w,
    h: DESK.thick,
  }),
  leg(DESK.x - DESK.w / 2 + 6, DESK.z + DESK.d / 2 - 4),
  leg(DESK.x + DESK.w / 2 - 6, DESK.z + DESK.d / 2 - 4),
  leg(DESK.x - DESK.w / 2 + 6, DESK.z - DESK.d / 2 + 4),
  leg(DESK.x + DESK.w / 2 - 6, DESK.z - DESK.d / 2 + 4),
  plane("pool", { x: -22, y: DESK.top - 0.1, z: 4, w: 150, h: 96, rx: 90 }, 4),
  plane("shadow", { x: 4, y: DESK.top - 0.05, z: 15, w: 60, h: 44, rx: 90 }, 4),
  plane("shadow", { x: -45.6, y: DESK.top - 0.05, z: 7, w: 53, h: 38, rx: 90, ry: 9 }),
  plane("spill", { x: 9, y: DESK.top - 0.13, z: 37, w: 96, h: 56, rx: 90 }, 4),
  plane("pcspill", { x: -43, y: DESK.top - 0.12, z: 30, w: 92, h: 54, rx: 90, ry: 9 }, 4),
  plane("pad", { x: 104, y: DESK.top - 0.15, z: 36, w: 21, h: 30, rx: 90, ry: -14 }, 2),
].join("");

const thing = (id: Thing): string =>
  `<div class="fl-obj fl-obj--${id}" data-thing="${id}" style="transform: ${stand(id === "phone" ? PHONE_FLAT : ROOM[id])}">${THINGS[id]}</div>`;

/**
 * The film's controls: one quiet line under it. Play or pause; the film as a strip, a segment to
 * each chapter and as long as that chapter runs, filling as it plays; the name of the chapter
 * that is on; and back and forward, which the left and right arrow keys also are. The strip is
 * in three groups, the three things the page's headline says: on your computer, from your
 * phone, any AI on your devices.
 */
const lengthOf = (story: Story): number =>
  (story.startMs ??
    LINE_AT +
      (story.reads ?? READS) +
      (story.teaches ? ASK + TAP_FIRST + ALLOW + REACH : CALL) +
      WORK) +
  (story.work ?? WORKING) +
  (story.hold ?? HOLD) +
  FADE;
/** The last chapter of each group: a wider gap follows it. */
const ACT_ENDS: ReadonlySet<string> = new Set(["os-deck", "os-phone"]);

const chapterBtn = (story: Story, i: number): string =>
  `<button class="fl-chap${ACT_ENDS.has(story.device) ? " is-act-end" : ""}" type="button" data-story="${i}" tabindex="-1" style="--len: ${Math.round(lengthOf(story) / 100)}" aria-label="Chapter ${i + 1} of ${STORIES.length}: ${story.chapter}"><i class="fl-chap__fill" aria-hidden="true"></i><span class="fl-chap__tip" aria-hidden="true">${story.chapter}</span></button>`;

const BAR = `<div class="fl-bar" role="group" aria-label="Film controls">
  <button class="fl-toggle" type="button" aria-label="Pause film">${icon("i-pause")}</button>
  <div class="fl-strip" role="group" aria-label="Chapters">${STORIES.map((s, i) => chapterBtn(s, i)).join("")}</div>
  <span class="fl-now" aria-live="polite"><b class="fl-now__name"></b><small class="fl-now__n"></small></span>
  <span class="fl-steps"><button class="fl-step" type="button" data-step="-1" aria-label="Previous chapter" title="Previous chapter (left arrow)">${icon("m-chevl")}</button><button class="fl-step" type="button" data-step="1" aria-label="Next chapter" title="Next chapter (right arrow)">${icon("m-chevr")}</button></span>
</div>`;

const filmHtml = (uid: number): string => `<div class="fl-lens" role="img">
  <div class="fl-room"><div class="fl-world">
    ${STAGE}
    ${(["porch", "pc", "mac", "phone", "kitchen"] as const).map(thing).join("")}
  </div></div>
  <i class="fl-hit" aria-hidden="true"></i>
  <svg class="fl-guide" aria-hidden="true">
    <defs>
      <linearGradient id="fl-gt-${uid}" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#e6beb0" stop-opacity="0"/>
        <stop offset="28%" stop-color="#e6beb0" stop-opacity="0.28"/>
        <stop offset="78%" stop-color="#e6beb0" stop-opacity="0.38"/>
        <stop offset="100%" stop-color="#e6beb0" stop-opacity="0"/>
      </linearGradient>
      <linearGradient id="fl-gh-${uid}" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#e6beb0" stop-opacity="0"/>
        <stop offset="52%" stop-color="#e6beb0" stop-opacity="0.32"/>
        <stop offset="100%" stop-color="#e6beb0" stop-opacity="0.54"/>
      </linearGradient>
      <linearGradient id="fl-gc-${uid}" gradientUnits="userSpaceOnUse">
        <stop offset="0%" stop-color="#e6beb0" stop-opacity="0"/>
        <stop offset="38%" stop-color="#e6beb0" stop-opacity="0.88"/>
        <stop offset="86%" stop-color="#ffffff" stop-opacity="0.98"/>
        <stop offset="100%" stop-color="#ffffff" stop-opacity="1"/>
      </linearGradient>
    </defs>
    <path class="fl-guide__track" stroke="url(#fl-gt-${uid})"/>
    <path class="fl-guide__halo" stroke="url(#fl-gh-${uid})"/>
    <path class="fl-guide__comet" stroke="url(#fl-gc-${uid})"/>
  </svg>
  <span class="fl-guide__origin" aria-hidden="true"><i class="fl-guide__dot"></i><i class="fl-guide__ring"></i></span>
  <span class="fl-guide__end" aria-hidden="true"><i class="fl-guide__dot"></i><i class="fl-guide__ring"></i></span>
  <span class="fl-guide__token" aria-hidden="true"></span>
  <div class="fl-hud">
    <div class="fl-chat"></div>
    <div class="fl-ask">
      <div class="fl-ask__top"><span class="fl-ask__app"><span class="orb"></span></span><b>Opensteer</b><time>now</time></div>
      <p class="fl-ask__q"><b data-part="who"></b> wants to <span data-part="wants"></span></p>
      <div class="fl-ask__btns"><span>Don’t allow</span><span class="fl-ask__yes">Allow<i class="fl-ask__tap"></i></span></div>
      <p class="fl-ask__ok">${icon("i-check")}<span><b>Allowed</b><small data-part="given"></small></span></p>
    </div>
  </div>
  <div class="fl-beat" aria-live="polite">
    <div class="fl-beat__in">
      <div class="fl-beat__apps">${APPS}</div>
      <p class="fl-beat__title"></p>
    </div>
  </div>
</div>`;

const BEATS = ["is-asking", "is-tapping", "is-allowed", "is-reaching", "is-working", "is-done"];

export interface FilmOptions {
  readonly story?: number;
  /** closed: the opening's first frame, the lid down. idle: arrived, nothing begun. done: the end. */
  readonly hold?: "closed" | "idle" | "work" | "done";
  readonly shot?: Partial<Shot>;
}

interface Cue {
  readonly at: number;
  readonly run: () => void;
  fired: boolean;
}

export function mountFleet(root: HTMLElement, options: FilmOptions = {}): void {
  const uid = ++guideUid;
  const showBar = options.story === undefined && !reducedMotion;
  const film = filmHtml(uid);
  root.innerHTML = showBar ? `${film}${BAR}` : film;
  const lens = find(root, ".fl-lens");
  const world = find(root, ".fl-world");
  const chat = find(root, ".fl-chat");
  const hud = find(root, ".fl-hud");
  const beatEl = find(root, ".fl-beat");
  const beatTitle = find(beatEl, ".fl-beat__title");
  const guide = find<SVGSVGElement>(root, ".fl-guide");
  const trackPath = find<SVGPathElement>(guide, ".fl-guide__track");
  const haloPath = find<SVGPathElement>(guide, ".fl-guide__halo");
  const cometPath = find<SVGPathElement>(guide, ".fl-guide__comet");
  const gradTrack = find<SVGLinearGradientElement>(guide, `#fl-gt-${uid}`);
  const gradHalo = find<SVGLinearGradientElement>(guide, `#fl-gh-${uid}`);
  const gradComet = find<SVGLinearGradientElement>(guide, `#fl-gc-${uid}`);
  const wireOrigin = find(root, ".fl-guide__origin");
  const originDot = find(wireOrigin, ".fl-guide__dot");
  const originRing = find(wireOrigin, ".fl-guide__ring");
  const wireEnd = find(root, ".fl-guide__end");
  const endDot = find(wireEnd, ".fl-guide__dot");
  const endRing = find(wireEnd, ".fl-guide__ring");
  const token = find(root, ".fl-guide__token");
  const ask = find(root, ".fl-ask");
  const hit = find(root, ".fl-hit");
  const part = (name: string): HTMLElement => find(ask, `[data-part="${name}"]`);
  const things = [...root.querySelectorAll<HTMLElement>(".fl-obj")];
  const cullSets = (keep: ReadonlySet<Thing>): void => {
    for (const el of things) {
      el.classList.toggle("is-culled", !keep.has(el.dataset["thing"] as Thing));
    }
  };
  const setsFor = (story: Story): Set<Thing> => {
    const keep = new Set<Thing>([story.thing]);
    if (story.also) keep.add(story.also);
    // Keep neighbouring desk hardware mounted when in frame or transitioning seamlessly (e.g.
    // os-deck -> os-phone lifts the iPhone off the desk, so phone stays mounted in os-deck).
    if (story.device === "os-wake" || story.device === "browser") {
      keep.add("mac");
      keep.add("pc");
      keep.add("phone");
    } else if (story.device === "os-deck") {
      keep.add("phone");
    } else if (story.device === "phone" || story.device === "terminal") {
      keep.add("mac");
    }
    return keep;
  };
  const phone = find(root, ".fl-obj--phone");
  /** Lifts the iPhone off the desk to where it is watched, or lays it back down (see fleet.css). */
  const lift = (up: boolean): void => {
    phone.style.transform = stand(up ? ROOM.phone : PHONE_FLAT);
    phone.classList.toggle("is-up", up);
  };
  const clock12 = find(root, ".fl-obj--phone .ph__time");
  const toggleBtn = showBar ? find<HTMLButtonElement>(root, ".fl-toggle") : null;
  const chapBtns = showBar ? [...root.querySelectorAll<HTMLButtonElement>(".fl-chap")] : [];
  const stepBtns = showBar ? [...root.querySelectorAll<HTMLButtonElement>(".fl-step")] : [];
  const nowName = showBar ? find(root, ".fl-now__name") : null;
  const nowCount = showBar ? find(root, ".fl-now__n") : null;
  let shownChapter = -1;
  const clean = vacuumRun(root);
  const upright = matchMedia("(max-width: 760px)");

  let at = 0;
  let cues: Cue[] = [];
  let rafId = 0;
  let lastNow = 0;
  let elapsed = 0;
  let totalMs = 1;
  let workStartMs = 0;
  let workDurationMs = 0;
  let activeDevice: Story["device"] | null = null;
  let introTimer = 0;
  let paused = false;
  let running = false;
  let flight: Animation | null = null;
  let aim: Shot = shotOf("mac", ROOM_FAR, upright.matches);
  /** Whether the camera is in a take that a chapter started and the next may ride. */
  let inTake = false;
  let seen = false;
  let started = false;
  let staged: Story | null = null;
  let activeGuide: {
    a: Element;
    b: Element;
    startElapsed: number;
    ms: number;
    cached?: readonly [
      ax: number,
      ay: number,
      aw: number,
      ah: number,
      bx: number,
      by: number,
      bw: number,
      bh: number,
    ];
  } | null = null;
  let path: ((t: number) => Shot) | null = null;

  const fly = (
    to: Shot,
    ms: number,
    lift = 1,
    easing = "cubic-bezier(0.22, 0.68, 0.24, 1)",
  ): void => {
    const done = flight?.effect?.getComputedTiming().progress;
    const here = path && typeof done === "number" ? path(done) : aim;
    flight?.cancel();
    inTake = false;
    world.style.transform = camera(to);
    path = null;
    if (ms > 0 && !reducedMotion) {
      const [z0, z1] = [here.zoom, to.zoom];
      const low = Math.min(z0, z1) * lift;
      const route = (t: number): Shot => {
        const straight = z0 ** (1 - t) * z1 ** t;
        const zoom =
          lift < 1
            ? straight * (1 - (1 - low / Math.sqrt(z0 * z1)) * Math.sin(Math.PI * t))
            : straight;
        const moved =
          lift < 1 || Math.abs(z1 - z0) < 1e-6
            ? t
            : z1 > z0
              ? (1 - z0 / zoom) / (1 - z0 / z1)
              : 1 - (1 - z1 / zoom) / (1 - z1 / z0);
        const mix = (a: number, b: number, by = t): number => a + (b - a) * by;
        return {
          x: mix(here.x, to.x, moved),
          y: mix(here.y, to.y, moved),
          z: mix(here.z, to.z, moved),
          zoom,
          pitch: mix(here.pitch, to.pitch),
          swing: mix(here.swing, to.swing),
          ox: mix(here.ox, to.ox),
          oy: mix(here.oy, to.oy),
        };
      };
      const steps = 28;
      const frames: Keyframe[] = [];
      for (let i = 0; i <= steps; i++) frames.push({ transform: camera(route(i / steps)) });
      flight = world.animate(frames, { duration: ms, easing });
      if (paused || !running) flight.pause();
      path = route;
    }
    aim = to;
  };

  /** Single C2-continuous curved orbital crane arc passing smoothly through `via` at midpoint into `to`. */
  const flyArc = (
    via: Shot,
    to: Shot,
    ms: number,
    easing = "cubic-bezier(0.36, 0.02, 0.16, 1)",
  ): void => {
    const done = flight?.effect?.getComputedTiming().progress;
    const here = path && typeof done === "number" ? path(done) : aim;
    flight?.cancel();
    inTake = false;
    world.style.transform = camera(to);
    path = null;
    if (ms > 0 && !reducedMotion) {
      const quad = (a: number, v: number, b: number, t: number): number => {
        const ctrl = 2 * v - 0.5 * (a + b);
        const u = 1 - t;
        return u * u * a + 2 * u * t * ctrl + t * t * b;
      };
      const [lz0, lzv, lz1] = [Math.log(here.zoom), Math.log(via.zoom), Math.log(to.zoom)];
      const route = (t: number): Shot => ({
        x: quad(here.x, via.x, to.x, t),
        y: quad(here.y, via.y, to.y, t),
        z: quad(here.z, via.z, to.z, t),
        zoom: Math.exp(quad(lz0, lzv, lz1, t)),
        pitch: quad(here.pitch, via.pitch, to.pitch, t),
        swing: quad(here.swing, via.swing, to.swing, t),
        ox: quad(here.ox, via.ox, to.ox, t),
        oy: quad(here.oy, via.oy, to.oy, t),
      });
      const steps = 36;
      const frames: Keyframe[] = [];
      for (let i = 0; i <= steps; i++) frames.push({ transform: camera(route(i / steps)) });
      flight = world.animate(frames, { duration: ms, easing });
      if (paused || !running) flight.pause();
      path = route;
    }
    aim = to;
  };

  /**
   * One take: the camera passes through every key at its moment and never stops between them.
   * Each part of the shot is a spline through the keys in time (zoom by ratio, so a long move in
   * closes evenly), at rest at the first key and at the last.
   */
  const shoot = (keys: readonly (readonly [ms: number, shot: Shot])[]): void => {
    const last = keys[keys.length - 1];
    if (!last) return;
    flight?.cancel();
    path = null;
    inTake = false;
    world.style.transform = camera(last[1]);
    aim = last[1];
    if (reducedMotion || keys.length < 2) return;
    const total = last[0];
    const parts = ["x", "y", "z", "zoom", "pitch", "swing", "ox", "oy"] as const;
    const read = (shot: Shot, part: (typeof parts)[number]): number =>
      part === "zoom" ? Math.log(shot.zoom) : shot[part];
    const route = (t: number): Shot => {
      const ms = clamp(t, 0, 1) * total;
      let i = 0;
      while (i < keys.length - 2 && ms > (keys[i + 1]?.[0] ?? 0)) i++;
      const [from, to, before, after] = [keys[i], keys[i + 1], keys[i - 1], keys[i + 2]];
      if (!from || !to) return last[1];
      const span = to[0] - from[0] || 1;
      const u = clamp((ms - from[0]) / span, 0, 1);
      const [u2, u3] = [u * u, u * u * u];
      const shot = { ...to[1] };
      for (const part of parts) {
        const [p0, p1] = [read(from[1], part), read(to[1], part)];
        // The speed through a key is the mean of the speeds either side of it; none at the ends.
        const m0 = before ? ((p1 - read(before[1], part)) / (to[0] - before[0])) * span : 0;
        const m1 = after ? ((read(after[1], part) - p0) / (after[0] - from[0])) * span : 0;
        const value =
          (2 * u3 - 3 * u2 + 1) * p0 +
          (u3 - 2 * u2 + u) * m0 +
          (3 * u2 - 2 * u3) * p1 +
          (u3 - u2) * m1;
        shot[part] = part === "zoom" ? Math.exp(value) : value;
      }
      return shot;
    };
    const steps = Math.max(16, Math.min(110, Math.round(total / 90)));
    const frames: Keyframe[] = [];
    for (let i = 0; i <= steps; i++) frames.push({ transform: camera(route(i / steps)) });
    flight = world.animate(frames, { duration: total, easing: "linear" });
    if (paused || !running) flight.pause();
    path = route;
    inTake = true;
    const mine = flight;
    void mine.finished.then(
      () => {
        if (flight === mine) inTake = false;
      },
      () => undefined,
    );
  };

  const frameUp = (story: Story): void => {
    const framing = upright.matches ? story.look.tall : story.look.wide;
    const box = lens.getBoundingClientRect();
    const unit = box.width / (upright.matches ? 64 : 120);
    const [cx, cy] = [box.width * framing.chat[0], box.height * framing.chat[1]];
    hud.style.left = `${cx}px`;
    hud.style.top = `${cy}px`;
    // The phone is drawn for a frame 1424 wide and keeps that share of it at any size.
    const size = upright.matches ? 1 : clamp(box.width / 1424, 0.7, 1.12);
    hud.style.scale = `${size}`;
    const ax = cx + (ask.offsetLeft + ask.offsetWidth / 2 - hud.offsetWidth / 2) * size;
    const ay = cy + (ask.offsetTop + ask.offsetHeight / 2 - hud.offsetHeight / 2) * size;
    const [tx, ty] = [box.width / 2 + framing.ox * unit, box.height / 2 + framing.oy * unit];
    const span = Math.hypot(tx - ax, ty - ay) || 1;
    const [ux, uy] = [(tx - ax) / span, (ty - ay) / span];
    const [ex, ey] = [tx - ux * framing.reach * unit, ty - uy * framing.reach * unit];
    hit.style.left = `${ex}px`;
    hit.style.top = `${ey}px`;
  };

  const clearGuide = (): void => {
    activeGuide = null;
    for (const p of [trackPath, haloPath, cometPath]) p.setAttribute("d", "");
    for (const el of [guide, wireOrigin, wireEnd, token]) el.classList.remove("is-on");
    token.style.opacity = "0";
    originDot.style.opacity = "0";
    originRing.style.opacity = "0";
    endDot.style.opacity = "0";
    endRing.style.opacity = "0";
  };

  const hideBeat = (): void => {
    beatEl.classList.remove("is-on");
  };

  const showBeat = (text: string, apps = false): void => {
    beatEl.classList.toggle("has-apps", apps);
    beatTitle.innerHTML = text;
    beatEl.classList.add("is-on");
  };

  const stop = (): void => {
    window.clearTimeout(introTimer);
    window.cancelAnimationFrame(rafId);
    rafId = 0;
    cues = [];
    clearGuide();
    hideBeat();
  };

  const boxOf = (el: Element, within: DOMRect): [x: number, y: number, w: number, h: number] => {
    const r = el.getBoundingClientRect();
    return [r.left - within.left, r.top - within.top, r.width, r.height];
  };

  const setGrad = (
    grad: SVGLinearGradientElement,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ): void => {
    grad.setAttribute("x1", x1.toFixed(1));
    grad.setAttribute("y1", y1.toFixed(1));
    grad.setAttribute("x2", x2.toFixed(1));
    grad.setAttribute("y2", y2.toFixed(1));
  };

  const updateGuide = (): void => {
    if (!activeGuide) return;
    const age = elapsed - activeGuide.startElapsed;
    if (age >= activeGuide.ms) {
      clearGuide();
      return;
    }
    const p = clamp(age / activeGuide.ms, 0, 1);
    const cameraMoving = flight?.playState === "running";
    let coords = activeGuide.cached;
    if (!coords || cameraMoving) {
      const frameBox = lens.getBoundingClientRect();
      const [ax, ay, aw, ah] = boxOf(activeGuide.a, frameBox);
      const [bx, by, bw, bh] = boxOf(activeGuide.b, frameBox);
      coords = [ax, ay, aw, ah, bx, by, bw, bh];
      if (!cameraMoving) activeGuide.cached = coords;
    }
    const [ax, ay, aw, ah, bx, by, bw, bh] = coords;
    const [cx, cy] = [ax + aw / 2, ay + ah / 2];
    const [ex, ey] = [bx + bw / 2, by + bh / 2];
    const span = Math.hypot(ex - cx, ey - cy) || 1;
    const [ux, uy] = [(ex - cx) / span, (ey - cy) / span];
    const out = Math.min(
      (aw / 2 + 5) / Math.abs(ux || 1e-6),
      (ah / 2 + 5) / Math.abs(uy || 1e-6),
      span * 0.45,
    );
    const [sx, sy] = [cx + ux * out, cy + uy * out];
    const dist = Math.hypot(ex - sx, ey - sy);
    const bow = Math.min(72, dist * 0.135) * (ex < sx ? 1 : -1);
    const [mx, my] = [(sx + ex) / 2 - uy * bow, (sy + ey) / 2 + ux * bow];

    const tHead = easeOut(clamp(p / 0.48, 0, 1));
    const tTail = easeInOut(clamp((p - 0.3) / 0.6, 0, 1));
    if (tHead - tTail > 0.012) {
      const [tx0, ty0, tcx, tcy, tx1, ty1] = subQuad(sx, sy, mx, my, ex, ey, tTail, tHead);
      if (Math.hypot(tx1 - tx0, ty1 - ty0) >= 2) {
        trackPath.setAttribute(
          "d",
          `M${tx0.toFixed(1)} ${ty0.toFixed(1)}Q${tcx.toFixed(1)} ${tcy.toFixed(1)} ${tx1.toFixed(1)} ${ty1.toFixed(1)}`,
        );
        setGrad(gradTrack, tx0, ty0, tx1, ty1);
      } else {
        trackPath.setAttribute("d", "");
      }
    } else {
      trackPath.setAttribute("d", "");
    }

    const head = easeInOut(clamp(p / 0.62, 0, 1));
    const tail = easeInOut(clamp((p - 0.22) / 0.68, 0, 1));
    if (head - tail > 0.008) {
      const [x0, y0, qx, qy, x1, y1] = subQuad(sx, sy, mx, my, ex, ey, tail, head);
      if (Math.hypot(x1 - x0, y1 - y0) >= 2) {
        const d = `M${x0.toFixed(1)} ${y0.toFixed(1)}Q${qx.toFixed(1)} ${qy.toFixed(1)} ${x1.toFixed(1)} ${y1.toFixed(1)}`;
        cometPath.setAttribute("d", d);
        haloPath.setAttribute("d", d);
        setGrad(gradComet, x0, y0, x1, y1);
        setGrad(gradHalo, x0, y0, x1, y1);
        const fade = p > 0.74 ? clamp(1 - (p - 0.74) / 0.15, 0, 1) : 1;
        cometPath.style.opacity = fade.toFixed(3);
        haloPath.style.opacity = fade.toFixed(3);
      } else {
        cometPath.setAttribute("d", "");
        haloPath.setAttribute("d", "");
      }
    } else {
      cometPath.setAttribute("d", "");
      haloPath.setAttribute("d", "");
    }

    const px = (1 - head) ** 2 * sx + 2 * (1 - head) * head * mx + head ** 2 * ex;
    const py = (1 - head) ** 2 * sy + 2 * (1 - head) * head * my + head ** 2 * ey;
    let tokOp = 0;
    let tokSc = 1;
    if (p < 0.12) {
      const u = easeOut(p / 0.12);
      tokOp = u;
      tokSc = 0.8 + 0.2 * u;
    } else if (p < 0.56) {
      tokOp = 1;
      tokSc = 1;
    } else if (p < 0.68) {
      const v = easeInOut((p - 0.56) / 0.12);
      tokOp = 1 - v;
      tokSc = 1 - 0.18 * v;
    }
    token.style.opacity = tokOp.toFixed(3);
    token.style.transform = `translate3d(${px.toFixed(1)}px, ${py.toFixed(1)}px, 0) translate(-50%, -50%) scale(${tokSc.toFixed(3)})`;

    wireOrigin.style.transform = `translate3d(${sx.toFixed(1)}px, ${sy.toFixed(1)}px, 0)`;
    const o = clamp(p / 0.32, 0, 1);
    if (o > 0 && o < 1) {
      originDot.style.opacity = (Math.sin(Math.PI * o) * 0.9).toFixed(3);
      originRing.style.opacity = ((1 - o) ** 2 * 0.62).toFixed(3);
      originRing.style.transform = `translate(-50%, -50%) scale(${(0.6 + easeOut(o) * 2.4).toFixed(3)})`;
    } else {
      originDot.style.opacity = "0";
      originRing.style.opacity = "0";
    }

    wireEnd.style.transform = `translate3d(${ex.toFixed(1)}px, ${ey.toFixed(1)}px, 0)`;
    const r = clamp((p - 0.56) / 0.42, 0, 1);
    if (r > 0 && r < 1) {
      const bloom = Math.sin(Math.PI * r);
      endDot.style.opacity = (bloom * 0.95).toFixed(3);
      endDot.style.transform = `translate(-50%, -50%) scale(${(0.65 + bloom * 0.45).toFixed(3)})`;
      endRing.style.opacity = ((1 - r) ** 1.8 * 0.8).toFixed(3);
      endRing.style.transform = `translate(-50%, -50%) scale(${(0.7 + easeOut(r) * 3.1).toFixed(3)})`;
    } else {
      endDot.style.opacity = "0";
      endRing.style.opacity = "0";
    }
  };

  const lead = (from: string, to: string, ms = 1050, carries?: Carrier, label?: string): void => {
    const [a, b] = [root.querySelector(from), root.querySelector(to)];
    if (!a || !b) return;
    const mark = CARRIERS.find(([id]) => id === carries);
    const toneColor = mark?.[3] ?? "#e6beb0";
    const text = label ?? mark?.[1] ?? "";
    token.innerHTML = mark
      ? `<i class="fl-guide__ico">${mark[2]}</i>${text ? `<span>${text}</span>` : ""}`
      : "";
    for (const stop of [
      ...gradTrack.querySelectorAll("stop"),
      ...gradHalo.querySelectorAll("stop"),
    ]) {
      stop.setAttribute("stop-color", toneColor);
    }
    const cometStops = gradComet.querySelectorAll("stop");
    cometStops[0]?.setAttribute("stop-color", toneColor);
    cometStops[1]?.setAttribute("stop-color", toneColor);

    const tone = carries ?? "";
    for (const el of [guide, wireOrigin, wireEnd, token]) {
      el.dataset["ai"] = tone;
      el.classList.add("is-on");
    }
    activeGuide = { a, b, startElapsed: elapsed, ms };
    updateGuide();
  };

  /**
   * The app's side of it, step by step: it is thinking; it has called Opensteer's tool and the
   * call is waiting on Alex; the call is running; it is done and the app answers in its own words.
   */
  const say = (story: Story, state: "thinking" | "asking" | "working" | "done"): void => {
    const reply = find(chat, ".fl-chat__it");
    // Said already: leave what is drawn alone (a comet may be leaving from it).
    if (reply.dataset["state"] === state && reply.childElementCount > 0) return;
    reply.dataset["state"] = state;
    const dots = `<span class="fl-chat__dots"><i></i><i></i><i></i></span>`;
    // A text thread is only text: the agent's bubble, typing and then saying.
    if (!story.tool) {
      reply.innerHTML =
        state === "thinking" || state === "asking"
          ? dots
          : `<p class="fl-chat__say">${state === "working" ? story.working : story.done}</p>`;
      return;
    }
    reply.innerHTML =
      state === "thinking"
        ? dots
        : `${toolCall(story.tool, state)}<p class="fl-chat__say">${
            state === "asking"
              ? "Waiting for your OK in Opensteer."
              : state === "working"
                ? `${story.working}…`
                : story.done
          }</p>`;
  };

  const syncBar = (activeIndex: number, progress: number): void => {
    if (!showBar) return;
    const clamped = Math.min(1, Math.max(0, progress));
    if (activeIndex === shownChapter) {
      chapBtns[activeIndex]?.style.setProperty("--p", clamped.toFixed(4));
      return;
    }
    shownChapter = activeIndex;
    chapBtns.forEach((btn, idx) => {
      const isCur = idx === activeIndex;
      btn.classList.toggle("is-active", isCur);
      btn.classList.toggle("is-past", idx < activeIndex);
      btn.style.setProperty("--p", isCur ? clamped.toFixed(4) : idx < activeIndex ? "1" : "0");
      btn.tabIndex = isCur ? 0 : -1;
      if (isCur) btn.setAttribute("aria-current", "step");
      else btn.removeAttribute("aria-current");
    });
    if (nowName && nowCount) {
      nowName.textContent = STORIES[activeIndex]?.chapter ?? "";
      nowCount.textContent = `${activeIndex + 1} / ${STORIES.length}`;
      nowName.animate(
        [
          { opacity: 0, translate: "0 4px" },
          { opacity: 1, translate: "0 0" },
        ],
        { duration: 380, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
      );
    }
  };

  /** To a chapter, from the strip, the step buttons or the arrow keys. */
  const go = (index: number): void => {
    const last = STORIES.length - 1;
    const to = index > last ? 0 : Math.max(0, index);
    window.clearTimeout(introTimer);
    seen = true;
    if (paused) setPaused(false);
    else syncPlayback();
    // To the opening from anywhere later in the film: through black, never by undoing it on screen.
    if (to === 0 && staged && staged.device !== "os-wake") rewind();
    else play(to);
  };
  /** Back goes to the start of this chapter if it is well under way, else to the one before. */
  const step = (by: number): void => {
    if (!started) return go(0);
    go(by < 0 && elapsed > 2200 ? at : at + by);
    const btn = stepBtns[by < 0 ? 0 : 1];
    if (btn) restartClass(btn, "is-hit");
  };

  const tick = (now: number): void => {
    if (!running) {
      rafId = 0;
      return;
    }
    const dt = lastNow ? Math.min(80, now - lastNow) : 0;
    lastNow = now;
    elapsed += dt;
    for (const cue of cues) {
      if (!cue.fired && elapsed >= cue.at) {
        cue.fired = true;
        cue.run();
      }
    }
    if (activeDevice === "vacuum" && elapsed >= workStartMs) {
      clean(Math.min(1, (elapsed - workStartMs) / Math.max(1, workDurationMs)));
    }
    updateGuide();
    syncBar(at, elapsed / totalMs);
    if (
      running &&
      (cues.some((c) => !c.fired) ||
        activeGuide ||
        (activeDevice === "vacuum" && elapsed < workStartMs + workDurationMs))
    ) {
      rafId = window.requestAnimationFrame(tick);
    } else {
      rafId = 0;
    }
  };

  const startClock = (): void => {
    if (!running) return;
    lastNow = performance.now();
    if (!rafId) rafId = window.requestAnimationFrame(tick);
  };

  const syncPlayback = (): void => {
    const shouldRun = options.story !== undefined ? !paused : seen && !paused && !document.hidden;
    root.classList.toggle(
      "is-offscreen",
      options.story === undefined && (!seen || document.hidden),
    );
    if (shouldRun === running) return;
    running = shouldRun;
    if (!started) {
      window.clearTimeout(introTimer);
      if (running) {
        introTimer = window.setTimeout(() => {
          if (running && !started) play(0);
        }, OPENING);
      }
      return;
    }
    for (const anim of root.getAnimations({ subtree: true })) {
      if (!running) anim.pause();
      else if (anim.playState === "paused") anim.play();
    }
    if (!running) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    } else {
      startClock();
    }
  };

  const setPaused = (next: boolean): void => {
    if (paused === next) return;
    paused = next;
    root.classList.toggle("is-paused", paused);
    if (toggleBtn) {
      toggleBtn.innerHTML = icon(paused ? "i-play" : "i-pause");
      toggleBtn.setAttribute("aria-label", paused ? "Play film" : "Pause film");
    }
    syncPlayback();
  };

  /**
   * Back to the start: at the film's end, or when the first chapter is asked for from a later
   * one. The picture goes to black, and only in the dark is the room put back as the morning
   * finds it (the lid down, the phone on the desk, the camera across the room), so nothing is
   * ever seen being undone. The opening then comes up out of the black.
   */
  const rewind = (): void => {
    stop();
    elapsed = 0;
    totalMs = REWIND_MS;
    activeDevice = null;
    root.classList.add("is-leaving", "is-dark");
    cues.push({
      at: REWIND_MS,
      fired: false,
      run: () => {
        staged = null;
        play(0);
      },
    });
    if (!paused) startClock();
  };

  const play = (index: number, still = false): void => {
    stop();
    const leaving = staged;
    at = index;
    const story = STORIES[at];
    if (!story) return;
    started = true;
    elapsed = 0;
    activeDevice = story.device;
    // The opening is always set from scratch, with nothing moving into place (see `rewind`).
    if (story.device === "os-wake") root.classList.add("is-instant");
    // As the chapter's camera sets off, so the phone is up (or down) by the time it arrives.
    lift(PHONE_UP.has(story.device));

    const work = story.work ?? WORKING;
    const hold = story.hold ?? HOLD;
    const turning = leaving?.own === true && story.own === true;
    const seamlessKeep =
      (leaving?.device === "os-wake" && story.device === "os-sales") ||
      (leaving?.device === "os-deck" && story.device === "os-phone");
    const beside = leaving ? things.find((el) => el.dataset["thing"] === leaving.also) : undefined;
    const isWake = story.device === "os-wake";
    const flightMs = seamlessKeep
      ? story.device === "os-phone"
        ? 1250
        : 700
      : turning
        ? 650
        : FLIGHT;
    /** The last chapter's take is still running and comes to this chapter's shot: stay on it. */
    const riding = seamlessKeep && inTake && flight?.playState === "running";
    /** When the chapter's line leaves, and (for a connected app) each step of the Allow after it. */
    const lineOut = LINE_AT + (story.reads ?? READS);
    const askAt = lineOut + ASK;
    const tapAt = askAt + TAP_FIRST;
    const allowAt = tapAt + ALLOW;
    /** Only the first outside app is seen being asked about; the rest call straight through. */
    const asks = story.teaches === true;
    const reachAt = asks ? allowAt + REACH : lineOut + CALL;
    /**
     * When the set is changed over to this chapter: at once, or after the last one has been left.
     * The work never starts before that, whichever chapter the film came (or was sent) from.
     */
    const stageAt = isWake || !leaving || seamlessKeep ? 0 : !turning || beside ? EXIT : TURN;
    const start = Math.max(story.startMs ?? reachAt + WORK, stageAt + 140);
    workStartMs = start;
    workDurationMs = work;
    totalMs = start + work + hold + FADE;

    const later = (ms: number, run: () => void): void => {
      cues.push({ at: Math.max(0, ms), run, fired: false });
    };
    const light = (): void =>
      things.find((el) => el.dataset["thing"] === story.also)?.classList.add("is-lit");
    const shot: Shot = { ...shotOf(story.thing, story.look, upright.matches), ...options.shot };
    const second: Shot | null =
      story.reveal && (upright.matches || !story.revealUpright)
        ? { ...shotOf(story.thing, story.reveal, upright.matches), ...options.shot }
        : null;
    const into = things.find((el) => el.dataset["thing"] === story.thing);
    const keepNow = setsFor(story);
    const keepDuringFlight = new Set<Thing>(keepNow);
    if (leaving && !isWake) {
      keepDuringFlight.add(leaving.thing);
      if (leaving.also) keepDuringFlight.add(leaving.also);
    }
    cullSets(still || options.hold ? keepNow : keepDuringFlight);
    if (!still && !options.hold && keepDuringFlight.size > keepNow.size) {
      later(Math.max(flightMs, stageAt) + 120, () => cullSets(keepNow));
    }

    const stage = (): void => {
      root.classList.remove(
        "is-wide",
        "is-dark",
        ...BEATS,
        "is-roaming",
        "is-leaving",
        "is-exiting",
        "is-entering",
        "is-turning",
      );
      // The opening is set with nothing moving (the lids down, the phone on the desk): it lets go
      // of that itself, once everything is in place.
      if (!isWake) root.classList.remove("is-instant");
      if (!isWake) {
        root.classList.remove("is-lid-closed", "is-asleep", "is-boot");
        // The window is still opening when Autopilot is staged: its parts go on arriving.
        if (!seamlessKeep || story.device !== "os-sales") root.classList.remove("is-launching");
      }
      root.style.setProperty("--work", `${work}ms`);
      root.classList.toggle("is-still", still);
      root.dataset["device"] = story.device;
      root.dataset["part"] = story.own ? "own" : "connected";
      chat.dataset["skin"] = story.agent;
      chat.dataset["on"] = story.on ?? "phone";
      hud.classList.toggle("is-web", story.on === "web");
      chat.innerHTML = chatOf(story);
      part("who").textContent = story.name;
      part("wants").textContent = story.wants;
      part("given").textContent = `${story.given} only`;
      things.forEach((el) => {
        el.classList.toggle("is-focus", el === into);
        el.classList.remove("is-lit", "is-out", "is-in");
      });
      // In the opening the phone beside the Mac is asleep, and wakes a moment after it.
      if (story.also && !isWake) light();
      clock12.textContent = TIMES[story.device] ?? "7:00";
      clean(0);
      say(story, "thinking");
      frameUp(story);
      staged = story;
    };

    lens.setAttribute(
      "aria-label",
      story.alt ??
        (story.teaches
          ? `Example: on your phone you ask ${story.name}, "${story.ask}" ${story.name} calls Opensteer over MCP, and Opensteer sends a notification asking whether ${story.name} may ${story.wants}. You tap Allow, and it does the work ${story.where}.`
          : `Example: on your phone you ask ${story.name}, "${story.ask}" ${story.name} calls Opensteer${story.tool ? " over MCP" : ""} and does the work ${story.where}.`),
    );

    if (options.hold === "closed") {
      root.classList.add("is-instant", "is-lid-closed", "is-asleep", "is-boot");
      stage();
      fly(shot, 0);
      return;
    }
    if (options.hold === "idle") {
      stage();
      root.classList.remove("is-lid-closed", "is-asleep", "is-boot", "is-launching");
      root.dataset["agent"] = story.agent;
      if (story.also) light();
      fly(isWake ? { ...shotOf("mac", DESKTOP_HERO, upright.matches), ...options.shot } : shot, 0);
      syncBar(at, 0);
      return;
    }
    if (still) {
      stage();
      root.classList.remove("is-lid-closed", "is-asleep", "is-boot", "is-launching");
      root.dataset["agent"] = story.agent;
      fly(
        isWake
          ? { ...shotOf("mac", DESKTOP_HERO, upright.matches), ...options.shot }
          : (second ?? shot),
        0,
      );
      if (second) root.classList.add("is-roaming");
      if (story.also) light();
      root.classList.add(
        ...(story.own ? ["is-working", "is-done"] : BEATS.filter((beat) => beat !== "is-tapping")),
      );
      say(story, "done");
      clean(1);
      syncBar(at, 1);
      return;
    }

    if (isWake) {
      // Always from the far side of the room with the lid down, wherever the film was: set
      // without a transition, then let go.
      root.classList.add("is-instant", "is-lid-closed", "is-asleep", "is-boot");
      root.classList.remove("is-launching");
      stage();
      fly(shot, 0);
      requestAnimationFrame(() => {
        if (at === 0 && activeDevice === "os-wake") {
          root.classList.remove("is-instant", "is-dark");
        }
      });
      later(LID_AT, () => root.classList.remove("is-lid-closed"));
      later(WAKE_AT, () => root.classList.remove("is-asleep"));
      later(BOOT_AT, () => {
        root.classList.remove("is-boot");
        root.classList.add("is-launching");
      });
      later(PHONE_AT, light);
    } else if (leaving) {
      if (seamlessKeep) {
        stage();
      } else {
        root.classList.add("is-leaving");
        if (leaving.own && !story.own) root.classList.add("is-exiting");
        if (!leaving.own && story.own) root.classList.add("is-entering");
        const gap = stageAt;
        if (beside && beside !== into) beside.classList.add("is-out");
        if (turning) {
          if (gap <= TURN) root.classList.add("is-turning");
          else later(gap - TURN, () => root.classList.add("is-turning"));
        }
        later(gap, stage);
      }
    } else {
      stage();
    }

    root.dataset["agent"] = story.agent;

    if (story.take) {
      shoot(story.take.map(([ms, look]) => [ms, shotOf(story.thing, look, upright.matches)]));
    } else if (!riding) {
      // Straight there. The camera used to pull back on its way between far-apart sets, which put
      // the whole room in the frame at once for a moment: more than a browser draws at full rate.
      fly(shot, flightMs, 1, "cubic-bezier(0.55, 0, 0.2, 1)");
    }

    if (story.opening) {
      const [beatIn, beatOut] = [LINE_AT, lineOut];
      // The first line about outside apps is shown with them: this is where the film turns.
      later(beatIn, () => showBeat(story.opening!, story.teaches === true));
      later(beatOut, hideBeat);
    }

    for (const [share, ms, text] of story.beats ?? []) {
      const beatAt = start + share * work;
      later(beatAt, () => showBeat(text));
      later(beatAt + ms, hideBeat);
    }

    for (const [share, from, to, ms, carries, label] of story.guides ?? [])
      later(start + share * work, () => lead(from, to, ms, carries, label));
    for (const [share, look, ms, easing, via] of story.moves ?? [])
      later(start + share * work, () => {
        const dest = shotOf(story.thing, look, upright.matches);
        if (via) {
          flyArc(
            shotOf(story.thing, via, upright.matches),
            dest,
            ms ?? 1800,
            easing ?? "cubic-bezier(0.36, 0.02, 0.16, 1)",
          );
        } else {
          fly(dest, ms ?? 1150, 1, easing ?? "cubic-bezier(0.36, 0, 0.2, 1)");
        }
      });

    if (!story.own && asks) {
      later(askAt, () => {
        root.classList.add("is-asking");
        say(story, "asking");
      });
      later(tapAt, () => root.classList.add("is-tapping"));
      later(allowAt, () => root.classList.add("is-allowed"));
      later(reachAt, () => {
        root.classList.add("is-reaching");
        frameUp(story);
        lead(".fl-ask", ".fl-hit", REACH_MS, story.agent, `${story.name} · Allowed`);
      });
    } else if (!story.own) {
      // Already let in: the app's call goes out from its reply to the device, and the work begins.
      later(reachAt, () => {
        say(story, "working");
        root.classList.add("is-reaching");
        frameUp(story);
        lead(
          story.tool ? ".fl-chat .fl-tool" : ".fl-chat__it",
          ".fl-hit",
          REACH_MS,
          story.agent,
          story.name,
        );
      });
    }

    later(start, () => {
      root.classList.add("is-working");
      say(story, "working");
    });
    // A chapter with no camera moves of its own closes very slowly on its subject while it works.
    // It waits for the flight in to land first, and leaves alone a take it is riding.
    if (!second && !story.moves?.length && !story.take && !riding) {
      later(Math.max(start, flightMs + 60), () =>
        fly({ ...shot, zoom: shot.zoom * 1.04 }, work + 600, 1, "cubic-bezier(0.25, 0.1, 0.25, 1)"),
      );
    }

    if (second) {
      const wait =
        ((upright.matches ? story.revealAtTall : undefined) ?? story.revealAt ?? 0) * work;
      later(start + wait, () => {
        root.classList.add("is-roaming");
        light();
        const flown = story.revealMs ?? (wait > 0 ? 1100 : 1250);
        fly(second, flown, 1, "cubic-bezier(0.4, 0, 0.2, 1)");
      });
    }

    later(start + work, () => {
      root.classList.add("is-done");
      say(story, "done");
    });

    if (!options.hold) {
      const isLast = at === STORIES.length - 1;
      if (isLast) {
        later(start + work + hold, rewind);
      } else {
        later(start + work + hold, () => {
          const next = STORIES[at + 1];
          const keep =
            (story.device === "os-wake" && next?.device === "os-sales") ||
            (story.device === "os-deck" && next?.device === "os-phone");
          if (!keep) root.classList.add("is-leaving");
        });
        later(totalMs, () => play(at + 1));
      }
    }

    syncBar(at, 0);
    if (!paused) startClock();
  };

  /** Frame one, held until the film is seen: the room from across it, the Mac shut on the desk. */
  const establish = (): void => {
    root.classList.add("is-leaving", "is-instant", "is-lid-closed", "is-asleep", "is-boot");
    root.dataset["device"] = "os-wake";
    root.dataset["part"] = "own";
    const first = STORIES[0];
    if (first) {
      root.dataset["agent"] = first.agent;
      cullSets(setsFor(first));
    }
    for (const el of things) el.classList.toggle("is-focus", el.dataset["thing"] === "mac");
    aim = shotOf("mac", ROOM_FAR, upright.matches);
    world.style.transform = camera(aim);
    syncBar(0, 0);
  };

  if (toggleBtn) {
    toggleBtn.addEventListener("click", () => {
      if (!started) {
        window.clearTimeout(introTimer);
        seen = true;
        syncPlayback();
        play(0);
        return;
      }
      setPaused(!paused);
    });
  }
  chapBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const idx = Number(btn.dataset["story"]);
      if (!Number.isNaN(idx)) go(idx);
    });
  });
  stepBtns.forEach((btn) => {
    btn.addEventListener("click", () => step(Number(btn.dataset["step"])));
  });
  // Left and right step through the film while it is on screen. They are let alone when someone
  // is typing, or holding a modifier, and they are never taken while the film is out of view.
  if (showBar)
    window.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      if (!seen || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const target = event.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/u.test(target.tagName))
      )
        return;
      event.preventDefault();
      step(event.key === "ArrowLeft" ? -1 : 1);
    });

  new ResizeObserver(() => {
    const story = STORIES[at];
    if (started && story) {
      frameUp(story);
      if (activeGuide) delete activeGuide.cached;
    }
  }).observe(lens);

  upright.addEventListener("change", () => {
    if (!started) {
      aim = shotOf("mac", ROOM_FAR, upright.matches);
      world.style.transform = camera(aim);
      return;
    }
    const story = STORIES[at];
    if (!story) return;
    if (inTake && story.take && flight) {
      const currentTime = flight.currentTime;
      shoot(
        story.take.map(([ms, l]) => [
          ms,
          { ...shotOf(story.thing, l, upright.matches), ...options.shot },
        ]),
      );
      if (flight && typeof currentTime === "number") flight.currentTime = currentTime;
    } else {
      const look =
        story.device === "os-wake" && (reducedMotion || options.hold === "idle")
          ? DESKTOP_HERO
          : root.classList.contains("is-roaming") &&
              story.reveal &&
              (upright.matches || !story.revealUpright)
            ? story.reveal
            : story.look;
      const target = { ...shotOf(story.thing, look, upright.matches), ...options.shot };
      const timing = flight?.effect?.getComputedTiming();
      const remaining =
        flight &&
        (flight.playState === "running" || flight.playState === "paused") &&
        timing &&
        typeof timing.duration === "number" &&
        typeof timing.localTime === "number"
          ? Math.max(0, timing.duration - timing.localTime)
          : 0;
      fly(target, remaining);
    }
    frameUp(story);
    if (activeGuide) delete activeGuide.cached;
  });

  if (options.story !== undefined) {
    running = true;
    play(options.story, options.hold === "done");
    return;
  }
  if (reducedMotion) {
    play(0, true);
    return;
  }
  establish();
  document.addEventListener("visibilitychange", syncPlayback);
  new IntersectionObserver(
    ([entry]) => {
      const now = entry?.isIntersecting === true;
      if (now === seen) return;
      seen = now;
      syncPlayback();
    },
    { threshold: 0.12 },
  ).observe(lens);
}
