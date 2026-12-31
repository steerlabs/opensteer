/**
 * What index.html shows until the app's own scripts and styles are here: on a weak line that takes
 * a while. All of it is in the page itself. The Host allows no style or script written into a page,
 * and a file of its own would wait in line with the app's fifty, so it is drawn with attributes and
 * with pictures, which move by themselves.
 *
 * It stands exactly where the connecting screen does (`.splash.connection-gate`), which takes over
 * from it. Like that screen it waits a moment first: on a good line the app is there before it.
 */

/** How long after the page's first paint the picture stays invisible. */
export const startPictureAfterMs = 700;

const slowLines = [
  "On a slow connection, the first visit can take",
  "up to a minute. The next one is much faster.",
];

/** The mark over one line of text, as the connecting screen has them: 52, 18 and 20 pixels high. */
function picture(text: string): string {
  const appear = (begin: string) =>
    `<animate attributeName="opacity" to="1" begin="${begin}" dur=".22s" fill="freeze"/>`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="150">` +
    `<linearGradient id="m" x2="0" y2="1"><stop stop-color="#d9d7d5"/><stop offset="1" stop-color="#e6c5bb"/></linearGradient>` +
    `<g opacity="0" font-family="system-ui,sans-serif" font-size="13" text-anchor="middle" fill="${text}">` +
    appear(`${String(startPictureAfterMs)}ms`) +
    `<circle cx="150" cy="26" r="26" fill="url(#m)"><animate attributeName="opacity" values=".9;1;.9" dur="1.8s" repeatCount="indefinite"/></circle>` +
    `<text x="150" y="85">Opening Opensteer…</text>` +
    `<g opacity="0">${appear("5s")}${slowLines
      .map((line, index) => `<text x="150" y="${String(113 + index * 20)}">${line}</text>`)
      .join("")}</g></g></svg>`;
  return `data:image/svg+xml,${svg.replace(/["#%<>\s]/gu, (sign) => (sign === '"' ? "'" : encodeURIComponent(sign)))}`;
}

const startPicture = () =>
  `<svg id="start-picture" width="100%" height="100dvh" display="block">` +
  // Where `light-dark` is unknown, the browser's own ground for the scheme.
  `<g fill="Canvas"><rect width="100%" height="100%" fill="light-dark(#f8f7f5,#080808)"/></g>` +
  `<svg y="50%" overflow="visible"><foreignObject y="-45" width="100%" height="150"><div align="center"><picture>` +
  `<source media="(prefers-color-scheme:dark)" srcset="${picture("#8e8a86")}">` +
  `<img alt="Opening Opensteer…" width="300" height="150" src="${picture("#69625d")}">` +
  `</picture></div></foreignObject></svg></svg>`;

/**
 * Puts the picture into the built index.html. The app's stylesheets move behind it: named in the
 * head they would hold it back until every one of them had arrived.
 */
export function withStartPicture(html: string): string {
  const styles = html.match(/<link rel="stylesheet"[^>]*>/gu) ?? [];
  const root = '<div id="root"></div>';
  if (styles.length === 0 || !html.includes(root) || !html.includes("<body>"))
    throw new Error("index.html has no stylesheet, body or root for the start picture");
  return styles
    .reduce((page, style) => page.replace(style, ""), html)
    .replace(/^\s*\n/gmu, "")
    .replace("<body>", '<body marginwidth="0" marginheight="0">')
    .replace(root, () => `<div id="root">${startPicture()}</div>\n    ${styles.join("\n    ")}`);
}
