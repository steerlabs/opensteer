/**
 * A way to begin a task: a short title and a detail a person reads at a glance,
 * and the sentence it puts in the composer. A starter only ever fills the
 * draft; nothing is sent until the person sends it.
 */
export interface TaskStarter {
  readonly id?: string;
  readonly title: string;
  readonly detail: string;
  readonly text: string;
  readonly featured?: boolean;
  readonly home?: boolean;
}

/** Asks about the page a composer has picked up by itself, which the message carries. */
export const pageStarters: readonly TaskStarter[] = [
  {
    title: "Summarize",
    detail: "What this page says",
    text: "Summarize this page and what it asks of me",
  },
  {
    title: "Pull action items",
    detail: "Dates, asks, follow-ups",
    text: "List every action item, date and follow-up on this page",
  },
  {
    title: "Draft a reply",
    detail: "Friendly, under 80 words",
    text: "Draft a friendly reply to this, under 80 words",
  },
];
