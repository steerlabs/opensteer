/** The cause of the message that wakes a task when work it left running has news. */
export const backgroundWakeCause = "background-work";
/** The cause of the note that work a task left running was ended without its agent. */
export const backgroundEndedCause = "background-work-ended";
/** Why, where an agent's own loss of access ended it. */
export const backgroundAgentLostText =
  "An agent that worked in this task lost some or all of its access, so programs left running here were stopped.";

/** What a task reads when `items` ended without its agent, for `reason`. */
export function backgroundEndedText(reason: string, items: readonly { readonly label: string }[]) {
  const more = items.length - 10;
  return [
    reason,
    ...items.slice(0, 10).map(({ label }) => `- ${label}`),
    ...(more > 0 ? [`- ${more} more`] : []),
  ].join("\n");
}
