/**
 * The skin of every page a server renders for a browser outside the app: the
 * website's front door and account page, the sign-in and consent moments, and
 * the "you can close this tab" pages a sign-in ends on.
 *
 * Every one of them is the app's own setup frame (apps/web SetupFrame and
 * setup.css): the brand and the walk's steps along the top, one column with a
 * title, one sentence and the page's own content, and a foot with the account
 * on the left and the page's moves on the right. The values are restated from
 * apps/web/src/styles/tokens.css because the pages cannot load the app's
 * stylesheet; a change to the app's palette or materials belongs in both. Like
 * the app, the pages are dark only.
 *
 * One document, one paint: the stylesheet is inline and the only other request
 * is the two fonts, which a server opts into by serving them (`fonts`). Without
 * them the pages fall back to the platform's own sans and serif.
 */

/** Same-origin URLs of the latin `wght` axis of Inter and Fraunces. */
export interface BrowserPageFonts {
  readonly display: string;
  readonly sans: string;
}

export interface BrowserPage {
  /** Fully composed, already escaped body markup: a {@link frame} and any script after it. */
  readonly body: string;
  readonly fonts?: BrowserPageFonts;
  /** An origin the page's one action is about to need, warmed up early. */
  readonly preconnect?: string;
  /** An address the page goes on to by itself, such as an app's; a button offers the same one. */
  readonly refresh?: string;
  readonly title: string;
}

const htmlEscapes: Readonly<Record<string, string>> = {
  '"': "&quot;",
  "&": "&amp;",
  "'": "&#39;",
  "<": "&lt;",
  ">": "&gt;",
};

export function escapeHtml(value: string): string {
  return value.replace(/["&'<>]/gu, (character) => htmlEscapes[character] ?? character);
}

export function renderBrowserPage(page: BrowserPage): string {
  const fonts = page.fonts
    ? `<link rel="preload" href="${escapeHtml(page.fonts.sans)}" as="font" type="font/woff2" crossorigin><link rel="preload" href="${escapeHtml(page.fonts.display)}" as="font" type="font/woff2" crossorigin><style>${fontFaces(page.fonts)}</style>`
    : "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#080808">
<title>${escapeHtml(page.title)}</title>${page.refresh ? `<meta http-equiv="refresh" content="0;url=${escapeHtml(page.refresh)}">` : ""}${page.preconnect ? `<link rel="preconnect" href="${escapeHtml(page.preconnect)}">` : ""}${fonts}<style>${pageStyles}</style></head>
<body>${page.body}</body></html>`;
}

/**
 * `optional`: on a fast link the preloaded font is in place for the first
 * paint; on a slow one the page paints in the platform font and stays that way
 * instead of reflowing when the font lands. Either way nothing waits on it,
 * and the next page has it from cache.
 */
function fontFaces(fonts: BrowserPageFonts): string {
  const face = (family: string, url: string) =>
    `@font-face{font-family:"${family}";font-style:normal;font-display:optional;font-weight:100 900;src:url("${url.replaceAll('"', "%22")}") format("woff2-variations"),url("${url.replaceAll('"', "%22")}") format("woff2");unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}`;
  return `${face("Inter Variable", fonts.sans)}${face("Fraunces Variable", fonts.display)}`;
}

/* ---- The frame ---- */

/** The walk before the workspace, as the app's setup frame names it. */
export const setupSteps = ["Sign in", "Choose where", "Set up"] as const;

export interface Frame {
  /** A picture above the title: the brand, a computer, a person. Already safe markup. */
  readonly art?: string;
  /** Attributes for the frame itself, for a page's script (`id`, `data-state`). Already safe. */
  readonly attributes?: string;
  /** Without the bar: a moment that is only a picture and a line, such as opening. */
  readonly bare?: boolean;
  /** The page's own content under the title. Already safe markup. */
  readonly content?: string;
  /** One sentence under the title, escaped here. */
  readonly description?: string;
  /** The foot: the account (or the page's links) on the left, its moves on the right. */
  readonly foot?: { readonly start?: string; readonly end?: string };
  /** Which of {@link setupSteps} this page is; omitted, the bar shows only the brand. */
  readonly step?: number;
  /** The title, escaped here. */
  readonly title: string;
  /** `wide` for a page that sets things side by side. */
  readonly width?: "narrow" | "wide";
}

/**
 * Every page's one frame. Each page fills the same frame, so moving from one
 * to the next changes only what it says.
 */
export function frame(input: Frame): string {
  const classes = [
    "frame",
    input.width === "wide" ? "frame--wide" : "",
    input.bare ? "frame--bare" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const bar = input.bare
    ? ""
    : `<div class="frame__bar"><span class="frame__brand">${brandMark()}<span class="frame__brand-word">Opensteer</span></span>${
        input.step === undefined ? "" : stepsBar(input.step)
      }</div>`;
  const art = input.art ? `<div class="frame__art" aria-hidden="true">${input.art}</div>` : "";
  const description = input.description
    ? `<p class="frame__description">${escapeHtml(input.description)}</p>`
    : "";
  const foot =
    input.foot && (input.foot.start || input.foot.end)
      ? `<footer class="frame__foot"><div class="frame__start">${input.foot.start ?? ""}</div>${
          input.foot.end ? `<div class="frame__actions">${input.foot.end}</div>` : ""
        }</footer>`
      : "";
  return `<main class="${classes}"${input.attributes ?? ""}>${bar}<div class="frame__body"><div class="frame__column">${art}<header class="frame__head"><h1 class="frame__title" id="title">${escapeHtml(input.title)}</h1>${description}</header>${input.content ?? ""}</div></div>${foot}</main>`;
}

function stepsBar(current: number): string {
  return `<ol class="steps-bar" aria-label="Setup steps">${setupSteps
    .map((label, index) => {
      const state = index < current ? "done" : index === current ? "now" : "next";
      return `<li class="steps-bar__step steps-bar__step--${state}"${state === "now" ? ' aria-current="step"' : ""}><span class="steps-bar__mark" aria-hidden="true">${
        state === "done" ? icon("check") : index + 1
      }</span><span class="steps-bar__label">${escapeHtml(label)}</span>${
        state === "done" ? '<span class="visually-hidden">, done</span>' : ""
      }</li>`;
    })
    .join("")}</ol>`;
}

/**
 * The account signed in, at the left of the foot. `switchAction` is where
 * "Switch account" posts: signing this browser out, so the person can sign in
 * as someone else.
 */
export function identity(input: {
  readonly email: string;
  readonly switchAction?: string;
}): string {
  const change = input.switchAction
    ? `<form method="post" action="${escapeHtml(input.switchAction)}"><button class="link-btn" type="submit">Switch account</button></form>`
    : "";
  return `<span class="identity">${avatar(input.email)}<span class="identity__email">${escapeHtml(input.email)}</span>${change}</span>`;
}

/* ---- Primitives ----
   Each returns finished markup. Arguments that carry a person's words are
   escaped here; markup arguments are the caller's and already safe. */

export type BrowserPageIcon =
  | "alert"
  | "check"
  | "chevron"
  | "clock"
  | "cloud"
  | "copy"
  | "download"
  | "key"
  | "laptop"
  | "link"
  | "lock"
  | "moon"
  | "pause"
  | "person"
  | "phone"
  | "plus"
  | "server"
  | "shield"
  | "signOut"
  | "stack"
  | "trash"
  | "x";

const iconPaths: Readonly<Record<BrowserPageIcon, string>> = {
  alert: '<path d="M12 8v5M12 16.5v.01"/><circle cx="12" cy="12" r="8.5"/>',
  check: '<path d="M5 12.5l4.5 4.5L19 7.5"/>',
  chevron: '<path d="M9.5 6l6 6-6 6"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
  cloud: '<path d="M17.5 18.5a4.5 4.5 0 0 0 .4-9A6 6 0 0 0 6.2 8.3 4.8 4.8 0 0 0 7 18.5h10.5Z"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14"/>',
  key: '<circle cx="8" cy="14" r="3.5"/><path d="M10.5 11.5 18 4M15 7l2.5 2.5M17.5 4.5 20 7"/>',
  laptop: '<rect x="4" y="5" width="16" height="11" rx="1.5"/><path d="M2 19h20"/>',
  link: '<path d="M10 14a4 4 0 0 0 5.66 0l3-3a4 4 0 0 0-5.66-5.66l-1 1"/><path d="M14 10a4 4 0 0 0-5.66 0l-3 3a4 4 0 0 0 5.66 5.66l1-1"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  moon: '<path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10Z"/>',
  pause: '<path d="M9 6v12M15 6v12"/>',
  person: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c1.2-3.6 4-5 7-5s5.8 1.4 7 5"/>',
  phone: '<rect x="7" y="3" width="10" height="18" rx="2.5"/><path d="M11 18h2"/>',
  plus: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M12 8v8M8 12h8"/>',
  server:
    '<rect x="4" y="4" width="16" height="7" rx="1.5"/><rect x="4" y="13" width="16" height="7" rx="1.5"/><path d="M8 7.5h.01M8 16.5h.01"/>',
  shield: '<path d="M12 3.5 19 6v5.5c0 4.2-2.9 7.6-7 9-4.1-1.4-7-4.8-7-9V6z"/>',
  signOut: '<path d="M14 4h4a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-4M10 16l-4-4 4-4M6 12h10"/>',
  stack: '<path d="M12 4l8 4-8 4-8-4z"/><path d="M4 12l8 4 8-4"/><path d="M4 16l8 4 8-4"/>',
  trash: '<path d="M5 7h14M10 7V5h4v2M7 7l1 13h8l1-13"/>',
  x: '<path d="M7 7l10 10M17 7 7 17"/>',
};

export function icon(name: BrowserPageIcon, className?: string): string {
  return `<svg class="icon${className ? ` ${className}` : ""}" viewBox="0 0 24 24" aria-hidden="true">${iconPaths[name]}</svg>`;
}

/** Google's own mark, in its own colours, as its sign-in guidance asks. */
export function googleMark(): string {
  return `<svg class="icon icon--brand" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>`;
}

/** Apple's mark, inheriting the button's single colour as its sign-in guidance asks. */
export function appleMark(): string {
  return `<svg class="icon icon--brand" viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M12.152 6.896c-.948 0-2.415-1.078-3.96-1.04-2.04.027-3.91 1.183-4.961 3.014-2.117 3.675-.546 9.103 1.519 12.09 1.013 1.454 2.208 3.09 3.792 3.039 1.52-.065 2.09-.987 3.935-.987 1.831 0 2.35.987 3.96.948 1.637-.026 2.676-1.48 3.676-2.948 1.156-1.688 1.636-3.325 1.662-3.415-.039-.013-3.182-1.221-3.22-4.857-.026-3.04 2.48-4.494 2.597-4.559-1.429-2.09-3.623-2.324-4.39-2.376-2-.156-3.675 1.09-4.61 1.09zM15.53 3.83c.843-1.012 1.4-2.427 1.245-3.83-1.207.052-2.662.805-3.532 1.818-.78.896-1.454 2.338-1.273 3.714 1.338.104 2.715-.688 3.559-1.701"/></svg>`;
}

/** The product orb, drawn in CSS so no image loads. `large` is the welcome's, lit from below. */
export function brandMark(size: "large" | "small" = "small"): string {
  return `<span class="orb orb--${size}" aria-hidden="true"></span>`;
}

/** A person's initial in a disc: the account, wherever it is drawn. */
export function avatar(label: string, size: "large" | "medium" | "small" = "small"): string {
  const initial = [...label.trim()][0]?.toLocaleUpperCase() ?? "?";
  return `<span class="avatar avatar--${size}" aria-hidden="true">${escapeHtml(initial)}</span>`;
}

/**
 * One thing a page is about, in a tile: a computer, a cloud, a server. A
 * badge in its corner says how it is: asleep, paused, not answering.
 */
export function tile(
  mark: BrowserPageIcon,
  badge?: { readonly icon: BrowserPageIcon; readonly tone: "muted" | "warn" },
): string {
  return `<span class="tile">${icon(mark)}${
    badge ? `<span class="tile__badge tile__badge--${badge.tone}">${icon(badge.icon)}</span>` : ""
  }</span>`;
}

export type BrowserPageTone = "busy" | "ok" | "warn";

/** A ringed mark that says how something ended before any words do. */
export function statusMark(tone: BrowserPageTone, mark: BrowserPageIcon): string {
  return `<span class="status-mark status-mark--${tone}">${icon(mark)}</span>`;
}

/**
 * An outcome on its own page: a ringed mark, a title, at most one sentence and
 * at most one way onward.
 */
export function statusPageBody(input: {
  readonly action?: { readonly href: string; readonly label: string };
  readonly detail?: string;
  readonly mark: BrowserPageIcon;
  readonly title: string;
  readonly tone: BrowserPageTone;
}): string {
  return frame({
    art: statusMark(input.tone, input.mark),
    title: input.title,
    ...(input.detail ? { description: input.detail } : {}),
    ...(input.action
      ? {
          content: `<div class="moves"><a class="btn btn--primary btn--large" href="${escapeHtml(input.action.href)}">${escapeHtml(input.action.label)}</a></div>`,
        }
      : {}),
  });
}

/* ---- Stylesheet ----
   The frame mirrors apps/web/src/styles/setup.css; scales and materials mirror
   apps/web/src/styles/tokens.css and base.css. Controls are the frame's 40px at
   a desk and reach 44px wherever a finger can. */
const pageStyles = `
*,*::before,*::after{box-sizing:border-box}
:root{
color-scheme:dark;
--bg:#080808;--text:#f5f4f2;--text-soft:#cecbc7;--muted:#8e8a86;
--ember:#e6beb0;--ember-bright:#f1cabe;--ink-on-ember:#1b120e;
--ember-wash:color-mix(in srgb,var(--ember) 11%,transparent);
--green:#71c6a5;--amber:#dfb36b;--red:#e77e76;
--red-line:color-mix(in srgb,var(--red) 34%,transparent);--red-wash:color-mix(in srgb,var(--red) 9%,transparent);
--light:255 255 255;
--line:rgb(255 255 255 / 7%);--line-strong:rgb(255 255 255 / 12%);--line-hover:rgb(255 255 255 / 18%);
--surface-elevated:#171717;
--sheen:linear-gradient(rgb(var(--light) / 3.5%),rgb(var(--light) / 0%));
--sheen-accent:linear-gradient(rgb(255 255 255 / 16%),rgb(255 255 255 / 0%));
--fill-quiet:rgb(var(--light) / 5%);--fill-plate:rgb(var(--light) / 5%);--fill-plate-hover:rgb(var(--light) / 8%);
--rim-plate:rgb(var(--light) / 7%);
--rim-accent:color-mix(in srgb,var(--ember),var(--ink-on-ember) 24%);
--edge-plate:inset 0 1px 0 rgb(var(--light) / 7%);--edge-accent:inset 0 1px 0 rgb(255 255 255 / 50%);
--radius-xs:6px;--radius-sm:8px;--radius-md:12px;--radius-lg:16px;--radius-full:999px;
--control:40px;--touch-target:44px;
--gutter:clamp(20px,4vw,28px);
--column:35rem;
--font-sans:"Inter Variable",Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",ui-sans-serif,sans-serif;
--font-display:"Fraunces Variable",Fraunces,ui-serif,"New York",Georgia,serif;
--font-mono:ui-monospace,"SF Mono","Cascadia Code","Segoe UI Mono",Menlo,monospace;
--ease-out:cubic-bezier(0.22,1,0.36,1);--ease-spring:cubic-bezier(0.34,1.3,0.5,1);
--fast:130ms;--med:220ms;--slow:380ms
}
@media (pointer:coarse){:root{--control:44px}}
@media (prefers-contrast:more){:root{--rim-plate:rgb(var(--light) / 22%);--line:rgb(var(--light) / 22%);--line-strong:rgb(var(--light) / 30%);--edge-plate:inset 0 1px 0 rgb(var(--light) / 14%);--muted:#b3afab}}
html{-webkit-text-size-adjust:100%;background:var(--bg)}
body{margin:0;background:var(--bg);color:var(--text);font:400 15px/1.5 var(--font-sans);
-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility;
overflow-wrap:anywhere;-webkit-tap-highlight-color:transparent}
h1,h2,p,ul,ol,dl,dd{margin:0}
ul,ol{padding:0;list-style:none}
a{color:var(--ember);text-decoration:none}
a:hover{text-decoration:underline;text-underline-offset:3px}
form{margin:0}
button{font:inherit}
[hidden]{display:none!important}
:focus-visible{outline:2px solid var(--ember);outline-offset:2px}
.visually-hidden{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}

/* The frame: brand and steps along the top, one column, the account and the moves at the foot */
.frame{min-height:100vh;min-height:100dvh;display:grid;grid-template-rows:auto minmax(0,1fr) auto}
.frame--wide{--column:50rem}
.frame__bar{height:calc(60px + env(safe-area-inset-top,0px));display:grid;grid-template-columns:minmax(0,1fr) auto minmax(0,1fr);align-items:center;gap:16px;
padding:env(safe-area-inset-top,0px) calc(var(--gutter) + env(safe-area-inset-right,0px)) 0 calc(var(--gutter) + env(safe-area-inset-left,0px));user-select:none}
.frame__brand{display:inline-flex;align-items:center;gap:8px;min-width:0;color:var(--text);font-size:14px;font-weight:600;letter-spacing:-.01em}
.frame__body{padding:clamp(24px,9vh,88px) calc(var(--gutter) + env(safe-area-inset-right,0px)) 40px calc(var(--gutter) + env(safe-area-inset-left,0px))}
.frame--wide .frame__body{padding-top:clamp(20px,6vh,56px)}
.frame__column{width:min(100%,var(--column));margin:0 auto;display:flex;flex-direction:column;align-items:stretch;gap:24px;animation:enter var(--slow) var(--ease-out)}
.frame__art{display:flex;margin-bottom:-6px}
.frame__head{display:flex;flex-direction:column;gap:10px}
.frame__title{font-family:var(--font-display);font-size:clamp(28px,3.4vw + 8px,40px);font-weight:520;line-height:1.1;letter-spacing:-.025em;text-wrap:balance}
.frame--wide .frame__title{font-size:clamp(26px,2.6vw + 8px,36px)}
.frame__description{max-width:34rem;color:var(--muted);font-size:16px;line-height:1.55;text-wrap:pretty}
.frame__foot{display:flex;align-items:center;gap:12px;min-height:72px;
padding:14px calc(var(--gutter) + env(safe-area-inset-right,0px)) calc(14px + env(safe-area-inset-bottom,0px)) calc(var(--gutter) + env(safe-area-inset-left,0px));
border-top:1px solid var(--line);background:var(--bg)}
.frame__start{flex:1;min-width:0;display:flex;align-items:center;gap:4px 16px;flex-wrap:wrap}
.frame__actions{flex:none;display:flex;align-items:center;gap:8px}
/* A moment that is only a picture and a line, centred in the window. */
.frame--bare{grid-template-rows:minmax(0,1fr)}
.frame--bare .frame__body{display:grid;place-items:center;padding-top:40px}
.frame--bare .frame__column{align-items:center;text-align:center;gap:20px}
.frame--bare .frame__art{margin:0}

/* Steps */
.steps-bar{display:flex;align-items:center;color:var(--muted);font-size:12.5px;white-space:nowrap}
.steps-bar__step{display:flex;align-items:center;gap:8px}
.steps-bar__step + .steps-bar__step::before{content:"";width:28px;height:1px;margin:0 4px 0 2px;background:var(--line-strong)}
.steps-bar__mark{display:grid;place-items:center;width:20px;height:20px;flex:none;border:1px solid var(--line-hover);border-radius:var(--radius-full);font-size:11px;font-weight:600;font-variant-numeric:tabular-nums}
.steps-bar__mark .icon{width:11px;height:11px;stroke-width:3}
.steps-bar__step--done{color:var(--text-soft)}
.steps-bar__step--done .steps-bar__mark{border-color:transparent;background:color-mix(in srgb,var(--green) 16%,transparent);color:var(--green)}
.steps-bar__step--now{color:var(--text);font-weight:550}
.steps-bar__step--now .steps-bar__mark{border-color:transparent;background:var(--ember);color:var(--ink-on-ember)}

/* The account at the foot */
.identity{flex:1;min-width:0;display:flex;align-items:center;gap:10px}
.identity__email{min-width:0;overflow:hidden;color:var(--text-soft);font-size:13px;text-overflow:ellipsis;white-space:nowrap}
.link-btn{display:inline-flex;align-items:center;min-height:var(--control);padding:0 8px;border:0;border-radius:var(--radius-sm);background:transparent;
color:var(--ember);font-size:13px;font-weight:550;cursor:pointer;transition:background-color var(--fast) var(--ease-out),color var(--fast) var(--ease-out)}
.link-btn:hover{background:var(--ember-wash);color:var(--ember-bright);text-decoration:none}
.foot-link{display:inline-flex;align-items:center;min-height:var(--control);color:var(--muted);font-size:13px}
.foot-link:hover{color:var(--text-soft)}

/* Type */
.lead{color:var(--muted);font-size:14px;line-height:1.55;text-wrap:pretty}
.lead strong{color:var(--text);font-weight:600}
.fine{color:var(--muted);font-size:13px;line-height:1.5;text-wrap:pretty}
.section-title{color:var(--muted);font-size:12px;font-weight:600;letter-spacing:.02em}
.mono{font-family:var(--font-mono);font-size:12px}

/* Marks */
.icon{width:18px;height:18px;flex:none;fill:none;stroke:currentColor;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
.icon--brand{stroke:none}
.orb{display:block;flex:none;border-radius:50%;background:linear-gradient(#d9d9d9,#e8c4b4);box-shadow:inset 0 1px 0 rgb(255 255 255 / 60%)}
.orb--small{width:18px;height:18px}
.orb--large{width:52px;height:52px;box-shadow:0 18px 30px -6px color-mix(in srgb,var(--ember) 30%,transparent),inset 0 1px 0 rgb(255 255 255 / 60%)}
.orb--breathing{animation:breathe 2.4s ease-in-out infinite}
.avatar{display:grid;place-items:center;flex:none;border-radius:50%;background:color-mix(in srgb,var(--ember) 26%,var(--surface-elevated));color:var(--ember-bright);font-weight:600;line-height:1}
.avatar--small{width:28px;height:28px;font-size:12px}
.avatar--medium{width:40px;height:40px;font-size:16px}
.avatar--large{width:52px;height:52px;font-size:20px}
.tile{position:relative;display:grid;place-items:center;width:72px;height:72px;border:1px solid var(--rim-plate);border-radius:18px;background:var(--sheen) var(--surface-elevated);box-shadow:var(--edge-plate);color:var(--muted)}
.tile > .icon{width:34px;height:34px}
.tile__badge{position:absolute;right:-7px;bottom:-7px;display:grid;place-items:center;width:30px;height:30px;border:3px solid var(--bg);border-radius:var(--radius-full)}
.tile__badge .icon{width:13px;height:13px;stroke-width:2.2}
.tile__badge--warn{background:color-mix(in srgb,var(--amber) 22%,var(--bg));color:var(--amber)}
.tile__badge--muted{background:color-mix(in srgb,var(--muted) 22%,var(--bg));color:var(--text-soft)}
.status-mark{display:grid;place-items:center;width:52px;height:52px;border-radius:50%}
.status-mark .icon{width:24px;height:24px;stroke-width:1.9}
.status-mark--ok{color:var(--green);background:color-mix(in srgb,var(--green) 14%,transparent);animation:pop var(--slow) var(--ease-spring)}
.status-mark--warn{color:var(--amber);background:color-mix(in srgb,var(--amber) 12%,transparent)}
.status-mark--busy{color:var(--ember);background:color-mix(in srgb,var(--ember) 10%,transparent)}
.dot{display:inline-block;flex:none;width:8px;height:8px;border-radius:50%;background:var(--muted)}
.dot--ok{background:var(--green)}
.dot--busy,.dot--warn{background:var(--amber)}
.dot--busy{animation:pulse 1.6s var(--ease-out) infinite}
.spinner{display:block;width:16px;height:16px;flex:none;border-radius:50%;border:2px solid var(--line-hover);border-top-color:var(--ember);animation:spin .8s linear infinite}

/* Controls */
.btn{position:relative;display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:var(--control);padding:0 18px;
border:1px solid var(--rim-plate);border-radius:var(--radius-sm);background:var(--sheen) var(--fill-plate);box-shadow:var(--edge-plate);
color:var(--text);font:520 14px/1.2 var(--font-sans);text-decoration:none;white-space:nowrap;cursor:pointer;user-select:none;
transition:background-color var(--fast) var(--ease-out),border-color var(--fast) var(--ease-out),color var(--fast) var(--ease-out),transform var(--fast) var(--ease-spring)}
.btn:hover{background-color:var(--fill-plate-hover);text-decoration:none}
.btn:active:not(:disabled){box-shadow:none;transform:scale(.97)}
.btn:disabled{opacity:.45;cursor:default}
.btn--primary{border-color:var(--rim-accent);background:var(--sheen-accent) var(--ember);box-shadow:var(--edge-accent);color:var(--ink-on-ember);font-weight:600}
.btn--primary:hover{background-color:var(--ember-bright)}
.btn--ghost{border-color:transparent;background:transparent;box-shadow:none;color:var(--text-soft)}
.btn--ghost:hover{background-color:var(--fill-quiet);color:var(--text)}
.btn--danger{color:var(--red)}
.btn--danger:hover{border-color:var(--red-line);background-color:var(--red-wash)}
.btn--destructive{border-color:var(--red-line);background:color-mix(in srgb,var(--red) 14%,transparent);box-shadow:none;color:color-mix(in srgb,var(--red) 70%,white);font-weight:600}
.btn--destructive:hover{background-color:color-mix(in srgb,var(--red) 22%,transparent)}
.btn--large{min-height:48px;padding:0 20px;font-size:15px}
.btn--block{display:flex;width:100%}
.btn--apple{border-color:#fff;background:#fff;box-shadow:none;color:#000}
.btn--apple:hover{background-color:#e8e8e8}
.btn .icon{width:17px;height:17px}
.moves{display:flex;flex-wrap:wrap;gap:8px}
.providers{width:min(100%,23.75rem);display:flex;flex-direction:column;gap:10px;margin-top:4px}
.providers .btn{justify-content:flex-start;gap:10px;width:100%;min-height:48px;padding:0 16px;font-size:15px;font-weight:550}
.providers .btn .icon{width:18px;height:18px}
.form{display:grid;gap:12px}
.field{display:flex;align-items:center;min-height:44px;border:1px solid var(--line-strong);border-radius:var(--radius-sm);background:var(--fill-quiet)}
.field:focus-within{outline:2px solid var(--ember);outline-offset:2px}
.field select{height:44px;padding:0 12px;border:0;background:transparent;color:var(--text);font:inherit;font-size:16px;outline:none}
.field input{flex:1;width:0;min-width:0;height:44px;padding:0 12px;border:0;background:transparent;color:var(--text);font:inherit;font-size:16px;outline:none}
.field--text{align-items:stretch}
.field textarea{flex:1;min-width:0;padding:12px;border:0;background:transparent;color:var(--text);font:inherit;font-size:16px;line-height:1.5;resize:vertical;outline:none}
.first-task{display:grid;gap:8px}
.agreement{display:grid;gap:14px;color:var(--text-soft);font-size:15px;line-height:1.55}
.agreement strong{color:var(--text);font-weight:600}
.agreement__say{color:var(--text);font-size:15px;line-height:1.55}
.quiet-btn{min-height:var(--touch-target);padding:0;border:0;background:transparent;color:var(--muted);font-size:13px;cursor:pointer}
.quiet-btn:hover{color:var(--text-soft);text-decoration:underline;text-underline-offset:3px}
.idea{display:grid;gap:2px;width:100%;padding:12px 14px;border:1px solid var(--rim-plate);border-radius:var(--radius-sm);background:var(--sheen) var(--fill-plate);color:var(--text);text-align:left;cursor:pointer}
.idea:hover{background-color:var(--fill-plate-hover)}
.fold > summary{display:inline-flex;align-items:center;gap:6px;min-height:var(--touch-target);color:var(--muted);font-size:13px;cursor:pointer;list-style:none}
.fold > summary::-webkit-details-marker{display:none}
.fold > summary:hover{color:var(--text-soft)}
.fold > summary .icon{width:12px;height:12px;stroke-width:2.4;transition:transform var(--fast) var(--ease-out)}
.fold[open] > summary .icon{transform:rotate(90deg)}
.fold > :not(summary){margin-top:8px}
.consent{display:flex;gap:10px;align-items:flex-start;color:var(--text-soft);font-size:14px;cursor:pointer}
.consent input{width:18px;height:18px;flex:none;margin:2px 0;accent-color:var(--ember)}

/* Where the agents run: two choices, the move at the foot follows the one picked */
.choices{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,18rem),1fr));gap:20px;margin:8px 0 0;padding:0;border:0}
.choice{position:relative;display:flex;flex-direction:column;padding:24px;border:1.5px solid var(--line-strong);border-radius:var(--radius-lg);
background:color-mix(in srgb,var(--surface-elevated) 55%,transparent);cursor:pointer;
transition:border-color var(--fast) var(--ease-out),background-color var(--fast) var(--ease-out),box-shadow var(--fast) var(--ease-out)}
.choice:hover{border-color:var(--line-hover);background-color:var(--surface-elevated)}
.choice:has(.choice__input:checked){border-color:var(--ember);background-color:color-mix(in srgb,var(--ember) 4%,var(--surface-elevated))}
.choice:has(.choice__input:focus-visible){box-shadow:0 0 0 3px color-mix(in srgb,var(--ember) 40%,transparent)}
.choice__input{position:absolute;opacity:0;pointer-events:none}
.choice__head{display:flex;align-items:center;gap:14px}
.choice__icon{display:grid;place-items:center;width:40px;height:40px;flex:none;border-radius:var(--radius-md);background:var(--fill-quiet);box-shadow:var(--edge-plate);color:var(--text)}
.choice__icon .icon{width:20px;height:20px}
.choice__names{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.choice__title{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:17px;font-weight:550}
.choice__badge{padding:3px 8px;border-radius:var(--radius-full);background:color-mix(in srgb,var(--green) 13%,transparent);color:var(--green);font-size:11.5px;font-weight:550}
.choice__subtitle{color:var(--muted);font-size:13px}
.choice__radio{position:relative;width:20px;height:20px;flex:none;border:1.5px solid var(--line-hover);border-radius:var(--radius-full);transition:border-color var(--fast) var(--ease-out)}
.choice__radio::after{content:"";position:absolute;inset:3.5px;border-radius:var(--radius-full);background:var(--ember);transform:scale(0);transition:transform var(--med) var(--ease-spring)}
.choice:has(.choice__input:checked) .choice__radio{border-color:var(--ember)}
.choice:has(.choice__input:checked) .choice__radio::after{transform:scale(1)}
.choice__rule{height:1px;margin:20px 0;background:var(--line)}
.choice__facts{display:grid;grid-template-columns:3.5rem minmax(0,1fr);gap:12px;align-items:baseline}
.choice__label{color:var(--muted);font-size:12.5px}
.choice__value{color:var(--text-soft);font-size:14px;line-height:1.5}
.choice__price{color:var(--text);font-family:var(--font-display);font-size:26px;font-weight:520;line-height:1.2;letter-spacing:-.02em}
.choice__interval{color:var(--muted);font-family:var(--font-sans);font-size:14px;font-weight:400;letter-spacing:0}
.choice__short{display:none;color:var(--muted);font-size:13px}
[data-for]{display:none}
.frame:has(#where-computer:checked) [data-for="computer"],.frame:has(#where-cloud:checked) [data-for="cloud"]{display:inline-flex}
@supports not selector(:has(*)){[data-for]{display:inline-flex}}

/* Numbered steps, waiting, and what a step changes */
.numbered{display:flex;flex-direction:column;gap:12px;counter-reset:step}
.numbered li{display:flex;gap:12px;color:var(--text-soft);font-size:15px;line-height:1.5;counter-increment:step}
.numbered li::before{content:counter(step);flex:none;display:grid;place-items:center;width:24px;height:24px;border-radius:var(--radius-full);background:var(--fill-plate-hover);color:var(--text);font-size:12px;font-weight:600}
.wait{display:flex;align-items:flex-start;gap:14px;padding:18px 20px;border:1px solid var(--line);border-radius:var(--radius-md);background:var(--sheen) var(--fill-plate);box-shadow:var(--edge-plate)}
.wait .spinner{margin-top:3px}
.wait__words{display:flex;flex-direction:column;gap:2px}
.wait__title{color:var(--text);font-size:14px;font-weight:550}
.wait__detail{color:var(--muted);font-size:13px}
.progress{display:flex;flex-direction:column;gap:12px}
.progress li{display:flex;align-items:center;gap:12px;color:var(--muted);font-size:15px}
.progress li::before{content:"";flex:none;width:10px;height:10px;margin:0 7px;border-radius:50%;background:var(--line-hover)}
.progress li[data-state="active"]{color:var(--text)}
.progress li[data-state="active"]::before{background:var(--ember);animation:pulse 1.6s var(--ease-out) infinite}
.progress li[data-state="done"]{color:var(--text-soft)}
.progress li[data-state="done"]::before{background:var(--green)}
.progress li[data-state="failed"]{color:color-mix(in srgb,var(--amber) 70%,var(--text))}
.progress li[data-state="failed"]::before{background:var(--amber)}
.facts{display:flex;flex-direction:column;gap:12px;color:var(--text-soft);font-size:15px;line-height:1.5}
.facts > li{display:flex;gap:12px}
.facts .icon{margin-top:2px;color:var(--muted)}
.facts .icon--ok{color:var(--green)}
.facts .icon--gone{color:var(--red)}

/* Tips that open in place under the moves */
.tips{border-radius:var(--radius-md);background:var(--sheen) var(--fill-plate);box-shadow:var(--edge-plate)}
.tips > summary{display:flex;align-items:center;gap:6px;min-height:var(--touch-target);padding:0 20px;color:var(--ember);font-size:14px;font-weight:550;cursor:pointer;list-style:none}
.tips > summary::-webkit-details-marker{display:none}
.tips > summary .icon{width:12px;height:12px;stroke-width:2.4;transition:transform var(--fast) var(--ease-out)}
.tips[open] > summary .icon{transform:rotate(90deg)}
.tips__body{display:flex;flex-direction:column;gap:14px;padding:0 20px 18px;color:var(--text-soft);font-size:14px;line-height:1.5}
.tips__list{display:flex;flex-direction:column;gap:12px}
.tips__list li{display:flex;gap:12px}
.tips__list li::before{content:"";flex:none;width:5px;height:5px;margin-top:8px;border-radius:var(--radius-full);background:var(--muted)}
.tips__more{padding-top:14px;border-top:1px solid var(--line);color:var(--muted)}

/* Rows: one thing each, on a lit panel */
.panel{display:flex;flex-direction:column;border:1px solid var(--rim-plate);border-radius:var(--radius-lg);background:var(--sheen) var(--fill-plate);box-shadow:var(--edge-plate)}
.panel > * + *{border-top:1px solid var(--line)}
/* A row keeps its text readable: when the text and what trails it don't fit side by side,
   what trails it takes its own line below, full width, instead of crushing the words. */
.row{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:12px 14px;min-height:64px;padding:14px 16px}
.row__icon{display:grid;place-items:center;width:36px;height:36px;flex:none;border-radius:10px;background:var(--fill-quiet);color:var(--text-soft)}
.row__icon .icon{width:19px;height:19px}
.row__text{flex:999 1 min(14rem,100% - 56px);min-width:0;display:flex;flex-direction:column;gap:2px}
.row__title{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;min-width:0;color:var(--text);font-size:15px;font-weight:550;line-height:1.35}
.row__status{display:inline-flex;align-items:center;gap:6px;color:var(--muted);font-size:13px;font-weight:400;white-space:nowrap}
.row__detail{color:var(--muted);font-size:13px;line-height:1.45;text-wrap:pretty}
.row__detail--warn{color:color-mix(in srgb,var(--amber) 70%,var(--text))}
.row__trailing{flex:1 0 auto;display:flex;align-items:center;justify-content:flex-end;gap:8px}
.row__trailing > .btn,.row__trailing > form{flex:1 0 auto}
.row__trailing > form{display:flex;gap:8px}
.row__trailing > form > .btn{flex:1}
.row__go{color:var(--muted)}
.row__go .icon{width:16px;height:16px}
/* A row that is one control: its name, whose hit area is the whole row. */
.row__name{padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.row__name::after{content:"";position:absolute;inset:0;border-radius:inherit}
.row__name:hover{text-decoration:none}
.row__name:focus-visible{outline:none}
.row:has(.row__name:focus-visible){outline:2px solid var(--ember);outline-offset:-2px;border-radius:var(--radius-md)}
@media (hover:hover){.row:has(.row__name):hover{background:var(--fill-quiet)}}
.panel > .row:first-child{border-top-left-radius:inherit;border-top-right-radius:inherit}
.panel > .row:last-child{border-bottom-left-radius:inherit;border-bottom-right-radius:inherit}

/* Permissions an app asks for, one line each */
.grants{display:flex;flex-direction:column;border:1px solid var(--rim-plate);border-radius:var(--radius-md);background:var(--sheen) var(--fill-plate);box-shadow:var(--edge-plate)}
.grant{display:flex;align-items:center;gap:11px;padding:12px 14px;color:var(--text-soft);font-size:14px;line-height:1.4}
.grant + .grant{border-top:1px solid var(--line)}
.grant .icon{width:16px;height:16px;color:var(--ember)}
.grant--danger .icon{color:var(--red)}

.alert{display:grid;gap:6px;padding:14px 16px;border:1px solid color-mix(in srgb,var(--amber) 32%,transparent);border-radius:var(--radius-md);background:color-mix(in srgb,var(--amber) 6%,transparent)}
.alert__title{color:var(--text);font-size:14px;font-weight:600;line-height:1.4}
.notice{display:flex;align-items:center;gap:10px;color:var(--text-soft);font-size:14px}
.notice .icon{color:var(--green)}
/* A confirmation that opens in place */
.confirm{display:grid;gap:10px}
.confirm > summary{list-style:none;cursor:pointer}
.confirm > summary::-webkit-details-marker{display:none}
.confirm[open] > summary{opacity:.6}
.stack{display:flex;flex-direction:column;gap:12px}

/* Phone widths: the moves span the foot, the main one last, where a thumb rests */
@media (max-width:760px){
.steps-bar__step:not(.steps-bar__step--now) .steps-bar__label{display:none}
.steps-bar__step + .steps-bar__step::before{width:16px}
}
@media (max-width:600px){
.frame__bar{grid-template-columns:auto minmax(0,1fr)}
.frame__brand-word{display:none}
.steps-bar{justify-self:end}
.frame__body{padding-top:20px}
.frame__foot{flex-direction:column;align-items:stretch;gap:12px}
.frame__actions{flex-wrap:wrap}
.frame__actions > .btn,.frame__actions > form{flex:1 1 0}
.frame__actions > form > .btn{width:100%}
.frame__actions .btn{min-height:var(--touch-target)}
.frame__actions > .btn--primary,.frame__actions > form:has(.btn--primary){flex-basis:100%;order:1}
.choices{gap:12px}
.choice{padding:16px 18px}
.choice__rule,.choice__facts{display:none}
.choice__short{display:block}
.moves .btn{flex:1 1 auto;min-height:var(--touch-target);white-space:normal;text-align:center}
}

@keyframes enter{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}
@keyframes pop{from{opacity:0;transform:scale(.6)}to{opacity:1;transform:none}}
@keyframes breathe{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(1.08);opacity:.82}}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:.35}}
@keyframes spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){
*,*::before,*::after{animation-duration:1ms!important;animation-iteration-count:1!important;transition-duration:1ms!important}
.spinner{animation:spin 1.6s linear infinite!important}
}
@media (forced-colors:active){.row__name::after{border:1px solid CanvasText}.dot,.orb,.avatar{forced-color-adjust:none}}
`;
