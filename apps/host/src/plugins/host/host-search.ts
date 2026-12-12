import {
  canonical,
  defaultSearchLimits,
  searchPageBytes,
  toolTypes,
} from "@opensteer/plugin-engine-mcp";
import type { Blocked } from "@opensteer/core";
import type { PluginHostToolListing } from "@opensteer/database";
import { isRecord } from "@opensteer/shared/isRecord";
import { jsonBytes, type PluginInput, type PluginOutput } from "../engine-protocol.js";

export type Search = Pick<
  PluginOutput<"search">,
  "items" | "namespaces" | "next" | "remaining" | "unavailableApps"
>;
type Item = Search["items"][number];
type Namespace = Search["namespaces"][number];
export interface Listed {
  path: string;
  namespace: Namespace;
  tool: PluginHostToolListing;
  blocked?: Blocked | undefined;
}

function words(text: string) {
  return text
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .map((word) =>
      word.length > 4 && word.endsWith("ies")
        ? word.slice(0, -3) + "y"
        : word.length > 3 && word.endsWith("s") && !word.endsWith("ss")
          ? word.slice(0, -1)
          : word,
    );
}

function inputText(schema: PluginHostToolListing["inputSchema"]) {
  const match =
    typeof schema.$ref === "string" && /^#\/(\$defs|definitions)\/([^/]+)$/u.exec(schema.$ref);
  const defs = match && schema[match[1]!];
  const input =
    match && isRecord(defs) ? defs[match[2]!.replaceAll("~1", "/").replaceAll("~0", "~")] : schema;
  return isRecord(input) && isRecord(input.properties)
    ? Object.entries(input.properties)
        .map(([key, value]) => key + " " + (isRecord(value) ? (value.description ?? "") : ""))
        .join(" ")
    : "";
}

/** BM25 with the SDK's tokenizer and length normalization. Keep the corpus fixed
 * across pages, even when a later page needs a longer prefix of the engine order. */
function rank(docs: string[][], query: string[]) {
  const average = docs.reduce((sum, doc) => sum + doc.length, 0) / docs.length || 1;
  const terms = [...new Set(query)].map((term) => {
    const count = docs.filter((doc) => doc.includes(term)).length;
    return { term, idf: Math.log(1 + (docs.length - count + 0.5) / (count + 0.5)) };
  });
  return (doc: string[]) => {
    const k = 1.2 * (0.25 + (0.75 * doc.length) / average);
    return terms.reduce((score, { term, idf }) => {
      const tf = doc.filter((word) => word === term).length;
      return score + (idf * tf * 2.2) / (tf + k);
    }, 0);
  };
}

function cut(text: string, size: number) {
  return text.length <= size ? text : text.slice(0, size - 1) + "…";
}

function preview({ path, tool, blocked }: Listed): Item {
  const description = cut(
    tool.description
      ?.split("\n")
      .map((s) => s.trim())
      .find(Boolean) ??
      tool.title ??
      "",
    defaultSearchLimits.descriptionChars,
  );
  if (blocked) return { path, description, blocked };
  const { input } = toolTypes(tool.inputSchema);
  return {
    path,
    description,
    input: cut(input, defaultSearchLimits.inputChars),
    ...(input.length > defaultSearchLimits.inputChars ? { inputTruncated: true } : {}),
  };
}

const inside = (path: string, namespace: string) =>
  !namespace || path === namespace || path.startsWith(namespace + ".");

export function mergedSearch(
  input: PluginInput<"search">,
  listed: Listed[],
  engine: Search,
): Search {
  const scope = canonical(input.namespace ?? "");
  const query = input.query ?? "";
  const exact = canonical(query);
  const terms = words(query);
  const host = listed.filter((entry) => inside(canonical(entry.path), scope));
  const docs = host.map(({ tool, namespace }) =>
    words(
      [
        tool.name,
        tool.title,
        tool.description,
        inputText(tool.inputSchema),
        canonical(String(namespace.path)),
        namespace.app,
        namespace.accounts,
      ].join(" "),
    ),
  );
  const score = rank(docs, terms);
  const hits = host
    .map((entry, i) => ({ entry, score: score(docs[i]!) }))
    .filter((hit) => !terms.length || hit.score > 0 || canonical(hit.entry.path) === exact)
    .sort((a, b) => b.score - a.score || (a.entry.path < b.entry.path ? -1 : 1));
  const spaces = engine.namespaces;
  const other = engine.items
    .filter((item) => item.blocked?.code !== "access_required")
    .map((item) => {
      const namespaces = spaces.filter((space) =>
        inside(canonical(item.path), canonical(String(space.path))),
      );
      // The engine publishes rank order, without numeric scores. Compare each next
      // item using its visible terms and keep the engine's order intact.
      const text = [
        canonical(item.path),
        item.description,
        item.input,
        ...namespaces.flatMap((space) => [space.app, space.accounts, space.router]),
      ];
      return { item, namespaces, score: score(words(text.join(" "))) };
    });
  const match = hits.find((hit) => canonical(hit.entry.path) === exact);
  const remoteMatch = other.find((hit) => canonical(hit.item.path) === exact);
  const offset = input.offset ?? 0;
  const limit = input.limit ?? defaultSearchLimits.defaultItems;
  const total = match || remoteMatch ? 1 : hits.length + other.length + engine.remaining;
  const items: Item[] = [];
  const namespaces = new Map<unknown, Namespace>();
  let i = 0,
    j = 0;
  let bytes = jsonBytes({ items, namespaces: [], remaining: total, next: { ...input, offset } });
  for (let n = 0; n < Math.min(total, offset + limit); n++) {
    const local = match ?? hits[i];
    const remote = remoteMatch ?? other[j];
    if (!local && !remote) break;
    const useHost = local && (match || !remote || (!remoteMatch && local.score > remote.score));
    if (useHost) i++;
    else j++;
    if (n < offset) continue;
    const item = useHost ? preview(local.entry) : remote!.item;
    const added = (useHost ? [local.entry.namespace] : remote!.namespaces).filter(
      (ns) => !namespaces.has(ns.path),
    );
    bytes += jsonBytes(item) + 1 + added.reduce((sum, ns) => sum + jsonBytes(ns) + 1, 0);
    if (bytes > searchPageBytes && items.length) break;
    items.push(item);
    for (const space of added) namespaces.set(space.path, space);
  }
  const remaining = Math.max(0, total - offset - items.length);
  return {
    items,
    namespaces: [...namespaces.values()],
    remaining,
    next: remaining && items.length ? { ...input, offset: offset + items.length } : null,
    ...(engine.unavailableApps?.length ? { unavailableApps: engine.unavailableApps } : {}),
  };
}
