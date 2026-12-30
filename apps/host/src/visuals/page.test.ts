import { createHash } from "node:crypto";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { expect, it } from "vitest";
import { pageCsp, pageFrame, readablePage } from "./page.js";

it("keeps what can be read and ticked, as its author wrote it", () => {
  const page =
    '<!DOCTYPE html><html><head><title>Pack</title><style>h1{color:red}@media (width < 600px){h1::after{content:"<3"}}</style></head><body><h1 class="a">Pack</h1><label><input type="checkbox"> Socks</label></body></html>';
  const quiet = '<meta http-equiv="x-dns-prefetch-control" content="off">';
  const shown = page.replace("<head>", `<head>${quiet}`);
  expect(readablePage(page)).toBe(shown);
  expect(readablePage(shown)).toBe(shown);
});

it("takes out what runs, loads or leads elsewhere, wherever it hides", () => {
  const taken = [
    "<script>run()</script>",
    '<link rel="dns-prefetch" href="//elsewhere.invalid">',
    '<link rel="preconnect" href="https://elsewhere.invalid">',
    '<meta http-equiv="refresh" content="0;url=https://elsewhere.invalid">',
    '<meta http-equiv="x-dns-prefetch-control" content="on">',
    '<base href="https://elsewhere.invalid/">',
    `<iframe srcdoc="<link rel='dns-prefetch' href='//elsewhere.invalid'>"></iframe>`,
    '<object data="https://elsewhere.invalid"></object><embed src="https://elsewhere.invalid">',
  ].join("");
  for (const html of [
    taken,
    `<head>${taken}</head>`,
    `<noscript>${taken}</noscript>`,
    `<div><template shadowrootmode="open">${taken}</template></div>`,
    `<svg><foreignObject>${taken}</foreignObject></svg>`,
  ]) {
    const page = readablePage(`${html}<p>Words</p>`);
    expect(page, html).not.toMatch(/elsewhere|run\(\)|<(?:script|link|base|iframe|object|embed)/u);
    expect(page).toContain("<p>Words</p>");
  }
});

/** The tags of a page as a browser finds them, templates and all. */
function tagsIn(html: string): string[] {
  const tags: string[] = [];
  const pending: DefaultTreeAdapterMap["node"][] = [parse(html, { scriptingEnabled: false })];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if ("tagName" in node)
      tags.push([node.tagName, ...node.attrs.map(({ name }) => name)].join(" "));
    if ("content" in node) pending.push(node.content);
    if ("childNodes" in node) pending.push(...node.childNodes);
  }
  return tags;
}

it("holds for the next reading too, however badly a page is nested", () => {
  const back =
    '<link rel="dns-prefetch" href="//elsewhere.invalid"><link rel="preconnect" href="https://elsewhere.invalid"><meta http-equiv="x-dns-prefetch-control" content="on"><a href="https://elsewhere.invalid">Out</a><iframe></iframe><script></script>';
  const nested = (raw: string) =>
    `<math><mtext><table><mglyph><${raw}></math>${back}</${raw}></mglyph></table></mtext></math>`;
  for (const html of [
    ...["style", "xmp", "noembed", "noframes", "plaintext"].map(nested),
    `<math><mtext><table><mglyph><style><!--</style><img title="--></math>${back.replaceAll('"', "'")}">`,
    `<form><math><mtext></form><form><mglyph><style></math>${back}</style></form>`,
    `<svg></p><style><g title="</style>${back.replaceAll('"', "'")}">`,
    `<!--><!--->${back}-->`,
    nested("style").replaceAll("</math>", nested("style")),
  ]) {
    const page = readablePage(`${html}<p>Words</p>`);
    const tags = tagsIn(page);
    expect(
      tags.filter((tag) => /^(?:link|iframe|script|xmp|noembed|noframes|plaintext)\b/u.test(tag)),
      html,
    ).toEqual([]);
    expect(
      tags.filter((tag) => /^a .*href/u.test(tag)),
      html,
    ).toEqual([]);
    expect(
      tags.filter((tag) => tag.startsWith("meta http-equiv")),
      html,
    ).toHaveLength(1);
    // The first word on it is ours.
    expect(page).toMatch(/<head><meta http-equiv="x-dns-prefetch-control" content="off">/u);
  }
});

it("gives up on a small file that grows without end", () => {
  // They were opened in a paragraph that has ended, so each new one opens them all again.
  const styles = Array.from({ length: 250 }, (_, index) => `<b a="${index}">`).join("");
  const file = `<p>${styles}${"<p>x".repeat(1_300)}`;
  expect(file.length).toBeLessThan(10_000);
  expect(() => readablePage(file)).toThrow("grows too large");
});

it("takes an address from a formula, and from what would give a link one by itself", () => {
  const page = readablePage(
    '<math><mi href="https://elsewhere.invalid">x</mi></math><svg><a><set attributeName="href" to="https://elsewhere.invalid"/><animate attributeName="xlink:href" values="https://elsewhere.invalid"/><animate attributeName="cx" to="5"/><text>Map</text></a></svg>',
  );
  expect(tagsIn(page).filter((tag) => /href|^set/u.test(tag))).toEqual([]);
  expect(page).toContain('attributeName="cx"');
  expect(page).toContain('<mi title="https://elsewhere.invalid">x</mi>');
});

it("leaves a link its words, and says its address when pointed at", () => {
  const page = readablePage(
    '<a href="https://example.com/a" target="_blank" ping="https://elsewhere.invalid">Source</a><a href="#end">End</a><svg><a xlink:href="https://elsewhere.invalid"><text>Map</text></a></svg>',
  );
  expect(page).toContain('<a title="https://example.com/a">Source</a><a>End</a>');
  expect(page).not.toMatch(/href|ping|target/u);
});

it("puts the page into its frame whole, where no word of it can end the frame", () => {
  const page = `"></iframe><script>run()</script>&quot;`;
  const served = pageFrame(page).toString();
  expect(served.match(/<script>/gu)).toHaveLength(2);
  expect(served).toContain(
    'sandbox="" srcdoc="&quot;></iframe><script>run()</script>&amp;quot;"></iframe>\n<script>',
  );
});

it("lets one script run, our own, and names it by what it says", () => {
  const own = /<script>(.*)<\/script>$/u.exec(pageFrame("").toString())![1]!;
  const hash = createHash("sha256").update(own).digest("base64");
  expect(pageCsp).toContain(`script-src 'sha256-${hash}';`);
  expect(pageCsp).toMatch(/^sandbox allow-scripts;/u);
  expect(pageCsp).not.toMatch(/script-src[^;]*unsafe/u);
  for (const wall of ["default-src", "connect-src", "frame-src", "form-action", "base-uri"])
    expect(pageCsp).toContain(`${wall} 'none'`);
});
