/**
 * What somebody agrees to once before they go into the Cloud Computer they were given. The whole
 * page's words stand here and nowhere else.
 *
 * Whoever changes them changes `draft` too: everybody is asked again at their next visit, and
 * nothing that runs is stopped. A point is one line: `**bold**`, `[a link](terms.md)` to one of
 * `beforeYouStartLinks`, and the marks {CONTACT} and {DATE}, which the Account fills in from its
 * setting (`OPENSTEER_CLOUD_COMPUTER_PREVIEW_JSON`) and the person's own day.
 */
export interface Agreement {
  readonly version: string;
  readonly title: string;
  readonly lead: string;
  readonly points: readonly string[];
  readonly agree: string;
  readonly button: string;
  /** Under the button, for who doesn’t agree: their computer is being made since it was given. */
  readonly refuse: string;
  readonly refuseLink: string;
}

const draft = "2026-12-30-draft-14";

const ownAi =
  "**Choose your AI.** Sign in with your plan or add an API key. Your provider's rules and charges apply. To use your plan or key, open Settings → AI for your Cloud Computer. For Claude, choose Claude Code and follow the sign-in link. For ChatGPT, choose Codex and sign in with your browser or a device code. Your messages and what the agent reads, including parts of your files, can go to your provider.";
const includedAi =
  "**Choose your AI.** You can use the AI we include, up to a weekly limit, or your own: sign in with your plan or add an API key. If you use your own AI, your provider's rules and charges apply. Included AI ends early if the shared budget runs out. We cover up to $5 or 1,000 calls a week, whichever comes first. At the weekly limit, wait until Thursday at 18:00 UTC or choose your own AI. To use your plan or key, open Settings → AI for your Cloud Computer. For Claude, choose Claude Code and follow the sign-in link. For ChatGPT, choose Codex and sign in with your browser or a device code. If you choose the included AI, your messages and what the agent reads, including parts of your files, pass through Opensteer to Anthropic. We count requests and their cost. If you use your own AI, your work can go to your provider.";

const noBrowser =
  "**What can I open?** Your computer runs Ubuntu without a separate desktop. A cloud browser isn't available yet.";
const ownBrowser =
  "**What can I open?** Your computer runs Ubuntu without a separate desktop. Your Cloud Computer has its own browser. Some sites may turn you away. This browser has no sound and does not save downloads.";

/**
 * The text for what the Account gives everybody: with or without an AI we include, with or without a
 * browser on the computer. Each of the four has its own version, so nobody has agreed to another.
 */
export function agreementFor(included = false, browser = false): Agreement {
  return {
    version: `${draft}${included ? ".ai" : ""}${browser ? ".browser" : ""}`,
    title: "Before you start",
    lead: "You’re one of the first people to try the Cloud Computer. Please read this before you open it.",
    points: [
      "**Who can see my work?** Your tasks, files and sign-ins are on our machines. One person at our company and the AI agents helping them can access your Cloud Computer and copies of its disks. Our rule for both is to look at your work only with your written permission or when the law requires it. See [Privacy](privacy.md).",
      "**Your agents can act as you.** Agents you run on Ubuntu can read other files and use your sign-ins there. They can install programs and change files. Stopping an agent doesn't undo what it did.",
      "**Keep a copy of important work elsewhere.** If you use Git, push your changes to a repository outside your Cloud Computer. If the disk is lost, everything you haven't copied or pushed can be gone. Your Home is where Opensteer keeps your tasks and conversations.",
      "**Keep sensitive work off this computer.** Please don't use it for banking, health records or your main email. Leave out your employer's secrets.",
      included ? includedAi : ownAi,
      browser ? ownBrowser : noBrowser,
      "**What we record.** We check how your computer runs and estimate how much data it sends and receives. For 14 days, we keep a record of which machine connected to which internet address and port, and when. That record does not include page contents or messages. An automatic check looks for failed connections. Our rule is to read individual records only to investigate a complaint.",
      "**How much data can I use?** A day is 30 GB, up and down together, and begins at midnight UTC. At the limit your computer rests until the next day begins. Your computer can also pause if the group reaches its shared limit.",
      "**Your Cloud Computer is free until {DATE}.** No card required. The preview doesn’t turn into a paid plan. We’ll write to you 14 days before your free time ends. If we offer a paid plan, you decide whether to sign up. When your free time ends, we switch the computer off. We keep it for 30 days, then delete it. If you've asked for your files by then and don't have them yet, we wait until you do.",
      "**To leave earlier,** choose Delete Cloud Computer on your Cloud Computer page, type “delete” and confirm. This keeps your Opensteer account. We delete your Cloud Computer, its disks and their copies. This takes a while. See [what records stay](privacy.md). For help, write to {CONTACT}. Leave out passwords, access codes and private work.",
    ],
    agree:
      "I’m 18 or older, I live in the United States, and I agree to the [Terms](terms.md) and the [Acceptable Use](acceptable-use.md) rules.",
    button: "Agree and Open My Computer",
    refuse:
      "We started making your computer when we invited you, so that you wait less. Don’t want it?",
    refuseLink: "Delete it",
  };
}

/** Whether what somebody agreed to says where their work goes with the AI we include. */
export function agreedToIncludedAi(version: string | null | undefined): boolean {
  return [false, true].some((browser) => version === agreementFor(true, browser).version);
}

export const beforeYouStartLinks: Readonly<Record<string, string>> = {
  "acceptable-use.md": "https://opensteer.com/acceptable-use",
  "privacy.md": "https://opensteer.com/privacy",
  "terms.md": "https://opensteer.com/terms",
};
