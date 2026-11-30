import {
  agentGrantPluginTargetKey,
  isAgentGrantCoveringResource,
  type AgentGrant,
  type AgentGrantCoveringResource,
  type AgentGrantPluginTarget,
  type AgentGrantResource,
} from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { agentWords } from "./connected-agents-copy.js";
import { machineSelfRunnerId } from "./device-projection.js";

/**
 * What the screens show of a grant's covering resources (`device`, `device-apps`,
 * `guest-browser`): their names, which named things one covers, and what a grant holds on each
 * device. The Home decides coverage (`agentGrantAccess`, `grantCoverage`); these read the same rule
 * over the facts a client already has (its device list and profiles), and only to show it.
 */

/** One of the person's devices, as a client reads it for a grant. */
export interface GrantDevice {
  readonly id: string;
  readonly name: string;
  /** A computer holds profiles, apps and a Guest browser; a phone, its screen and its data. */
  readonly kind: "computer" | "phone";
  /** The Runner that is this device's own: a profile whose home it is lives here. */
  readonly selfRunnerId: string | null;
}

/** The person's devices from the snapshot's device list. */
export function grantDevices(machines: readonly MachineSummary[]): readonly GrantDevice[] {
  return machines.map((machine) => ({
    id: machine.id,
    name: machine.name,
    kind: machine.kind === "phone" || machine.kind === "agent-phone" ? "phone" : "computer",
    selfRunnerId: machineSelfRunnerId(machine),
  }));
}

/**
 * Something a grant can hold by name, with the device it is on as the client knows it: a profile
 * by its home Runner (never where it is open now), an app or phone screen by its approval's
 * device, a data account or local server by its device, a Guest browser by its computer.
 */
export type CoverableThing =
  | {
      readonly kind: "browser-profile";
      readonly profileId: string;
      readonly homeRunnerId: string | null;
    }
  | {
      readonly kind: "computer-app";
      readonly approvalId: string;
      readonly deviceId: string;
      readonly app: "mac-app" | "phone-screen";
    }
  | {
      readonly kind: "plugin";
      readonly target: AgentGrantPluginTarget;
      /** Its device for a data account or local server; null for an installed plugin. */
      readonly deviceId: string | null;
    }
  | { readonly kind: "guest-browser"; readonly deviceId: string };

/** The device a thing is on, by the facts in hand; null when it is on none the client knows. */
function thingDevice(thing: CoverableThing, devices: readonly GrantDevice[]): string | null {
  if (thing.kind === "browser-profile")
    return thing.homeRunnerId === null
      ? null
      : (devices.find(({ selfRunnerId }) => selfRunnerId === thing.homeRunnerId)?.id ?? null);
  return thing.deviceId;
}

/** Whether one covering resource covers a thing, by the Home's rule. */
export function coveringCovers(
  covering: AgentGrantCoveringResource,
  thing: CoverableThing,
  devices: readonly GrantDevice[],
): boolean {
  const device = devices.find(({ id }) => id === covering.deviceId);
  if (!device || thingDevice(thing, devices) !== covering.deviceId) return false;
  switch (covering.kind) {
    case "device":
      return (
        thing.kind !== "plugin" ||
        thing.target.kind === "device-account" ||
        thing.target.kind === "local-server"
      );
    case "device-apps":
      return thing.kind === "computer-app" && thing.app === "mac-app" && device.kind === "computer";
    case "guest-browser":
      return thing.kind === "guest-browser";
  }
}

/** The covering resource of a grant that covers a thing, the widest first; null when none does. */
export function grantCoveringFor(
  grant: AgentGrant,
  thing: CoverableThing,
  devices: readonly GrantDevice[],
): AgentGrantCoveringResource | null {
  if (grant.scope === "everything") return null;
  const order = { device: 0, "device-apps": 1, "guest-browser": 1 } as const;
  return (
    grant.resources
      .filter(isAgentGrantCoveringResource)
      .filter((covering) => coveringCovers(covering, thing, devices))
      .sort((left, right) => order[left.kind] - order[right.kind])[0] ?? null
  );
}

/** What a named resource of a grant is, as a coverable thing, from the facts in hand. */
export function namedThing(
  resource: AgentGrantResource,
  facts: {
    readonly profileHomes: ReadonlyMap<string, string | null>;
    /** By `agentGrantPluginTargetKey`: the device of a data account or a local server. */
    readonly pluginDevices: ReadonlyMap<string, string | null>;
  },
): CoverableThing | null {
  switch (resource.kind) {
    case "browser-profile":
      return {
        kind: "browser-profile",
        profileId: resource.profileId,
        homeRunnerId: facts.profileHomes.get(resource.profileId) ?? null,
      };
    case "computer-app":
      return {
        kind: "computer-app",
        approvalId: resource.approvalId,
        deviceId: resource.deviceId,
        app: resource.app.kind,
      };
    case "plugin":
      return {
        kind: "plugin",
        target: resource.target,
        deviceId: facts.pluginDevices.get(agentGrantPluginTargetKey(resource.target)) ?? null,
      };
    case "chrome-tabs":
    case "device":
    case "device-apps":
    case "guest-browser":
      return null;
  }
}

/**
 * The named resources of a grant one covering resource covers: what stays in force by name if
 * that covering resource is taken away, and what a screen marks as already included.
 */
export function namedResourcesCovered(
  grant: AgentGrant,
  covering: AgentGrantCoveringResource,
  facts: Parameters<typeof namedThing>[1] & { readonly devices: readonly GrantDevice[] },
): readonly AgentGrantResource[] {
  if (grant.scope === "everything") return [];
  return grant.resources.filter((resource) => {
    if (resource.kind === "guest-browser")
      return covering.kind === "device" && covering.deviceId === resource.deviceId;
    if (resource.kind === "device-apps")
      return covering.kind === "device" && covering.deviceId === resource.deviceId;
    const thing = namedThing(resource, facts);
    return thing !== null && coveringCovers(covering, thing, facts.devices);
  });
}

/**
 * A covering resource's name: "Everything on Work Mac"; on a device not in the list, a removed
 * one; with no device list in hand (null), just "a device".
 */
export function coveringResourceLabel(
  covering: AgentGrantCoveringResource,
  devices: readonly GrantDevice[] | null,
): string {
  const device =
    devices === null
      ? agentWords("grant.someDevice")
      : (devices.find(({ id }) => id === covering.deviceId)?.name ??
        agentWords("grant.removedDevice"));
  return agentWords(
    covering.kind === "device"
      ? "grant.device"
      : covering.kind === "device-apps"
        ? "grant.deviceApps"
        : "grant.guestBrowser",
    { device },
  );
}

/** What a grant holds on one device, for that device's row. */
export interface DeviceGrantSummary {
  readonly device: GrantDevice;
  /** Everything there: the grant is `everything`, or holds the whole device. */
  readonly whole: boolean;
  /** Every Mac app approved there, now or later (`device-apps`, or the whole device). */
  readonly allApps: boolean;
  /** Its Guest browser (`guest-browser`, or the whole computer). */
  readonly guestBrowser: boolean;
  /** Named things on it the grant holds by name, whether or not a covering resource also does. */
  readonly named: readonly AgentGrantResource[];
  /** The covering resources that name it. */
  readonly covering: readonly AgentGrantCoveringResource[];
  /** The few words its row shows: the widest covering name, else how many things by name. */
  readonly line: string | null;
}

/**
 * What a grant holds on each of the person's devices, in their list's order, and the covering
 * resources it names whose device is gone (each grants nothing: the Home leaves it out).
 */
export function deviceGrantSummaries(
  grant: AgentGrant,
  facts: Parameters<typeof namedThing>[1] & { readonly devices: readonly GrantDevice[] },
): {
  readonly devices: readonly DeviceGrantSummary[];
  readonly removed: readonly AgentGrantCoveringResource[];
} {
  const { devices } = facts;
  const resources = grant.scope === "everything" ? [] : grant.resources;
  const covering = resources.filter(isAgentGrantCoveringResource);
  return {
    devices: devices.map((device) => {
      const here = covering.filter(({ deviceId }) => deviceId === device.id);
      const whole = grant.scope === "everything" || here.some(({ kind }) => kind === "device");
      const computer = device.kind === "computer";
      const allApps = computer && (whole || here.some(({ kind }) => kind === "device-apps"));
      const guestBrowser = computer && (whole || here.some(({ kind }) => kind === "guest-browser"));
      const named = resources.filter((resource) => {
        if (isAgentGrantCoveringResource(resource)) return false;
        const thing = namedThing(resource, facts);
        return thing !== null && thingDevice(thing, devices) === device.id;
      });
      const widest =
        here.find(({ kind }) => kind === "device") ??
        here.find(({ kind }) => kind === "device-apps") ??
        here[0];
      const line =
        grant.scope === "everything"
          ? agentWords("agents.row.everything")
          : widest
            ? coveringResourceLabel(widest, devices)
            : named.length === 1
              ? agentWords("grant.device.oneThing")
              : named.length
                ? agentWords("grant.device.things", { count: named.length })
                : null;
      return { device, whole, allApps, guestBrowser, named, covering: here, line };
    }),
    removed: covering.filter(({ deviceId }) => !devices.some(({ id }) => id === deviceId)),
  };
}
