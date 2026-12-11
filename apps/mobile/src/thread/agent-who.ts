import {
  agentWithdrawnLine,
  phoneSentence,
  workSentence,
  workWords,
  type AgentWho,
} from "@opensteer/client/host";

/** "Says it is “Grok”" for a self-given name; the Home's own heading otherwise. */
export function whoHeading(who: AgentWho): string {
  return who.selfAsserted
    ? phoneSentence(workSentence("who.saysItIs", { name: { name: who.heading } }))
    : who.heading;
}

/** The identity lines a consent screen or an agent's page shows, in order. */
export function whoLines(
  who: AgentWho,
  options: { readonly consent: boolean },
): {
  readonly heading: string;
  readonly detail: string;
  readonly verified: boolean;
  /** "No longer verified since …" with what to do about it, once it was withdrawn. */
  readonly withdrawn: { readonly line: string; readonly detail: string } | null;
  /** "Only allow this if you started it yourself.", on consent only. */
  readonly warning: string | null;
} {
  const line = agentWithdrawnLine(who);
  return {
    heading: whoHeading(who),
    detail: phoneSentence(who.detailParts),
    verified: who.verified,
    withdrawn: line === null ? null : { line, detail: workWords("who.withdrawnDetail") },
    warning: options.consent ? who.warning : null,
  };
}
