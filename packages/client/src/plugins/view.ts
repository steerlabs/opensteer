import {
  devicePermissionLabel,
  DeviceIdSchema,
  permissionIsOff,
  type AppHostedView,
  type DeviceId,
  type MacPluginApp,
  type MacPluginPermission,
} from "@opensteer/core";
import {
  pluginMark,
  type InstalledPluginView,
  type MachineSummary,
  type PluginCatalogEntryView,
  type PluginInstallationView,
  type PluginPlatform,
  type PluginRequirementTarget,
  type PluginServerView,
  type PluginSummaryView,
  type PluginVersionView,
} from "@opensteer/protocol";
import { accessCopy, accessList } from "../access/copy.js";
import { computerPresence, isServerMachine } from "../computers/computers.js";
import { offInMacos, turnOnLabel } from "../host/device-permissions.js";

/**
 * A plugin as every client shows it. It answers four questions, always in this order: what it is,
 * whether it works, what it needs from the person, and how it goes away.
 */

export type PluginTone = "ok" | "attention" | "muted" | "error";

/** What a need's button does. */
export type PluginNeedAction =
  | { readonly kind: "account"; readonly target: PluginRequirementTarget }
  | {
      readonly kind: "permissions";
      readonly app: MacPluginApp;
      readonly permissions: readonly MacPluginPermission[];
    }
  | { readonly kind: "computer" }
  | { readonly kind: "start"; readonly deviceId: DeviceId }
  | { readonly kind: "update" };

/** One thing only the person can do for a plugin. */
export interface PluginNeed {
  readonly key: string;
  /** In a list, where it stands alone. */
  readonly short: string;
  readonly title: string;
  readonly detail: string | null;
  /** Null where it is done somewhere else, which `detail` says. */
  readonly action: (PluginNeedAction & { readonly label: string }) | null;
  /** The plugin does not work, or not everywhere, until it is done. */
  readonly blocks: boolean;
}

export interface PluginView {
  /** The mark it wears where it has no image of its own, as `integrationMark` names it. */
  readonly icon: string;
  readonly title: string;
  readonly description: string | null;
  /** Where it came from and where it runs. */
  readonly facts: readonly string[];
  readonly state: { readonly label: string; readonly tone: PluginTone };
  /** Something to know that asks nothing of the person: an update that could not be installed. */
  readonly note: string | null;
  readonly needs: readonly PluginNeed[];
  /** What its row says at the end: the first thing it needs, else how it is. */
  readonly summary: { readonly label: string; readonly tone: PluginTone };
}

/** The computers the person set to No access, where no plugin works whatever else is chosen. */
export function computersOff(
  machines: readonly Pick<MachineSummary, "id" | "access">[],
): ReadonlySet<string> {
  return new Set(machines.filter(({ access }) => access?.policy.use === false).map(({ id }) => id));
}

interface PluginViewer {
  /** The computer the person is at, when Opensteer runs on it. */
  readonly hereId?: string | null;
  readonly off?: ReturnType<typeof computersOff>;
  /** The one computer whose plugins are listed: it is shown as it is there. */
  readonly deviceId?: string | undefined;
}

export function pluginView(
  summary: PluginSummaryView,
  { hereId = null, off = new Set(), deviceId }: PluginViewer = {},
): PluginView {
  const { server } = summary;
  const plugin =
    server && deviceId
      ? {
          ...summary,
          server: {
            ...server,
            installations: server.installations.filter((place) => place.deviceId === deviceId),
          },
        }
      : summary;
  const needs = pluginNeeds(plugin, hereId, off);
  const state = pluginState(plugin, needs, off);
  const first = needs[0];
  return {
    icon: pluginMark(plugin),
    title: plugin.name,
    description: plugin.description,
    facts: [pluginOriginText(plugin), pluginPlaceText(plugin)],
    state,
    note: failedUpdate(plugin),
    needs,
    summary:
      first && plugin.decision !== "refuse"
        ? {
            label: first.short,
            tone: state.tone === "error" ? "error" : "attention",
          }
        : state,
  };
}

/** The computers still on another version than the chosen one, by why. */
function latePlaces({ chosenVersion, server }: PluginSummaryView) {
  const late = (server?.installations ?? []).filter(({ version }) => version !== chosenVersion);
  const coming = late.filter(({ refusal }) => refusal?.version !== chosenVersion);
  return {
    refused: late.filter(({ refusal }) => refusal?.version === chosenVersion),
    away: coming.filter(({ state }) => state === "offline"),
    installing: coming.filter(({ state }) => state !== "offline"),
  };
}

/** A version that could not be installed, and the one that goes on working. */
function failedUpdate(plugin: PluginSummaryView): string | null {
  if (plugin.version === null) return null;
  if (plugin.update === "failed")
    return `The newest version couldn’t be installed. Version ${plugin.version} keeps working.`;
  const { refused } = latePlaces(plugin);
  const [first] = refused;
  if (!first) return null;
  const kept = refused.every(({ version }) => version === first.version)
    ? `Version ${first.version}`
    : "The version there";
  return `Version ${plugin.chosenVersion} couldn’t be installed on ${names(refused)}. ${kept} keeps working.`;
}

/** A cloud copy has its own data. Older Homes only identify a server by its local kind. */
export function pluginCloudView(plugin: Pick<PluginSummaryView, "server">, hosted: AppHostedView) {
  const server = hosted.kind ? hosted.kind === "server" : plugin.server?.kind === "start";
  const saved = hosted.persistentData || Boolean(hosted.releases?.hasVolume);
  const clearsData = server && !hosted.persistentData;
  const files = hosted.persistentData
    ? "Only files in the cloud server’s ./data folder use persistent storage."
    : clearsData
      ? "An update can clear files saved on this cloud server."
      : null;
  const storage =
    saved && !hosted.persistentData
      ? [
          "The saved disk is detached and may still incur storage charges. Publishing with persistent storage reconnects it.",
          files,
        ]
          .filter(Boolean)
          .join(" ")
      : files;
  const onUpdate = hosted.persistentData
    ? `${files} Publishing without persistent storage can detach the disk and make those files unavailable.`
    : files;
  return { server, saved, clearsData, storage, onUpdate };
}

function versionChange(
  plugin: PluginSummaryView,
  version: number,
  hosted: AppHostedView | null,
  sharingMayChange: boolean,
) {
  const local = `Choosing version ${version} of ${plugin.name} keeps your local data.`;
  if (!plugin.shared && !sharingMayChange) return local;
  const live = plugin.shared && hosted?.live?.sourceVersion === version;
  if (plugin.shared && !live && !hosted?.operation && hosted?.failure?.sourceVersion === version)
    return `${local} This version didn’t publish. To update the link after switching, choose Try again under Sharing.`;
  // Only the active version reports whether it has a page. A saved version might not be shareable.
  const condition = sharingMayChange ? "If sharing is on when you switch, " : "";
  const shared = live
    ? "Anyone with the link already sees this version."
    : `${condition}Opensteer can automatically publish shareable pages to anyone with the link. The link may keep showing the previous page.`;
  if (live && !hosted?.operation) return `${local} ${shared}`;
  return [
    local,
    shared,
    hosted?.operation && "A preview or update is in progress.",
    hosted && pluginCloudView(plugin, hosted).onUpdate,
  ]
    .filter(Boolean)
    .join(" ");
}

/** A version in the list of them: what is said of it, and what may be chosen there. */
export function pluginVersionView(
  plugin: PluginSummaryView,
  { active, version }: Pick<PluginVersionView, "active" | "version">,
  hosted: AppHostedView | null = null,
  { sharingMayChange = false }: { readonly sharingMayChange?: boolean } = {},
): {
  readonly note: string | null;
  /** `confirm`: what is said before it is done; null where one press does it. */
  readonly choice: { readonly label: string; readonly confirm: string | null } | null;
} {
  const refused = (plugin.server?.installations ?? []).filter(
    (place) => place.version !== version && place.refusal?.version === version,
  );
  const note = refused.length ? `Couldn’t be installed on ${names(refused)}` : null;
  // The Home lets nothing of it run, so no version of it can be chosen.
  if (plugin.refused) return { note, choice: null };
  if (version !== plugin.chosenVersion)
    return {
      note,
      choice: active
        ? // Another is chosen that a computer does not have yet: this undoes that choice.
          { label: "Keep this version", confirm: `${plugin.name} stays on version ${version}.` }
        : {
            label: "Use this version",
            confirm: versionChange(plugin, version, hosted, sharingMayChange),
          },
    };
  // Chosen already, it can only be tried again where it could not be installed.
  if (note)
    return {
      note,
      choice: refused.some(({ state }) => state !== "offline")
        ? { label: "Try again", confirm: null }
        : null,
    };
  const { away, installing } = latePlaces(plugin);
  return {
    note: away.length ? `Waiting for ${names(away)}` : installing.length ? "Installing…" : null,
    choice: null,
  };
}

/** A Mac that has been away since the plugin was put on it: nothing is known of it there yet. */
const neverSeen = ({ permissions, state }: PluginInstallationView) =>
  state === "offline" &&
  permissions.length > 0 &&
  permissions.every((permission) => permission.state === "unknown");

function pluginState(
  plugin: PluginSummaryView,
  needs: readonly PluginNeed[],
  off: ReadonlySet<string>,
): PluginView["state"] {
  // The Home lets nothing of it run, whatever else is so of it.
  if (plugin.refused) return { label: plugin.refused, tone: "muted" };
  if (plugin.version === null) return { label: "Not working", tone: "error" };
  const { server } = plugin;
  if (
    server?.installations.length &&
    server.installations.every((place) => off.has(place.deviceId))
  )
    return { label: accessCopy.preset.none, tone: "muted" };
  if (plugin.decision === "refuse") return { label: "Off", tone: "muted" };
  if (
    plugin.accounts.some(({ readiness }) => readiness !== "usable") ||
    server?.installations.length === 0
  )
    return { label: "Not set up", tone: "attention" };
  if (!server) return { label: "Working", tone: "ok" };
  const places = server.installations.filter((place) => !off.has(place.deviceId));
  const works = places.filter(
    (place) => place.state === "running" && !pluginPermissionsOff(place).length,
  );
  if (works.length)
    return needs.some(({ blocks }) => blocks) ||
      places.length < server.installations.length ||
      places.some(neverSeen)
      ? { label: `Working on ${names(works)}`, tone: "ok" }
      : { label: "Working", tone: "ok" };
  if (places.some((place) => pluginPermissionsOff(place).length))
    return { label: offInMacos, tone: "attention" };
  if (places.some(({ state }) => state === "failed"))
    return { label: "Not working", tone: "error" };
  if (places.every(neverSeen)) return { label: `Waiting for ${names(places)}`, tone: "muted" };
  return places.every(({ state }) => state === "offline")
    ? { label: `${names(places)} ${places.length === 1 ? "is" : "are"} offline`, tone: "muted" }
    : { label: "Stopped", tone: "muted" };
}

function pluginNeeds(
  plugin: PluginSummaryView,
  hereId: string | null,
  off: ReadonlySet<string>,
): readonly PluginNeed[] {
  const { id: pluginId, server } = plugin;
  // Nothing the person does would make it run, and the Home refuses what would start it.
  if (plugin.refused) return [];
  if (plugin.version === null)
    return [
      {
        key: "build",
        short: "Not working",
        title: "It didn’t build",
        detail: "Ask your agent to fix it.",
        action: null,
        blocks: true,
      },
    ];
  const needs: PluginNeed[] = [];
  if (server?.installations.length === 0)
    needs.push({
      key: "computer",
      short: "Choose a computer",
      title: `Choose which ${platformNoun(server.platforms)} it runs on`,
      detail: null,
      action: { kind: "computer", label: "Choose" },
      blocks: true,
    });
  for (const { requirement, scope, providerName, readiness } of plugin.accounts) {
    if (readiness === "usable") continue;
    const changed = readiness === "consent-needs-review";
    needs.push({
      key: `account:${scope}:${requirement}`,
      // Its saved account is linked again as it is; nothing is signed in to.
      short: changed ? "Allow again" : "Connect an account",
      title: changed ? `Allow ${providerName} again` : `Connect your ${providerName} account`,
      detail: changed
        ? "This version asks for something new, so it waits for you. To go back, choose another one under Versions."
        : null,
      action: {
        kind: "account",
        target: { pluginId, requirement, scope },
        label: changed ? "Allow" : "Connect",
      },
      blocks: true,
    });
  }
  for (const place of server?.installations ?? []) {
    if (off.has(place.deviceId)) continue;
    const permissions = pluginPermissionsOff(place);
    if (server?.app && permissions.length) {
      const here = place.deviceId === hereId;
      needs.push({
        key: `permissions:${place.deviceId}`,
        short: offInMacos,
        title: here ? offInMacos : `${offInMacos} on ${place.name}`,
        detail: here
          ? `Allow ${accessList(permissions.map(devicePermissionLabel))} for ${server.app.name}.`
          : `On ${place.name}, open Opensteer, go to Settings › Plugins › ${plugin.name} and press ${turnOnLabel}.`,
        action: here
          ? { kind: "permissions", app: server.app, permissions, label: turnOnLabel }
          : null,
        blocks: true,
      });
    }
    if (place.state === "failed")
      needs.push({
        key: `failed:${place.deviceId}`,
        short: `Not working on ${place.name}`,
        title: `It isn’t working on ${place.name}`,
        detail: place.lastError,
        action: server?.app
          ? null
          : { kind: "start", deviceId: place.deviceId, label: "Start again" },
        blocks: true,
      });
  }
  if (plugin.update === "sign-in")
    needs.push({
      key: "update",
      short: "Update asks for something new",
      title: "The new version asks for something new",
      detail: `Once updated, ${plugin.name} doesn’t work until you’ve allowed it.`,
      action: { kind: "update", label: "Update" },
      blocks: false,
    });
  if (plugin.update === "available")
    needs.push({
      key: "update",
      short: "Update available",
      title: "Update available",
      detail:
        plugin.author === "agent"
          ? "An agent changed this plugin, so it doesn’t update by itself. Updating replaces the changes."
          : "You went back to an earlier version, so it doesn’t update by itself.",
      action: { kind: "update", label: "Update" },
      blocks: false,
    });
  return needs;
}

/** What macOS still keeps from it on one Mac. */
export function pluginPermissionsOff(
  place: PluginInstallationView,
): readonly MacPluginPermission[] {
  return place.permissions.flatMap(({ permission, state }) =>
    permissionIsOff(state) ? [permission] : [],
  );
}

const names = (places: readonly { readonly name: string }[]) =>
  accessList(places.map(({ name }) => name));

function pluginOriginText({ origin, author }: PluginSummaryView): string {
  if (origin.kind === "catalog")
    return author === "agent" ? "From the catalog, changed by an agent" : "From the catalog";
  if (origin.kind === "agent") return "Made by an agent";
  return origin.url ? `Made from ${siteOf(origin.url)}` : "Made from an address";
}

function siteOf(url: string): string {
  return /^https?:\/\/([^/?#]+)/iu.exec(url)?.[1] ?? url;
}

function pluginPlaceText({ server }: PluginSummaryView): string {
  if (!server) return "Runs in Opensteer";
  return server.installations.length
    ? `Runs on ${names(server.installations)}`
    : "Not on a computer";
}

/** "Mac", or "computer" where it runs on other systems too. */
function platformNoun(platforms: readonly PluginPlatform[] | null): string {
  return platforms?.length === 1 && platforms[0] === "macos" ? "Mac" : "computer";
}

type PluginComputers = readonly Pick<MachineSummary, "id" | "status">[];

/** A stopped installation still reads "stopped" when its computer goes offline. */
function pluginDataRemoval(
  places: readonly PluginInstallationView[],
  machines: PluginComputers,
  kind: PluginServerView["kind"] | undefined,
) {
  // The current version may no longer list computers used by other versions.
  if (!places.length)
    return "Opensteer may delete any data it managed for other versions on any computer. Files on offline computers may remain even after they reconnect.";
  // Removal includes data from other versions, even if the current server runs independently.
  const deletion =
    kind === "attach"
      ? "Opensteer may delete any data it managed for other versions. It leaves the server’s own files alone."
      : "Opensteer tries to delete the plugin data it manages.";
  const away = places.filter(
    ({ state, deviceId }) =>
      state === "offline" ||
      machines.some(({ id, status }) => id === deviceId && status === "offline"),
  );
  if (!away.length) return deletion;
  const reconnect = away.length === 1 ? "it reconnects" : "they reconnect";
  return `${deletion} Files on ${names(away)} may remain even after ${reconnect}.`;
}

/** What removing a plugin does, the thing the person would miss most first. */
export function pluginRemoval(
  plugin: Pick<InstalledPluginView, "plugin" | "hosted">,
  machines: PluginComputers = [],
) {
  const { name, server, accounts } = plugin.plugin;
  const places = server?.installations ?? [];
  return {
    label: `Remove ${name}`,
    title: places.length ? `Remove ${name} from every computer?` : `Remove ${name}?`,
    lines: [
      places.some(({ channel }) => channel === "imessage")
        ? "Texting Opensteer through iMessage stops."
        : null,
      places.length
        ? `Opensteer forgets this plugin’s settings on ${names(places)}.`
        : "What you chose for it is forgotten.",
      "Removal can delete data this plugin saved in Opensteer.",
      pluginDataRemoval(places, machines, server?.kind),
      `If you add it again, it starts with everything ${places.length ? `its ${platformNoun(server?.platforms ?? null)} allows` : "allowed"}${server?.app ? ", and macOS may ask again" : ""}.`,
      plugin.hosted
        ? "Opensteer requests deletion of the cloud copy and its saved data. Any share links may still work until deletion finishes."
        : null,
      accounts.length ? "The accounts you connected stay saved." : null,
    ].filter((line) => line !== null),
    confirm: "Remove",
  };
}

/** The same, for one of the computers it is on. */
export function pluginComputerRemoval(
  name: string,
  place: PluginInstallationView,
  machines: PluginComputers = [],
  kind?: PluginServerView["kind"],
) {
  return {
    title: `Remove ${name} from ${place.name}?`,
    lines: [
      place.channel === "imessage"
        ? `Texting Opensteer through iMessage stops, because it runs on ${place.name}.`
        : null,
      pluginDataRemoval([place], machines, kind),
      `What you chose for it there is forgotten${place.permissions.length ? ", and macOS may ask again if you add it back" : ""}. It stays on your other computers.`,
    ].filter((line) => line !== null),
    confirm: "Remove",
  };
}

/** Where a note that macOS asks for each plugin on its own is remembered as read, on this device. */
export const macAppsNoteKey = (deploymentId: string) =>
  `opensteer.mac-apps-note.v1.${deploymentId}`;

export interface MacAppsNote {
  readonly text: string;
  /** The first one to turn on, where the person is at the Mac that asks. */
  readonly turnOn: {
    readonly name: string;
    readonly app: MacPluginApp;
    readonly permissions: readonly MacPluginPermission[];
  } | null;
}

/**
 * Why plugins that need a Mac's permission are off on it: each is an app of its own, so what
 * Opensteer had before is not theirs. Said once, for those on the Mac the person is at, else for
 * those on their other Macs. Null when none is off.
 */
export function macAppsNote(
  plugins: readonly PluginSummaryView[],
  { hereId = null, off = new Set(), deviceId }: PluginViewer = {},
): MacAppsNote | null {
  const waiting = plugins.flatMap(({ decision, name, refused, server }) =>
    refused || decision === "refuse" || !server?.app
      ? []
      : server.installations.flatMap((place) => {
          const permissions = pluginPermissionsOff(place);
          return permissions.length &&
            !off.has(place.deviceId) &&
            (!deviceId || place.deviceId === deviceId)
            ? [{ name, app: server.app!, permissions, place }]
            : [];
        }),
  );
  const here = waiting.filter(({ place }) => place.deviceId === hereId);
  const shown = here.length ? here : waiting;
  const [first] = shown;
  if (!first) return null;
  const which = [...new Set(shown.map(({ name }) => name))];
  const why =
    which.length > 1
      ? `${accessList(which)} are small apps of their own, so macOS asks for each one.`
      : `${first.name} is a small app of its own, so macOS asks for it.`;
  if (here.length) return { text: why, turnOn: first };
  const macs = accessList([...new Set(shown.map(({ place }) => place.name))]);
  return {
    text: `${why} On ${macs}, open Opensteer, go to Settings › Plugins and press ${turnOnLabel}.`,
    turnOn: null,
  };
}

type PluginPlace = {
  readonly deviceId: DeviceId;
  readonly name: string;
  /** While it is away, how it is, as Devices says it. */
  readonly away: string | null;
};

/** The computers a plugin made for these systems can go on: the one the person is at first, and
 * those that are away last. */
export function pluginPlaces(
  platforms: readonly PluginPlatform[] | null,
  machines: readonly Pick<MachineSummary, "id" | "name" | "kind" | "device" | "status">[],
  hereId: string | null,
): readonly PluginPlace[] {
  const rank = ({ id, kind, status }: (typeof machines)[number]) =>
    (id === hereId ? 0 : kind === "home" ? 1 : 2) + (status === "offline" ? 3 : 0);
  return machines
    .filter(({ device }) => {
      const platform = platforms?.find((each) => each === device?.platform);
      return platforms === null ? device?.form !== "phone" : platform !== undefined;
    })
    .sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
    .flatMap((machine) => {
      const deviceId = DeviceIdSchema.safeParse(machine.id);
      const away = computerPresence({ awake: false, alwaysOn: isServerMachine(machine) });
      return deviceId.success
        ? [
            {
              deviceId: deviceId.data,
              name: machine.name,
              away: machine.status === "offline" ? away : null,
            },
          ]
        : [];
    });
}

/** What the catalog says of a plugin before it is installed. */
export function pluginInstallView(
  entry: PluginCatalogEntryView,
  machines: Parameters<typeof pluginPlaces>[1],
  hereId: string | null,
) {
  const { runsOn } = entry;
  const noun = platformNoun(runsOn?.platforms ?? null);
  const places = runsOn ? pluginPlaces(runsOn.platforms, machines, hereId) : [];
  return {
    title: `Install ${entry.name}?`,
    /** On its row, before anything is pressed. */
    needs: runsOn ? `Needs a ${noun}` : null,
    lines: [
      runsOn
        ? `Runs on ${places.length > 1 ? `the ${noun} you choose` : `your ${noun}`}. ${downloadSize(runsOn.downloadBytes)} to download.`
        : "Runs in Opensteer, apart from your files and apps.",
      runsOn?.permissions.length
        ? `Needs your OK in macOS for ${accessList(runsOn.permissions.map(devicePermissionLabel))}.`
        : null,
      entry.auth.length ? "You connect an account next." : null,
    ].filter((line) => line !== null),
    /** Where it can go; more than one is a choice. */
    places,
    /** Why it can't be installed yet. */
    blocked: runsOn && !places.length ? `Add a ${noun} in Devices first.` : null,
  };
}

function downloadSize(bytes: number): string {
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}
