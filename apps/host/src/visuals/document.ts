import path from "node:path";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { refused } from "@opensteer/core";
import { classifyMarkdownImageSource } from "@opensteer/shared/markdownImages";
import { findInCss, findInScript } from "./layout.js";
import { markVisual } from "./runtime.js";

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
  let count = 0,
    size = Buffer.byteLength(text);
  for (const element of elements(page)) {
    const { tagName, attrs, childNodes } = element;
    const attr = (name: string) => attrs.find((a) => a.name === name);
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
  const html = markVisual(page, input.height);
  if (Buffer.byteLength(html) > maxDocumentBytes)
    throw refused("bad_request", "Visual and embedded images exceed 12 MiB.");
  return html;
}
