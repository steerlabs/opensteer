import { allTools, toolScopeWithin, type AccessDecision, type ToolScope } from "@opensteer/core";
import {
  accessTargetKey,
  type AccessChange,
  type AccessPluginSourceView,
  type AccessPluginView,
} from "@opensteer/protocol";
import { accessCopy as words } from "./copy.js";
import { openDevice } from "./destinations.js";
import { limitsTools, ruleSummary, sameTools, toolPickerView, toolsAt } from "./tools.js";

export function pluginSourceTarget(
  plugin: Pick<AccessPluginView, "pluginId">,
  { source }: Pick<AccessPluginSourceView, "source">,
) {
  return { kind: "plugin", pluginId: plugin.pluginId, source } as const;
}

/** The rule of a plugin on one computer once `rule` is chosen for every computer. */
export function underWholePlugin(
  { device }: Pick<AccessPluginSourceView, "device">,
  rule: AccessDecision,
): Pick<AccessPluginSourceView, "own" | "decision"> {
  if (device === "none") return { own: null, decision: "refuse" };
  // On a computer that asks first it would ask, unless it is allowed there by name.
  return { own: device === "ask" && rule === "allow" ? rule : null, decision: rule };
}

/** What every computer's tools are limited to; null where that leaves none of these out. */
function toolLimit({ limit, tools }: Pick<AccessPluginView, "limit" | "tools">): ToolScope | null {
  return limitsTools({ tools }, limit) ? limit : null;
}

/**
 * What every computer a plugin is on gets, chosen at once. Null where it is on one, unless its
 * tools are limited for them all: that is seen and changed only here.
 */
function everyComputer(plugin: AccessPluginView) {
  const computers = plugin.sources.filter(
    ({ device, source }) => source.kind === "device" && device !== "none",
  );
  const [first] = computers;
  if (!first || (computers.length < 2 && !toolLimit(plugin))) return null;
  const decision = computers.every((item) => item.decision === first.decision)
    ? first.decision
    : null;
  const tools = computers.every((item) => sameTools(item.tools, first.tools)) ? first.tools : null;
  const target = pluginSourceTarget(plugin, { source: { kind: "plugin" } });
  return {
    key: accessTargetKey(target),
    title: words.everyComputer,
    /** Null while its computers differ. */
    decision,
    summary:
      decision === "refuse"
        ? words.rule.refuse
        : decision && tools
          ? ruleSummary(plugin, decision, tools)
          : words.varies,
    choices: words.decisions,
    change: (rule: AccessDecision): AccessChange => ({ ...target, rule }),
    note: words.everyComputerNote,
    link: null,
    picker: decision === "refuse" || !plugin.tools?.length ? null : toolPickerView(plugin, tools),
    changeTools: (tools: ToolScope): AccessChange => ({ ...target, tools }),
    limited: null,
  };
}

/**
 * What agents may do with a plugin, everywhere it works: on each computer, with each account, or
 * once for the whole plugin. It is set on the plugin's page and nowhere else.
 */
export function pluginRulesView(plugin: AccessPluginView) {
  const sources = plugin.sources.map((item) => {
    const there = toolsAt(plugin, item);
    const target = pluginSourceTarget(plugin, item);
    const { source, decision } = item;
    const deviceId = source.kind === "device" ? source.deviceId : null;
    /** The computer is set to No access: nothing chosen here holds until that changes. */
    const off = item.device === "none";
    const within = deviceId ? toolLimit({ limit: plugin.limit, tools: there.tools }) : null;
    /** Null where there is nothing to pick, as before its tools can be listed. */
    const picker =
      decision === "refuse" || !there.tools?.length
        ? null
        : toolPickerView(there, item.tools, { within });
    return {
      key: accessTargetKey(target),
      title: item.name,
      deviceId,
      accountId: source.kind === "account" ? source.accountId : null,
      decision,
      summary: off ? words.preset.none : ruleSummary(there, decision, item.tools),
      choices: off ? [] : words.decisions,
      change: (rule: AccessDecision): AccessChange => ({ ...target, rule }),
      note: off ? words.sourceOff(item.name) : decision === "ask" ? words.ask : null,
      link: off && deviceId ? openDevice({ deviceId, name: item.name }) : null,
      picker,
      /** Choosing all that every computer is limited to follows that limit from then on. */
      changeTools: (tools: ToolScope): AccessChange => ({
        ...target,
        tools: deviceId && toolScopeWithin(plugin.limit, tools) ? allTools : tools,
      }),
      /** Why some tools aren't offered here, and the way to `everyComputer`, which sets that. */
      limited:
        picker && within
          ? { note: words.everyComputerLimited(within), label: words.changeEveryComputer }
          : null,
    };
  });
  const agents = [
    ...new Map(
      plugin.sources.flatMap((source) =>
        source.agents.map((agent) => [agent.connectionId, agent.name] as const),
      ),
    ).values(),
  ];
  const kinds = new Set(plugin.sources.map(({ source }) => source.kind));
  return {
    title: words.pluginRules,
    /** What the sources are, where there is more than one to choose for. */
    heading:
      sources.length < 2 ? null : kinds.has("account") ? words.accounts : words.computersHeading,
    everyComputer: everyComputer(plugin),
    sources,
    /** Every tool it has, whatever agents may use of them; null while they can't be listed. */
    tools:
      plugin.tools?.map(({ name, title, readOnly }) => ({
        name,
        title: title || name,
        detail: readOnly ? words.readOnly : words.changes,
      })) ?? null,
    who: agents.length
      ? {
          note: words.whoElse(agents, words.plugin),
          label: words.seeAgents,
          destination: { page: "agents" } as const,
        }
      : null,
  };
}
