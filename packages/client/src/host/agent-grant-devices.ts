import {
  accountAccessRows,
  type AccountChoice,
  selectedAccountsNote,
  allAccountsNote,
} from "../plugins/accounts.js";
import {
  agentGrantPluginTargetKey,
  isAgentGrantCoveringResource,
  type AgentGrantCoveringResource,
  type AgentGrantResource,
  type ChatGrantShape,
  type DeviceId,
} from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import {
  computerGlyph,
  deviceLendsApps,
  hostsDeployment,
  isServiceMachine,
  type ComputerGlyph,
} from "../computers/computers.js";
import { deviceScreenRow, type DeviceRowTone } from "../computers/devices-screen.js";
import {
  coveringResourceLabel,
  deviceGrantSummaries,
  grantDevices,
  namedResourcesCovered,
  type GrantDevice,
} from "./agent-grant-coverage.js";
import { agentWords } from "./connected-agents-copy.js";
import {
  type AppOption,
  type BrowserOptions,
  type PluginOption,
  type PluginOptions,
} from "./connected-agent-options.js";
import {
  draftHas,
  draftPluginAccess,
  grantFromDraft,
  grantSummaryParts,
  setDraftPluginAccess,
  draftPluginAccounts,
  toggleDraftResource,
  type AgentGrantDraft,
} from "./connected-agent-view.js";

/**
 * What a connected agent may use, device first: one model the web editor and the phone's
 * Settings sections both draw, built only from reads the clients already make (the device list
 * and profiles from the snapshot, approved apps, installed plugins and local tools, shared
 * services). Each row says whether it is shared now and returns the draft that turning it on
 * or off makes; nothing here decides authority (the Home does, `agentGrantAccess`).
 */

/** A thing shared or not: one switch. */
export interface GrantSwitchRow {
  readonly key: string;
  readonly label: string;
  readonly detail: string | null;
  readonly on: boolean;
  /** The draft with this row on or off; every other choice in it is kept. */
  readonly set: (on: boolean) => AgentGrantDraft;
}

/** An app or phone screen's row, with its icon when its Mac drew one. */
export interface GrantAppRow extends GrantSwitchRow {
  readonly iconPng: string | null;
  readonly phone: boolean;
}

export type GrantLevel = "read" | "read-write";

/** A plugin, data account or local server: shared or not, then how far, where that applies. */
export interface GrantLevelRow extends GrantSwitchRow {
  readonly accounts?: ReadonlyArray<{
    id: string;
    label: string;
    value: AccountChoice;
    choices: readonly { label: string; value: AccountChoice }[];
    set: (value: AccountChoice) => AgentGrantDraft;
  }>;
  readonly resetAccounts?: () => AgentGrantDraft;

  /** Its level while shared; null while it is not. */
  readonly level: GrantLevel | null;
  /** The levels the person may pick while it is shared: both, or only Read. */
  readonly levels: readonly GrantLevel[];
  /** The owner allows only reading it: said in place of a level control. */
  readonly readOnly: boolean;
  readonly setLevel: (level: GrantLevel) => AgentGrantDraft;
  readonly mark: PluginOption["mark"];
}

/** A covering choice the grant holds that no longer fits a device: it can only be taken off. */
export interface GrantRemovedRow {
  readonly key: string;
  readonly label: string;
  /** Why it gives nothing, in the Home's words. */
  readonly detail: string;
  readonly remove: () => AgentGrantDraft;
}

/** The new dedicated profile, offered on a device that can keep one. */
export interface GrantNewProfileRow extends GrantSwitchRow {
  readonly badge: string;
}

export interface GrantDeviceView {
  readonly id: string;
  readonly name: string;
  readonly kind: GrantDevice["kind"];
  readonly glyph: ComputerGlyph;
  /** Where the Home is. */
  readonly home: boolean;
  /** The Devices screen's own status words and tone for it. */
  readonly status: { readonly label: string; readonly tone: DeviceRowTone };
  /** What is shared on it in a few words; null when nothing is. */
  readonly line: string | null;
  /** Everything on it; null where this connection may not hold it (a chat for anyone). */
  readonly master: GrantSwitchRow | null;
  /** With everything on it shared, the one line that stands for what is under it. */
  readonly covered: string | null;
  readonly profiles: {
    readonly newProfile: GrantNewProfileRow | null;
    readonly rows: readonly GrantSwitchRow[];
    readonly guest: GrantSwitchRow | null;
  } | null;
  readonly apps: {
    /** All apps there, now or later; null where it is not offered. */
    readonly all: GrantSwitchRow | null;
    /** With All apps on, the one line that stands for the apps. */
    readonly covered: string | null;
    /** Null while the approved apps are being read. */
    readonly rows: readonly GrantAppRow[] | null;
    /** The device approves apps without asking: an app approved later is in at once. */
    readonly automatic: string | null;
  } | null;
  readonly screens: readonly GrantAppRow[];
  readonly data: readonly GrantLevelRow[];
}

export interface AgentGrantDevicesView {
  /** One line: what is shared now. */
  readonly summary: string;
  readonly devices: readonly GrantDeviceView[];
  /** The devices drawn open at first: the only one, else the Home's computer. */
  readonly defaultOpen: readonly string[];
  readonly removed: readonly GrantRemovedRow[];
  /** Profiles and local tools on no device the list knows. */
  readonly unplaced: {
    readonly profiles: readonly GrantSwitchRow[];
    readonly data: readonly GrantLevelRow[];
  } | null;
  /** Installed plugins; null while being read (or the plugin engine starts), or where none may be held. */
  readonly accounts: readonly GrantLevelRow[] | null;
  /** More installed plugins exist past the first page. */
  readonly accountsMore: boolean;
  readonly offersAccounts: boolean;
  /** No device can keep a browser profile yet: where to turn Browser on, said once. */
  readonly browserHint: string | null;
}

export interface AgentGrantDevicesInput {
  readonly draft: AgentGrantDraft;
  readonly machines: readonly MachineSummary[];
  readonly browser: BrowserOptions;
  /** Approved apps and phone screens; null while being read. */
  readonly apps: readonly AppOption[] | null;
  /** Installed plugins and local tools; null while being read. */
  readonly plugins: PluginOptions | null;
  /** A chat's grant as the Home says it may be: only that is offered. */
  readonly chat?: ChatGrantShape | undefined;
  readonly now?: Date;
}

/** The person's devices a grant can name: never a service, never one still pairing. */
function listedMachines(machines: readonly MachineSummary[]): readonly MachineSummary[] {
  const listed = machines.filter(
    (machine) => !isServiceMachine(machine) && machine.status !== "pending",
  );
  // The Home's computer first, then the rest as the device list orders them.
  return [...listed.filter(hostsDeployment), ...listed.filter((m) => !hostsDeployment(m))];
}

/** The facts `deviceGrantSummaries` reads, from what the editor holds. */
export function grantDeviceFacts(input: {
  readonly machines: readonly MachineSummary[];
  readonly browser: Pick<BrowserOptions, "profiles">;
  readonly plugins: PluginOptions | null;
}) {
  return {
    devices: grantDevices(listedMachines(input.machines)),
    profileHomes: new Map(input.browser.profiles.map(({ id, homeRunnerId }) => [id, homeRunnerId])),
    pluginDevices: new Map(
      (input.plugins?.options ?? []).map((option) => [
        agentGrantPluginTargetKey(option.target),
        option.deviceId,
      ]),
    ),
  };
}

/**
 * What a draft shares, in one line: each covering choice by name, then what it names that no
 * covering choice already holds, counted as the list's rows count them.
 */
export function grantSharedSummary(
  draft: AgentGrantDraft,
  facts: ReturnType<typeof grantDeviceFacts>,
  names: { readonly profiles: readonly { readonly id: string; readonly name: string }[] },
): string {
  const grant = grantFromDraft(draft);
  if (grant.scope === "everything") return agentWords("agents.row.everything");
  const covered = new Set(
    grant.resources
      .filter(isAgentGrantCoveringResource)
      .flatMap((covering) => namedResourcesCovered(grant, covering, facts)),
  );
  const parts = grantSummaryParts(
    { ...grant, resources: grant.resources.filter((resource) => !covered.has(resource)) },
    { profiles: names.profiles, devices: facts.devices },
  );
  const withNew = draft.newProfile ? [agentWords("consent.browser.newProfile"), ...parts] : parts;
  return withNew.length
    ? agentWords("grant.summary", { summary: withNew.join(" · ") })
    : agentWords("grant.summary.nothing");
}

export function agentGrantDevicesView(input: AgentGrantDevicesInput): AgentGrantDevicesView {
  const { draft, chat } = input;
  const now = input.now ?? new Date();
  const offers = (kind: ChatGrantShape["resources"][number]) =>
    chat === undefined || chat.resources.includes(kind);
  const machines = listedMachines(input.machines);
  const facts = grantDeviceFacts({ ...input, machines });
  const grant = grantFromDraft(draft);
  const summaries = deviceGrantSummaries(grant, facts);
  const held = (resource: AgentGrantResource) => draftHas(draft, resource);
  const switchRow = (
    key: string,
    resource: AgentGrantResource,
    label: string,
    detail: string | null,
  ): GrantSwitchRow => ({
    key,
    label,
    detail,
    on: held(resource),
    set: (on) => toggleDraftResource(draft, resource, on),
  });
  const levelRow = (option: PluginOption, detail: string | null): GrantLevelRow => {
    const access = draftPluginAccess(draft, option.target);
    const on = access !== "off";
    const widest: GrantLevel = option.writable ? "read-write" : "read";
    const selected = draftPluginAccounts(draft, option.target);
    const accounts =
      on && (option.accounts || selected)
        ? accountAccessRows(option.accounts ?? [], selected, access).map((row) => ({
            ...row,
            set: (value: AccountChoice) =>
              setDraftPluginAccess(draft, option.target, widest, row.change(value)),
          }))
        : undefined;
    return {
      key: option.key,
      label: option.name,
      detail: accounts
        ? `${selected ? selectedAccountsNote : allAccountsNote} Limits in Plugins still apply.`
        : !option.writable
          ? agentWords("grant.level.readOnly")
          : detail,
      ...(accounts ? { accounts } : {}),
      ...(selected && on
        ? { resetAccounts: () => setDraftPluginAccess(draft, option.target, access, null) }
        : {}),
      on,
      // A level wider than the owner now allows reads as what it can do: Read.
      level: access === "off" ? null : option.writable ? access : "read",
      levels: selected ? [] : option.writable ? ["read", "read-write"] : ["read"],
      readOnly: !option.writable,
      mark: option.mark,
      set: (next) => setDraftPluginAccess(draft, option.target, next ? widest : "off"),
      setLevel: (level) => setDraftPluginAccess(draft, option.target, level),
    };
  };
  const appRow = (option: AppOption, detail: string | null): GrantAppRow => ({
    ...switchRow(option.key, option.resource, option.name, detail),
    iconPng: option.iconPng,
    phone: option.phone,
  });
  const localOptions = (input.plugins?.options ?? []).filter((option) => option.local);
  const homes = input.browser.homes;
  const newProfileHome = draft.newProfile?.homeRunnerId ?? input.browser.defaultHome;
  const canCreate = offers("browser-profile") && (homes === null || homes.length > 0);

  const devices = summaries.devices.flatMap((summary): GrantDeviceView[] => {
    const { device } = summary;
    const machine = machines.find(({ id }) => id === device.id)!;
    const computer = device.kind === "computer";
    const thisDevice = computer
      ? agentWords("grant.device.thisComputer")
      : agentWords("grant.device.thisPhone");
    // The device list's ids are device ids, as a covering choice names them.
    const deviceId = device.id as DeviceId;
    const wholeResource: AgentGrantCoveringResource = { kind: "device", deviceId };
    const appsResource: AgentGrantCoveringResource = { kind: "device-apps", deviceId };
    const guestResource: AgentGrantCoveringResource = { kind: "guest-browser", deviceId };
    const master = offers("device")
      ? switchRow(
          `device:${device.id}`,
          wholeResource,
          agentWords("grant.device", { device: thisDevice }),
          // On the computer that hosts the Home it holds what is there, never a shell to it.
          agentWords(
            !computer
              ? "grant.device.phone"
              : hostsDeployment(machine)
                ? "grant.device.home"
                : "grant.device.computer",
          ),
        )
      : null;
    const coveredLine = (covering: AgentGrantCoveringResource) =>
      `${agentWords("grant.coveredBy", { covering: coveringResourceLabel(covering, facts.devices) })}. ${agentWords("grant.coveredBy.turnOff")}`;
    // Profiles whose home is this device's own Runner; a new one may be kept where the Home says.
    const profileRows = offers("browser-profile")
      ? input.browser.profiles
          .filter(
            (profile) =>
              device.selfRunnerId !== null && profile.homeRunnerId === device.selfRunnerId,
          )
          .map((profile) => switchRow(profile.id, profile.resource, profile.name, null))
      : [];
    const keepsProfiles =
      device.selfRunnerId !== null &&
      (homes === null
        ? hostsDeployment(machine)
        : homes.some((home) => home.runnerId === device.selfRunnerId));
    const newProfile: GrantNewProfileRow | null =
      canCreate && keepsProfiles && device.selfRunnerId !== null
        ? {
            key: `new-profile:${device.id}`,
            label: agentWords("consent.browser.newProfile"),
            detail: agentWords("consent.browser.newProfile.detail"),
            badge: agentWords("consent.browser.newProfile.badge"),
            on:
              draft.newProfile !== null &&
              (homes === null || newProfileHome === device.selfRunnerId),
            set: (on) => ({
              ...draft,
              newProfile: on ? { homeRunnerId: homes === null ? null : device.selfRunnerId } : null,
            }),
          }
        : null;
    const guest =
      computer &&
      offers("guest-browser") &&
      (keepsProfiles || summary.guestBrowser || held(guestResource))
        ? switchRow(
            `guest:${device.id}`,
            guestResource,
            agentWords("grant.guestBrowser.label"),
            agentWords("grant.guestBrowser.detail"),
          )
        : null;
    const profiles =
      newProfile || profileRows.length || guest ? { newProfile, rows: profileRows, guest } : null;
    const deviceApps = (input.apps ?? []).filter(
      (option) => option.resource.deviceId === device.id,
    );
    const macApps = deviceApps.filter((option) => !option.phone).map((o) => appRow(o, null));
    const screens = offers("computer-app")
      ? deviceApps.filter((option) => option.phone).map((o) => appRow(o, o.detail || null))
      : [];
    const allOn = held(appsResource);
    const all =
      computer && offers("device-apps")
        ? switchRow(
            `device-apps:${device.id}`,
            appsResource,
            agentWords("grant.apps.all"),
            agentWords("grant.deviceApps.detail"),
          )
        : null;
    const lendsApps = computer && (deviceLendsApps(machine) || macApps.length > 0 || allOn);
    const apps =
      lendsApps && (all || offers("computer-app"))
        ? {
            all,
            covered: all && allOn ? coveredLine(appsResource) : null,
            rows: offers("computer-app") ? (input.apps === null ? null : macApps) : [],
            automatic:
              all && machine.computerUse?.appApproval === "automatic"
                ? agentWords("grant.deviceApps.automatic", { device: device.name })
                : null,
          }
        : null;
    const data = offers("plugin")
      ? localOptions
          .filter((option) => option.deviceId === device.id)
          .map((option) => levelRow(option, null))
      : [];
    const status = deviceScreenRow(machine, {
      thisDevice: false,
      devicesAvailable: true,
      now,
    });
    const view: GrantDeviceView = {
      id: device.id,
      name: device.name,
      kind: device.kind,
      glyph: computerGlyph(machine),
      home: hostsDeployment(machine),
      status: { label: status.detail, tone: status.tone },
      line: summary.line,
      master,
      covered: master?.on ? coveredLine(wholeResource) : null,
      profiles,
      apps,
      screens,
      data,
    };
    // A device with nothing this connection may hold there is not listed.
    return master || profiles || apps || screens.length || data.length ? [view] : [];
  });

  const listedIds = new Set(machines.map(({ id }) => id));
  const knownIds = new Set(input.machines.map(({ id }) => id));
  const removed: GrantRemovedRow[] = [
    ...summaries.removed.map((covering) => ({
      key: `${covering.kind}:${covering.deviceId}`,
      label: coveringResourceLabel(covering, facts.devices),
      // Still on the list but not one a grant may name (a service, one still pairing): the
      // Home's refusal; gone from it altogether: removed.
      detail:
        knownIds.has(covering.deviceId) && !listedIds.has(covering.deviceId)
          ? agentWords("grant.refused.deviceUnavailable")
          : agentWords("grant.device.removed"),
      remove: () => toggleDraftResource(draft, covering, false),
    })),
    // All apps or a Guest browser on a phone: a phone holds neither.
    ...(grant.scope === "selected" ? grant.resources : [])
      .filter(isAgentGrantCoveringResource)
      .filter(
        (covering) =>
          covering.kind !== "device" &&
          facts.devices.find(({ id }) => id === covering.deviceId)?.kind === "phone",
      )
      .map((covering) => ({
        key: `${covering.kind}:${covering.deviceId}`,
        label: coveringResourceLabel(covering, facts.devices),
        detail: agentWords("grant.refused.deviceKind"),
        remove: () => toggleDraftResource(draft, covering, false),
      })),
  ];

  const placedRunners = new Set(facts.devices.map(({ selfRunnerId }) => selfRunnerId));
  const unplacedProfiles = offers("browser-profile")
    ? input.browser.profiles
        .filter(
          (profile) => profile.homeRunnerId === null || !placedRunners.has(profile.homeRunnerId),
        )
        .map((profile) => switchRow(profile.id, profile.resource, profile.name, profile.detail))
    : [];
  const unplacedData = offers("plugin")
    ? localOptions
        .filter((option) => option.deviceId === null || !listedIds.has(option.deviceId))
        .map((option) => levelRow(option, option.detail))
    : [];

  const defaultOpen =
    devices.length === 1
      ? [devices[0]!.id]
      : devices.filter((device) => device.home && device.kind === "computer").map(({ id }) => id);

  return {
    summary: grantSharedSummary(draft, facts, {
      profiles: input.browser.profiles.map(({ id, name }) => ({ id, name })),
    }),
    devices,
    defaultOpen,
    removed,
    unplaced:
      unplacedProfiles.length || unplacedData.length
        ? { profiles: unplacedProfiles, data: unplacedData }
        : null,
    accounts: offers("plugin")
      ? input.plugins === null || input.plugins.starting
        ? null
        : input.plugins.options
            .filter((option) => !option.local)
            .map((option) => levelRow(option, null))
      : null,
    accountsMore: input.plugins?.more ?? false,
    offersAccounts: offers("plugin"),
    browserHint:
      offers("browser-profile") && homes !== null && homes.length === 0
        ? agentWords("consent.edge.noBrowser.title")
        : null,
  };
}
