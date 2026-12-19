// The base sheet, height reporting and Escape handling are adapted from T3 Code, MIT,
// Copyright (c) 2026 T3 Tools Inc. See THIRD_PARTY_NOTICES.md.
import { parse, parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";
import { VISUAL_DEFAULT_HEIGHT } from "@opensteer/shared/transcriptMedia";
import { visualTheme } from "@opensteer/shared/visualTheme";
import { visualFont } from "./font.js";

type Document = DefaultTreeAdapterMap["document"];
type Element = DefaultTreeAdapterMap["element"];
type ChildNode = DefaultTreeAdapterMap["childNode"];

/** Where a stored visual's runtime goes, with the height its author gave for a page that has none. */
const runtimeMarker = /<!--opensteer-visual-runtime(?: height=(\d+))?-->/u;

/**
 * Stored visuals hold only a marker for the runtime, so every visual, however old, is served
 * with the current theme, typeface and frame bridge.
 */
export function markVisual(page: Document, height?: number): string {
  const head = headOf(page);
  const marker = parseFragment(
    `<!--opensteer-visual-runtime${height === undefined ? "" : ` height=${height}`}-->`,
  ).childNodes[0]!;
  marker.parentNode = head;
  head.childNodes.unshift(marker);
  const doctype = page.childNodes.some((node) => node.nodeName === "#documentType");
  return (doctype ? "" : "<!doctype html>") + serialize(page);
}

/** The page as it runs, for the preview and the conversation alike. */
export function composeVisual(input: string | Buffer): Buffer {
  const source = input.toString();
  let html = source;
  if (!runtimeMarker.test(source)) {
    const legacy = withoutBakedRuntime(source);
    html = markVisual(legacy.page, legacy.height);
  }
  const marker = runtimeMarker.exec(html)!;
  return Buffer.from(
    html.slice(0, marker.index) +
      runtime(html, marker[1] ? Number(marker[1]) : VISUAL_DEFAULT_HEIGHT) +
      html.slice(marker.index + marker[0].length),
  );
}

/**
 * How tall a frame must be to show the page whole. scrollHeight is never under the frame's own
 * height, so a shorter page is measured by its root box. Content that is all out of flow gives
 * neither, and takes the fallback.
 */
export const visualHeightExpression = (fallback: number) =>
  `(function(){var r=document.documentElement,b=document.body;return Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:b&&b.offsetHeight?r.getBoundingClientRect().height:0)||${fallback}})()`;

function headOf(page: Document): Element {
  const child = (parent: Document | Element, name: string) =>
    (parent.childNodes as ChildNode[]).find((node) => node.nodeName === name) as Element;
  // The parser gives every document both.
  return child(child(page, "html"), "head");
}

/** The first published visuals had their runtime written into them. */
function withoutBakedRuntime(html: string): { page: Document; height?: number } {
  const page = parse(html);
  const head = headOf(page);
  let height: number | undefined;
  head.childNodes = head.childNodes.filter((node) => {
    const text = "childNodes" in node && node.childNodes[0];
    if (!text || !("value" in text)) return true;
    if (
      node.nodeName === "style" &&
      text.value.trim().startsWith(":root {color-scheme:light dark;--background:#fff;")
    )
      return false;
    if (node.nodeName === "script" && text.value.includes('emit({type:"visual-height",height:')) {
      const match = /emit\(\{type:"visual-height",height:height\|\|(\d+)\}\)/u.exec(text.value);
      if (match?.[1]) height = Number(match[1]);
      return false;
    }
    return true;
  });
  return height === undefined ? { page } : { page, height };
}

function runtime(html: string, fallbackHeight: number): string {
  return [
    /<meta\s[^<>]*\bcharset\b/iu.test(html) ? "" : '<meta charset="utf-8">',
    /<meta\s[^<>]*\bname\s*=\s*["']?viewport\b/iu.test(html)
      ? ""
      : '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<style id="opensteer-visual-theme">${themeCss}</style>`,
    `<script>${bridgeScript(fallbackHeight)}</script>`,
  ].join("");
}

// First in <head>, so a page's own rules win over everything here but what keeps it in its frame.
const themeCss = `
@font-face{font-family:"Inter Variable";font-weight:100 900;font-display:block;src:url(data:font/woff2;base64,${visualFont}) format("woff2")}
/* A page in another scheme than its frame is painted on an opaque ground. */
:root{color-scheme:dark!important;${Object.entries(visualTheme)
  .map(([name, value]) => `${name}:${value}`)
  .join(";")}}
*,*::before,*::after{box-sizing:border-box}
*{scrollbar-width:thin;scrollbar-color:rgba(255,255,255,0.14) transparent}
*::-webkit-scrollbar{width:8px;height:8px}
*::-webkit-scrollbar-track,*::-webkit-scrollbar-corner{background:transparent}
*::-webkit-scrollbar-thumb{background:rgba(255,255,255,0.14);border-radius:999px}
html{box-sizing:border-box;height:auto!important;padding:8px;background:transparent;color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;scrollbar-width:none}
html::-webkit-scrollbar{display:none}
body{margin:0;background:transparent;display:flow-root}
code,kbd,pre,samp{font-family:var(--font-mono)}
button,input,select,textarea{font:inherit;color:inherit}
img,svg,canvas,video{max-width:100%}
/* Focus outlines paint inside their element, so the frame's edge never clips one. */
:where(:focus-visible){outline:2px solid var(--ring)}
:focus-visible{outline-width:2px!important;outline-offset:-2px!important}
`;

/** Everything a visual can say to the conversation. `visualEvent` is the other end. */
const bridgeScript = (fallbackHeight: number) => `(function(){
  function emit(value){parent.postMessage(value,"*")}
  var previous;
  function report(){
    var height=${visualHeightExpression(fallbackHeight)};
    if(height!==previous)emit({type:"visual-height",height:previous=height});
  }
  var sizes=new ResizeObserver(report);
  sizes.observe(document.documentElement);
  addEventListener("DOMContentLoaded",function(){sizes.observe(document.body);report()});
  addEventListener("load",report);
  function linkOf(e){return e.composedPath().find(function(node){return node.matches&&node.matches("a[href]")})}
  addEventListener("click",function(e){
    var link=linkOf(e);
    if(!link||link.getAttribute("href").startsWith("#"))return;
    // The frame cannot navigate, and trying replaces the visual with an error page.
    e.preventDefault();
    if(!e.isTrusted)return;
    try{
      var url=new URL(link.getAttribute("href"),document.baseURI);
      if(/^https?:$/.test(url.protocol))emit({type:"visual-link",url:url.href});
    }catch(error){}
  },true);
  // Links resolve against the outer document, so "#part" would leave this one for a blocked page.
  addEventListener("click",function(e){
    var link=linkOf(e),href=link&&link.getAttribute("href");
    if(!href||!href.startsWith("#")||e.defaultPrevented)return;
    e.preventDefault();
    location.hash=href;
  });
  addEventListener("keydown",function(e){
    if(!e.isTrusted||e.key!=="Escape"||e.isComposing||e.repeat||document.fullscreenElement||document.querySelector(":modal"))return;
    // Added while capturing, so it runs after every bubble listener the page already has.
    function forward(bubbled){
      if(bubbled===e&&!e.defaultPrevented&&!e.cancelBubble)emit({type:"visual-escape"});
    }
    addEventListener("keydown",forward);
    setTimeout(function(){removeEventListener("keydown",forward)});
  },true);
})();`;
