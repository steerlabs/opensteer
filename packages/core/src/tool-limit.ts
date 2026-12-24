import {
  allTools,
  coversTool,
  readOnlyTools,
  toolScopeWithin,
  type RuledTool,
  type ToolScope,
} from "./access-rule.js";

/**
 * What a choice of tools for one computer comes to within the limit on the whole plugin, to show it.
 * `tools` is the live list, which says what each named tool does: one it leaves out counts as
 * writing.
 */
export function limitedTools(
  limit: ToolScope,
  own: ToolScope,
  tools: readonly RuledTool[],
): ToolScope {
  if (limit.kind === "all") return own;
  if (toolScopeWithin(limit, own)) return limit;
  const [named, other] = limit.kind === "selected" ? [limit, own] : [own, limit];
  return {
    kind: "selected",
    names: (named.kind === "selected" ? named.names : []).filter((name) =>
      coversTool(other, tools.find((tool) => tool.name === name) ?? { name, readOnly: false }),
    ),
  };
}

/**
 * What several choices of tools leave between them. Read-only and named tools leave the names that
 * only read; with no live list to say which those are, Read-only stands.
 */
export function narrowestTools(
  choices: readonly ToolScope[],
  tools: readonly RuledTool[],
): ToolScope {
  const chose = (kind: ToolScope["kind"]) => choices.some((choice) => choice.kind === kind);
  if (!tools.length && chose("readOnly") && chose("selected")) return readOnlyTools;
  return choices.reduce((left, choice) => limitedTools(left, choice, tools), allTools);
}
