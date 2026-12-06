import "./mac.css";
import { type Beat, beat, off, on, stack, svg, typed } from "./window.js";
import { WORKSPACE } from "./workspace.js";

/** Opensteer minimizes into the Dock to reveal SAP GUI for Java. Claude fills the header and
 * one G/L line in transaction FB60, posts the invoice and reads back document 1900000128. */

/** The menu bar's clock: the time moves forward through Alex's Friday, morning to evening
 * (mac.css shows the one for the film's `data-device`). */
const CLOCK = (
  [
    ["now", "7:00 AM"],
    ["os-wake", "7:00 AM"],
    ["os-sales", "7:02 AM"],
    ["os-deck", "9:14 AM"],
    ["os-phone", "11:30 AM"],
    ["os-ask", "11:20 AM"],
    ["browser", "1:15 PM"],
    ["phone", "2:40 PM"],
    ["vacuum", "4:15 PM"],
    ["doorbell", "6:10 PM"],
    ["terminal", "7:45 PM"],
  ] as const
)
  .map(([key, time]) => `<span class="mac-clock mac-clock--${key}">Fri Dec 11&nbsp; ${time}</span>`)
  .join("");

const lights = `<span class="mac-lights"><span></span><span></span><span></span></span>`;

// ---------- Brand marks ----------

/** SAP's logo: the blue gradient block with its cut corner, and the white letters. */
const sapLogo = (id: string, cls = "mac-saplogo"): string =>
  svg(
    "0 0 92 45.5",
    `<defs><linearGradient id="${id}" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#00b8f1"/><stop offset=".5" stop-color="#0d8edb"/><stop offset="1" stop-color="#1e5fbb"/></linearGradient></defs>
    <path fill="url(#${id})" d="M0 45.5h46.5L92 0H0z"/>
    <text x="8.5" y="32.5" fill="#fff" font-family="Arial, Helvetica, sans-serif" font-size="25.5" font-weight="700" letter-spacing="-.4">SAP</text>`,
    cls,
  );
// ---------- The desktop ----------

/** A dark macOS-style wallpaper: deep blue with soft folds of violet and magenta light. */
const wallpaper = svg(
  "0 0 850 530",
  `<defs>
    <linearGradient id="mac-sky" x1="0" y1="0" x2=".3" y2="1">
      <stop offset="0" stop-color="#06123a"/><stop offset=".6" stop-color="#0c1a52"/><stop offset="1" stop-color="#170c3a"/>
    </linearGradient>
    <radialGradient id="mac-glow" cx=".68" cy=".62" r=".55">
      <stop offset="0" stop-color="#5b7cff" stop-opacity=".55"/><stop offset="1" stop-color="#5b7cff" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="mac-fold1" x1="0" y1="0" x2="1" y2=".5">
      <stop offset="0" stop-color="#1a2f9c"/><stop offset=".45" stop-color="#4d5df0"/><stop offset=".8" stop-color="#b65ce6"/><stop offset="1" stop-color="#ff8fb7"/>
    </linearGradient>
    <linearGradient id="mac-fold2" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#101b66"/><stop offset=".55" stop-color="#3a2aa8"/><stop offset="1" stop-color="#8c3fd0"/>
    </linearGradient>
    <linearGradient id="mac-fold3" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0a1240"/><stop offset="1" stop-color="#1d1260"/>
    </linearGradient>
    <linearGradient id="mac-edge" x1="0" y1="0" x2="1" y2="0">
      <stop offset="0" stop-color="#8fb0ff" stop-opacity="0"/><stop offset=".6" stop-color="#c8d4ff" stop-opacity=".7"/><stop offset="1" stop-color="#ffd0e6" stop-opacity=".9"/>
    </linearGradient>
  </defs>
  <rect width="850" height="530" fill="url(#mac-sky)"/>
  <rect width="850" height="530" fill="url(#mac-glow)"/>
  <path d="M0 330C200 250 330 390 520 300S770 120 850 110V530H0Z" fill="url(#mac-fold1)" opacity=".92"/>
  <path d="M0 330C200 250 330 390 520 300S770 120 850 110" fill="none" stroke="url(#mac-edge)" stroke-width="2.4"/>
  <path d="M0 385C200 320 370 440 570 365S810 250 850 255V530H0Z" fill="url(#mac-fold2)" opacity=".95"/>
  <path d="M0 385C200 320 370 440 570 365S810 250 850 255" fill="none" stroke="url(#mac-edge)" stroke-width="1.4" opacity=".55"/>
  <path d="M0 455C220 405 410 490 630 432S815 385 850 392V530H0Z" fill="url(#mac-fold3)"/>`,
  "mac-wall",
);

const apple = svg(
  "0 0 384 512",
  `<path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"/>`,
  "mac-apple",
);
const wifi = svg(
  "0 0 20 16",
  `<path d="M10 14.5l2.6-3.1a4 4 0 00-5.2 0z"/><path d="M3.9 7.4a9.2 9.2 0 0112.2 0l-1.8 2.1a6.4 6.4 0 00-8.6 0z"/><path d="M.6 4a14 14 0 0118.8 0l-1.8 2.1a11.2 11.2 0 00-15.2 0z"/>`,
);
const controls = svg(
  "0 0 20 16",
  `<rect x="1" y="1.5" width="18" height="5.6" rx="2.8" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="15.9" cy="4.3" r="1.9"/><rect x="1" y="8.9" width="18" height="5.6" rx="2.8" fill="none" stroke="currentColor" stroke-width="1.4"/><circle cx="4.1" cy="11.7" r="1.9"/>`,
);
const search = svg(
  "0 0 16 16",
  `<circle cx="6.6" cy="6.6" r="4.6" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M10 10l4.4 4.4" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"/>`,
);

/* SAP GUI is a Java app that keeps its own menus inside its window, so the Mac's menu bar has
   only its name and the standard Window and Help menus. */
const menuBar = `<div class="mac-menubar">
  <span class="mac-menubar__menus mac-menubar__menus--sap">${apple}<span class="mac-menubar__app">SAP GUI for Java</span><span>Edit</span><span>Window</span><span>Help</span></span>
  <span class="mac-menubar__menus mac-menubar__menus--steer">${apple}<span class="mac-menubar__app">Opensteer</span><span>File</span><span>Edit</span><span>View</span><span>Window</span><span>Help</span></span>
  <span class="mac-menubar__status"><span class="orb"></span><span class="mac-battery"><span></span></span>${wifi}${search}${controls}<span class="mac-menubar__clock">${CLOCK}</span></span>
</div>`;

// ---------- The dock ----------

const app = (name: string, inner: string, running = false): string =>
  `<span class="mac-app mac-app--${name}${running ? " is-running" : ""}">${inner}</span>`;

const finder = svg(
  "0 0 40 40",
  `<defs><linearGradient id="mac-fd-l" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#8fe0ff"/><stop offset="1" stop-color="#3fb0f5"/></linearGradient><linearGradient id="mac-fd-r" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#3b8cf6"/><stop offset="1" stop-color="#1757d8"/></linearGradient></defs>
  <rect width="40" height="40" rx="9" fill="url(#mac-fd-r)"/>
  <path d="M9 0h12.4C19 7 17.6 14.6 17.4 22.6h4.4c-.2 6 .3 11.8 1.5 17.4H9a9 9 0 01-9-9V9a9 9 0 019-9z" fill="url(#mac-fd-l)"/>
  <g fill="none" stroke="#0d2a5c" stroke-width="1.7" stroke-linecap="round"><path d="M12 11v5M28 11v5"/><path d="M9 27.5c6.6 4 15.4 4 22 0"/></g>`,
);
const chrome = svg(
  "0 0 40 40",
  `<defs><clipPath id="mac-ch-c"><circle cx="20" cy="20" r="17.5"/></clipPath></defs>
  <rect width="40" height="40" rx="9" fill="#ffffff"/>
  <g clip-path="url(#mac-ch-c)">
    <path d="M2.5 2.5h35v17.5H20L11.2 4.8z" fill="#ea4335"/>
    <path d="M20 20h17.5v17.5H14.5z" fill="#fbbc04"/>
    <path d="M2.5 2.5L20 20l-5.5 17.5H2.5z" fill="#34a853"/>
    <path d="M11.2 4.8L20 20H37.5V2.5z" fill="#ea4335"/>
    <path d="M20 20l-8.8 15.2L2.5 11.2V2.5h8.7z" fill="#34a853"/>
    <path d="M20 11.8h17.5v25.7H14.5L20 20z" fill="#fbbc04"/>
  </g>
  <circle cx="20" cy="20" r="7.8" fill="#ffffff"/>
  <circle cx="20" cy="20" r="6.1" fill="#4285f4"/>`,
);
const powerpoint = svg(
  "0 0 40 40",
  `<rect width="40" height="40" rx="9" fill="#fdf6f3"/>
  <circle cx="23" cy="20" r="12.5" fill="#d35230"/>
  <path d="M23 7.5A12.5 12.5 0 0 1 35.5 20H23Z" fill="#ff9470"/>
  <path d="M23 7.5A12.5 12.5 0 0 0 10.5 20H23Z" fill="#eb6c44"/>
  <rect x="6" y="11.5" width="16.5" height="17" rx="2.6" fill="#b73216"/>
  <path d="M11.4 24.4v-8.8h3.7a2.8 2.8 0 1 1 0 5.6h-1.8v3.2zm1.9-4.7h1.5c1.3 0 1.3-2.2 0-2.2h-1.5z" fill="#fff"/>`,
);
const slack = svg(
  "0 0 40 40",
  `<rect width="40" height="40" rx="9" fill="#ffffff"/>
  <g transform="translate(6.5 6.5) scale(0.9)">
    <path d="M7.5 17.5a2.6 2.6 0 1 1-2.6-2.6h2.6zm1.3 0a2.6 2.6 0 1 1 5.2 0v6.5a2.6 2.6 0 1 1-5.2 0z" fill="#e01e5a"/>
    <path d="M11.4 7.5a2.6 2.6 0 1 1 2.6-2.6v2.6zm0 1.3a2.6 2.6 0 1 1 0 5.2H4.9a2.6 2.6 0 1 1 0-5.2z" fill="#36c5f0"/>
    <path d="M21.4 11.4a2.6 2.6 0 1 1 2.6 2.6h-2.6zm-1.3 0a2.6 2.6 0 1 1-5.2 0V4.9a2.6 2.6 0 1 1 5.2 0z" fill="#2eb67d"/>
    <path d="M17.5 21.4a2.6 2.6 0 1 1-2.6 2.6v-2.6zm0-1.3a2.6 2.6 0 1 1 0-5.2h6.5a2.6 2.6 0 1 1 0 5.2z" fill="#ecb22e"/>
  </g>`,
);
const termApp = svg(
  "0 0 40 40",
  `<defs><linearGradient id="mac-tm" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#353840"/><stop offset="1" stop-color="#17191e"/></linearGradient></defs>
  <rect width="40" height="40" rx="9" fill="url(#mac-tm)" stroke="#525661" stroke-width="1"/>
  <path d="M10.5 14l7.5 6-7.5 6" fill="none" stroke="#f5f4f2" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M20.5 26h9" fill="none" stroke="#e6beb0" stroke-width="2.8" stroke-linecap="round"/>`,
);
const messages = svg(
  "0 0 40 40",
  `<defs><linearGradient id="mac-ms" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#6ef584"/><stop offset="1" stop-color="#12c03c"/></linearGradient></defs><rect width="40" height="40" rx="9" fill="url(#mac-ms)"/><path d="M20 9c-7.7 0-13.5 4.8-13.5 10.6 0 3.4 2 6.4 5.2 8.3-.3 1.7-1.2 3.3-2.6 4.6 2.8-.1 5.2-1.1 7-2.6 1.2.3 2.5.4 3.9.4 7.7 0 13.5-4.8 13.5-10.7S27.7 9 20 9z" fill="#fff"/>`,
);
const trash = svg(
  "0 0 40 40",
  `<path d="M9 10h22l-2 25a2 2 0 01-2 1.8H13a2 2 0 01-2-1.8z" fill="rgb(235 240 250 / 30%)" stroke="rgb(255 255 255 / 70%)" stroke-width=".9"/><g stroke="rgb(255 255 255 / 45%)" stroke-width=".6"><path d="M12 15h16M12.3 19h15.4M12.6 23h14.8M13 27h14M13.3 31h13.4M15 10.5l.8 26M20 10.5v26M25 10.5l-.8 26"/></g><rect x="8" y="8.4" width="24" height="2.6" rx="1.3" fill="rgb(255 255 255 / 80%)"/>`,
);

/** SAP GUI for Java: SAP's mark on a pale tile. */
const sapApp = `<span class="mac-app__tile">${sapLogo("mac-sapg-dock")}</span>`;
const dock = `<div class="mac-dock">
  ${app("finder", finder, true)}
  ${app("chrome", chrome, true)}
  ${app("ppt", powerpoint, true)}
  ${app("slack", slack, true)}
  ${app("term", termApp)}
  ${app("sap", sapApp, true)}
  ${app("messages", messages)}
  ${app("steer", `<span class="orb"></span>`, true)}
  <span class="mac-dock__rule"></span>
  ${app("bin", trash)}
</div>`;

const icons = `<div class="mac-icons">
  <span class="mac-icon"><span class="mac-icon__folder"></span><span class="mac-icon__name">AP Invoices</span></span>
  <span class="mac-icon"><span class="mac-icon__doc"><span>PDF</span></span><span class="mac-icon__name">KIS-20417.pdf</span></span>
</div>`;

const cursorTip = svg("0 0 16 16", `<path d="M2.2 1.4l10.6 5.3-4.4 1.4-1.9 4.5z"/>`);
const cursor = `<span class="mac-cursor"><span class="mac-cursor__ring"></span>${cursorTip}<span class="mac-cursor__tag">Claude</span></span>`;

// ---------- SAP GUI: FB60, Enter Vendor Invoice ----------

/** SAP's toolbar icons, after the Belize theme's set. */
const ico = {
  menu: svg(
    "0 0 16 16",
    `<path d="M3 4.5h10M3 8h10M3 11.5h10" stroke="#5b738b" stroke-width="1.5"/>`,
  ),
  enter: svg(
    "0 0 16 16",
    `<circle cx="8" cy="8" r="6.6" fill="#2b9a3e"/><path d="M4.9 8.3l2.2 2.2 4-4.4" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  ),
  dd: svg("0 0 10 10", `<path d="M2.2 3.6h5.6L5 6.8z" fill="#5b738b"/>`),
  more: svg(
    "0 0 16 16",
    `<path d="M9 4.5 5.5 8 9 11.5M12.5 4.5 9 8l3.5 3.5" fill="none" stroke="#5b738b" stroke-width="1.4"/>`,
  ),
  save: svg(
    "0 0 16 16",
    `<path d="M2.5 3.2c0-.4.3-.7.7-.7h8.4l1.9 1.9v8.4c0 .4-.3.7-.7.7H3.2a.7.7 0 01-.7-.7z" fill="#2a6cbf"/><rect x="4.7" y="2.5" width="5.8" height="3.8" fill="#dfe9f5"/><rect x="8.4" y="3.1" width="1.3" height="2.5" fill="#2a6cbf"/><rect x="4.2" y="8.6" width="7.6" height="4.4" rx=".3" fill="#fff"/>`,
  ),
  back: svg(
    "0 0 16 16",
    `<circle cx="8" cy="8" r="6.6" fill="#3d9a2e"/><path d="M11.3 8H5.4m2.4-2.6L5.2 8l2.6 2.6" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  ),
  exit: svg(
    "0 0 16 16",
    `<circle cx="8" cy="8" r="6.6" fill="#e69a17"/><path d="M8 11.4V5.2M5.4 7.6 8 5l2.6 2.6" fill="none" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  ),
  cancel: svg(
    "0 0 16 16",
    `<circle cx="8" cy="8" r="6.6" fill="#d9362b"/><path d="M5.7 5.7l4.6 4.6m0-4.6-4.6 4.6" stroke="#fff" stroke-width="1.6" stroke-linecap="round"/>`,
  ),
  print: svg(
    "0 0 16 16",
    `<rect x="4.5" y="2" width="7" height="4" fill="#fff" stroke="#8a99a8"/><rect x="1.8" y="5.5" width="12.4" height="6" rx="1" fill="#8a99a8"/><rect x="4.5" y="9.5" width="7" height="4.5" fill="#fff" stroke="#8a99a8"/>`,
  ),
  find: svg(
    "0 0 16 16",
    `<g fill="#4d6a87"><rect x="1.6" y="5.5" width="5.4" height="8" rx="2.4"/><rect x="9" y="5.5" width="5.4" height="8" rx="2.4"/><rect x="6" y="6.6" width="4" height="3"/><rect x="2.6" y="2.6" width="3.4" height="4" rx="1"/><rect x="10" y="2.6" width="3.4" height="4" rx="1"/></g><circle cx="4.3" cy="11" r="1.4" fill="#cfe0f2"/><circle cx="11.7" cy="11" r="1.4" fill="#cfe0f2"/>`,
  ),
  findNext: svg(
    "0 0 16 16",
    `<g fill="#4d6a87"><rect x="1" y="6" width="4.6" height="7" rx="2"/><rect x="7.2" y="6" width="4.6" height="7" rx="2"/><rect x="4.8" y="7" width="3.2" height="2.4"/></g><path d="M12.6 3.2l2.6 2.4-2.6 2.4" fill="none" stroke="#2b9a3e" stroke-width="1.4"/>`,
  ),
  page: (d: string): string =>
    svg(
      "0 0 16 16",
      `<rect x="3" y="1.8" width="10" height="12.4" rx=".6" fill="#fff" stroke="#8a99a8"/><path d="${d}" fill="none" stroke="#2a6cbf" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
    ),
  session: svg(
    "0 0 16 16",
    `<rect x="1.8" y="3" width="12.4" height="10" rx=".8" fill="#fff" stroke="#5b738b"/><rect x="1.8" y="3" width="12.4" height="2.4" fill="#2a6cbf"/><path d="M11.5 8.2v4M9.5 10.2h4" stroke="#e69a17" stroke-width="1.5"/>`,
  ),
  shortcut: svg(
    "0 0 16 16",
    `<rect x="2" y="2.5" width="9.5" height="11" rx=".6" fill="#fff" stroke="#5b738b"/><path d="M6.5 11.5 13.8 4.2M10 4h3.8v3.8" fill="none" stroke="#2a6cbf" stroke-width="1.5"/>`,
  ),
  help: svg(
    "0 0 16 16",
    `<circle cx="8" cy="8" r="6.6" fill="#2a6cbf"/><path d="M6.1 6.3a1.9 1.9 0 113 1.5c-.7.4-1.1.8-1.1 1.6" fill="none" stroke="#fff" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.6" r=".95" fill="#fff"/>`,
  ),
  custom: svg(
    "0 0 16 16",
    `<rect x="1.6" y="2.4" width="12.8" height="9" rx=".8" fill="#5b738b"/><rect x="2.8" y="3.6" width="3.4" height="6.6" fill="#e04b3d"/><rect x="6.3" y="3.6" width="3.4" height="6.6" fill="#f4c33d"/><rect x="9.8" y="3.6" width="3.4" height="6.6" fill="#33a852"/><rect x="5" y="12.3" width="6" height="1.6" fill="#5b738b"/>`,
  ),
  tree: svg(
    "0 0 16 16",
    `<path d="M4 4.5v8h4M4 8.5h4" fill="none" stroke="#5b738b" stroke-width="1.2"/><rect x="1.8" y="1.6" width="4.4" height="3.4" fill="#e69a17"/><rect x="8" y="6.8" width="5.6" height="3.4" fill="#2a6cbf"/><rect x="8" y="10.8" width="5.6" height="3.4" fill="#2a6cbf"/>`,
  ),
  company: svg(
    "0 0 16 16",
    `<rect x="2.2" y="4" width="8" height="10" fill="#8a99a8"/><rect x="10.2" y="7" width="3.8" height="7" fill="#5b738b"/><g fill="#fff"><rect x="3.6" y="5.6" width="1.6" height="1.6"/><rect x="7" y="5.6" width="1.6" height="1.6"/><rect x="3.6" y="8.6" width="1.6" height="1.6"/><rect x="7" y="8.6" width="1.6" height="1.6"/><rect x="5.3" y="11.4" width="1.8" height="2.6"/></g>`,
  ),
  hold: svg(
    "0 0 16 16",
    `<path d="M4.2 8.4V4.6a1 1 0 012 0v3m0-.4V3.4a1 1 0 012 0v3.8m0-.6V4.2a1 1 0 012 0V8m0-1.2a1 1 0 012 0v3.4c0 2.4-1.7 4-4 4H8.5c-1.3 0-2.3-.6-3-1.6L3 9.6a1 1 0 011.4-1.3z" fill="#f1c44b" stroke="#a8741a" stroke-width=".8"/>`,
  ),
  simulate: svg(
    "0 0 16 16",
    `<path d="M8 2.2v11.6M3.6 4.4h8.8M2 9.5l1.6-5.1 1.6 5.1zM10.8 9.5l1.6-5.1L14 9.5z" fill="none" stroke="#5b738b" stroke-width="1.1" stroke-linejoin="round"/><path d="M1.8 9.5h3.6a1.8 1.8 0 01-3.6 0zm8.8 0h3.6a1.8 1.8 0 01-3.6 0z" fill="#2a6cbf"/><rect x="5.2" y="13" width="5.6" height="1.4" fill="#5b738b"/>`,
  ),
  edit: svg(
    "0 0 16 16",
    `<path d="M3 13l.7-2.8 7.6-7.6 2.1 2.1-7.6 7.6z" fill="#f1c44b" stroke="#a8741a" stroke-width=".8"/><path d="M3 13l.7-2.8 2.1 2.1z" fill="#5b738b"/>`,
  ),
  check: svg(
    "0 0 16 16",
    `<circle cx="8" cy="8" r="7" fill="#2b9a3e"/><path d="M4.6 8.3l2.3 2.3 4.4-4.8" fill="none" stroke="#fff" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`,
  ),
  ok: svg(
    "0 0 16 16",
    `<path d="M3.4 8.6l3 3 6.2-7" fill="none" stroke="#2b9a3e" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>`,
  ),
  addr: svg(
    "0 0 16 16",
    `<rect x="2" y="2.5" width="12" height="11" rx="1" fill="#f1c44b" stroke="#a8741a" stroke-width=".8"/><path d="M4.5 6h7M4.5 8.5h7M4.5 11h4.5" stroke="#7a5a18" stroke-width="1"/>`,
  ),
  ois: svg(
    "0 0 16 16",
    `<rect x="1.8" y="2.4" width="12.4" height="11.2" fill="#fff" stroke="#5b738b"/><path d="M1.8 5.6h12.4M1.8 8.6h12.4M1.8 11.6h12.4M6 2.4v11.2M10 2.4v11.2" stroke="#5b738b" stroke-width=".8"/>`,
  ),
  play: svg("0 0 10 10", `<path d="M3 2l4.4 3L3 8z" fill="#5b738b"/>`),
  grid: (d: string): string =>
    svg(
      "0 0 16 16",
      `<rect x="2" y="2.5" width="12" height="11" rx=".6" fill="#fff" stroke="#5b738b"/><path d="${d}" fill="none" stroke="#2a6cbf" stroke-width="1.4" stroke-linecap="round"/>`,
    ),
};

/** The beats of the invoice, in order (fractions of the work). */
const B = {
  vendor: { at: 0.14, d: 0.11 },
  address: 0.275,
  amount: { at: 0.4, d: 0.12 },
  owed: 0.54,
  gl: { at: 0.665, d: 0.09 },
  glText: 0.775,
  balanced: 0.8,
  post: 0.9,
  posted: 0.93,
};

/** A field. With a beat, the value is typed into it and the field has the focus meanwhile. */
const field = (width: number, value = "", b?: Beat, cls = ""): string =>
  `<span class="mac-sap__in${b ? " mac-sap__in--f" : ""}${cls ? ` ${cls}` : ""}" style="width:${width}em${b ? `;${beat(b)}` : ""}">${b ? typed(value, b) : value ? `<span>${value}</span>` : ""}</span>`;
const drop = (width: number, value: string): string =>
  `<span class="mac-sap__in mac-sap__in--dd" style="width:${width}em"><span>${value}</span>${ico.dd}</span>`;
const label = (text: string, required = false): string =>
  `<span class="mac-sap__lb${required ? " is-req" : ""}">${text}</span>`;
const box = (checked = false): string =>
  `<span class="mac-sap__cb${checked ? " is-on" : ""}"></span>`;

const header = `<div class="mac-sap__form">
  ${label("Vendor", true)}${field(4.1, "100482", B.vendor)}${label("SGL Ind")}<span>${field(0.75)}</span>
  ${label("Invoice date", true)}${field(4.1, "12/11/2026")}${label("Reference")}${field(3.95)}
  ${label("Posting Date", true)}${field(4.1, "12/11/2026")}<span></span><span></span>
  ${label("Document Type")}<span class="mac-sap__span3">${drop(5.6, "KR Vendor invoice")}</span>
  ${label("Amount", true)}<span class="mac-sap__span3">${field(4.1, "4,280.00", B.amount)}${field(1.6, "USD", undefined, "mac-sap__in--ro")}<span class="mac-sap__calc">${box()}<span>Calculate tax</span></span></span>
  ${label("Tax amount")}<span class="mac-sap__span3">${field(4.1)}${drop(4.2, "")}</span>
  ${label("Text")}<span class="mac-sap__span3">${field(10.55)}</span>
</div>`;

const vendorPanel = `<div class="mac-sap__vend">
  <div class="mac-sap__vh">Vendor</div>
  <div class="mac-sap__addr">
    <div class="mac-sap__ah">Address</div>
    ${on(`<span>Kessler Industrial Supply</span><span>2150 Foundry Road</span><span>Toledo OH 43607</span><span>USA</span>`, B.address, "mac-sap__lines")}
    <span class="mac-sap__abtn">${ico.addr}</span>
  </div>
  <div class="mac-sap__bank">${label("Bank account")}${on("4410029381", B.address, "mac-sap__bv")}</div>
  <div class="mac-sap__bank">${on("Fifth Third Bank, Toledo", B.address, "mac-sap__bv mac-sap__bv--name")}<span class="mac-sap__btn">${ico.ois}OIs</span></div>
</div>`;

const light = `<span class="mac-sap__light">${stack(
  off(
    `<span class="mac-sap__led is-red"></span><span class="mac-sap__led"></span><span class="mac-sap__led"></span>`,
    B.balanced,
    "mac-sap__leds",
  ),
  on(
    `<span class="mac-sap__led"></span><span class="mac-sap__led"></span><span class="mac-sap__led is-green"></span>`,
    B.balanced,
    "mac-sap__leds",
  ),
)}</span>`;

const balance = `<div class="mac-sap__bal">${label("Bal.")}<span class="mac-sap__in mac-sap__in--ro mac-sap__in--num" style="width:4.3em">${stack(
  off("0.00", B.owed),
  on(off("4,280.00-", B.balanced), B.owed),
  on("0.00", B.balanced),
)}</span>${light}</div>`;

/** The line items: one G/L line is entered, the rest stay blank. */
const cols = `<span class="mac-sap__gh">St..</span><span class="mac-sap__gh">G/L acct</span><span class="mac-sap__gh">Short Text</span><span class="mac-sap__gh">D/C</span><span class="mac-sap__gh mac-sap__gh--r">Amount in doc.curr.</span><span class="mac-sap__gh">T..</span><span class="mac-sap__gh">Cost Center</span><span class="mac-sap__gh">Assignment</span>`;
const dc = `<span class="mac-sap__gc mac-sap__gc--dd"><span>S Debit</span>${ico.dd}</span>`;
const blankRow = `<span class="mac-sap__gc mac-sap__gc--st"><span class="mac-sap__stc"></span></span><span class="mac-sap__gc"></span><span class="mac-sap__gc mac-sap__gc--ro"></span>${dc}<span class="mac-sap__gc"></span><span class="mac-sap__gc"></span><span class="mac-sap__gc"></span><span class="mac-sap__gc"></span>`;
const firstRow = `<span class="mac-sap__gc mac-sap__gc--st">${stack(
  off(`<span class="mac-sap__stc"></span>`, B.balanced),
  on(ico.ok, B.balanced),
)}</span><span class="mac-sap__gc mac-sap__in--f" style="${beat(B.gl)}">${typed("510000", B.gl)}</span><span class="mac-sap__gc mac-sap__gc--ro">${on("Supplies exp.", B.glText)}</span>${dc}<span class="mac-sap__gc mac-sap__gc--num">${on("4,280.00", B.glText)}</span><span class="mac-sap__gc"></span><span class="mac-sap__gc"></span><span class="mac-sap__gc"></span>`;

const items = `<div class="mac-sap__items">
  <div class="mac-sap__cap">${stack(off("0 Items", B.balanced), on("1 Items", B.balanced))}&nbsp;( No entry variant selected )</div>
  <div class="mac-sap__grid">${cols}${firstRow}${blankRow}${blankRow}</div>
  <div class="mac-sap__gtools">${ico.grid("M5 6h6M5 8.5h6M5 11h4")}${ico.grid("M8 5v6M5 8h6")}${ico.grid("M5 8h6")}<i></i>${ico.grid("M5 5.5h6M5 8h6M5 10.5h6")}${ico.grid("M5 6l3 3 3-3")}</div>
</div>`;

const sap = `<div class="mac-win mac-sap">
  <div class="mac-sap__bar">${lights}<span class="mac-sap__wt">SAP GUI for Java &nbsp;·&nbsp; S4P (1) 100</span></div>
  <div class="mac-sap__menu">${ico.menu}<span>Document</span><span>Edit</span><span>Goto</span><span>Extras</span><span>Settings</span><span>Environment</span><span>System</span><span>Help</span></div>
  <div class="mac-sap__tools">
    ${ico.enter}<span class="mac-sap__cmd"><span>FB60</span>${ico.dd}</span>${ico.more}
    <span class="mac-sap__save">${ico.save}</span>${ico.back}${ico.exit}${ico.cancel}<i></i>
    ${ico.print}${ico.find}${ico.findNext}<i></i>
    ${ico.page("M6 5.5v5M10.4 5.5 8 8l2.4 2.5")}${ico.page("M9.4 5.5 7 8l2.4 2.5")}${ico.page("M6.6 5.5 9 8l-2.4 2.5")}${ico.page("M10 5.5v5M5.6 5.5 8 8l-2.4 2.5")}<i></i>
    ${ico.session}${ico.shortcut}<i></i>${ico.help}${ico.custom}
  </div>
  <div class="mac-sap__title">Enter Vendor Invoice: Company Code 1000</div>
  <div class="mac-sap__app"><span>${ico.tree}Tree on</span><span>${ico.company}Company Code</span><span>${ico.hold}Hold</span><span>${ico.simulate}Simulate</span><span>${ico.save}Park</span><span>${ico.edit}Editing options</span></div>
  <div class="mac-sap__body">
    <div class="mac-sap__left">
      <div class="mac-sap__tx">${label("Transactn")}${drop(5.4, "R Invoice")}</div>
      <div class="mac-sap__tabs"><span class="is-on">Basic data</span><span>Payment</span><span>Details</span><span>Tax</span><span>Notes</span></div>
      <div class="mac-sap__panel">${header}</div>
    </div>
    <div class="mac-sap__right">${balance}${vendorPanel}</div>
  </div>
  ${items}
  <div class="mac-sap__status">
    <span class="mac-sap__msg">${on(`${ico.check}<span>Document 1900000128 was posted in company code 1000</span>`, B.posted, "mac-sap__done")}</span>
    ${sapLogo("mac-sapg-bar")}
    <span class="mac-sap__sys">${ico.play}<span>FB60</span>${ico.dd}<span class="mac-sap__pipe"></span><span>s4pci</span><span class="mac-sap__pipe"></span><span>INS</span></span>
  </div>
  ${cursor}
</div>`;

// ---------- The keyboard ----------

type Key = [label: string, units: number, kind?: string];
const letters = (s: string): Key[] => [...s].map((c) => [c, 1]);
const rows: Key[][] = [
  [
    ["esc", 1.5, "mod"],
    ...Array.from({ length: 12 }, (_, i): Key => [`F${i + 1}`, 1, "fn"]),
    ["", 1, "touch"],
  ],
  [...letters("`1234567890-="), ["delete", 1.5, "mod right"]],
  [["tab", 1.5, "mod"], ...letters("QWERTYUIOP[]\\")],
  [["caps lock", 1.75, "mod"], ...letters("ASDFGHJKL;'"), ["return", 1.75, "mod right"]],
  [["shift", 2.25, "mod"], ...letters("ZXCVBNM,./"), ["shift", 2.25, "mod right"]],
  [
    ["fn", 1, "mod"],
    ["control", 1, "mod"],
    ["option", 1, "mod"],
    ["command", 1.25, "mod"],
    ["", 5, "space"],
    ["command", 1.25, "mod"],
    ["option", 1, "mod"],
    ["◀", 1, "arrow"],
    ["", 1, "updown"],
    ["▶", 1, "arrow"],
  ],
];
const PITCH = 2.2;
const GAP = 0.22;
const keyboard = rows
  .map(
    (row) =>
      `<div class="mac-kb__row">${row
        .map(([label, units, kind]) => {
          const width = `width:${+(units * PITCH - GAP).toFixed(3)}em`;
          const cls = kind
            ? ` ${kind
                .split(" ")
                .map((k) => `mac-key--${k}`)
                .join(" ")}`
            : "";
          if (kind === "updown")
            return `<span class="mac-key mac-key--pair" style="${width}"><span class="mac-key mac-key--half"><span>▲</span></span><span class="mac-key mac-key--half"><span>▼</span></span></span>`;
          return `<span class="mac-key${cls}" style="${width}"><span>${label}</span></span>`;
        })
        .join("")}</div>`,
  )
  .join("");

const shellMark = svg(
  "0 0 384 512",
  `<path d="M318.7 268.7c-.2-36.7 16.4-64.4 50-84.8-18.8-26.9-47.2-41.7-84.7-44.6-35.5-2.8-74.3 20.7-88.5 20.7-15 0-49.4-19.7-76.4-19.7C63.3 141.2 4 184.8 4 273.5q0 39.3 14.4 81.2c12.8 36.7 59 126.7 107.2 125.2 25.2-.6 43-17.9 75.8-17.9 31.8 0 48.3 17.9 76.4 17.9 48.6-.7 90.4-82.5 102.6-119.3-65.2-30.7-61.7-90-61.7-91.9zm-56.6-164.2c27.3-32.4 24.8-61.9 24-72.5-24.1 1.4-52 16.4-67.9 34.9-17.5 19.8-27.8 44.3-25.6 71.9 26.1 2 49.9-11.4 69.5-34.3z"/>`,
  "mac__shell-logo",
);

const VEIL = `<i class="fl-veil" aria-hidden="true"></i>`;
export const MAC = `<div class="mac__hinge">
  <div class="mac__shell">${shellMark}${VEIL}</div>
  <div class="mac__lid"><div class="mac-lid__glass"></div><div class="mac__screen">
    ${wallpaper}
    ${menuBar}
    ${icons}
    ${sap}
    ${dock}
    <div class="ws-dockwrap">${WORKSPACE}</div>
    <div class="mac-wake"></div>
    <span class="mac-notch"><span></span></span>
  </div>${VEIL}</div>
</div>
<div class="mac__deck">
  <span class="mac-deck__glow"></span>
  <span class="mac-deck__hinge"></span>
  <span class="mac-deck__grille mac-deck__grille--left"></span>
  <span class="mac-deck__grille mac-deck__grille--right"></span>
  <div class="mac-kb">${keyboard}</div>
  <span class="mac-deck__pad"></span>
  <span class="mac-deck__lip"></span>
  ${VEIL}
</div>
<div class="mac__wall mac__wall--front">${VEIL}</div><div class="mac__wall mac__wall--left">${VEIL}</div><div class="mac__wall mac__wall--right">${VEIL}</div>`;
