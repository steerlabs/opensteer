/** The cause of the message that wakes a task when work it left running has news. */
export const backgroundWakeCause = "background-work";
/** The cause of the note that work a task left running was ended without its agent. */
export const backgroundEndedCause = "background-work-ended";

/** What a task reads when `items` ended without its agent, for `reason`. */
export function backgroundEndedText(reason: string, items: readonly { readonly label: string }[]) {
  const more = items.length - 10;
  return [
    reason,
    ...items.slice(0, 10).map(({ label }) => `- ${label}`),
    ...(more > 0 ? [`- ${more} more`] : []),
  ].join("\n");
}
