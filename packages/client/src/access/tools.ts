import {
  allTools,
  coversTool,
  toolScopeMaxNames,
  toolScopeWithin,
  type AccessDecision,
  type RuledTool,
  type ToolScope,
} from "@opensteer/core";
import type { AccessPluginSourceView, AccessPluginView } from "@opensteer/protocol";
import { accessCopy as words } from "./copy.js";

/** What a rule can name tools of: a plugin, or what a phone has of its own. */
export type Tooled = Pick<AccessPluginView, "name" | "tools">;

/** A plugin as it is at one place it works, which has the tools of the version there. */
export const toolsAt = (
  { name, pluginId }: Pick<AccessPluginView, "name" | "pluginId">,
  { offers }: Pick<AccessPluginSourceView, "offers">,
) => ({ name, pluginId, tools: offers });

const onlyReads = ({ tools }: Pick<Tooled, "tools">) =>
  !!tools?.length && tools.every((tool) => tool.readOnly);

export const sameTools = (a: ToolScope, b: ToolScope) =>
  toolScopeWithin(a, b) && toolScopeWithin(b, a);

/** Whether a scope leaves any tool out: Read-only doesn't where every tool only reads. */
export function limitsTools(plugin: Pick<Tooled, "tools">, scope: ToolScope) {
  return scope.kind === "selected" || (scope.kind === "readOnly" && !onlyReads(plugin));
}

export function toolsSummary(plugin: Pick<Tooled, "tools">, scope: ToolScope) {
  if (scope.kind === "selected") return words.toolCount(scope.names.length);
  return words.tools[limitsTools(plugin, scope) ? "readOnly" : "all"][0];
}

/** A rule on its row: "Allow", or "Allow, read-only" where some of the tools are left out. */
export function ruleSummary(
  plugin: Pick<Tooled, "tools">,
  decision: AccessDecision,
  scope: ToolScope,
) {
  const rule = words.rule[decision];
  return decision === "refuse" || !limitsTools(plugin, scope)
    ? rule
    : words.limitedRule(rule, scope);
}

type ToolNames = Extract<ToolScope, { kind: "selected" }>;

/** Which of its tools agents may use, as the person chooses them. */
export interface ToolPickerView {
  readonly title: string;
  readonly scope: ToolScope | null;
  readonly choices: readonly {
    readonly value: ToolScope["kind"];
    readonly label: string;
    readonly scope: ToolScope;
  }[];
  readonly rows: readonly (NonNullable<Tooled["tools"]>[number] & {
    readonly checked: boolean;
    readonly detail: string;
    readonly disabled: boolean;
    readonly toggle: ToolNames;
  })[];
  /** Picks every tool in the list at once, or none once every one is picked. */
  readonly every: { readonly label: string; readonly scope: ToolNames } | null;
  readonly summary: string;
  readonly note: string;
  /** What the person's own limits leave of it, said beside an agent's choice. */
  readonly limit: string | null;
  /**
   * The person's own rule with nothing picked, which is never saved: the next tool picked is. Null
   * for what an agent is given, where picking nothing gives nothing.
   */
  readonly cleared: (() => ToolPickerView) | null;
}

/** Whether a scope picks no tool at all, which turning the thing off says better. */
export const picksNothing = (scope: ToolScope) =>
  scope.kind === "selected" && scope.names.length === 0;

/** `saved` is null where what it covers differs: nothing is chosen until the person chooses. */
export function toolPickerView(
  plugin: Tooled,
  saved: ToolScope | null,
  options: {
    /** Said over it, where it is one of several. */
    title?: string;
    readOnly?: boolean;
    /** What it can't go past: only what this leaves is offered. */
    within?: ToolScope | null;
    /**
     * What the person lets anyone use, at each place an agent's choice covers. The agent keeps the
     * choice made for it, whatever that is now and later; this only says what is left of it.
     * `offers`: what there is at that place, where the places differ.
     */
    allowed?: readonly {
      readonly name: string;
      readonly tools: ToolScope;
      readonly offers?: Tooled["tools"];
    }[];
  } = {},
): ToolPickerView {
  const within = options.within ?? allTools;
  const allowed = options.allowed ?? [];
  const limits = allowed.filter(({ tools, offers }) =>
    limitsTools(offers ? { tools: offers } : plugin, tools),
  );
  const allows = (tool: RuledTool) =>
    !allowed.length ||
    allowed.some(({ tools, offers }) => {
      const there = offers ? offers.find(({ name }) => name === tool.name) : tool;
      return !!there && coversTool(tools, there);
    });
  const tools = plugin.tools?.filter((tool) => coversTool(within, tool)) ?? null;
  // Where every tool only reads, Read-only is All tools: offer All and Specific tools.
  const reads = within.kind === "all" && onlyReads({ tools });
  const scope: ToolScope | null = reads && saved?.kind === "readOnly" ? { kind: "all" } : saved;
  const fixed = reads && scope?.kind === "all";
  const visible =
    tools?.filter(
      (tool) =>
        coversTool(scope ?? allTools, tool) && allows(tool) && (!options.readOnly || tool.readOnly),
    ) ?? [];
  const kinds: readonly ToolScope["kind"][] =
    !tools?.length || within.kind === "selected"
      ? []
      : within.kind === "readOnly"
        ? ["readOnly", "selected"]
        : reads
          ? ["all", "selected"]
          : ["all", "readOnly", "selected"];
  const choices = kinds.map((value) => ({
    value,
    label: value === "all" && limits.length ? words.allYouAllow : words.tools[value][0],
    scope: (value !== "selected"
      ? { kind: value }
      : scope?.kind === "selected"
        ? scope
        : {
            kind: value,
            names: visible.length > toolScopeMaxNames ? [] : visible.map((tool) => tool.name),
          }) satisfies ToolScope,
  }));
  const rows =
    scope?.kind === "selected"
      ? (tools ?? []).flatMap((tool) => {
          // A write tool named within reading only is one the agent can't use.
          const checked = coversTool(scope, tool) && (!options.readOnly || tool.readOnly);
          const given = allows(tool);
          // One it was given and can't use now is shown, as it can again once the person allows it.
          if (!given && !checked) return [];
          return {
            ...tool,
            checked,
            given,
            detail: !given ? words.blocked : tool.readOnly ? words.readOnly : words.changes,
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
  const pickable = rows.filter(({ given, readOnly }) => given && (readOnly || !options.readOnly));
  const picked = pickable.every(({ checked }) => checked);
  return {
    title: options.title ?? words.toolsHeading,
    scope,
    choices,
    rows,
    every:
      pickable.length < 2 || pickable.length > toolScopeMaxNames
        ? null
        : {
            label: picked ? words.pickNone : words.pickAll,
            scope: {
              kind: "selected",
              names: picked ? [] : pickable.map(({ name }) => name),
            } satisfies ToolScope,
          },
    summary: scope ? toolsSummary(plugin, scope) : words.varies,
    note: !tools
      ? words.toolsUnavailable
      : fixed
        ? words.onlyReads(plugin.name)
        : options.allowed && scope && picksNothing(scope)
          ? words.nothingGiven
          : scope
            ? scope.kind === "readOnly" && !("pluginId" in plugin)
              ? words.readOnlyDeviceTools
              : words.tools[scope.kind][1]
            : words.toolsVary,
    limit:
      limits
        .filter(({ tools }, index) => limits.findIndex((l) => sameTools(l.tools, tools)) === index)
        .map(({ tools }) =>
          words.youAllow(
            limits.filter((l) => sameTools(l.tools, tools)).map(({ name }) => name),
            tools,
          ),
        )
        .join(" ") || null,
    cleared: options.allowed
      ? null
      : () => ({
          ...toolPickerView(plugin, { kind: "selected", names: [] }, options),
          note: words.nothingPicked,
        }),
  };
}
