import {
  agentSignInRow,
  formatRelativeTime,
  formatTimeAgo,
  phoneSentence,
  plainSentence,
  type ConnectedAgentRosterLine,
  type SentencePart,
} from "@opensteer/client/host";
import type { AgentConnectionPendingSignIn } from "@opensteer/protocol";

/**
 * One agent as every list of agents on the phone draws it: who it is, the quiet word that tells
 * it from a same-named one, where it works while it works, and, only when there is something to
 * say, one more line: the step under way, what it asks (amber), that the person stopped it, or
 * why its last step failed. At the trailing edge a green dot while it works (amber while it
 * asks), a ring while it is stopped, else when it was last used. No state is a word of its own:
 * the dot, the ring and the line say it.
 */
export interface AgentRowModel {
  readonly key: string;
  readonly mark: { readonly initial: string; readonly providerId: string | null };
  readonly working: boolean;
  /** Plain, never quoted: it is the person's own list. */
  readonly name: string;
  readonly distinction: string | null;
  /** Where it works now; null once it is quiet. */
  readonly place: string | null;
  readonly line: { readonly text: string; readonly tone: "soft" | "amber" | "muted" } | null;
  readonly trailing:
    | { readonly kind: "dot"; readonly tone: "green" | "amber" }
    /** Stopped by the person: every call refused until they resume it. */
    | { readonly kind: "ring" }
    | { readonly kind: "time"; readonly text: string }
    | { readonly kind: "action"; readonly text: string }
    | null;
  /** It works or asks now: the list sets it apart from the quiet ones. */
  readonly active: boolean;
  /** Its state in words, for a screen reader: "ChatGPT, working in Helium on Studio Mac". */
  readonly accessibilityLabel: string;
  readonly accessibilityHint: string;
}

/** A place's parts read aloud: "Helium on Studio Mac" for "Helium · Studio Mac". */
function spokenPlace(parts: readonly SentencePart[]): string {
  const names = parts.flatMap((part) =>
    typeof part === "object" && "name" in part ? [part.name] : [],
  );
  return names.length ? names.join(" on ") : plainSentence(parts, { quoteNames: false });
}

const sentence = (parts: readonly SentencePart[]) => phoneSentence(parts, { quoteNames: false });

/** A roster line (`useConnectedAgentRoster`) as its row. `opens` is what a tap does, for its hint. */
export function rosterAgentRow(
  line: ConnectedAgentRosterLine,
  options: {
    readonly now?: Date;
    readonly opens: "work" | "page";
    readonly access?: readonly SentencePart[];
  },
): AgentRowModel {
  const now = options.now ?? new Date();
  const live = line.state === "working" || line.state === "asking";
  const name = sentence(line.nameParts);
  const place = live && line.placeParts.length ? sentence(line.placeParts) : null;
  const headline = line.headlineParts.length ? sentence(line.headlineParts) : null;
  const reason = line.state === "failed" && line.detailParts ? sentence(line.detailParts) : null;
  const failure = line.state === "failed" && headline !== null;
  const text =
    line.state === "quiet" || headline === null
      ? line.state === "quiet" && options.access
        ? sentence(options.access)
        : null
      : failure && reason !== null
        ? `${headline} · ${reason}`
        : headline;
  const used = line.lastUsedAt === null ? "" : formatRelativeTime(line.lastUsedAt, now);
  const spokenWho = [line.name, line.distinction].filter(Boolean).join(", ");
  const spokenWhere = line.placeParts.length ? ` in ${spokenPlace(line.placeParts)}` : "";
  const spokenUsed =
    line.lastUsedAt === null ? null : `last used ${formatTimeAgo(line.lastUsedAt, now)}`;
  const plainHeadline = line.headline;
  const plainReason = line.detailParts
    ? plainSentence(line.detailParts, { quoteNames: false })
    : null;
  const spoken =
    line.state === "working"
      ? [`${spokenWho}, working${spokenWhere}`, plainHeadline]
      : line.state === "asking"
        ? [`${spokenWho}, asking${spokenWhere}`, plainHeadline]
        : line.state === "failed"
          ? [spokenWho, plainHeadline, plainReason, spokenUsed]
          : line.state === "stopped"
            ? [spokenWho, plainHeadline, spokenUsed]
            : [spokenWho, text, spokenUsed];
  return {
    key: line.connectionId,
    mark: { initial: line.agent.initial, providerId: line.agent.providerId },
    working: line.state === "working",
    name,
    distinction: line.distinction,
    place,
    line:
      text === null
        ? null
        : {
            text,
            tone: line.state === "asking" ? "amber" : line.state === "working" ? "soft" : "muted",
          },
    trailing:
      line.state === "working"
        ? { kind: "dot", tone: "green" }
        : line.state === "asking"
          ? { kind: "dot", tone: "amber" }
          : line.state === "stopped"
            ? { kind: "ring" }
            : used
              ? { kind: "time", text: used }
              : null,
    active: live,
    accessibilityLabel: spoken.filter(Boolean).join(". "),
    accessibilityHint: options.opens === "work" ? "Opens its work" : "Opens its page",
  };
}

/** A sign-in waiting for the person, in the same shape, with Review. */
export function signInAgentRow(
  signIn: AgentConnectionPendingSignIn,
  now = new Date(),
): AgentRowModel {
  const row = agentSignInRow(signIn, now);
  // Its name as its consent says it: a name it gave itself keeps its quotation marks until the
  // person has let it in.
  const name = phoneSentence(row.nameParts, { quoteNames: true });
  const line = phoneSentence(row.lineParts);
  return {
    key: `sign-in:${row.requestId}`,
    mark: { initial: row.identity.initial, providerId: row.identity.providerId },
    working: false,
    name,
    distinction: null,
    place: null,
    line: { text: line, tone: "muted" },
    trailing: { kind: "action", text: "Review" },
    active: true,
    accessibilityLabel: `${plainSentence(row.nameParts)}, asking to connect. ${plainSentence(row.lineParts)}`,
    accessibilityHint: "Reviews what it asks for",
  };
}
