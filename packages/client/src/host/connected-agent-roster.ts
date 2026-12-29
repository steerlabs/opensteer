import type { AgentConnection, AgentConnectionListing } from "@opensteer/protocol";
import { agentPlaceParts, namedAgent, type NamedAgent } from "./agent-work.js";
import { agentWords } from "./connected-agents-copy.js";
import { workWords } from "./agent-work-copy.js";
import { workTrace } from "./agent-work-trace.js";
import {
  connectedAgentConnected,
  connectedAgentPhase,
  type HeldConnection,
} from "./connected-agent-view.js";
import type { ConnectedAgentUpdateResult, ConnectedAgentsClient } from "./connected-agents.js";
import type { ConnectedAgentNow } from "./connected-agents-now.js";
import { joinSentenceParts, named, plainSentence, type SentencePart } from "./sentence-parts.js";

/* ------------------------------------------------------------------------- *
 * A name in the person's own list.
 * ------------------------------------------------------------------------- */

/**
 * An agent's name as the person's own list of agents shows it: plain, never in quotation marks,
 * because nothing else stands beside it to be told apart from (a name drawn alone). Draw `parts`
 * with names unquoted (`SentenceText quoteNames={false}`, `phoneSentence(parts, { quoteNames:
 * false })`) so the name is still isolated from the text around it.
 *
 * A name inside a sentence keeps its own part (`connectedAgentNamePart`), quoted where it stands
 * among Opensteer's words; a consent or authorization screen keeps its "Says it is" framing
 * (`agentWhoNameParts`, `agentConsentHeading`). Neither changes here.
 */
export function connectedAgentRosterName(agent: Pick<NamedAgent, "name">): {
  readonly text: string;
  readonly parts: readonly SentencePart[];
} {
  const parts = [named(agent.name)];
  return { text: plainSentence(parts, { quoteNames: false }), parts };
}

/* ------------------------------------------------------------------------- *
 * Two agents with the same name.
 * ------------------------------------------------------------------------- */

export type DistinguishedConnection = Pick<
  AgentConnection,
  "id" | "label" | "clientName" | "createdAt"
> &
  Partial<
    Pick<
      AgentConnection,
      "credential" | "client" | "identity" | "identityAtConsent" | "verificationWithdrawnAt"
    >
  >;

/**
 * A quiet second word for each connection whose name is the same as another one's, and nothing
 * for one whose name is its own: the name the person gave it where that is not already its name
 * or what it calls itself, else "Token" for the one connected with a token, else when it was
 * added. A word that would still not tell two apart falls back to when each was added.
 */
export function connectedAgentDistinctions(
  connections: readonly DistinguishedConnection[],
  options: { readonly locale?: string } = {},
): ReadonlyMap<string, string> {
  const groups = new Map<string, DistinguishedConnection[]>();
  for (const connection of connections) {
    const key = namedAgent(connection).name.trim().toLocaleLowerCase();
    const group = groups.get(key);
    if (group) group.push(connection);
    else groups.set(key, [connection]);
  }
  const words = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = group.map((connection) => [connection, firstWord(connection)] as const);
    const byDate = new Map<string, DistinguishedConnection[]>();
    for (const [connection, word] of first) {
      const clashes = first.filter(([, other]) => other === word).length > 1;
      // Among words that tell them apart, the one with no word of its own stays plain.
      if (!clashes) {
        if (word) words.set(connection.id, word);
        continue;
      }
      const date = addedWord(connection, group, options.locale);
      if (date) {
        const entries = byDate.get(date) ?? [];
        entries.push(connection);
        byDate.set(date, entries);
      }
    }
    // Two clients can connect in the very same second. Keep their numbers
    // stable even when recent activity changes the order of the roster.
    for (const [date, entries] of byDate) {
      entries.sort(
        (a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id),
      );
      entries.forEach(({ id }, index) =>
        words.set(id, entries.length === 1 ? date : `${date} (${index + 1})`),
      );
    }
  }
  return words;
}

function firstWord(connection: DistinguishedConnection): string | null {
  const name = namedAgent(connection).name.trim().toLocaleLowerCase();
  const label = connection.label.trim();
  const folded = label.toLocaleLowerCase();
  if (label && folded !== name && folded !== connection.clientName.trim().toLocaleLowerCase())
    return label;
  return connection.credential === "token" ? workWords("roster.token") : null;
}

function addedWord(
  connection: DistinguishedConnection,
  group: readonly DistinguishedConnection[],
  locale: string | undefined,
): string | null {
  const at = new Date(connection.createdAt);
  if (!Number.isFinite(at.getTime())) return null;
  const others = group
    .filter((other) => other.id !== connection.id)
    .map((other) => new Date(other.createdAt));
  const withTime = others.some((other) => other.toDateString() === at.toDateString());
  const withSeconds = others.some(
    (other) => Math.floor(other.getTime() / 60000) === Math.floor(at.getTime() / 60000),
  );
  const date = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
    ...(withSeconds ? { second: "2-digit" } : {}),
  }).format(at);
  return workWords("roster.added", { date });
}

/* ------------------------------------------------------------------------- *
 * Renaming one.
 * ------------------------------------------------------------------------- */

export const connectedAgentLabelMaxLength = 120;

/**
 * Renames a connection to the person's own word for it, against the revision they saw: trimmed,
 * 1 to 120 characters. A blank or overlong name, or the one it has, sends nothing.
 */
export async function renameConnectedAgent(
  client: Pick<ConnectedAgentsClient, "update">,
  connection: Pick<AgentConnection, "id" | "label" | "grantRevision">,
  label: string,
): Promise<ConnectedAgentUpdateResult | { readonly kind: "invalid" | "unchanged" }> {
  const trimmed = label.trim();
  if (!trimmed || trimmed.length > connectedAgentLabelMaxLength) return { kind: "invalid" };
  if (trimmed === connection.label) return { kind: "unchanged" };
  return client.update(connection.id, {
    expectedRevision: connection.grantRevision,
    label: trimmed,
  });
}

/* ------------------------------------------------------------------------- *
 * The roster: every connected agent on one line.
 * ------------------------------------------------------------------------- */

/**
 * `working`: the Home says it acts now. `asking`: it waits on the person. `stopped`: the person
 * stopped it, or the Home refuses it (`HeldConnection`), so it can do nothing. `failed`: its latest step failed and
 * nothing of it runs. `quiet`: anything else.
 */
export type ConnectedAgentRosterState = "working" | "asking" | "stopped" | "failed" | "quiet";

export interface ConnectedAgentRosterLine {
  readonly connectionId: string;
  readonly agent: NamedAgent;
  /** Plain, never quoted (`connectedAgentRosterName`). */
  readonly name: string;
  readonly nameParts: readonly SentencePart[];
  /** The quiet second word that tells it from a same-named one; null when its name is its own. */
  readonly distinction: string | null;
  readonly state: ConnectedAgentRosterState;
  /**
   * What it does now or asks; stopped, that it is or why; quiet or failed, its latest step ("Couldn’t
   * use Helium"). Null when nothing is known.
   */
  readonly headline: string | null;
  readonly headlineParts: readonly SentencePart[];
  /** Why that latest step failed, when it did and the Home kept why. */
  readonly detailParts: readonly SentencePart[] | null;
  /** Where it works now, or last worked. */
  readonly place: string | null;
  readonly placeParts: readonly SentencePart[];
  /** When it last worked, as far as this app knows: for a quiet time beside it (`formatTimeAgo`). */
  readonly lastUsedAt: string | null;
  readonly connection: HeldConnection<AgentConnectionListing>;
}

const latestOf = (...times: readonly (string | null | undefined)[]): string | null =>
  times.reduce<string | null>(
    (latest, time) => (time && (!latest || Date.parse(time) > Date.parse(latest)) ? time : latest),
    null,
  );

/** The connections a list of agents shows: connected, and not a chat's bridge. */
export function rosterConnections<Connection extends AgentConnection>(
  connections: readonly Connection[],
  revoked?: ReadonlySet<string>,
  clock = new Date(),
): readonly Connection[] {
  return connections.filter(
    (connection) =>
      !connection.bridge &&
      connectedAgentConnected(connectedAgentPhase(connection, revoked, clock)),
  );
}

/**
 * Each connected agent on one line, for a list of agents, the newest added first: an agent keeps
 * its place while it works, asks and stops. A chat has its own list, and a disconnected agent is
 * not on this one.
 * Opening a line opens that agent's view.
 */
export function connectedAgentRoster(input: {
  /** As the Home lists them, each with its newest step (`latestOperation`). */
  readonly connections: readonly HeldConnection<AgentConnectionListing>[];
  /** What each agent does now, as the Home says (`connectedAgentsNow`). */
  readonly now: readonly ConnectedAgentNow[];
  readonly revoked?: ReadonlySet<string>;
  readonly sharedDeviceName?: string | null;
  readonly clock?: Date;
}): readonly ConnectedAgentRosterLine[] {
  const clock = input.clock ?? new Date();
  const listed = rosterConnections(input.connections, input.revoked, clock);
  const distinctions = connectedAgentDistinctions(listed);
  const lines = listed.map((connection): ConnectedAgentRosterLine => {
    const agent = namedAgent(connection, connection.verificationWithdrawnAt);
    const name = connectedAgentRosterName(agent);
    const base = {
      connectionId: connection.id,
      agent,
      name: name.text,
      nameParts: name.parts,
      distinction: distinctions.get(connection.id) ?? null,
      connection,
    };
    const stopped =
      connection.refused ??
      (connection.stoppedAt
        ? connection.stopPending
          ? agentWords("agents.row.stopping")
          : workWords("work.stopped")
        : null);
    const live = stopped
      ? undefined
      : input.now.find((entry) => entry.connectionId === connection.id && entry.state !== "quiet");
    if (live) {
      const place = live.places.at(-1);
      return {
        ...base,
        state: live.state === "asking" ? "asking" : "working",
        headline: live.action,
        headlineParts: live.actionParts,
        detailParts: null,
        place: place?.name ?? null,
        placeParts: place
          ? agentPlaceParts(
              place,
              place.grant.kind === "browser-profile" ? place.device?.name : input.sharedDeviceName,
            )
          : [],
        lastUsedAt: latestOf(connection.lastUsedAt, live.lastActivityAt),
      };
    }
    const trace = connection.latestOperation
      ? workTrace([connection.latestOperation], {
          sharedDeviceName: input.sharedDeviceName ?? null,
        })
      : null;
    const step = trace?.current ?? null;
    const stretch = trace?.stretches[0];
    const where = {
      place: stretch?.place.name ?? null,
      placeParts: stretch?.place.parts ?? [],
      // Its latest step, as its own page says; it may have looked at what it can use since.
      lastUsedAt: step?.at ?? connection.lastUsedAt,
    };
    if (stopped) {
      const headlineParts = [stopped];
      return {
        ...base,
        ...where,
        state: "stopped",
        headline: plainSentence(headlineParts),
        headlineParts,
        detailParts: null,
      };
    }
    return {
      ...base,
      ...where,
      state: step?.state === "failed" ? "failed" : "quiet",
      headline: step?.headline ?? null,
      headlineParts: step?.headlineParts ?? [],
      detailParts: step?.state === "failed" ? step.detailParts : null,
    };
  });
  return lines.sort(
    (left, right) =>
      right.connection.createdAt.localeCompare(left.connection.createdAt) ||
      left.connectionId.localeCompare(right.connectionId),
  );
}

/** Name the current app and computer together, even when the reason already names the app. */
export function agentStepParts(
  line: Pick<ConnectedAgentRosterLine, "headline" | "headlineParts" | "place" | "placeParts">,
) {
  const repeatsPlace = line.place && line.headline?.endsWith(" in " + line.place);
  return joinSentenceParts([
    line.headlineParts,
    repeatsPlace ? line.placeParts.slice(2) : line.placeParts,
  ]);
}
