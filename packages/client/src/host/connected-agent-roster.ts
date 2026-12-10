import type { AgentOperationView } from "@opensteer/core";
import type { AgentConnection } from "@opensteer/protocol";
import { agentPlaceParts, sessionAgent, type SessionAgent } from "./agent-work.js";
import { workWords } from "./agent-work-copy.js";
import { sessionTrace } from "./agent-work-trace.js";
import { connectedAgentConnected, connectedAgentPhase } from "./connected-agent-view.js";
import type { ConnectedAgentUpdateResult, ConnectedAgentsClient } from "./connected-agents.js";
import type { ConnectedAgentNow } from "./connected-agents-now.js";
import { named, plainSentence, type SentencePart } from "./sentence-parts.js";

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
export function connectedAgentRosterName(agent: Pick<SessionAgent, "name">): {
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

const sameDay = (left: string, right: string) =>
  new Date(left).toDateString() === new Date(right).toDateString();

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
    const key = sessionAgent(connection).name.trim().toLocaleLowerCase();
    const group = groups.get(key);
    if (group) group.push(connection);
    else groups.set(key, [connection]);
  }
  const words = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = group.map((connection) => [connection, firstWord(connection)] as const);
    for (const [connection, word] of first) {
      const clashes = first.filter(([, other]) => other === word).length > 1;
      // Among words that tell them apart, the one with no word of its own stays plain.
      const shown = clashes
        ? addedWord(
            connection,
            group.some(
              (other) =>
                other.id !== connection.id && sameDay(other.createdAt, connection.createdAt),
            ),
            options.locale,
          )
        : word;
      if (shown) words.set(connection.id, shown);
    }
  }
  return words;
}

function firstWord(connection: DistinguishedConnection): string | null {
  const name = sessionAgent(connection).name.trim().toLocaleLowerCase();
  const label = connection.label.trim();
  const folded = label.toLocaleLowerCase();
  if (label && folded !== name && folded !== connection.clientName.trim().toLocaleLowerCase())
    return label;
  return connection.credential === "token" ? workWords("roster.token") : null;
}

function addedWord(
  connection: Pick<AgentConnection, "createdAt">,
  withTime: boolean,
  locale: string | undefined,
): string | null {
  const at = new Date(connection.createdAt);
  if (!Number.isFinite(at.getTime())) return null;
  const date = new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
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
    expectedRevision: connection.grantRevision ?? 1,
    label: trimmed,
  });
}

/* ------------------------------------------------------------------------- *
 * The roster: every connected agent on one line.
 * ------------------------------------------------------------------------- */

/**
 * `working`: work of its runs now. `asking`: it waits on the person. `failed`: the latest step of
 * its latest session failed and nothing of it runs. `quiet`: anything else.
 */
export type ConnectedAgentRosterState = "working" | "asking" | "failed" | "quiet";

/** A connection's latest session on any task, with its operations once read (oldest first). */
export interface ConnectedAgentLatestSession {
  readonly threadId: string;
  readonly sessionId: string;
  readonly operations?: readonly AgentOperationView[] | undefined;
}

export interface ConnectedAgentRosterLine {
  readonly connectionId: string;
  readonly agent: SessionAgent;
  /** Plain, never quoted (`connectedAgentRosterName`). */
  readonly name: string;
  readonly nameParts: readonly SentencePart[];
  /** The quiet second word that tells it from a same-named one; null when its name is its own. */
  readonly distinction: string | null;
  readonly state: ConnectedAgentRosterState;
  /**
   * What it does now or asks; quiet or failed, its latest step ("Couldn’t use Helium"). Null when
   * nothing is known.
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
  /** The task its live or latest session works: what opening the line opens. */
  readonly threadId: string | null;
  readonly sessionId: string | null;
  readonly connection: AgentConnection;
}

const stateOrder: Readonly<Record<ConnectedAgentRosterState, number>> = {
  asking: 0,
  working: 1,
  failed: 2,
  quiet: 3,
};

const latestOf = (...times: readonly (string | null | undefined)[]): string | null =>
  times.reduce<string | null>(
    (latest, time) => (time && (!latest || Date.parse(time) > Date.parse(latest)) ? time : latest),
    null,
  );

/**
 * Each connected agent on one line, for a list of agents: the one asking first, then those at
 * work, then the one whose latest step failed, then the rest, most recently used first. A chat
 * has its own list, and a disconnected agent is not on this one.
 */
export function connectedAgentRoster(input: {
  readonly connections: readonly AgentConnection[];
  /** Open sessions as the Home says they stand (`connectedAgentsNow(...).agents`). */
  readonly now: readonly ConnectedAgentNow[];
  /** By connection id. */
  readonly latest: ReadonlyMap<string, ConnectedAgentLatestSession>;
  readonly revoked?: ReadonlySet<string>;
  readonly sharedDeviceName?: string | null;
  readonly clock?: Date;
}): readonly ConnectedAgentRosterLine[] {
  const clock = input.clock ?? new Date();
  const listed = input.connections.filter(
    (connection) =>
      !connection.bridge &&
      connectedAgentConnected(connectedAgentPhase(connection, input.revoked, clock)),
  );
  const distinctions = connectedAgentDistinctions(listed);
  const lines = listed.map((connection): ConnectedAgentRosterLine => {
    const agent = sessionAgent(connection, connection.verificationWithdrawnAt);
    const name = connectedAgentRosterName(agent);
    const live = input.now.find(
      (entry) => entry.connectionId === connection.id && entry.state !== "quiet",
    );
    const latest = input.latest.get(connection.id);
    const base = {
      connectionId: connection.id,
      agent,
      name: name.text,
      nameParts: name.parts,
      distinction: distinctions.get(connection.id) ?? null,
      connection,
    };
    if (live) {
      const place = live.places[0];
      const placeParts = place ? agentPlaceParts(place, input.sharedDeviceName) : [];
      return {
        ...base,
        state: live.state === "needs-you" ? "asking" : "working",
        headline: live.action,
        headlineParts: live.actionParts,
        detailParts: null,
        place: place?.name ?? null,
        placeParts,
        lastUsedAt: latestOf(connection.lastUsedAt, live.lastActivityAt),
        threadId: live.threadId,
        sessionId: live.sessionId,
      };
    }
    const trace = latest?.operations
      ? sessionTrace(latest.operations, {
          sharedDeviceName: input.sharedDeviceName ?? null,
          now: clock,
        })
      : null;
    const step = trace?.current ?? null;
    const stretch = step
      ? trace?.stretches.find((candidate) => candidate.steps.includes(step))
      : undefined;
    return {
      ...base,
      state: step?.state === "failed" ? "failed" : "quiet",
      headline: step?.headline ?? null,
      headlineParts: step?.headlineParts ?? [],
      detailParts: step?.state === "failed" ? step.detailParts : null,
      place: stretch?.place.name ?? null,
      placeParts: stretch?.place.parts ?? [],
      lastUsedAt: latestOf(connection.lastUsedAt, step?.at),
      threadId: latest?.threadId ?? null,
      sessionId: latest?.sessionId ?? null,
    };
  });
  const used = (line: ConnectedAgentRosterLine) =>
    line.lastUsedAt === null ? 0 : Date.parse(line.lastUsedAt) || 0;
  return lines.sort(
    (left, right) =>
      stateOrder[left.state] - stateOrder[right.state] ||
      used(right) - used(left) ||
      left.connectionId.localeCompare(right.connectionId),
  );
}
