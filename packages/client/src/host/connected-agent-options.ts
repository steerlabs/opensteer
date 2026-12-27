import { AgentGrantResourceSchema, type AgentGrantResource } from "@opensteer/core";
import type { MachineSummary } from "@opensteer/protocol";
import { hostsDeployment } from "../computers/computers.js";
import type { AgentGrantDraft } from "./connected-agent-view.js";
import { agentWords } from "./connected-agents-copy.js";

import type { HostSnapshot } from "./client.js";
import { machineSelfRunnerId } from "./device-projection.js";

/** One existing browser profile an agent could be given, with the Device it lives on. */
export interface ProfileOption {
  readonly id: string;
  readonly name: string;
  readonly resource: Extract<AgentGrantResource, { kind: "browser-profile" }>;
  /** The Runner whose device is its home, where a device-first list shows it; null for none. */
  readonly homeRunnerId: string | null;
  /** Its Device and whether it is reachable now; null for a profile not opened anywhere yet. */
  readonly device: { readonly name: string; readonly online: boolean } | null;
  readonly detail: string;
}

/** A Device a new dedicated profile can be kept on. */
export interface AgentProfileHomeOption {
  readonly runnerId: string;
  readonly name: string;
  readonly online: boolean;
  readonly home: boolean;
}

export interface BrowserOptions {
  readonly profiles: readonly ProfileOption[];
  /**
   * Where a new profile can live. `null` means this Home doesn't say, and places a new
   * profile itself; an empty list means no Device can hold one.
   */
  readonly homes: readonly AgentProfileHomeOption[] | null;
  /** The Device a new dedicated profile defaults to, or null when the Home decides. */
  readonly defaultHome: string | null;
}

function deviceOf(
  runnerId: string | null,
  machines: readonly MachineSummary[],
): MachineSummary | null {
  if (runnerId === null) return null;
  return machines.find((machine) => machineSelfRunnerId(machine) === runnerId) ?? null;
}

/** Profiles and the Devices a new one may live on, from what the snapshot already holds. */
export function agentBrowserOptions(
  snapshot: Pick<HostSnapshot, "browserProfiles" | "browserProfileHomes" | "machines">,
): BrowserOptions {
  const profiles = snapshot.browserProfiles.flatMap((profile): ProfileOption[] => {
    const resource = AgentGrantResourceSchema.safeParse({
      kind: "browser-profile",
      profileId: profile.id,
    });
    if (!resource.success || resource.data.kind !== "browser-profile") return [];
    const machine = deviceOf(profile.homeRunnerId, snapshot.machines);
    const device = machine ? { name: machine.name, online: machine.status === "online" } : null;
    return [
      {
        id: profile.id,
        name: profile.name,
        resource: resource.data,
        homeRunnerId: profile.homeRunnerId,
        device,
        detail: device
          ? agentWords(
              device.online ? "consent.browser.device.online" : "consent.browser.device.offline",
              {
                device: device.name,
              },
            )
          : agentWords("consent.browser.device.unknown"),
      },
    ];
  });
  const listed = snapshot.browserProfileHomes;
  if (listed === undefined) return { profiles, homes: null, defaultHome: null };
  const homes = snapshot.machines.flatMap((machine): AgentProfileHomeOption[] => {
    const runnerId = machineSelfRunnerId(machine);
    return runnerId && listed.includes(runnerId)
      ? [
          {
            runnerId,
            name: machine.name,
            online: machine.status === "online",
            home: hostsDeployment(machine),
          },
        ]
      : [];
  });
  homes.sort((a, b) => Number(b.home) - Number(a.home) || Number(b.online) - Number(a.online));
  return { profiles, homes, defaultHome: homes[0]?.runnerId ?? null };
}

/**
 * What a consent starts from on every surface, until the person chooses: only a new dedicated
 * profile, or nothing where no Device can hold one.
 */
export function startingAgentDraft(
  browser: Pick<BrowserOptions, "homes" | "defaultHome">,
): AgentGrantDraft {
  return {
    scope: "selected",
    tasks: false,
    resources: [],
    newProfile:
      browser.homes === null || browser.homes.length > 0
        ? { homeRunnerId: browser.defaultHome }
        : null,
  };
}
