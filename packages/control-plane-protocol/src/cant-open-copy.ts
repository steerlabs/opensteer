import type { CantOpenReason, Opensteer } from "./destination.js";

/**
 * What the website and every app say while the account's Opensteer can't be opened, and what
 * helps. This module is the one source: the website's page, the desktop app and the phone draw
 * these words and choose only how to show them.
 *
 * No sentence names the account's address. Every screen that says these already shows which
 * account is signed in, and the phone draws an address only on its own
 * (`tests/mobile-address-text.test.ts`).
 */

/** The words a reason gets on what it runs on. A Cloud Computer or a server is never asleep. */
export type CantOpenCase =
  | "asleep"
  | "paused"
  | "computer-unreachable"
  | "server-unreachable"
  | "not-responding"
  | "cloud-stopped";

const cases = {
  asleep: { cloud: "not-responding", computer: "asleep", server: "server-unreachable" },
  paused: { cloud: "paused", computer: "paused", server: "paused" },
  unreachable: {
    cloud: "not-responding",
    computer: "computer-unreachable",
    server: "server-unreachable",
  },
  "not-responding": { cloud: "not-responding", computer: "asleep", server: "server-unreachable" },
  "cloud-stopped": { cloud: "cloud-stopped", computer: "cloud-stopped", server: "cloud-stopped" },
} as const satisfies Record<CantOpenReason, Record<Opensteer["kind"], CantOpenCase>>;

/** The computer an Opensteer runs on, in a sentence and at its start; never the Opensteer's name. */
export function runsOnName(
  kind: Opensteer["kind"],
  computer: string | null | undefined,
): { readonly start: string; readonly within: string } {
  if (kind === "cloud") return { start: "Your Cloud Computer", within: "your Cloud Computer" };
  if (computer) return { start: computer, within: computer };
  return kind === "server"
    ? { start: "Your server", within: "your server" }
    : { start: "Your computer", within: "your computer" };
}

export interface CantOpenText {
  /** Which words these are, for a screen that draws each its own way. */
  readonly case: CantOpenCase;
  /** "Studio is asleep", "Your Cloud Computer isn’t responding" */
  readonly title: string;
  readonly detail: string;
  /** What a message written meanwhile says instead of "Waiting to send". */
  readonly waiting: string;
  /** More help, under its own label. */
  readonly help: { readonly label: string; readonly tips: readonly string[] };
}

const support = "If this keeps happening, contact support from opensteer.com/help.";

/**
 * While an Opensteer that said why it goes is away. It is back within a moment, so there is nothing
 * to press, and after a minute the words for one that can't be reached take over.
 */
const backInAMoment = {
  detail: "It’ll be back in a moment.",
  waiting: "Sends when Opensteer is back",
  help: { label: "Still not working?", tips: [support] },
} as const;
export const leavingText = {
  updating: { title: "Opensteer is updating", ...backInAMoment },
  switching: { title: "Opensteer is switching computers", ...backInAMoment },
} as const;

/**
 * The words for why the account's Opensteer can't be opened (`CantOpenReason`), on what it runs
 * on. `name` is the computer's name as a sentence starts with it and as it is said inside one;
 * an app passes its own safe form of it. `cloudReason` is what a stopped Cloud Computer's own
 * page says of it (`cloudComputerReasonSentence`), when known.
 */
export function cantOpenText(
  reason: CantOpenReason,
  kind: Opensteer["kind"],
  input: {
    readonly name: { readonly start: string; readonly within: string };
    readonly cloudReason?: string | null | undefined;
  },
): CantOpenText {
  const { start, within } = input.name;
  switch (cases[reason][kind]) {
    case "asleep":
      return {
        case: "asleep",
        title: `${start} is asleep`,
        detail: "Wake it to use your agents.",
        waiting: `Sends when ${within} wakes`,
        help: {
          label: "Can’t wake it?",
          tips: [
            "Check that it’s on and connected to the internet.",
            "Open Opensteer on it.",
            "To keep agents running, stop it from sleeping in its settings.",
          ],
        },
      };
    case "paused":
      return {
        case: "paused",
        title: `Opensteer is paused on ${within}`,
        detail: "Opensteer was signed out there. Sign in on it again to start your agents.",
        waiting: `Sends when you sign in on ${within}`,
        help: {
          label: "Not near it?",
          tips: [
            "Your tasks and files are safe on it.",
            "Your agents start again as soon as you sign in there with this same account.",
          ],
        },
      };
    case "computer-unreachable":
      return {
        case: "computer-unreachable",
        title: `${start} can’t be reached`,
        detail: "Open Opensteer on it and sign in with this same account.",
        waiting: `Sends when ${within} can be reached`,
        help: {
          label: "Still can’t reach it?",
          tips: [
            "Check that it’s on and connected to the internet.",
            "Update Opensteer on it if it asks.",
          ],
        },
      };
    case "server-unreachable":
      return {
        case: "server-unreachable",
        title: `Can’t reach ${within}`,
        detail: "It may be off or offline. Try again in a minute.",
        waiting: `Sends when ${within} is back`,
        help: {
          label: "Still not working?",
          tips: [
            "Your tasks and files are safe on it.",
            "Check that it’s on and connected to the internet.",
            "Check that Opensteer is running on it.",
          ],
        },
      };
    case "not-responding":
      return {
        case: "not-responding",
        title: "Your Cloud Computer isn’t responding",
        detail: "It may be restarting. Try again in a minute.",
        waiting: "Sends when your Cloud Computer responds",
        help: {
          label: "Still not working?",
          tips: ["We haven’t checked your latest files yet.", support],
        },
      };
    case "cloud-stopped":
      return {
        case: "cloud-stopped",
        title: "Your Cloud Computer is stopped",
        detail:
          input.cloudReason || "Its page in your account says why, and how to start it again.",
        waiting: "Sends when your Cloud Computer is on again",
        help: { label: "Still not working?", tips: [support] },
      };
  }
}
