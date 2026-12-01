/**
 * A way to begin a task: a short title and a detail a person reads at a glance,
 * and the sentence it puts in the composer. A starter only ever fills the
 * draft; nothing is sent until the person sends it.
 *
 * Every client's Home offers the same ones, so the web and the phone say the
 * same thing about what Opensteer can do.
 */
export interface TaskStarter {
  readonly title: string;
  readonly detail: string;
  readonly text: string;
  readonly featured?: boolean;
}

/** Concrete asks for an empty Home: featured tour starter plus three safe everyday errands. */
export const taskStarters: readonly TaskStarter[] = [
  {
    title: "Show me what you can do here",
    detail: "Quick tour of this computer",
    text: "Show me what you can do here — check what devices, browsers, and tools are ready, and suggest one safe thing we can try together.",
    featured: true,
  },
  {
    title: "Find a flight",
    detail: "Kyoto, mid-March",
    text: "Find a flight to Kyoto in mid-March under $1,200 and hold the best two options",
  },
  {
    title: "Tidy Downloads",
    detail: "Sort, bin old installers",
    text: "Clean up my Downloads folder: sort by type, bin installers older than a month",
  },
  {
    title: "Build a photo site",
    detail: "In a new folder",
    text: "Set up a small website for my photos in a new folder",
  },
];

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
