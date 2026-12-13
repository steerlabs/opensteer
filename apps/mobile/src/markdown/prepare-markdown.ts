import { classifyHref } from "@opensteer/core";
import { hideIncompleteLinkTail } from "@opensteer/shared/markdown";
import { classifyMarkdownImageSource } from "@opensteer/shared/markdownImages";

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

const fenceLineRe = /^([ \t]{0,3})(`{3,}|~{3,})/u;
const refDefLineRe =
  /^[ \t]{0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/u;

function normalizeRefId(raw: string): string {
  return raw.trim().replace(/\s+/gu, " ").toLowerCase();
}

/** Collects `[id]: destination` link/image reference definitions outside fenced code blocks. */
function collectReferenceDefinitions(source: string): ReadonlyMap<string, string> {
  const definitions = new Map<string, string>();
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of source.split("\n")) {
    if (fenceLen > 0) {
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed[0] === fenceChar &&
        new RegExp(`^${fenceChar}+$`, "u").test(trimmed)
      ) {
        fenceLen = 0;
        fenceChar = "";
      }
      continue;
    }
    const fence = fenceLineRe.exec(line);
    if (fence) {
      fenceChar = fence[2]![0]!;
      fenceLen = fence[2]!.length;
      continue;
    }
    const def = refDefLineRe.exec(line);
    if (def) {
      const id = normalizeRefId(def[1]!);
      if (id !== "" && !definitions.has(id)) {
        definitions.set(id, def[2] ?? def[3] ?? "");
      }
    }
  }
  return definitions;
}

/**
 * Finds the matching `]` for `[` at `openIndex`, respecting backslash escapes,
 * inline code spans, and nested brackets. Returns `-1` when unclosed.
 */
function findClosingBracket(source: string, openIndex: number): number {
  let depth = 0;
  let i = openIndex;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const end = skipCodeSpan(source, i);
      i = end;
      continue;
    }
    if (ch === "[") {
      depth += 1;
      i += 1;
      continue;
    }
    if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i;
      i += 1;
      continue;
    }
    i += 1;
  }
  return -1;
}

/** Skips a CommonMark inline code span starting at `` ` ``; returns next index. */
function skipCodeSpan(source: string, start: number): number {
  let ticks = 0;
  while (start + ticks < source.length && source[start + ticks] === "`") {
    ticks += 1;
  }
  let i = start + ticks;
  while (i < source.length) {
    if (source[i] === "`") {
      let run = 0;
      while (i + run < source.length && source[i + run] === "`") run += 1;
      if (run === ticks) return i + run;
      i += run;
    } else {
      i += 1;
    }
  }
  return start + ticks;
}

/**
 * Parses an inline link destination `(url "optional title")` starting at `openParen`.
 * Returns `null` when malformed or unclosed.
 */
function parseInlineDestination(
  source: string,
  openParen: number,
): { readonly end: number; readonly rawDestination: string; readonly url: string } | null {
  let i = openParen + 1;
  while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\n")) {
    i += 1;
  }
  if (i >= source.length) return null;

  let url = "";
  let rawDestination = "";
  if (source[i] === "<") {
    const start = i + 1;
    i = start;
    while (i < source.length && source[i] !== ">" && source[i] !== "\n") {
      if (source[i] === "\\") i += 2;
      else i += 1;
    }
    if (i >= source.length || source[i] !== ">") return null;
    rawDestination = source.slice(start, i);
    url = rawDestination.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/gu, "$1");
    i += 1;
  } else {
    const start = i;
    let parens = 0;
    while (i < source.length) {
      const ch = source[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") break;
      if (ch === "(") {
        parens += 1;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (parens === 0) break;
        parens -= 1;
        i += 1;
        continue;
      }
      i += 1;
    }
    rawDestination = source.slice(start, i);
    url = rawDestination.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/gu, "$1");
  }

  // Skip optional whitespace and title before closing `)`.
  while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\n")) {
    i += 1;
  }
  if (i < source.length && (source[i] === '"' || source[i] === "'" || source[i] === "(")) {
    const close = source[i] === "(" ? ")" : source[i]!;
    i += 1;
    while (i < source.length && source[i] !== close) {
      if (source[i] === "\\") i += 2;
      else i += 1;
    }
    if (i >= source.length) return null;
    i += 1;
    while (i < source.length && (source[i] === " " || source[i] === "\t" || source[i] === "\n")) {
      i += 1;
    }
  }
  if (i >= source.length || source[i] !== ")") return null;
  return { end: i + 1, rawDestination, url };
}

/** Strips basic markdown formatting wrappers from a link label for fallback plain text. */
function plainLabel(raw: string): string {
  return raw
    .replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/gu, "$1")
    .replace(/`([^`]*)`/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/__([^_]+)__/gu, "$1")
    .replace(/\*([^*]+)\*/gu, "$1")
    .replace(/~~([^~]+)~~/gu, "$1")
    .trim();
}

function isLinkAllowed(url: string, allowInternalLinks: boolean): boolean {
  const classified = classifyHref(url);
  if (classified.kind === "none") return false;
  if (classified.kind === "reference" || classified.kind === "file") return allowInternalLinks;
  return true;
}

function rewriteSegment(
  segment: string,
  definitions: ReadonlyMap<string, string>,
  options: PrepareMarkdownOptions,
  links: PreparedLink[],
): string {
  let out = "";
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i]!;
    if (ch === "\\") {
      out += segment.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (ch === "`") {
      const end = skipCodeSpan(segment, i);
      out += segment.slice(i, end);
      i = end;
      continue;
    }

    const isImage = ch === "!" && segment[i + 1] === "[";
    const isLink = ch === "[";
    if (!isImage && !isLink) {
      out += ch;
      i += 1;
      continue;
    }

    const openBracket = isImage ? i + 1 : i;
    const closeBracket = findClosingBracket(segment, openBracket);
    if (closeBracket === -1) {
      out += ch;
      i += 1;
      continue;
    }

    const inner = segment.slice(openBracket + 1, closeBracket);
    const after = closeBracket + 1;
    let url: string | null = null;
    let end = after;
    let isRef = false;

    if (segment[after] === "(") {
      const parsed = parseInlineDestination(segment, after);
      if (parsed !== null) {
        url = parsed.url;
        end = parsed.end;
      }
    } else if (segment[after] === "[") {
      const refClose = findClosingBracket(segment, after);
      if (refClose !== -1) {
        const refText = segment.slice(after + 1, refClose);
        const refId = normalizeRefId(refText === "" ? inner : refText);
        const defined = definitions.get(refId);
        if (defined !== undefined) {
          url = defined;
          end = refClose + 1;
          isRef = true;
        }
      }
    } else if (definitions.size > 0) {
      // Shortcut reference link/image `[label]` / `![alt]` (only if not followed by `:` definition).
      if (segment[after] !== ":") {
        const defined = definitions.get(normalizeRefId(inner));
        if (defined !== undefined) {
          url = defined;
          end = after;
          isRef = true;
        }
      }
    }

    if (url === null) {
      out += ch;
      i += 1;
      continue;
    }

    if (isImage) {
      const imgSource = classifyMarkdownImageSource(url);
      if (imgSource.kind === "local" && options.hasTranscriptImages) {
        // Isolate local images onto their own paragraph block so `renderers.image` always handles them.
        const needsLeadingBreak = out.length > 0 && !out.endsWith("\n\n");
        const needsTrailingBreak = end < segment.length && !segment.slice(end).startsWith("\n\n");
        const prefix = needsLeadingBreak ? (out.endsWith("\n") ? "\n" : "\n\n") : "";
        const suffix = needsTrailingBreak
          ? segment.slice(end).startsWith("\n")
            ? "\n"
            : "\n\n"
          : "";
        out += `${prefix}![${inner}](${url})${suffix}`;
      } else {
        // Internet images stay plain words: loading one natively could leak a secret.
        out += inner || url;
      }
      i = end;
      continue;
    }

    // Regular link
    const rewrittenInner = rewriteSegment(inner, definitions, options, links);
    if (!isLinkAllowed(url, options.allowInternalLinks)) {
      out += rewrittenInner;
      i = end;
      continue;
    }

    const label = plainLabel(rewrittenInner) || url;
    links.push({ label, url });
    if (isRef) {
      out += `[${rewrittenInner}](${url})`;
    } else {
      out += `[${rewrittenInner}]${segment.slice(after, end)}`;
    }
    i = end;
  }

  return out;
}

/**
 * Prepares Opensteer Markdown for native `EnrichedMarkdownText`:
 * - Hides incomplete trailing links while streaming.
 * - Rewrites internet images to plain words so native media loaders never fetch remote URLs.
 * - Isolates local transcript images so `renderers.image` draws them with `<AssetImage>`.
 * - Strips unsafe / disallowed links (`javascript:`, credentialed URLs, internal links outside a Deployment)
 *   back to plain text while keeping inner formatting.
 * - Collects initial links so pills and menus are ready on the first native frame.
 */
export function prepareMarkdown(text: string, options: PrepareMarkdownOptions): PreparedMarkdown {
  const source = options.streaming ? hideIncompleteLinkTail(text) : text;
  if (!source.includes("[") && !source.includes("!")) {
    return { links: [], markdown: source };
  }

  const definitions = collectReferenceDefinitions(source);
  const links: PreparedLink[] = [];
  const lines = source.split("\n");
  const outLines: string[] = [];
  let proseChunk: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;

  const flushProse = (): void => {
    if (proseChunk.length === 0) return;
    outLines.push(rewriteSegment(proseChunk.join("\n"), definitions, options, links));
    proseChunk = [];
  };

  for (const line of lines) {
    if (fenceLen > 0) {
      outLines.push(line);
      const trimmed = line.trim();
      if (
        trimmed.length >= fenceLen &&
        trimmed[0] === fenceChar &&
        new RegExp(`^${fenceChar}+$`, "u").test(trimmed)
      ) {
        fenceLen = 0;
        fenceChar = "";
      }
      continue;
    }
    const fence = fenceLineRe.exec(line);
    if (fence) {
      flushProse();
      fenceChar = fence[2]![0]!;
      fenceLen = fence[2]!.length;
      outLines.push(line);
      continue;
    }
    // Reference definitions have already been resolved inline; omit them so they don't dangle.
    if (definitions.size > 0 && refDefLineRe.test(line)) {
      flushProse();
      continue;
    }
    proseChunk.push(line);
  }
  flushProse();

  // Trim trailing blank lines left behind by removed reference definitions.
  const markdown =
    definitions.size > 0 ? outLines.join("\n").replace(/\n+$/u, "") : outLines.join("\n");
  return { links, markdown };
}
