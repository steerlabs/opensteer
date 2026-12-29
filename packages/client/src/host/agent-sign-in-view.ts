import type { AgentConnectionPendingSignIn } from "@opensteer/protocol";
import { connectedAgentNamePart } from "./agent-work.js";
import { workWords } from "./agent-work-copy.js";
import { connectedAgentIdentity, type ConnectedAgentIdentity } from "./connected-agent-view.js";
import { agentWords } from "./connected-agents-copy.js";
import { sameAgentSignIns } from "./agent-sign-in.js";
import type { SentencePart } from "./sentence-parts.js";
import { formatRelativeTime } from "./thread-list-model.js";

/** One sign-in waiting for the person, as Settings → External agents lists it. */
export interface AgentSignInRow {
  readonly requestId: string;
  readonly identity: ConnectedAgentIdentity;
  /** Its verified name, or the name it gave itself, quoted. */
  readonly nameParts: readonly SentencePart[];
  /** Where access goes (its verified origin, its own, or an app on a computer) and when it asked. */
  readonly lineParts: readonly SentencePart[];
  readonly expected: boolean;
}

export function agentSignInRow(
  signIn: AgentConnectionPendingSignIn,
  now = new Date(),
): AgentSignInRow {
  const identity = signInIdentity(signIn);
  const when = formatRelativeTime(signIn.createdAt, now);
  const asked =
    when === "now" || when === ""
      ? agentWords("agents.waiting.askedNow")
      : agentWords("agents.waiting.asked", { time: when });
  return {
    requestId: signIn.requestId,
    identity,
    nameParts: [connectedAgentNamePart({ name: identity.label, who: identity.who })],
    lineParts: [
      ...(identity.who.local ? [workWords("who.localApp")] : identity.who.detailParts),
      ` · ${asked}`,
    ],
    expected: signIn.expected,
  };
}

/** Who a waiting sign-in says it is, read as its consent reads it. */
export function signInIdentity(
  signIn: Pick<
    AgentConnectionPendingSignIn,
    "clientName" | "redirectUri" | "identity" | "identityAtConsent"
  > & { readonly expected?: boolean },
): ConnectedAgentIdentity {
  return connectedAgentIdentity(
    {
      label: signIn.clientName,
      clientName: signIn.clientName,
      expected: signIn.expected === true,
      ...(signIn.identity ? { identity: signIn.identity } : {}),
      ...(signIn.identityAtConsent ? { identityAtConsent: signIn.identityAtConsent } : {}),
    },
    signIn.redirectUri,
  );
}

/**
 * What the list of waiting sign-ins says about the one a consent shows: whether the person just
 * chose to connect it, and how many sign-ins say they are that agent. Null while the list is not
 * read, or when it does not hold this one (it was answered, or ended).
 */
export function agentSignInFacts(
  signIns: readonly AgentConnectionPendingSignIn[] | null,
  requestId: string,
): { readonly expected: boolean; readonly sameAgent: number } | null {
  const signIn = signIns?.find((entry) => entry.requestId === requestId);
  if (!signIns || !signIn) return null;
  return { expected: signIn.expected, sameAgent: sameAgentSignIns(signIns, signIn) };
}

/**
 * The agent inside a sentence: its verified name as Opensteer's own words, or the name it gave
 * itself, drawn as a name and never as Opensteer's words (`connectedAgentNamePart`).
 */
export function signInAgentPart(identity: ConnectedAgentIdentity): SentencePart {
  return identity.who.verified
    ? identity.who.heading
    : { name: identity.who.claim ?? identity.clientName };
}

/** The first expected sign-in in `signIns` not among `seen`: one that just arrived. */
export function arrivedExpectedSignIn(
  signIns: readonly AgentConnectionPendingSignIn[] | null,
  seen: ReadonlySet<string> | null,
): AgentConnectionPendingSignIn | null {
  if (signIns === null || seen === null) return null;
  return signIns.find((entry) => entry.expected && !seen.has(entry.requestId)) ?? null;
}

/** The first sign-in in `signIns` not among `seen`, expected or not. */
export function arrivedSignIn(
  signIns: readonly AgentConnectionPendingSignIn[] | null,
  seen: ReadonlySet<string> | null,
): AgentConnectionPendingSignIn | null {
  if (signIns === null || seen === null) return null;
  return signIns.find((entry) => !seen.has(entry.requestId)) ?? null;
}

/** What a person typed or pasted as a code: its digits, at most six ("482 913" reads 482913). */
export function signInCodeInput(text: string): string {
  return text.replace(/\D/gu, "").slice(0, 6);
}

/** A code as the starting page shows it: two groups of three. */
export function signInCodeShown(code: string): string {
  return code.length === 6 ? `${code.slice(0, 3)} ${code.slice(3)}` : code;
}
