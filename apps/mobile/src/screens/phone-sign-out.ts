import { deviceRemovalProfiles, phoneProfileRemoval } from "@opensteer/client/computers";
import { clientDisplayName } from "@opensteer/client/feedback";
import type { MachineSummary } from "@opensteer/protocol";
import { Alert } from "react-native";
import type { AccountSignOutRemoval, MobileClient } from "../client/mobile-client.js";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { listedPhone, phoneKeepsScreen } from "../iphone-apps/phone-kept.js";

/*
 * The one home for "this phone signs out", in two kinds:
 * - out of the account (`signOutOfAccount`): asked only when the phone leaves the account's
 *   Opensteer it is a device of; otherwise nothing goes, and it signs out at once;
 * - out of one Opensteer (`confirmPhoneLeaves`).
 * Leaving an Opensteer deletes the browser profiles kept on this phone for it, so that button is
 * red. Both end with where the agents are, said only as far as it is true.
 */

/**
 * Where the account's agents are while this phone signs out. Null when nothing can truthfully be
 * said: no Opensteer yet, a Cloud Computer that is stopped or still being set up, or not known.
 */
export type PhoneAgents = {
  /** The computer they are on, by its own name when known. */
  readonly computer: string | null;
  /** It is the account's Cloud Computer, which is called that. */
  readonly cloud?: boolean;
  /** It runs them now; false while it can't be reached, when they wait on it. */
  readonly running: boolean;
} | null;

/** "Your agents keep running on Studio Mac.", "Your agents stay on Studio Mac.", or nothing. */
export function phoneAgentsWords(agents: PhoneAgents): string | null {
  if (agents === null) return null;
  const on = agents.cloud ? "your Cloud Computer" : clientDisplayName(agents.computer);
  return agents.running ? `Your agents keep running on ${on}.` : `Your agents stay on ${on}.`;
}

/**
 * What signing this phone's app out of an Opensteer does to the phone there: screen control set
 * up there keeps it listed. `screen` is undefined where that Home can't be read now.
 */
export function phoneLeaves(
  noun: string,
  deploymentName: string,
  screen?: boolean,
  profiles = `Browser profiles kept on this ${noun} for it are deleted.`,
): string {
  const outcome =
    screen === true
      ? `this ${noun} stays listed with screen control only.`
      : screen === false
        ? `this ${noun} is removed.`
        : `this ${noun} stays listed only if screen control is set up.`;
  return `When ${deploymentName} receives the sign-out request, ${outcome} ${profiles} ${phoneProfileRemoval}`;
}

/**
 * This phone among an Opensteer's devices: null when it only has a sign-in there; whether that
 * Opensteer keeps it, with screen control only, once its devices have been read, and nothing about
 * it before.
 */
export type PhoneThere = { readonly screen?: boolean; readonly profileLoss?: string } | null;

/**
 * Read from the Opensteer as this phone holds it: a phone whose screen control is set up stays
 * even while its Mac is away. One not read, or not listing this phone, says nothing.
 */
export function thisPhoneThere(
  enrollment:
    | { readonly state: string; readonly deploymentId: string; readonly runnerId?: string }
    | null
    | undefined,
  deploymentId: string,
  home:
    | {
        readonly machines: readonly MachineSummary[];
        readonly browserProfiles?: Parameters<typeof deviceRemovalProfiles>[1];
      }
    | null
    | undefined,
): PhoneThere {
  if (enrollment?.deploymentId !== deploymentId) return null;
  const runnerId = enrollment.state === "enrolled" ? enrollment.runnerId : null;
  const screen = phoneKeepsScreen(home?.machines, runnerId);
  const phone = listedPhone(home?.machines ?? [], runnerId);
  const profileLoss =
    phone && home?.browserProfiles && deviceRemovalProfiles(phone, home.browserProfiles, true);
  return {
    ...(screen === undefined ? {} : { screen }),
    ...(profileLoss ? { profileLoss } : {}),
  };
}

export interface PhoneSignOutWords {
  readonly title: string;
  readonly detail: string;
  readonly cancel: string;
  readonly confirm: string;
  /** Something is deleted, so the button is the destructive red. */
  readonly destructive: boolean;
}

/**
 * Signing this phone out of the account, when that takes something from it: the phone leaves the
 * account's Opensteer it is a device of, and the browser profiles it keeps for it are deleted.
 * Null when nothing goes, and then nothing is asked.
 */
export function accountSignOutWords(
  removal: AccountSignOutRemoval | null,
  agents: PhoneAgents,
  noun: "iPhone" | "phone" = thisPhoneNoun,
): PhoneSignOutWords | null {
  if (removal === null) return null;
  return {
    title: `Sign out of Opensteer on this ${noun}?`,
    detail: sentences([phoneLeaves(noun, removal.name, removal.screen), phoneAgentsWords(agents)]),
    cancel: "Cancel",
    confirm: "Sign out",
    destructive: true,
  };
}

/**
 * Signing this phone out of one Opensteer, from its own page, the list of computers or Settings:
 * what happens to the phone there, the browser profiles that are deleted with it, and where the
 * agents are. A phone that only has a sign-in there only forgets it.
 */
export function phoneLeavesWords(
  input: {
    /** The Opensteer this phone signs out of, by its name. */
    readonly name: string;
    readonly phone: PhoneThere;
    readonly agents: PhoneAgents;
  },
  noun: "iPhone" | "phone" = thisPhoneNoun,
): PhoneSignOutWords {
  return {
    title: `Sign out of ${input.name} on this ${noun}?`,
    detail: sentences([
      input.phone === null
        ? `This ${noun} forgets its sign-in for ${input.name}.`
        : phoneLeaves(noun, input.name, input.phone.screen, input.phone.profileLoss),
      phoneAgentsWords(input.agents),
    ]),
    cancel: "Cancel",
    confirm: "Sign out",
    destructive: input.phone !== null,
  };
}

/** What signing out of the account uses, as each screen already holds it. */
export interface AccountSignOut {
  readonly client: Pick<MobileClient, "accountSignOutRemoves" | "getSnapshot" | "signOutAccount">;
  /** Null where the app has no notifications. */
  readonly notifications: { readonly registration: { signOut(): Promise<void> } } | null;
  /** The account's Cloud Computers, by their Opensteer. */
  readonly cloudIds: ReadonlySet<string>;
  /** Signing out to go on opening the computer a link asked for, with a different account. */
  readonly continueOpening?: boolean;
}

/**
 * The one way this phone signs out of the account. It asks first only when that takes something
 * from this phone, then hands `run` the sign-out to start, so each screen shows its own progress
 * and failure. The client clears cached tasks and transcripts and withdraws notifications while
 * it still holds the account credential. Then it signs out of the account.
 */
export function signOutOfAccount(
  input: AccountSignOut,
  run: (signOut: () => Promise<void>) => void,
): void {
  const { notifications } = input;
  // Whatever fails, even before the client's first await, is the sign-out's failure to show.
  const signOut = async (): Promise<void> => {
    await input.client.signOutAccount({
      ...(input.continueOpening ? { continueOpening: true } : {}),
      ...(notifications ? { withdraw: () => notifications.registration.signOut() } : {}),
    });
  };
  const removal = input.client.accountSignOutRemoves();
  const words = accountSignOutWords(removal, removal && removalAgents(input, removal));
  if (words === null) run(signOut);
  else ask(words, () => run(signOut));
}

/** The agents are on the Opensteer this phone leaves: running while it can be reached. */
function removalAgents(input: AccountSignOut, removal: AccountSignOutRemoval): PhoneAgents {
  const row = input.client
    .getSnapshot()
    .rows.find((candidate) => candidate.deploymentId === removal.deploymentId);
  return {
    computer: row?.name ?? removal.name,
    cloud: input.cloudIds.has(removal.deploymentId),
    running: row?.status === "connected",
  };
}

/** Asks before signing this phone out of one Opensteer, in the platform's own alert. */
export function confirmPhoneLeaves(
  input: Parameters<typeof phoneLeavesWords>[0],
  onSignOut: () => void,
): void {
  ask(phoneLeavesWords(input), onSignOut);
}

function ask(words: PhoneSignOutWords, onSignOut: () => void): void {
  Alert.alert(words.title, words.detail, [
    { style: "cancel", text: words.cancel },
    {
      onPress: onSignOut,
      text: words.confirm,
      ...(words.destructive ? { style: "destructive" as const } : {}),
    },
  ]);
}

function sentences(parts: readonly (string | null)[]): string {
  return parts.filter((part): part is string => part !== null).join(" ");
}
