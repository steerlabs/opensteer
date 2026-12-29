import type { AgentConnectionIdentityAtConsent } from "@opensteer/control-plane-protocol";
import type { AgentConnectionIdentityPresentation } from "@opensteer/protocol";
import { agentServiceOrigins } from "./agent-setup.js";
import { outsideName } from "@opensteer/shared/outsideName";
import { workSentence, workWords } from "./agent-work-copy.js";
import { plainSentence, siteOrigin, type SentencePart } from "./sentence-parts.js";

/**
 * Who a connected agent is, as far as the Home could prove at consent. The Home's own
 * presentation decides the words; without one (an agent connected before the Home kept who asked,
 * or one with an access token), it is only the name it gave itself and where it returns to. A logo
 * identifies a service destination. Only the Home decides whether the name is verified.
 */
export interface AgentWho {
  /**
   * A verified directory entry's name, or the self-given name made safe to show on one line. Beside a mark only when `verified`; otherwise only inside a claim.
   */
  readonly heading: string;
  /** The verified origin, the redirect origin, or "an app on a computer", as plain text. */
  readonly detail: string;
  /** `detail` as parts: each origin an address, each name someone else gave a name. */
  readonly detailParts: readonly SentencePart[];
  readonly verified: boolean;
  /** The heading is only what the client calls itself. */
  readonly selfAsserted: boolean;
  /** A logo key for the service receiving access. Never proof of a name. */
  readonly providerId: string | null;
  /** A single known service destination for the connected agent page. */
  readonly serviceDestination?: string | null;
  /** The redirect returns to this computer. */
  readonly local: boolean;
  /** When the Home stopped vouching for a verified identity; null while it still does. */
  readonly withdrawnSince: string | null;
  readonly warning: string;
  /**
   * The name the client gave itself, on one line with no formatting or direction controls,
   * shown only as a labelled claim ("Says it is …"); null when the Home verified who it is.
   */
  readonly claim: string | null;
  /** Each origin the Home recorded, labelled by what it is. */
  readonly origins: readonly AgentWhoOrigin[];
}

/** One origin the Home recorded for this agent. */
export interface AgentWhoOrigin {
  readonly role: "verified" | "redirect";
  /** The Home's verified name for it; null for a redirect, whose only name is the claim. */
  readonly name: string | null;
  readonly origin: string;
  /** What this origin is: "Holds the access", "Returns to". */
  readonly roleLabel: string;
}

/** The longest claim shown; past it the name is cut with an ellipsis. */
export const agentClaimMaxLength = 40;

/**
 * A client-chosen name shown on one line, as a labelled claim: the Home cleaned it where it
 * entered (`outsideName`), so all that is left here is the cut for a claim's short space, made
 * by the same cleaner so it never splits an emoji, a flag or a letter from its marks.
 */
export function agentClaim(name: string, maxLength = agentClaimMaxLength): string {
  const trimmed = name.trim();
  if (!trimmed) return workWords("who.unnamed");
  return Array.from(trimmed).length > maxLength
    ? `${outsideName(trimmed, maxLength - 1)}…`
    : trimmed;
}

/** Logos the apps draw, keyed by the verified directory entry's id. */
const directoryLogos: Readonly<Record<string, string>> = {
  chatgpt: "openai",
  claude: "anthropic",
};

/** Maps a verified directory entry id (e.g. `chatgpt`, `claude`) to its logo key. */
export function directoryLogoFor(directoryId: string | null | undefined): string | null {
  if (!directoryId) return null;
  return directoryLogos[directoryId] ?? null;
}

const loopback = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

type AgentSignInEvidence = {
  readonly client?: { readonly redirectOrigin: string | null } | undefined;
  readonly credential?: "oauth" | "token" | undefined;
  readonly clientName: string;
  /** The consented redirect, as a URI or an origin. */
  readonly redirect: string | null;
  readonly identity?: AgentConnectionIdentityPresentation | undefined;
  readonly identityAtConsent?: AgentConnectionIdentityAtConsent | null | undefined;
  readonly withdrawnAt?: string | null | undefined;
};

/** Require the Home's recorded sign-in origin. A supplied URI may contradict
 * that evidence but can never establish the service by itself.
 * We cannot rule out an open redirect on the service's own site. */
export function agentServiceOrigin(input: AgentSignInEvidence) {
  const recorded = input.identityAtConsent;
  if (
    input.credential === "token" ||
    input.withdrawnAt ||
    (recorded?.kind === "unverified" && recorded.isLoopback)
  )
    return null;
  const addresses = [
    input.client?.redirectOrigin,
    recorded?.kind === "verified" ? recorded.origin : recorded?.redirectOrigin,
    ...(input.identity?.origins.map(({ origin }) => origin) ?? []),
  ].filter((value): value is string => value != null);
  if (!addresses.length) return null;
  if (input.redirect != null) addresses.push(input.redirect);
  for (const service of ["chatgpt", "claude"] as const) {
    const origin = agentServiceOrigins[service];
    if (recorded?.kind === "verified" && recorded.directoryId !== service) continue;
    if (
      addresses.every((address) => {
        try {
          const url = new URL(address);
          return (
            url.protocol === "https:" && !url.username && !url.password && url.origin === origin
          );
        } catch {
          return false;
        }
      })
    )
      return origin;
  }
  return null;
}

/** Until approval, make the consequence explicit even for a familiar service. */
export function connectionDestination(address: string, allowed: boolean): string {
  const host = new URL(address).hostname;
  if (loopback.has(host)) return "Access goes to an app on the device that started this sign-in.";
  const destination = `Access goes to ${host}.`;
  return allowed ? destination : destination + " Anyone who runs that service gets it.";
}

export function agentDestinationClaim(who: AgentWho): readonly SentencePart[] | null {
  return who.serviceDestination && !who.verified
    ? [who.serviceDestination, " It calls itself ", { name: who.heading }, ", not verified."]
    : null;
}

type AgentApproval = { allowed: true } | { allowed: false; expected: boolean };

/** Before Allow, a familiar destination alone must never endorse a request. */
function serviceLogo(service: string | null, verified: boolean, approval: AgentApproval) {
  if (!approval.allowed && !(verified && approval.expected)) return null;
  if (service === agentServiceOrigins.claude) return "anthropic";
  if (service === agentServiceOrigins.chatgpt) return "openai";
  return null;
}

export function agentWho(
  input: AgentSignInEvidence,
  approval: AgentApproval = { allowed: true },
): AgentWho {
  const service = agentServiceOrigin(input);
  const serviceDestination = service && connectionDestination(service, approval.allowed);
  const host = hostOf(input.redirect);
  const recorded = input.identityAtConsent ?? null;
  const local =
    recorded?.kind === "unverified" ? recorded.isLoopback : host !== null && loopback.has(host);
  const withdrawnSince = input.withdrawnAt ?? null;
  const presented = input.identity;
  if (presented) {
    const verified = presented.verified && withdrawnSince === null;
    // An unverified heading is the client's own name: only ever a claim, made safe to show.
    const claim = presented.verified ? null : agentClaim(input.clientName);
    // The line under the heading, from what the Home recorded, each value by what it is.
    const verifiedOrigin = presented.origins.find((origin) => origin.role === "verified");
    const detailParts: readonly SentencePart[] = local
      ? [workWords("who.local")]
      : originParts(verifiedOrigin?.origin ?? input.redirect);
    return {
      heading: claim ?? presented.heading,
      detail: plainSentence(detailParts),
      detailParts,
      verified,
      selfAsserted: presented.selfAsserted,
      providerId: serviceLogo(service, verified, approval),
      serviceDestination,
      local,
      withdrawnSince: presented.verified ? withdrawnSince : null,
      warning: presented.warning || workWords("who.consentWarning"),
      claim,
      origins: presented.origins.map((origin) => ({
        role: origin.role,
        name: origin.role === "redirect" ? null : origin.label,
        origin: origin.origin,
        roleLabel: workWords(`who.origin.${origin.role}`),
      })),
    };
  }
  if (recorded && recorded.kind !== "unverified") {
    const origins: AgentWhoOrigin[] = [
      {
        role: "verified",
        name: recorded.displayName,
        origin: recorded.origin,
        roleLabel: workWords("who.origin.verified"),
      },
    ];
    return {
      heading: recorded.displayName,
      detail: plainSentence(originParts(recorded.origin)),
      detailParts: originParts(recorded.origin),
      verified: withdrawnSince === null,
      selfAsserted: false,
      providerId: serviceLogo(service, withdrawnSince === null, approval),
      serviceDestination,
      local,
      withdrawnSince,
      warning: workWords("who.consentWarning"),
      claim: null,
      origins,
    };
  }
  const claim = agentClaim(input.clientName);
  const redirectOrigin = local || input.redirect === null ? null : siteOrigin(input.redirect);
  const detailParts: readonly SentencePart[] =
    local || input.redirect === null ? [workWords("who.local")] : originParts(input.redirect);
  return {
    heading: claim,
    detail: plainSentence(detailParts),
    detailParts,
    verified: false,
    selfAsserted: true,
    providerId: serviceLogo(service, false, approval),
    serviceDestination,
    local,
    withdrawnSince: null,
    warning: workWords("who.consentWarning"),
    claim,
    origins: redirectOrigin
      ? [
          {
            role: "redirect",
            name: null,
            origin: redirectOrigin,
            roleLabel: workWords("who.origin.redirect"),
          },
        ]
      : [],
  };
}

/**
 * The top of a consent screen. Verified: the Home's verified name beside the mark, and
 * nothing the client supplied. Not verified: a neutral heading with no mark, and the
 * client's name only in the labelled claim below it.
 */
export function agentConsentHeading(who: AgentWho): {
  readonly title: string;
  readonly mark: boolean;
  readonly claim: string | null;
  readonly claimParts: readonly SentencePart[] | null;
} {
  if (who.verified) return { title: who.heading, mark: true, claim: null, claimParts: null };
  const claimParts = who.claim ? workSentence("who.claim", { name: { name: who.claim } }) : null;
  return {
    title: workWords("who.consentHeading"),
    mark: false,
    claim: claimParts ? plainSentence(claimParts) : null,
    claimParts,
  };
}

export function agentWhoOriginLine(origin: AgentWhoOrigin): string {
  return plainSentence(agentWhoOriginParts(origin));
}

/**
 * The same line as parts: the Home's verified name a name, the origin an address. An origin that
 * does not parse as one is never drawn as an address: it stands as text from outside, a name.
 */
export function agentWhoOriginParts(origin: AgentWhoOrigin): readonly SentencePart[] {
  const parsed = siteOrigin(origin.origin);
  const address = parsed === null ? { name: origin.origin } : { address: parsed };
  return origin.name
    ? workSentence(
        "who.namedOrigin",
        { name: { name: origin.name }, origin: address },
        { role: origin.roleLabel },
      )
    : workSentence("who.redirectOrigin", { origin: address }, { role: origin.roleLabel });
}

/**
 * The agent's name as parts: `Verified: “Claude”`, `Says it is “Grok”`, or the plain name of an
 * app on a computer or one whose verification was withdrawn.
 */
export function agentWhoNameParts(who: AgentWho): readonly SentencePart[] {
  if (who.verified) return workSentence("who.verifiedAs", { name: { name: who.heading } });
  if (who.selfAsserted) return workSentence("who.saysItIs", { name: { name: who.heading } });
  return [{ name: who.heading }];
}

/**
 * The agent's name as every surface says it: "Verified: “Claude”", "Says it is “Grok”", or the
 * plain name of an app on a computer or one whose verification was withdrawn.
 */
export function agentWhoName(who: AgentWho): string {
  if (who.verified || who.selfAsserted) return plainSentence(agentWhoNameParts(who));
  return who.heading;
}

/** "No longer verified since Nov 20, 2026", or null while it is. */
export function agentWithdrawnLine(who: AgentWho, locale?: string): string | null {
  if (!who.withdrawnSince) return null;
  const date = new Date(who.withdrawnSince).toLocaleDateString(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
  return workWords("who.withdrawn", { date });
}

function hostOf(value: string | null): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname || null;
  } catch {
    return null;
  }
}

/** An origin as an address, from URL parsing (`siteOrigin`); nothing for one that does not parse. */
function originParts(value: string | null): readonly SentencePart[] {
  const origin = value === null ? null : siteOrigin(value);
  return origin === null ? [] : [{ address: origin }];
}
