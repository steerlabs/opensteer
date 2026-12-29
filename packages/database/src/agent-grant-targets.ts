import {
  agentGrantAccess,
  excludedBrowsers,
  noBrowserSessionId,
  type ContentPart,
  type UserId,
  type AgentGrant,
  type ResourceAccessLevel,
} from "@opensteer/core";
import type { Kysely } from "kysely";
import { pageTabProfiles } from "./browser-session-store.js";
import { decideDeviceThing, readDeviceRulebook } from "./device-things.js";
import { coveredPluginServers } from "./resource-access.js";
import type { DatabaseSchema } from "./schema.js";

/** Resolve a Runner transport's provider ID to its plugin before applying the grant. */
export function runnerTransportGrantAccess(
  grant: AgentGrant,
  serverId: string,
): ResourceAccessLevel | null {
  if (grant.scope === "everything") return "read-write";
  const plugin = coveredPluginServers(grant).find(({ transportId }) => transportId === serverId);
  return plugin?.access ?? null;
}

/** What stands in for a place the grant does not reach, so the agent knows one was left out. */
export const ungrantedPlaceText =
  "[A place outside what this connected agent may use was left out.]";

/** Resolve the places in a dispatch together, including apps that have no saved rule. */
export async function grantedContent(
  database: Kysely<DatabaseSchema>,
  owner: UserId,
  grant: AgentGrant,
  parts: readonly ContentPart[],
): Promise<(part: ContentPart) => ContentPart> {
  if (grant.scope === "everything" && !grant[excludedBrowsers]) return (part) => part;
  const included = parts.flatMap((part) => (part.type === "browser-page" ? [part] : []));
  const sessions = new Set(included.map(({ sessionId }) => sessionId));
  // A page in no session is named by its tab.
  const alone = included.filter(({ sessionId }) => sessionId === noBrowserSessionId);
  const [book, pages, tabs] = await Promise.all([
    grant.scope === "selected" &&
    parts.some(({ type }) => type === "computer-app" || type === "phone")
      ? readDeviceRulebook(database, owner)
      : undefined,
    sessions.size
      ? database
          .selectFrom("browserSessions")
          .select(["id", "profileId"])
          .where("id", "in", [...sessions])
          .execute()
      : [],
    pageTabProfiles(
      database,
      alone.map(({ tabId }) => tabId),
    ),
  ]);
  const profiles = new Map(pages.map(({ id, profileId }) => [id, profileId]));
  const hidden: ContentPart = { type: "text", text: ungrantedPlaceText };
  return (part) => {
    if (part.type === "browser-page") {
      const profileId =
        part.sessionId === noBrowserSessionId ? tabs.get(part.tabId) : profiles.get(part.sessionId);
      if (profileId === null && grant.scope === "everything") return part;
      return profileId && agentGrantAccess(grant, { kind: "browser-profile", profileId })
        ? part
        : hidden;
    }
    if (grant.scope === "everything" || (part.type !== "computer-app" && part.type !== "phone"))
      return part;
    const subject =
      part.type === "phone"
        ? book?.thing(part.machineId, "screen")
        : book?.app(part.machineId, part.app);
    return subject && decideDeviceThing(subject, grant).answer === "allow" ? part : hidden;
  };
}
