import { classifyHref } from "@opensteer/core";
import { hideIncompleteLinkTail } from "@opensteer/shared/markdown";
import { classifyMarkdownImageSource } from "@opensteer/shared/markdownImages";
import { markdownSourceTree, type Nodes } from "@opensteer/shared/markdownParser";
import type { PhrasingContent } from "mdast";

export interface PreparedLink {
  readonly label: string;
  readonly url: string;
}

export interface PreparedMarkdown {
  readonly links: readonly PreparedLink[];
  readonly markdown: string;
}

export interface PrepareMarkdownOptions {
  readonly allowInternalLinks: boolean;
  readonly hasTranscriptImages: boolean;
  readonly streaming: boolean;
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function spanOf(node: Nodes): { readonly start: number; readonly end: number } | null {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  return start === undefined || end === undefined ? null : { start, end };
}

function isLinkAllowed(url: string, allowInternalLinks: boolean): boolean {
  const classified = classifyHref(url);
  if (classified.kind === "none") return false;
  if (classified.kind === "reference" || classified.kind === "file") return allowInternalLinks;
  return true;
}

function formatDestination(url: string): string {
  if (url === "" || /[\s()<>\\]/u.test(url)) {
    return `<${url.replace(/[<>\\]/gu, "\\$&")}>`;
  }
  return url;
}

/** Collects `[id]: destination` reference definitions outside code blocks (first definition wins). */
function collectDefinitions(node: Nodes, definitions: Map<string, string>): void {
  if (node.type === "code" || node.type === "inlineCode") return;
  if (node.type === "definition") {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
    return;
  }
  if ("children" in node) {
    for (const child of node.children) collectDefinitions(child, definitions);
  }
}

/** Extracts visible plain text from phrasing nodes for link labels and fallbacks. */
function plainLabelOf(
  nodes: readonly PhrasingContent[],
  definitions: ReadonlyMap<string, string>,
): string {
  return nodes
    .map((node) => {
      switch (node.type) {
        case "text":
        case "inlineCode":
          return node.value;
        case "break":
          return " ";
        case "image":
          return node.alt || node.url;
        case "imageReference":
          return node.alt || definitions.get(node.identifier) || "";
        default:
          return "children" in node
            ? plainLabelOf(node.children as readonly PhrasingContent[], definitions)
            : "";
      }
    })
    .join("")
    .trim();
}

function applyEdits(
  source: string,
  rangeStart: number,
  rangeEnd: number,
  edits: readonly TextEdit[],
): string {
  if (edits.length === 0) return source.slice(rangeStart, rangeEnd);
  const ordered = [...edits].sort((a, b) => a.start - b.start);
  let out = "";
  let cursor = rangeStart;
  for (const edit of ordered) {
    if (edit.start < cursor) continue;
    out += source.slice(cursor, edit.start);
    out += edit.replacement;
    cursor = edit.end;
  }
  out += source.slice(cursor, rangeEnd);
  return out;
}

/**
 * Prepares Opensteer Markdown for native `EnrichedMarkdownText`:
 * - Hides incomplete trailing links while streaming.
 * - Parses CommonMark/GFM via `markdownSourceTree` so fenced code, indented code
 *   (including inside lists and blockquotes), and inline code spans stay untouched.
 * - Rewrites internet images to plain words so native media loaders never fetch remote URLs.
 * - Isolates local transcript images onto their own paragraph block for `renderers.image`.
 * - Strips unsafe / disallowed links (`javascript:`, credentialed URLs, internal links outside a
 *   Deployment) back to plain text while keeping inner formatting.
 * - Resolves reference links/images inline and collects links so pills and menus are ready on
 *   the first native frame.
 */
export function prepareMarkdown(text: string, options: PrepareMarkdownOptions): PreparedMarkdown {
  const source = options.streaming ? hideIncompleteLinkTail(text) : text;
  if (!source.includes("[") && !source.includes("!") && !source.includes("<")) {
    return { links: [], markdown: source };
  }

  const tree = markdownSourceTree(source);
  const definitions = new Map<string, string>();
  collectDefinitions(tree, definitions);

  const links: PreparedLink[] = [];
  const rootEdits: TextEdit[] = [];
  let removedDefinitions = false;

  const visit = (
    node: Nodes,
    edits: TextEdit[],
    insideLink: boolean,
    inContainer: boolean,
  ): void => {
    if (node.type === "code" || node.type === "inlineCode" || node.type === "html") return;

    if (node.type === "definition") {
      const span = spanOf(node);
      if (span === null) return;
      removedDefinitions = true;
      const atLineStart = span.start === 0 || source[span.start - 1] === "\n";
      let removeEnd = span.end;
      if (atLineStart) {
        const nl = /^\r?\n/u.exec(source.slice(removeEnd));
        if (nl) removeEnd += nl[0].length;
        const precededByBlank =
          span.start === 0 || /\r?\n\r?\n$/u.test(source.slice(0, span.start));
        if (precededByBlank) {
          const extra = /^\r?\n/u.exec(source.slice(removeEnd));
          if (extra) removeEnd += extra[0].length;
        }
      }
      edits.push({ start: span.start, end: removeEnd, replacement: "" });
      return;
    }

    if (node.type === "image" || node.type === "imageReference") {
      const span = spanOf(node);
      if (span === null) return;
      const url = node.type === "image" ? node.url : definitions.get(node.identifier);
      if (url === undefined) return;
      const imgSource = classifyMarkdownImageSource(url);
      if (!insideLink && imgSource.kind === "local" && options.hasTranscriptImages) {
        let prefix = "";
        let suffix = "";
        if (!inContainer) {
          const before = source.slice(0, span.start);
          const after = source.slice(span.end);
          if (span.start > 0 && !before.endsWith("\n\n")) {
            prefix = before.endsWith("\n") ? "\n" : "\n\n";
          }
          if (span.end < source.length && !after.startsWith("\n\n")) {
            suffix = after.startsWith("\n") ? "\n" : "\n\n";
          }
        }
        if (node.type === "image" && prefix === "" && suffix === "") return;
        edits.push({
          start: span.start,
          end: span.end,
          replacement: `${prefix}![${node.alt ?? ""}](${formatDestination(url)})${suffix}`,
        });
      } else {
        // Internet images (and linked images) stay plain words so native media loaders never fetch remote URLs.
        edits.push({
          start: span.start,
          end: span.end,
          replacement: node.alt || url,
        });
      }
      return;
    }

    if (node.type === "link" || node.type === "linkReference") {
      const span = spanOf(node);
      if (span === null) return;
      const url = node.type === "link" ? node.url : definitions.get(node.identifier);
      if (url === undefined) return;

      const childEdits: TextEdit[] = [];
      for (const child of node.children) visit(child, childEdits, true, inContainer);

      const firstSpan = node.children.length > 0 ? spanOf(node.children[0]!) : null;
      const lastSpan = node.children.length > 0 ? spanOf(node.children.at(-1)!) : null;
      const inner =
        firstSpan !== null && lastSpan !== null
          ? applyEdits(source, firstSpan.start, lastSpan.end, childEdits)
          : "";

      if (!isLinkAllowed(url, options.allowInternalLinks)) {
        edits.push({ start: span.start, end: span.end, replacement: inner });
        return;
      }

      const label = plainLabelOf(node.children, definitions) || url;
      links.push({ label, url });
      if (node.type === "linkReference") {
        edits.push({
          start: span.start,
          end: span.end,
          replacement: `[${inner}](${formatDestination(url)})`,
        });
      } else {
        edits.push(...childEdits);
      }
      return;
    }

    if ("children" in node) {
      const nextInContainer = inContainer || node.type === "blockquote" || node.type === "listItem";
      for (const child of node.children) visit(child, edits, insideLink, nextInContainer);
    }
  };

  visit(tree, rootEdits, false, false);

  const rewritten = applyEdits(source, 0, source.length, rootEdits);
  const markdown = removedDefinitions ? rewritten.replace(/\n+$/u, "") : rewritten;
  return { links, markdown };
}
