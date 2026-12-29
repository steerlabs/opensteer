import {
  AgentGrantSchema,
  agentGrantAccess,
  type AgentGrant,
  resolveHostHomeKind,
  allTools,
  deviceThingKey,
  readOnlyTools,
  sameGrantedApp,
  agentGrantResourceKey,
  type AgentGrantResource,
  type ChatGrantShape,
  type ThreadAccessMode,
  type ToolScope,
} from "@opensteer/core";
import {
  actTool,
  controlWarning,
  controlWords,
  type AccessDeviceView,
  type AccessView,
  type AgentConnection,
} from "@opensteer/protocol";
import { agentBrowserOptions, type ProfileOption } from "../host/connected-agent-options.js";
import {
  broaderGrant,
  draftHas,
  toggleDraftResource,
  grantFromDraft,
  sameGrant,
  type AgentGrantDraft,
  type TooledGrant,
} from "../host/connected-agent-view.js";
import type { ConnectedAgentUpdate } from "../host/connected-agents.js";
import type { HostSnapshot } from "../host/client.js";
import { accessCopy as words, accessList } from "./copy.js";
import { agentReview, agentUseWords } from "./agent-use.js";
import { appRow } from "./computer-use.js";
import { deviceKind } from "./devices.js";
import { accessDestination, type AccessDestination } from "./destinations.js";
import {
  agentPluginView,
  forget,
  give,
  grantTerms,
  limited,
  retooled,
  termsOf,
  termsView,
  turnOff,
} from "./agent-plugins.js";
import { limitsTools, picksNothing, toolPickerView, toolsSummary } from "./tools.js";

/** Say what the selection permits even when the devices are folded. */
function grantWarning(view: AccessView, grant: AgentGrant) {
  if (grant.scope === "everything") return controlWords.everything;
  const warnings = new Set<string>();
  for (const device of view.devices) {
    if (device.access === "none") continue;
    const { deviceId } = device;
    const screen = device.features.find((feature) => feature.kind === "screen");
    if (
      screen &&
      screen.decision !== "refuse" &&
      agentGrantAccess(grant, { kind: "device-thing", deviceId, thing: "screen" }, actTool) ===
        "read-write" &&
      controlWarning(screen, [screen.tools])
    )
      warnings.add(controlWords.screen);
    if (!device.apps || device.apps.rule === "refuse") continue;
    for (const row of grant.resources) {
      if (!("deviceId" in row) || row.deviceId !== deviceId) continue;
      if (row.kind === "device-apps" || row.kind === "device") warnings.add(controlWords.apps);
      if (
        row.kind === "device-thing" &&
        row.app &&
        agentGrantAccess(grant, row, actTool) === "read-write" &&
        appRow(device, row.app).checked
      ) {
        warnings.add(controlWords.apps);
      }
    }
  }
  return [...warnings].join(" ") || null;
}

type DeviceThingGrant = Extract<AgentGrantResource, { kind: "device-thing" }>;

/** The browser profiles a grant may name, each on the device it lives on. */
export interface AgentAccessOptions {
  /** The editor also shows a files row for Tasks, even with the choices closed. */
  readonly showsTaskFiles?: boolean;
  readonly cloudHome?: boolean;
  readonly consentHomes?: ReadonlyMap<string, "consent.browser.own" | "consent.browser.may">;
  profiles: readonly {
    deviceId: string | null;
    title: string;
    resource: ProfileOption["resource"];
    madeFor?: string | undefined;
    keptFromAgents?: boolean | undefined;
  }[];
  /** The connection being edited. Absent before it is connected. */
  readonly madeFor?: { id: string; name: string } | undefined;
}
export function agentAccessOptions(
  snapshot: Pick<HostSnapshot, "browserProfiles" | "browserProfileHomes" | "machines"> &
    Partial<Pick<HostSnapshot, "identityConfig">>,
  madeFor?: AgentAccessOptions["madeFor"],
): AgentAccessOptions {
  const browser = agentBrowserOptions(snapshot);
  const kind = resolveHostHomeKind(snapshot.identityConfig);
  return {
    madeFor,
    cloudHome: kind === "cloud-computer",
    // On the cloud computer, only the answer to this particular order can confirm creation.
    consentHomes: new Map(
      (kind ? (browser.homes ?? []) : []).map((home) => [
        home.runnerId,
        kind === "cloud-computer" && home.home ? "consent.browser.may" : "consent.browser.own",
      ]),
    ),
    profiles: browser.profiles.map((profile) => ({
      title: profile.name,
      madeFor: profile.madeFor,
      keptFromAgents: profile.keptFromAgents,
      resource: profile.resource,
      deviceId: profile.homeRunnerId
        ? (snapshot.machines.find((m) => m.selfRunnerId === profile.homeRunnerId)?.id ??
          profile.homeRunnerId)
        : null,
    })),
  };
}

/** One thing an agent can be given, on or off. */
export interface AgentThingRow {
  readonly key: string;
  readonly title: string;
  readonly detail: string | null;
  /** What the row of its device says of it, where the agent has less than all of it there. */
  readonly less?: string | null;
  readonly link: { readonly label: string; readonly destination: AccessDestination } | null;
  readonly on: boolean;
  readonly disabled: boolean;
  readonly set: (on: boolean) => AgentGrantDraft;
  /** Which of its tools the agent gets, where there are tools to pick. */
  readonly picker?: ReturnType<typeof toolPickerView> | null;
  readonly setTools?: (tools: ToolScope) => AgentGrantDraft;
}

export function agentAccessView(
  view: AccessView,
  draft: AgentGrantDraft,
  mode: ThreadAccessMode,
  options: AgentAccessOptions,
  /** A chat's grant as the Home says it may be: only that is offered, and it always has tasks. */
  chat?: ChatGrantShape,
) {
  const offered = (kind: AgentGrantResource["kind"]) => !chat || chat.resources.includes(kind);
  const separate = !!view.reach?.separateAgentBrowsers;
  const seen = new Set<string>();
  /**
   * An entry for something that is not there now, such as a plugin taken off a Mac, under something
   * broader that is. It gives nothing: it only limits the thing if it comes back, and is shown then.
   */
  const unseenLimit = (r: AgentGrantResource): r is TooledGrant =>
    (r.kind === "plugin" || r.kind === "device-thing") &&
    !seen.has(agentGrantResourceKey(r)) &&
    !!broaderGrant(draft.resources, r);
  /**
   * Turns one thing on or off, by the rule of `agentPluginView`: On gives back what Off took while
   * the draft is edited, else all of it, as it is one thing in one place.
   */
  function turn(resource: AgentGrantResource, on: boolean): AgentGrantDraft {
    const key = agentGrantResourceKey(resource);
    const isIt = (held: AgentGrantResource) => agentGrantResourceKey(held) === key;
    const next =
      resource.kind === "plugin" || resource.kind === "device-thing"
        ? give(draft, resource, on ? grantTerms(allTools) : null)
        : toggleDraftResource(draft, resource, on);
    if (!on) return turnOff(next, [key], draft.resources.filter(isIt));
    const had = draft.turnedOff?.[key];
    if (!had?.length) return forget(next, key);
    const rest = draft.resources.filter((held) => !isIt(held));
    return forget({ ...draft, resources: [...rest, ...had] }, key);
  }
  function toggle(
    title: string,
    resource: AgentGrantResource,
    covered: string | null = null,
    detail: string | null = null,
  ): AgentThingRow {
    seen.add(agentGrantResourceKey(resource));
    return {
      title,
      key: agentGrantResourceKey(resource),
      detail: covered ?? detail,
      link: null,
      on: !!covered || draftHas(draft, resource),
      disabled: !!covered,
      set: (on: boolean) => (covered ? draft : turn(resource, on)),
    };
  }
  /** One thing on a device, with which of its tools the agent gets where there are tools to pick. */
  function toggleThing(
    device: Pick<AccessDeviceView, "deviceId" | "name">,
    named: Pick<DeviceThingGrant, "thing" | "app">,
    title: string,
    broader: string | null,
    { offers, tools: limit }: Pick<AccessDeviceView["features"][number], "offers" | "tools"> = {
      offers: [],
      tools: allTools,
    },
  ): AgentThingRow {
    const all = {
      kind: "device-thing",
      deviceId: device.deviceId,
      ...named,
      access: "read-write",
    } as const;
    const key = agentGrantResourceKey(all);
    const held = draft.resources.find((resource) => agentGrantResourceKey(resource) === key);
    // Used whole, as an app or a screen is, it has no tools an entry of its own could leave out; one
    // that came with less can only be looked at.
    if (broader && !offers.length)
      return termsOf(held)?.access === "read"
        ? { ...toggle(title, all, words.readOnly), less: words.less(title, readOnlyTools) }
        : toggle(title, all, broader);
    seen.add(key);
    const terms = termsOf(held) ?? (broader ? grantTerms(allTools) : null);
    const covered = !!broader && !limited(terms!);
    const tooled = { name: title, tools: offers };
    const { holds, on, readOnly, scope } = termsView(terms, limit, offers);
    const less = on && !covered && limitsTools(tooled, holds!) ? holds : null;
    return {
      key,
      title,
      detail: covered ? words.covered : less && toolsSummary(tooled, less),
      less: less ? words.less(title, less) : broader && !on ? words.without(title) : null,
      link: null,
      on,
      disabled: false,
      set: (on: boolean) => turn(all, on),
      picker:
        scope && offers.length > 1
          ? toolPickerView(tooled, scope, {
              readOnly,
              allowed: [{ name: words.at(title, device.name), tools: limit }],
            })
          : null,
      setTools: (next: ToolScope) => {
        const chosen = give(draft, all, retooled(terms, next));
        if (!picksNothing(next)) return forget(chosen, key);
        return on ? turnOff(chosen, [key], held ? [held] : []) : chosen;
      },
    };
  }
  const plugins = view.plugins.map((plugin) => agentPluginView(view, plugin, draft));
  const devices = view.devices
    .map((device) => {
      const { deviceId } = device;
      const whole = { kind: "device", deviceId } as const;
      const covered = draftHas(draft, whole) ? words.fixed : null;
      const profilesHere = options.profiles.filter((p) => p.deviceId === deviceId);
      const computer = !!(device.files || device.apps) || profilesHere.length > 0;
      const apps = { kind: "device-apps", deviceId } as const;
      const blocked = (kind: "files" | "apps", title: string) =>
        device.access !== "none" && device[kind]?.rule === "refuse"
          ? { label: words.open(title), destination: accessDestination({ kind, deviceId }) }
          : null;
      const rows: AgentThingRow[] = [];
      const wholeRow = toggle(
        words.whole,
        whole,
        null,
        computer ? `${words.wholeDetail} ${words.computerProfiles(separate)}` : words.wholeDetail,
      );
      const wholeDevice: AgentThingRow = covered
        ? {
            ...wholeRow,
            // What only limited it, of something that is not on it now, goes with it.
            set: () => {
              const { resources } = toggleDraftResource(draft, whole, false);
              return {
                ...draft,
                resources: resources.filter((r) => !unseenLimit(r) || broaderGrant(resources, r)),
              };
            },
          }
        : { ...wholeRow, disabled: device.access === "none" };
      if (covered) rows.push(wholeDevice);
      const computerUse = device.apps
        ? {
            ...toggle(
              words.computerUse,
              apps,
              covered,
              device.apps.rule === "refuse"
                ? words.blocked
                : words.allowedApps(deviceKind(device.platform)),
            ),
            link: blocked("apps", words.computerUse),
          }
        : null;
      if (computerUse) rows.push(computerUse);
      // The apps the person made a choice for, and any this agent already has.
      const named = [
        ...(device.apps?.set.map(({ app }) => app) ?? []),
        ...draft.resources.flatMap((resource) =>
          resource.kind === "device-thing" && resource.deviceId === deviceId && resource.app
            ? [resource.app]
            : [],
        ),
      ];
      for (const [index, app] of named.entries())
        if (named.findIndex((other) => sameGrantedApp(other, app)) === index)
          rows.push(
            toggleThing(
              device,
              { thing: deviceThingKey(app), app },
              app.displayName,
              covered ?? (draftHas(draft, apps) ? words.coveredApps : null),
            ),
          );
      for (const feature of device.features) {
        const { kind, decision } = feature;
        const row = toggleThing(device, { thing: kind }, words.features[kind], covered, feature);
        rows.push(
          device.access !== "none" && decision === "refuse"
            ? {
                ...row,
                detail: words.blocked,
                link: {
                  label: words.open(device.name),
                  destination: accessDestination({ kind, deviceId }),
                },
              }
            : row,
        );
      }
      if (device.files || device.apps)
        rows.push(toggle(words.browser, { kind: "guest-browser", deviceId }, covered));
      if (device.files && !device.main) {
        const rest = (draft.files ?? []).filter((id) => id !== deviceId);
        rows.push({
          title: words.filesTitle,
          key: "files",
          on: !!covered || !!draft.files?.includes(deviceId),
          disabled: !!covered,
          detail: covered ?? (device.files.rule === "refuse" ? words.blocked : null),
          link: blocked("files", words.filesTitle),
          set: (on: boolean) =>
            covered ? draft : { ...draft, files: on ? [...rest, deviceId] : rest },
        });
      }
      const picked = rows.filter((r) => r.on).map((r) => r.less ?? r.title);
      if (device.main && draft.tasks) picked.push(words.taskFiles);
      const pluginsHere = plugins.flatMap(({ sources }) =>
        sources.filter(({ source }) => source.kind === "device" && source.deviceId === deviceId),
      );
      const summary = covered
        ? [words.whole, ...[...rows, ...pluginsHere].flatMap(({ less }) => less ?? [])].join(", ")
        : picked.length
          ? accessList(picked)
          : words.preset.none;
      return {
        deviceId,
        main: device.main,
        whole: wholeDevice,
        wholeBrowsers: words.wholeBrowsers(separate),
        computerUse,
        access: device,
        title: device.main && options.cloudHome ? "Cloud computer" : device.name,
        detail: covered && computer ? `${summary}. ${words.computerProfiles(separate)}` : null,
        rows,
        summary,
        note: device.access === "none" ? words.deviceLimit(device.name) : null,
        link:
          device.access === "none"
            ? { label: words.open(device.name), destination: { page: "device", deviceId } as const }
            : null,
      };
    })
    .filter((d) => d.rows.length)
    .sort((a, b) => Number(b.main) - Number(a.main));
  for (const { pluginId, sources } of plugins)
    for (const target of [
      { kind: "installed" as const, pluginId },
      ...sources.map((source) => source.target),
    ])
      seen.add(agentGrantResourceKey({ kind: "plugin", target, access: "read" }));
  const includesBrowser = (madeFor?: string, keptFromAgents?: boolean) =>
    !keptFromAgents && (!separate || !madeFor || madeFor === options.madeFor?.id);
  const ownBrowsers = new Map<string, "consent.browser.own" | "consent.browser.may">();
  const profiles = options.profiles.map((p) => {
    const device = view.devices.find((d) => d.deviceId === p.deviceId);
    const covered =
      device &&
      includesBrowser(p.madeFor, p.keptFromAgents) &&
      draftHas(draft, { kind: "device", deviceId: device.deviceId });
    const location = device ? words.profileOn(device.name) : words.profileDetail;
    const description = p.keptFromAgents ? location + " " + agentUseWords.keptFromAgents : location;
    const row = toggle(
      p.title,
      p.resource,
      covered ? description + " " + words.fixed : null,
      description,
    );
    if (!options.madeFor || p.madeFor !== options.madeFor.id || chat) return row;
    const direct = view.reach?.browsers.find(
      (b) => b.profileId === p.resource.profileId,
    )?.withoutAsking;
    if (view.reach?.localBrowserConsent) {
      if (direct?.some((id) => id === p.madeFor)) ownBrowsers.set(row.key, "consent.browser.own");
      else if (!direct) ownBrowsers.set(row.key, "consent.browser.may");
    }
    return {
      ...row,
      detail:
        [
          device && words.browserLocation(device.name),
          row.on &&
            ownBrowsers.get(row.key) === "consent.browser.own" &&
            words.ownBrowser(options.madeFor.name),
          words.signInWarning(1),
        ]
          .filter(Boolean)
          .join(" ") || row.detail,
    };
  });
  const other = draft.resources
    .filter((r) => !seen.has(agentGrantResourceKey(r)) && !unseenLimit(r))
    .map((r) => toggle(words.missing, r));
  for (const id of draft.files ?? [])
    if (!view.devices.some((d) => d.deviceId === id && d.files)) {
      other.push({
        title: words.filesTitle,
        key: "files:" + id,
        detail: words.missing,
        link: null,
        on: true,
        disabled: false,
        set: () => ({ ...draft, files: draft.files!.filter((d) => d !== id) }),
      });
    }
  const selected = draft.scope === "selected";
  // The profile made for this agent is given again rather than made twice.
  const made = options.profiles.filter(
    ({ madeFor }) => !chat && madeFor !== undefined && madeFor === options.madeFor?.id,
  );
  const ownProfile = made.find(({ resource }) => draftHas(draft, resource)) ?? made[0];
  const ownRow =
    ownProfile && profiles.find(({ key }) => key === agentGrantResourceKey(ownProfile.resource));
  const onUpdate = !!options.madeFor && !chat && !!view.reach?.browserOnUpdate;
  const browserConsent = (runnerId: string | null) =>
    !chat &&
    (!options.madeFor || onUpdate) &&
    selected &&
    !!view.reach?.localBrowserConsent &&
    runnerId
      ? options.consentHomes?.get(runnerId)
      : undefined;
  const [label, detail] = words.mode[mode];
  const ownConsent =
    ownRow && (ownRow.on || !selected)
      ? ownBrowsers.get(ownRow.key)
      : browserConsent(draft.newProfile?.homeRunnerId ?? null);
  const note = agentReview(mode, draft, ownConsent, view);
  const grant = grantFromDraft(draft);
  const taskComputer = options.cloudHome
    ? "the cloud computer"
    : devices.find((d) => d.main)?.title;
  return {
    browserConsent,
    /** Whether the browser of its own, made or chosen here, works without asking. */
    ownConsent,
    localBrowser: (runnerId: string) =>
      options.consentHomes?.get(runnerId) === "consent.browser.own",
    includesBrowser,
    newBrowser: (homeRunnerId: string | null) => ({
      homeRunnerId,
      ...(onUpdate ? { onUpdate } : {}),
    }),
    scope: draft.scope,
    warning: grantWarning(view, grant),
    choices: words.scope
      .filter(({ value }) => value !== "everything" || !chat || chat.everything)
      .map((choice) => ({
        ...choice,
        note: separate && choice.value === "everything" ? words.separateScope : choice.note,
        draft: { ...draft, scope: choice.value },
      })),
    summary: selected
      ? words.selection(
          devices.filter((d) => d.rows.some((r) => r.on)).length,
          plugins.filter((p) => p.on).length,
          draft.tasks && !chat,
          profiles.filter((p) => p.on && !p.disabled).length,
          other.length,
          !!draft.newProfile,
        )
      : words.scope[0].label,
    devices: selected && offered("device") ? devices : [],
    profiles: selected && offered("browser-profile") ? profiles : [],
    /** The profile made for it; null while it has none. */
    ownProfile: selected && offered("browser-profile") && ownRow ? ownRow : null,
    /** Whether a new browser profile can be made for it. */
    newProfile: selected && offered("browser-profile") && !ownRow,
    plugins: selected && offered("plugin") ? plugins : [],
    other: selected ? other : [],
    tasks: chat
      ? null
      : {
          title: words.tasksTitle,
          detail:
            selected && !draft.tasks
              ? words.tasksOffDetail(taskComputer)
              : words.tasksDetail(taskComputer, selected && options.showsTaskFiles),
          on: draft.tasks,
          set: (on: boolean) => ({ ...draft, tasks: on }),
        },
    mode: { value: mode, label, detail, note, choices: words.modes },
    valid: AgentGrantSchema.safeParse(grant).success,
  };
}

/** Pass the result to connectedAgentsClient(client).update(connection.id, update). */
export function agentAccessUpdate(
  connection: AgentConnection,
  draft: AgentGrantDraft,
  mode = connection.accessMode,
): ConnectedAgentUpdate {
  const grant = AgentGrantSchema.parse(grantFromDraft(draft));
  return {
    expectedRevision: connection.grantRevision,
    ...(sameGrant(connection.grant, grant) ? {} : { grant }),
    ...(mode === connection.accessMode ? {} : { accessMode: mode }),
  };
}

/** While open, remember which rows stood above the disclosure when it was pressed. */
export type AgentAccessExpansion = Partial<
  Record<"devices" | "plugins", ReadonlySet<string> | undefined>
>;

export function agentAccessGroups(
  model: ReturnType<typeof agentAccessView>,
  expanded: AgentAccessExpansion,
  editing?: string | null,
) {
  function group<T>(
    kind: "devices" | "plugins",
    rows: readonly T[],
    id: (row: T) => string,
    chosen: (row: T) => boolean,
  ) {
    const pinned = expanded[kind];
    const first: T[] = [];
    const rest: T[] = [];
    for (const row of rows) {
      // An open editor stays available for Bring back and for picking tools again.
      if (pinned ? pinned.has(id(row)) : chosen(row) || editing === id(row)) first.push(row);
      else rest.push(row);
    }
    // A null entry marks the disclosure, keeping the same keyed rows on either side.
    const items: (T | null)[] = [...first];
    if (rest.length > 1) items.push(null);
    if (pinned || rest.length <= 1) items.push(...rest);
    return {
      items,
      label: `${rest.length} ${first.length ? "more " : ""}${kind}`,
      expanded: !!pinned,
      closeEditor: !!pinned && rows.some((row) => id(row) === editing && !chosen(row)),
      next: { ...expanded, [kind]: pinned ? undefined : new Set(first.map(id)) },
    };
  }
  return {
    devices: group(
      "devices",
      model.devices,
      (d) => `device:${d.deviceId}`,
      (d) => d.main || d.rows.some((r) => r.on),
    ),
    plugins: group(
      "plugins",
      model.plugins,
      (p) => `plugin:${p.pluginId}`,
      (p) => p.on,
    ),
  };
}
