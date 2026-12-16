import { coversTool, toolScopeMaxNames, type ToolScope } from "@opensteer/core";
import type { AccessPluginView } from "@opensteer/protocol";
import { accessCopy as words } from "./copy.js";

export function toolsSummary(plugin: AccessPluginView, scope: ToolScope) {
  if (scope.kind === "selected") return words.toolCount(scope.names.length);
  return plugin.tools?.length && plugin.tools.every((tool) => tool.readOnly)
    ? words.readOnly
    : words.tools[scope.kind][0];
}

export function toolPickerView(
  plugin: AccessPluginView,
  saved: ToolScope,
  options: { limit?: string | null; readOnly?: boolean } = {},
) {
  const tools = plugin.tools;
  // Where every tool only reads, Read-only is All tools: offer All and Specific tools.
  const onlyReads = !!tools?.length && tools.every((tool) => tool.readOnly);
  const scope: ToolScope = onlyReads && saved.kind === "readOnly" ? { kind: "all" } : saved;
  const fixed = onlyReads && scope.kind !== "selected";
  const visible =
    tools?.filter((tool) => coversTool(scope, tool) && (!options.readOnly || tool.readOnly)) ?? [];
  const choices = !tools
    ? []
    : (onlyReads ? (["all", "selected"] as const) : (["all", "readOnly", "selected"] as const)).map(
        (value) => ({
          value,
          label: words.tools[value][0],
          scope:
            value === "selected"
              ? scope.kind === "selected"
                ? scope
                : {
                    kind: value,
                    names:
                      visible.length > toolScopeMaxNames ? [] : visible.map((tool) => tool.name),
                  }
              : { kind: value },
        }),
      );
  const rows =
    scope.kind === "selected"
      ? (tools ?? []).map((tool) => {
          const checked = coversTool(scope, tool);
          return {
            ...tool,
            checked,
            detail: tool.readOnly ? words.readOnly : words.changes,
            disabled:
              (!checked && scope.names.length >= toolScopeMaxNames) ||
              (!tool.readOnly && !!options.readOnly),
            toggle: {
              kind: "selected",
              names: checked
                ? scope.names.filter((n) => n !== tool.name)
                : [...scope.names, tool.name],
            } satisfies ToolScope,
          };
        })
      : [];
  return {
    title: words.toolsHeading,
    scope,
    choices,
    rows,
    summary: toolsSummary(plugin, scope),
    note: !tools
      ? words.toolsUnavailable
      : fixed
        ? words.onlyReads(plugin.name)
        : words.tools[scope.kind][1],
    limit: options.limit ?? null,
  };
}
