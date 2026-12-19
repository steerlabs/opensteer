import path from "node:path";
import { parse, parseFragment, serialize, type DefaultTreeAdapterMap } from "parse5";
import { refused } from "@opensteer/core";
import { classifyMarkdownImageSource } from "@opensteer/shared/markdownImages";
import { findInCss, findInScript } from "./layout.js";

const maxDocumentBytes = 12 * 1024 * 1024;
export const maxSourceBytes = 2 * 1024 * 1024;

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
function* elements(root: Node): Generator<Element> {
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if ("tagName" in node) yield node;
    if ("childNodes" in node) for (const child of node.childNodes) pending.push(child);
  }
}
function bootstrap(height: number) {
  return `<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <style>
    :root {color-scheme:light dark;--background:#fff;--foreground:#161616;--muted:#f2f3f4;--muted-foreground:#60636a;--primary:#2563eb;--border:#dedfe2}
    @media(prefers-color-scheme:dark){:root{--background:#171718;--foreground:#f7f7f8;--muted:#272729;--muted-foreground:#a3a3ac;--primary:#82adff;--border:#39393c}}
    body{font:15px/1.5 system-ui,sans-serif;color:var(--foreground);background:var(--background);margin:0;display:flow-root}
    img,svg,canvas,video{max-width:100%}*{box-sizing:border-box}
  </style><script>
  (function(){
    function emit(value){
      if(parent!==window) parent.postMessage(value,"*");
      else if(window.ReactNativeWebView) window.ReactNativeWebView.postMessage(JSON.stringify(value));
    }
    addEventListener("DOMContentLoaded",function(){
      let previous=0;
      const resize=function(){
        const body=document.body, style=getComputedStyle(body);
        const height=Math.ceil(Math.max(body.scrollHeight,body.getBoundingClientRect().height)+parseFloat(style.marginTop)+parseFloat(style.marginBottom));
        if(height!==previous){ previous=height;emit({type:"visual-height",height:height||${height}}); }
      };
      new ResizeObserver(resize).observe(document.body);
      resize();
    });
    addEventListener("click",function(e){
      const a=e.target.closest && e.target.closest("a[href]");
      if(!a || a.getAttribute("href").startsWith("#"))return;
      e.preventDefault();
      if(/^https?:$/.test(a.protocol))emit({type:"visual-link",url:a.href});
    },true);
  })();
  </script>`;
}

export type VisualFile = { bytes: Buffer; mediaType: string };
export type VisualInput = {
  html?: string | undefined;
  path?: string | undefined;
  height?: number | undefined;
};
export async function prepareVisual(
  input: VisualInput,
  read: (path: string, limit: number) => Promise<VisualFile>,
) {
  if (Boolean(input.html) === Boolean(input.path))
    throw refused("bad_request", "Supply either html or path.");
  const text = input.html ?? (await read(input.path!, maxSourceBytes)).bytes.toString("utf8");
  if (!text.trim() || Buffer.byteLength(text) > maxSourceBytes)
    throw refused("bad_request", "Provide a nonempty HTML page up to 2 MiB.");
  const page = parse(text);
  const fs = input.path && /^[a-z]:[\\/]/iu.test(input.path) ? path.win32 : path.posix;
  const directory = input.path ? fs.dirname(input.path) : ".";
  let head: Element | undefined;
  let count = 0,
    size = Buffer.byteLength(text);
  for (const element of elements(page)) {
    const { tagName, attrs, childNodes } = element;
    const attr = (name: string) => attrs.find((a) => a.name === name);
    if (tagName === "head" && element.parentNode?.nodeName === "html") head = element;
    if (
      tagName === "base" ||
      (tagName === "meta" && attr("http-equiv")?.value.toLowerCase() === "refresh")
    )
      throw refused("bad_request", "Visuals cannot redirect or set a base URL.");
    const content = childNodes.map((child) => ("value" in child ? child.value : "")).join("");
    const unit =
      findInCss(attr("style")?.value ?? "") ??
      (tagName === "style"
        ? findInCss(content)
        : tagName === "script"
          ? findInScript(content)
          : undefined);
    if (unit)
      throw refused("bad_request", "Remove " + unit + ". The frame resizes to its content.");
    if (
      (tagName === "script" && attr("src")) ||
      (tagName === "link" && attr("rel")?.value === "stylesheet")
    )
      throw refused("bad_request", "Use inline scripts and styles in a visual.");
    if (tagName !== "img") continue;
    const src = attr("src");
    if (!src || /^data:image\//iu.test(src.value)) continue;
    const source = classifyMarkdownImageSource(src.value);
    if (source.kind !== "local" || ++count > 20)
      throw refused("bad_request", "Use at most 20 local images or inline data images.");
    const file = source.path;
    const full =
      fs.isAbsolute(file) || /^(?:file:|~\/|[a-z]:[\\/])/iu.test(file)
        ? file
        : fs.join(directory, file);
    const image = await read(full, Math.min(6 * 1024 * 1024, maxDocumentBytes - size));
    if (!image.mediaType.startsWith("image/"))
      throw refused("bad_request", "Expected a local image.");
    src.value = "data:" + image.mediaType + ";base64," + image.bytes.toString("base64");
    size += src.value.length;
    if (size > maxDocumentBytes)
      throw refused("bad_request", "Visual and embedded images exceed 12 MiB.");
  }
  if (!head) throw refused("bad_request", "Expected a valid HTML page.");
  const fragment = parseFragment(bootstrap(input.height ?? 320));
  for (const child of fragment.childNodes) child.parentNode = head;
  head.childNodes.unshift(...fragment.childNodes);
  const html =
    (page.childNodes.some((n) => n.nodeName === "#documentType") ? "" : "<!doctype html>") +
    serialize(page);
  if (Buffer.byteLength(html) > maxDocumentBytes)
    throw refused("bad_request", "Visual and embedded images exceed 12 MiB.");
  return html;
}
