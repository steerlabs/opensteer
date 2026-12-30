import { createHash } from "node:crypto";
import { parse, parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";

/*
 * A web page among the person's files. Unlike a visual, nobody chose to show it: pressing its name
 * is enough. So it only stands there to be read. It runs nothing, sends nothing and leads nowhere;
 * what a browser does by itself, such as a box to tick, still works.
 */

/** The outer page's one line, and the only script the policy lets run: it says the page is there. */
const ready =
  'addEventListener("load",function(){var ready={type:"visual-height",height:innerHeight};' +
  'if(parent!==window)parent.postMessage(ready,"*");' +
  "else if(window.ReactNativeWebView)window.ReactNativeWebView.postMessage(JSON.stringify(ready))})";

/** Holds for the page as well: a frame without an address of its own has its parent's policy. */
export const pageCsp = [
  "sandbox allow-scripts",
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(ready).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data: blob:",
  "connect-src 'none'",
  "object-src 'none'",
  "frame-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const mathMl = "http://www.w3.org/1998/Math/MathML";
/**
 * They run, load or lead elsewhere. The walls stop that; `link` alone can still look up a name. The
 * second row holds words that are written out as they are, and could be read as tags the next time.
 */
const taken = new Set([
  "base",
  "embed",
  "frame",
  "iframe",
  "link",
  "object",
  "script",
  "noembed",
  "noframes",
  "plaintext",
  "xmp",
]);
const attr = (node: Element, name: string) => node.attrs.find((one) => one.name === name)?.value;

/** Our own word to the browser to look nothing up, which stands first in every page. */
const quiet = '<meta http-equiv="x-dns-prefetch-control" content="off">';
const isQuiet = (node: Node | undefined) =>
  node !== undefined &&
  "tagName" in node &&
  node.tagName === "meta" &&
  attr(node, "http-equiv") === "x-dns-prefetch-control" &&
  attr(node, "content") === "off";

function isTaken(node: Node): boolean {
  if (node.nodeName === "#comment") return true;
  if (!("tagName" in node)) return false;
  switch (node.tagName) {
    case "meta":
      return attr(node, "http-equiv") !== undefined && !isQuiet(node);
    // They can give a link its address without a script.
    case "animate":
    case "set":
      return /href/iu.test(attr(node, "attributeName") ?? "");
    default:
      return taken.has(node.tagName);
  }
}

const addressing = new Set(["download", "href", "ping", "target"]);
const hasAddress = (node: Element) =>
  (node.tagName === "a" || node.tagName === "area" || node.namespaceURI === mathMl) &&
  node.attrs.some(({ name }) => addressing.has(name));

/** A link nobody can follow here says its address when pointed at. */
function withoutAddress({ attrs }: Element): Element["attrs"] {
  const address = attrs.find(({ name }) => name === "href")?.value;
  const kept = attrs.filter(({ name }) => !addressing.has(name));
  return address && !address.startsWith("#") && !kept.some(({ name }) => name === "title")
    ? [...kept, { name: "title", value: address }]
    : kept;
}

/** A small file can be nested so that it grows into millions of elements. Past this it is no page. */
const maxNodes = 500_000;
const maxWritten = 4 * 1024 * 1024;
const tooLarge = () => new Error("This page grows too large");

/** Reads a page once and takes out what is to go. Null: `again`, and there was nothing. */
function takeOut(html: string, again: boolean): string | null {
  // Scripting is off for the page, so `noscript` holds elements.
  const page = parse(html, { scriptingEnabled: false });
  let found = false;
  let nodes = 0;
  let head: Element | undefined;
  const pending: Node[] = [page];
  while (pending.length) {
    const node = pending.pop()!;
    if (++nodes > maxNodes) throw tooLarge();
    if ("content" in node) pending.push(node.content);
    if (!("childNodes" in node)) continue;
    if ("tagName" in node) {
      if (node.tagName === "head") head ??= node;
      if (hasAddress(node)) {
        node.attrs = withoutAddress(node);
        found = true;
      }
      // No words of a style may be read as a tag. In a CSS string this says the same.
      if (node.tagName === "style")
        for (const child of node.childNodes)
          if ("value" in child) child.value = child.value.replace(/<(?=[a-z/!?])/giu, "\\3c ");
    }
    const kept = node.childNodes.filter((child) => !isTaken(child));
    if (kept.length !== node.childNodes.length) {
      node.childNodes = kept;
      found = true;
    }
    for (const child of kept) pending.push(child);
  }
  // The answer's own header may not hold for a frame inside it.
  if (head && !isQuiet(head.childNodes[0])) {
    const first = parseFragment(quiet).childNodes[0]!;
    first.parentNode = head;
    head.childNodes.unshift(first);
    found = true;
  }
  return again && !found ? null : serialize(page, { scriptingEnabled: false });
}

/**
 * The page with only what can be read. A badly nested page can be read differently once written
 * out, and hold again what was taken from it. So it is read again, as a browser will, until there
 * is nothing left to take: that very page is what is shown. One that never gets there is not.
 */
export function readablePage(html: string): string {
  let page = html;
  for (let round = 0; round < 6; round += 1) {
    const next = takeOut(page, round > 0);
    if (next === null) return page;
    if (next.length > maxWritten) throw tooLarge();
    page = next;
  }
  throw new Error("This page reads differently each time");
}

/** The page in a frame that may do nothing, on paper as in a browser. */
export function pageFrame(html: string): Buffer {
  const source = html.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
  return Buffer.from(`<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>html{color-scheme:dark;background:transparent}body{margin:0}iframe{position:fixed;inset:0;width:100%;height:100%;border:0;background:#fff;color-scheme:light}</style>
<iframe title="Page" sandbox="" srcdoc="${source}"></iframe>
<script>${ready}</script>`);
}
