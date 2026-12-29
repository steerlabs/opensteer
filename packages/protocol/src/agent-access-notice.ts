import {
  agentGrantAccess,
  agentGrantBeyond,
  DeviceIdSchema,
  type AgentGrant,
  type DeviceId,
} from "@opensteer/core";
import { outsideName, outsideText } from "@opensteer/shared/outsideName";
import { gainsControl } from "./access.js";
import { quotedName } from "./command-review.js";
import { connectedAgentDisplayName, type AgentConnection } from "./agent-connections.js";

const empty = { scope: "selected", resources: [], tasks: false } as const;

/** What the grant adds, including profiles reached through a whole computer. */
export function agentAccessPlaces(held: AgentGrant, before?: AgentGrant) {
  const delta = agentGrantBeyond(held, before ?? empty);
  const devices = new Set<DeviceId>(delta.files.map((id) => DeviceIdSchema.parse(id)));
  const profiles = delta.resources.flatMap((row) => {
    if (row.kind === "browser-profile") return [row.profileId];
    if (row.kind === "plugin") return [];
    // A change of tools on a place already held matters only if the agent can now act.
    if (
      row.kind === "device-thing" &&
      before &&
      agentGrantAccess(before, row) &&
      !gainsControl(before, held, row)
    )
      return [];
    devices.add(row.deviceId);
    return [];
  });
  if (before && !delta.everything && !delta.tasks && !devices.size && !profiles.length) return null;
  return { devices: [...devices], profiles, tasks: delta.tasks };
}

type AccessPlace = string | { readonly ownBrowsers: number };

/** Count a covered profile unless its own computer is already named in this notice. */
export function agentAccessNames(
  grant: AgentGrant,
  profiles: readonly {
    name: string;
    deviceId: string | null;
    madeForConnectionId: string | null;
  }[],
  devices: readonly { id: string; name: string }[],
  connectionId: string,
): AccessPlace[] {
  const named = new Set(devices.map((device) => device.id));
  const whole = new Set<string>(
    grant.scope === "selected"
      ? grant.resources.flatMap((row) =>
          row.kind === "device" && named.has(row.deviceId) ? [row.deviceId] : [],
        )
      : [],
  );
  const shown = profiles.filter((profile) => !profile.deviceId || !whole.has(profile.deviceId));
  const others = shown.filter((profile) => profile.madeForConnectionId !== connectionId);
  const ownBrowsers = shown.length - others.length;
  const names: AccessPlace[] = [...others, ...devices].map((row) => row.name);
  if (ownBrowsers) names.unshift({ ownBrowsers });
  return names;
}

const agentNameLimit = 26;

function shortName(value: string, maximum: number) {
  const name = outsideName(value, value.length);
  return name.length > maximum ? `${outsideName(name, maximum - 1)}…` : name;
}

function placeName(place: AccessPlace, maximum = 48) {
  if (typeof place === "string") return quotedName(shortName(place, maximum), maximum);
  return place.ownBrowsers === 1 ? "its own browser" : "its own browsers";
}

/** The same name as the roster, with the boundary a name needs inside a sentence. */
export function agentAccessSentence(
  connection: Pick<
    AgentConnection,
    "label" | "clientName" | "identityAtConsent" | "verificationWithdrawnAt" | "grant"
  >,
  places: readonly AccessPlace[],
  main?: string | null,
): string {
  const identity = connection.identityAtConsent;
  const verified = identity?.kind === "verified" && !connection.verificationWithdrawnAt;
  const name = shortName(
    connectedAgentDisplayName(connection, verified ? identity.displayName : null),
    agentNameLimit,
  );
  const who = verified ? outsideText(name) : quotedName(name, agentNameLimit);
  const [first, second] = places;
  if (connection.grant.scope === "everything")
    return `${who} can now use everything you allow, except browsers made for other agents`;
  if (connection.grant.tasks && main !== null) {
    const computer = main ? placeName(main, 26) : "the main computer";
    const tasks = `run tasks with files and commands on ${computer}`;
    if (first === undefined) return `${who} can now ${tasks}`;
    const use = `${who} can now use ${placeName(first, 26)}`;
    if (typeof first !== "string" && second !== undefined && places.length === 2)
      return `${use} and ${placeName(second, 26)}, and ${tasks}`;
    const more = places.length > 1 ? ` and ${places.length - 1} more,` : "";
    return `${use}${more} and ${tasks}`;
  }
  if (first === undefined) return `${who} connected`;
  const more =
    places.length > 2
      ? ` and ${places.length - 1} more`
      : second !== undefined
        ? ` and ${placeName(second)}`
        : "";
  return `${who} can now use ${placeName(first)}${more}`;
}
