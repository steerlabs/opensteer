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

/** Count a covered profile unless its own computer is already named in this notice. */
export function agentAccessNames(
  grant: AgentGrant,
  profiles: readonly { name: string; deviceId: string | null }[],
  devices: readonly { id: string; name: string }[],
) {
  const named = new Set(devices.map((device) => device.id));
  const whole = new Set<string>(
    grant.scope === "selected"
      ? grant.resources.flatMap((row) =>
          row.kind === "device" && named.has(row.deviceId) ? [row.deviceId] : [],
        )
      : [],
  );
  return [
    ...profiles.filter((profile) => !profile.deviceId || !whole.has(profile.deviceId)),
    ...devices,
  ].map((row) => row.name);
}

const limit = 48;

/** The same name as the roster, with the boundary a name needs inside a sentence. */
export function agentAccessSentence(
  connection: Pick<
    AgentConnection,
    "label" | "clientName" | "identityAtConsent" | "verificationWithdrawnAt" | "grant"
  >,
  places: readonly string[],
): string {
  const identity = connection.identityAtConsent;
  const verified = identity?.kind === "verified" && !connection.verificationWithdrawnAt;
  const name = connectedAgentDisplayName(connection, verified ? identity.displayName : null);
  const who = verified ? outsideText(outsideName(name, limit)) : quotedName(name, limit);
  const [first, second] = places;
  if (connection.grant.scope === "everything") return `${who} can now use everything you allow`;
  if (first === undefined)
    return connection.grant.tasks ? `${who} can now use your tasks` : `${who} connected`;
  const more =
    places.length > 2
      ? ` and ${places.length - 1} more`
      : second !== undefined
        ? ` and ${quotedName(second, limit)}`
        : "";
  return `${who} can now use ${quotedName(first, limit)}${more}`;
}
