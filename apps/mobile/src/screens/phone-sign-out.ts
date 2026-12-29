import { deviceRemovalProfiles, phoneProfileRemoval } from "@opensteer/client/computers";
import { clientDisplayName } from "@opensteer/client/feedback";
import {
  hostMessageOutbox,
  unsentSignOutLines,
  type MessageOutboxReview,
} from "@opensteer/client/host";
import type { MachineSummary } from "@opensteer/protocol";
import { Alert } from "react-native";
import type { AccountSignOutRemoval, MobileClient, UnsentCounts } from "../client/mobile-client.js";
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

const unsentLines = (noun: "iPhone" | "phone", unsent?: UnsentCounts) =>
  unsent
    ? unsentSignOutLines(`on this ${noun}`, unsent.messages, unsent.drafts, {
        elsewhere: unsent.elsewhere,
        unreadable: (unsent.review?.unreadable ?? 0) > 0,
      })
    : [];

/**
 * Signing this phone out of the account, when that takes something from it: the phone leaves the
 * account's Opensteer it is a device of, and the browser profiles it keeps for it are deleted.
 * Null when nothing goes, and then nothing is asked.
 */
export function accountSignOutWords(
  removal: AccountSignOutRemoval | null,
  agents: PhoneAgents,
  noun: "iPhone" | "phone" = thisPhoneNoun,
  unsent?: UnsentCounts,
): PhoneSignOutWords | null {
  const extra = unsentLines(noun, unsent);
  if (removal === null && extra.length === 0) return null;
  return {
    title: `Sign out of Opensteer on this ${noun}?`,
    detail: sentences([
      removal === null ? null : phoneLeaves(noun, removal.name, removal.screen),
      ...extra,
      removal === null ? null : phoneAgentsWords(agents),
    ]),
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
    readonly unsent?: UnsentCounts;
  },
  noun: "iPhone" | "phone" = thisPhoneNoun,
): PhoneSignOutWords {
  const extra = unsentLines(noun, input.unsent);
  return {
    title: `Sign out of ${input.name} on this ${noun}?`,
    detail: sentences([
      input.phone === null
        ? `This ${noun} forgets its sign-in for ${input.name}.`
        : phoneLeaves(noun, input.name, input.phone.screen, input.phone.profileLoss),
      ...extra,
      phoneAgentsWords(input.agents),
    ]),
    cancel: "Cancel",
    confirm: "Sign out",
    destructive: input.phone !== null || extra.length > 0,
  };
}

type SignOutClient = {
  countUnsent(deploymentId: string | null): UnsentCounts | Promise<UnsentCounts>;
  readonly getSnapshot?: MobileClient["getSnapshot"];
};

const counting = new WeakSet<object>();
function withUnsent(
  client: SignOutClient,
  deploymentId: string | null,
  present: (unsent: UnsentCounts) => void,
): void {
  if (counting.has(client)) return;
  const result = client.countUnsent(deploymentId);
  if (!("then" in result)) {
    present(result);
    return;
  }
  counting.add(client);
  void result.then(
    (unsent) => {
      counting.delete(client);
      present(unsent);
    },
    () => {
      counting.delete(client);
      present({ messages: null, drafts: null, review: null });
    },
  );
}

/** What signing out of the account uses, as each screen already holds it. */
export interface AccountSignOut {
  readonly client: Pick<MobileClient, "accountSignOutRemoves" | "getSnapshot" | "signOutAccount"> &
    SignOutClient;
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
  withUnsent(input.client, null, (counts) => {
    const signOut = async (): Promise<void> => {
      await input.client.signOutAccount({
        ...(counts.review !== undefined ? { review: counts.review } : {}),
        ...(input.continueOpening ? { continueOpening: true } : {}),
        ...(notifications ? { withdraw: () => notifications.registration.signOut() } : {}),
      });
    };
    const open = openOutbox(input.client, null, counts.keptDeployments);
    // Send first reaches the Opensteer open now; what waits for others is said, not sent.
    const known = Boolean(input.client.getSnapshot().selection?.hostClient) && !open?.loading;
    const unsent = {
      ...counts,
      elsewhere: known ? Math.max(0, (counts.messages ?? 0) - (open?.unsent ?? 0)) : 0,
    };
    const removal = input.client.accountSignOutRemoves();
    const words = accountSignOutWords(
      removal,
      removal && removalAgents(input, removal),
      thisPhoneNoun,
      unsent,
    );
    if (words === null) run(signOut);
    else ask(words, () => run(signOut), sendFirstAction(open));
  });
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

export type ConfirmPhoneLeavesInput = Parameters<typeof phoneLeavesWords>[0] & {
  readonly client?: SignOutClient;
  readonly deploymentId?: string | null;
};

/** Asks before signing this phone out of one Opensteer, in the platform's own alert. */
export function confirmPhoneLeaves(
  input: ConfirmPhoneLeavesInput,
  onSignOut: (review?: MessageOutboxReview | null) => void,
): void {
  const deploymentId = input.deploymentId ?? null;
  const present = (unsent?: UnsentCounts) =>
    ask(
      phoneLeavesWords(unsent ? { ...input, unsent } : input),
      unsent?.review === undefined ? onSignOut : () => onSignOut(unsent.review),
      sendFirstAction(openOutbox(input.client, deploymentId)),
    );
  if (!input.client) {
    present(input.unsent);
    return;
  }
  if (deploymentId === null) {
    present({ messages: null, drafts: null, review: null });
    return;
  }
  withUnsent(input.client, deploymentId, present);
}

/** The waiting messages of the Opensteer open now, when signing out would take them. */
function openOutbox(
  client: SignOutClient | undefined,
  deploymentId: string | null,
  kept?: ReadonlySet<string>,
) {
  const sel = client?.getSnapshot?.().selection;
  if (!sel?.hostClient) return null;
  if (
    deploymentId !== null
      ? sel.deploymentId !== deploymentId
      : sel.deploymentId !== null && kept?.has(sel.deploymentId)
  )
    return null;
  const outbox = hostMessageOutbox(sel.hostClient);
  if (!outbox) return null;
  const { loading, messages } = outbox.getSnapshot();
  const unsent = messages.filter(({ phase }) => phase !== "restoring");
  const sendable = unsent.filter(
    ({ phase, rejection }) =>
      phase === "waiting" || (phase === "rejected" && rejection?.code === "unconfirmed"),
  );
  return {
    connection: sel.hostClient.connection,
    loading,
    outbox,
    sendable,
    unsent: unsent.length,
  };
}

function sendFirstAction(open: ReturnType<typeof openOutbox>) {
  if (!open || open.loading || open.sendable.length === 0) return null;
  const { connection, outbox, sendable } = open;
  return () => {
    if (connection.getSnapshot().phase !== "ready") {
      Alert.alert(
        "Couldn’t send",
        "Your messages couldn’t be sent right now. You’re still signed in.",
      );
      return;
    }
    connection.retry();
    for (const { localId } of sendable) void outbox.retry(localId);
  };
}

function ask(
  words: PhoneSignOutWords,
  onSignOut: () => void,
  sendFirst?: (() => void) | null,
): void {
  Alert.alert(words.title, words.detail, [
    { style: "cancel", text: words.cancel },
    ...(sendFirst ? [{ onPress: sendFirst, text: "Send first" }] : []),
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
