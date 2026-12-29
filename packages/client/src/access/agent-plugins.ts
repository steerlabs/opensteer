import {
  allTools,
  agentGrantPluginTargetKey,
  grantedResource,
  intersectToolNames,
  limitedTools,
  readOnlyTools,
  scopedPluginGrant,
  toolScopeOf,
  type AgentGrantResource,
  type AgentGrantPluginTarget,
  type PluginAccountAccess,
  type RuledTool,
  type ToolScope,
} from "@opensteer/core";
import type { AccessPluginView, AccessView, PluginSource } from "@opensteer/protocol";
import {
  broaderGrant,
  draftHas,
  grantedNothing,
  toggleDraftResource,
  type AgentGrantDraft,
  type TooledGrant,
} from "../host/connected-agent-view.js";
import { accessCopy as words, accessList } from "./copy.js";
import {
  limitsTools,
  picksNothing,
  sameTools,
  toolPickerView,
  toolsAt,
  toolsSummary,
} from "./tools.js";
import { accessDestination } from "./destinations.js";

type PluginGrant = Extract<AgentGrantResource, { kind: "plugin" }>;
type Terms = Pick<PluginGrant, "tools" | "access">;
type Computer = Extract<PluginSource, { kind: "device" }>["deviceId"];
function held(draft: AgentGrantDraft, target: AgentGrantPluginTarget) {
  return draft.resources.find(
    (r): r is PluginGrant =>
      r.kind === "plugin" &&
      agentGrantPluginTargetKey(r.target) === agentGrantPluginTargetKey(target),
  );
}
/** A tool choice as a grant holds it. */
export function grantTerms(scope: ToolScope, readOnly = false): Terms {
  return {
    access: readOnly || scope.kind === "readOnly" ? "read" : "read-write",
    ...(scope.kind === "selected" ? { tools: scope.names } : {}),
  };
}

/** How far an entry gives its thing. One that has no level, as a whole device, gives all of it. */
export const termsOf = (resource: AgentGrantResource | undefined): Terms | null =>
  !resource
    ? null
    : "access" in resource
      ? { access: resource.access, ...(resource.tools ? { tools: resource.tools } : {}) }
      : grantTerms(allTools);

/** Whether these give less than all of a thing. */
export const limited = (terms: Terms) => terms.access === "read" || !!terms.tools;

const nothing = (terms: Terms | null) => !terms || terms.tools?.length === 0;
const sameTerms = (a: Terms | null, b: Terms | null) =>
  nothing(a) || nothing(b)
    ? nothing(a) && nothing(b)
    : a!.access === b!.access &&
      sameTools(toolScopeOf("read", a!.tools), toolScopeOf("read", b!.tools));

/** Tools named within reading only: a write tool among them is never used. */
const readsNamed = (terms: Terms | null) => terms?.access === "read" && !!terms.tools?.length;

/**
 * What a choice of tools makes of what was there: named tools stay within reading only. A list with
 * nothing picked does not, which tells it from an entry that gives none of a thing (`isOff`).
 */
export const retooled = (now: Terms | null, next: ToolScope) =>
  grantTerms(next, readsNamed(now) && next.kind === "selected" && !picksNothing(next));

/** An entry that says none of it is given, as `grantedNothing` writes it. */
const isOff = (terms: Terms) => terms.access === "read" && terms.tools?.length === 0;

/** What terms give of these tools, as the Home reads them, within what the person allows. */
export function termsView(
  terms: Terms | null,
  allows: ToolScope,
  tools: readonly RuledTool[] | null,
) {
  const scope = terms && !isOff(terms) ? toolScopeOf(terms.access, terms.tools) : null;
  const readOnly = readsNamed(terms);
  /** The tools it gives: of those it names, a write tool is none where it only reads. */
  const own = readOnly && tools ? limitedTools(readOnlyTools, scope!, tools) : scope;
  return {
    /** What is chosen; null where it is not given. A list with nothing picked gives nothing. */
    scope,
    readOnly,
    on: own !== null && !picksNothing(own),
    /** What it can really use: never more than the person allows. */
    holds: own && limitedTools(allows, own, tools ?? []),
  };
}

/**
 * Gives a thing as far as `terms` say, or none of it for null. What is broader gives the same or it
 * does not: only where it does not is an entry of its own written, for none of it too.
 */
export function give(
  draft: AgentGrantDraft,
  { tools: _, ...thing }: TooledGrant,
  terms: Terms | null,
): AgentGrantDraft {
  const broader = termsOf(broaderGrant(draft.resources, thing));
  // A list with nothing picked stays in the draft, where its next tool is picked.
  return terms
    ? toggleDraftResource(
        draft,
        { ...thing, ...terms },
        nothing(terms) || !sameTerms(broader, terms),
      )
    : toggleDraftResource(draft, grantedNothing(thing), !nothing(broader));
}

/** Remembers, under each of these switches, what there was before it was turned off. */
export function turnOff(
  next: AgentGrantDraft,
  keys: readonly string[],
  had: readonly AgentGrantResource[],
): AgentGrantDraft {
  return {
    ...next,
    turnedOff: { ...next.turnedOff, ...Object.fromEntries(keys.map((key) => [key, had])) },
  };
}

/** Forgets that: it is on again, or was chosen anew since. */
export function forget(next: AgentGrantDraft, ...keys: readonly string[]): AgentGrantDraft {
  if (!keys.some((key) => next.turnedOff?.[key])) return next;
  return {
    ...next,
    turnedOff: Object.fromEntries(
      Object.entries(next.turnedOff ?? {}).filter(([key]) => !keys.includes(key)),
    ),
  };
}

/** What the plugin's own entry gives of one account, by the rule the Home reads it by. */
function accountTerms(resource: PluginGrant, accountId: string): Terms | null {
  if (!resource.accounts) return termsOf(resource);
  const row = resource.accounts.find((a) => a.accountId === accountId);
  if (!row) return null;
  const tools = intersectToolNames(resource.tools, row.tools);
  return {
    access: resource.access === "read" ? "read" : row.access,
    ...(tools ? { tools } : {}),
  };
}

const targetOf = (pluginId: string, deviceId?: Computer): AgentGrantPluginTarget => ({
  kind: "installed",
  pluginId,
  ...(deviceId ? { deviceId } : {}),
});

/**
 * What an agent has of a plugin at one account or computer, by the rule the Home reads a grant by. An
 * account is the plugin's own entry's. A computer has its own entry, else the plugin's, else what its
 * device is given.
 */
function termsAt(draft: AgentGrantDraft, pluginId: string, source: PluginSource): Terms | null {
  if (source.kind === "account") {
    const resource = held(draft, targetOf(pluginId));
    return resource ? accountTerms(resource, source.accountId) : null;
  }
  const target = targetOf(pluginId, source.kind === "device" ? source.deviceId : undefined);
  const { resources } = draft;
  return termsOf(
    grantedResource({ scope: "selected", tasks: false, resources }, { kind: "plugin", target }),
  );
}

const computersOf = ({ sources }: AccessPluginView) =>
  sources.flatMap(({ source }) => (source.kind === "device" ? [source.deviceId] : []));

/**
 * `next` with what each computer had in `draft`, whatever the plugin's own entry came to give there:
 * what is chosen for one place changes no other. Those `chosen` get these terms instead. A computer
 * given whole that has no copy now keeps a limit for when it has one.
 */
function onComputers(
  draft: AgentGrantDraft,
  next: AgentGrantDraft,
  plugin: AccessPluginView,
  chosen: readonly Computer[],
  terms: Terms | null,
): AgentGrantDraft {
  const copies = computersOf(plugin);
  const whole = draft.resources.flatMap((r) => (r.kind === "device" ? [r.deviceId] : []));
  return [...new Set([...copies, ...whole])].reduce((next, deviceId) => {
    const thing = {
      kind: "plugin",
      target: targetOf(plugin.pluginId, deviceId),
      access: "read-write",
    } as const;
    if (chosen.includes(deviceId)) return give(next, thing, terms);
    const source = { kind: "device", deviceId } as const;
    const had = termsAt(draft, plugin.pluginId, source);
    if (sameTerms(termsAt(next, plugin.pluginId, source), had)) return next;
    return copies.includes(deviceId) || (had && limited(had)) ? give(next, thing, had) : next;
  }, next);
}

/**
 * Chooses for one account or computer. Its accounts are listed in the plugin's own entry, which every
 * other account keeps its terms in, names held at plugin level included. A computer chosen by itself
 * has an entry of its own, and where the plugin has no accounts so has every other one: later ones
 * are chosen when they come.
 */
function choose(
  draft: AgentGrantDraft,
  plugin: AccessPluginView,
  source: PluginSource,
  choice: Terms | null,
): AgentGrantDraft {
  const target = targetOf(plugin.pluginId);
  if (source.kind === "plugin")
    return give(draft, { kind: "plugin", target, access: "read-write" }, choice);
  const prior = held(draft, target);
  const accountIds = plugin.sources.flatMap((s) =>
    s.source.kind === "account" ? [s.source.accountId] : [],
  );
  if (source.kind === "device") {
    const next = prior && !accountIds.length ? toggleDraftResource(draft, prior, false) : draft;
    return onComputers(draft, next, plugin, [source.deviceId], choice);
  }
  const accounts: PluginAccountAccess = (prior?.accounts?.map((a) => a.accountId) ?? accountIds)
    .filter((accountId) => prior && accountId !== source.accountId)
    .flatMap((accountId) => {
      const terms = accountTerms(prior!, accountId);
      return terms ? [{ accountId, ...terms }] : [];
    });
  if (choice) accounts.push({ accountId: source.accountId, ...choice });
  const next = accounts.length
    ? toggleDraftResource(draft, scopedPluginGrant(target, "read-write", accounts), true)
    : prior
      ? toggleDraftResource(draft, prior, false)
      : draft;
  return onComputers(draft, next, plugin, [], null);
}

/** The draft with other entries of one plugin, exactly these. */
const withEntries = (
  draft: AgentGrantDraft,
  { pluginId }: AccessPluginView,
  entries: readonly AgentGrantResource[],
): AgentGrantDraft => ({
  ...draft,
  resources: [
    ...draft.resources.filter((r) => r.kind !== "plugin" || r.target.pluginId !== pluginId),
    ...entries,
  ],
});

function pluginSelection(plugin: AccessPluginView, draft: AgentGrantDraft) {
  const sources = plugin.sources.map((item) => {
    const { source } = item;
    const terms = termsAt(draft, plugin.pluginId, source);
    /** All of it, with the whole device it is on: until it is given less there. */
    const covered =
      source.kind === "device" &&
      draftHas(draft, { kind: "device", deviceId: source.deviceId }) &&
      !!terms &&
      !limited(terms);
    return {
      item,
      source,
      target: targetOf(plugin.pluginId, source.kind === "device" ? source.deviceId : undefined),
      covered,
      terms,
      ...termsView(terms, item.tools, item.offers),
    };
  });
  const open = sources.filter((s) => s.scope);
  const [first] = open;
  const common =
    first?.scope &&
    open.every((s) => sameTools(s.scope!, first.scope!) && s.readOnly === first.readOnly)
      ? { scope: first.scope, readOnly: first.readOnly }
      : null;
  const picked = open.filter((s) => s.on);
  return {
    sources,
    open,
    common,
    summary: !picked.length
      ? words.preset.none
      : picked.every((s) => s.covered)
        ? words.covered
        : picked.every((s) => sameTools(s.holds!, picked[0]!.holds!))
          ? toolsSummary(plugin, picked[0]!.holds!)
          : words.varies,
  };
}

type Selection = ReturnType<typeof pluginSelection>;
/** Whether an agent has the same of a plugin in both, at each of its places. */
const sameSelection = (a: Selection, b: Selection) =>
  a.sources.every((one, index) => {
    const other = b.sources[index]!;
    return one.on === other.on && (!one.on || sameTerms(one.terms, other.terms));
  });

/**
 * What an agent has of a plugin, at each account or computer it works through. One that works in a
 * single place has a switch, and On gives all of it. One with several has none, as nobody could tell
 * which On meant: they are always listed (`choose`), each given by itself, with one act beside them
 * that takes all of it away (`all`). What is taken away is given back exactly as it was, for as long
 * as the draft is edited.
 */
export function agentPluginView(
  view: AccessView,
  plugin: AccessPluginView,
  draft: AgentGrantDraft,
) {
  const selection = pluginSelection(plugin, draft);
  const { common } = selection;
  const key = `plugin:${plugin.pluginId}`;
  const keyOf = (source: PluginSource) => `${key}:${JSON.stringify(source)}`;
  const had = draft.resources.filter(
    (r) => r.kind === "plugin" && r.target.pluginId === plugin.pluginId,
  );
  const before = (key: string) => {
    const entries = draft.turnedOff?.[key];
    if (!entries) return null;
    return { entries, selection: pluginSelection(plugin, withEntries(draft, plugin, entries)) };
  };
  /** A list emptied is turned off, as by the switch; any other choice is a new one. */
  function chosen(
    next: AgentGrantDraft,
    scope: ToolScope,
    at: readonly { readonly source: PluginSource; readonly on: boolean }[],
  ) {
    const keys = at.map(({ source }) => keyOf(source));
    if (!picksNothing(scope)) return forget(next, key, ...keys);
    const off = keys.filter((_, index) => at[index]!.on);
    return off.length ? turnOff(next, [key, ...off], had) : next;
  }
  const sources = selection.sources.map((shown, index) => {
    const { item, source, target, covered, on, scope, holds, readOnly, terms } = shown;
    const device =
      item.device === "none" && source.kind === "device"
        ? view.devices.find((d) => d.deviceId === source.deviceId)
        : null;
    const there = toolsAt(plugin, item);
    const blocked = item.decision === "refuse";
    const destination = device
      ? accessDestination({ kind: "device", deviceId: device.deviceId })
      : accessDestination({ kind: "plugin", pluginId: plugin.pluginId, source });
    const edit = (next: AgentGrantDraft, choice: Terms | null) =>
      choose(next, plugin, source, choice);
    return {
      source,
      title: item.name,
      target,
      on,
      scope,
      summary: blocked
        ? words.blocked
        : covered
          ? words.covered
          : on
            ? toolsSummary(there, holds!)
            : words.preset.none,
      /** What the row of its device says, where the agent has less of it than of the device. */
      less: !on
        ? words.without(plugin.name)
        : !covered && limitsTools(there, holds!)
          ? words.less(plugin.name, holds!)
          : null,
      blocked,
      link: blocked ? { label: words.open(device?.name ?? plugin.name), destination } : null,
      terms,
      picker: scope
        ? toolPickerView(there, scope, {
            title: words.toolsFor(item.name),
            readOnly,
            allowed: [item],
          })
        : null,
      set: (next: boolean) => {
        if (next === on) return draft;
        if (!next) {
          // With the last one the whole plugin is off, and is brought back as it was too.
          const last = selection.sources.every((s) => s === shown || !s.on);
          const off = edit(draft, null);
          return last
            ? turnOff(off, [key, keyOf(source)], had)
            : turnOff(forget(off, key), [keyOf(source)], had);
        }
        const was = before(keyOf(source))?.selection.sources[index];
        const given = edit(draft, was?.on ? was.terms : grantTerms(allTools));
        // Everywhere as it was before one was turned off, its entries are too: they also say what
        // an account or a computer that comes later gets.
        const now = pluginSelection(plugin, given);
        const then = plugin.sources
          .map((other) => before(keyOf(other.source)))
          .find((then) => then && sameSelection(now, then.selection));
        return forget(then ? withEntries(draft, plugin, then.entries) : given, key);
      },
      setTools: (next: ToolScope) => chosen(edit(draft, retooled(terms, next)), next, [shown]),
      edit,
    };
  });
  const picked = sources.filter((s) => s.on);
  const blocked = !!sources.length && sources.every((s) => s.blocked);
  const open = sources.filter((s) => s.scope);
  const then = before(key);
  const back = then?.selection.sources.some((s) => s.on) ? then : null;
  const several = sources.length > 1;
  const set = (on: boolean) => {
    if (!on) {
      const copies = computersOf(plugin);
      const elsewhere = had.filter(
        (r) => r.kind === "plugin" && r.target.deviceId && !copies.includes(r.target.deviceId),
      );
      return turnOff(
        onComputers(draft, withEntries(draft, plugin, elsewhere), plugin, copies, null),
        [key, ...picked.map(({ source }) => keyOf(source))],
        had,
      );
    }
    if (back) return forget(withEntries(draft, plugin, back.entries), key);
    return several ? draft : (sources[0]?.set(true) ?? draft);
  };
  const act = picked.length ? words.turnOff : back ? words.bringBack : null;
  return {
    title: plugin.name,
    pluginId: plugin.pluginId,
    iconRef: plugin.iconRef,
    mark: plugin.mark,
    sources,
    summary: blocked ? words.blocked : selection.summary,
    on: !!picked.length,
    /** Whether there is more to show of it: places to choose, or its tools. */
    open: !!open.length || several,
    /** Said over its accounts or computers, where there are several: each is given by itself. */
    choose: several
      ? words.choosePlaces(
          sources.some(({ source }) => source.kind === "account"),
          sources.some(({ source }) => source.kind === "device"),
        )
      : null,
    /** Beside that, what takes all of it away at once, and then brings it back. */
    all:
      several && act
        ? { label: act[0], spoken: act[1](plugin.name), set: () => set(!picked.length) }
        : null,
    label: words.usePlugin(plugin.name),
    detail:
      picked.length && picked.length < sources.length
        ? accessList(picked.map((s) => s.title))
        : null,
    note: blocked ? words.blockedNote(plugin.name) : null,
    link: blocked ? sources[0]?.link : null,
    picker: common
      ? toolPickerView(plugin, common.scope, {
          readOnly: common.readOnly,
          allowed: selection.open.map(({ item }) => item),
        })
      : null,
    set,
    setTools: (scope: ToolScope) =>
      chosen(
        open.reduce((next, s) => s.edit(next, retooled(s.terms, scope)), draft),
        scope,
        open,
      ),
  };
}
