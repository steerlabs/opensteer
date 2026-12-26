import { cantOpenWords, cloudWords } from "@opensteer/client/computers";
import type {
  AccountDeploymentDirectoryUnavailable,
  AccountOpensteer,
} from "@opensteer/client/connections";
import { accountSignInProviderLabel, type AccountSignInProvider } from "@opensteer/core";
import type { AccountSignInChoice, DesktopAccountAuthState } from "@opensteer/protocol/desktop";
import { Platform, Share } from "react-native";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import { cantWakeLabel } from "../computers/asleep-words.js";
import {
  accountDirectoryUnavailablePresentation,
  accountDoorPresentation,
} from "./account-door.js";

export type WelcomeScreenMode = "empty" | "opening" | "signed-out" | "unreachable";

export interface WelcomeProps {
  readonly account: DesktopAccountAuthState["account"];
  readonly failure: string | null;
  readonly mode: WelcomeScreenMode;
  /**
   * Starts signing in. With what the person chose, the account's page goes straight on to it;
   * without a choice (Other ways to sign in) the page shows every choice.
   */
  readonly onAccount: (choice?: AccountSignInChoice) => void;
  /** Closes the sign-in's browser: only where the platform lets the app close it. */
  readonly onCancelSignIn?: () => void;
  /** "Can't wake it?": what to try when the computer the agents run on is asleep. */
  readonly onCantWake?: () => void;
  readonly onCloudComputer?: () => void;
  readonly onRefresh?: () => Promise<void> | void;
  readonly onSignOut?: () => void;
  /**
   * Signs out to sign in another way, going on opening a computer link that is under way. With the
   * provider the person chose ("Sign in with … instead"), sign-in starts with it straight after;
   * without one ("Use a different sign-in"), the person chooses at Sign in.
   */
  readonly onSwitchSignIn?: (provider?: AccountSignInProvider) => void;
  readonly portalOrigin: string | null;
  readonly refreshing?: boolean;
  /** Where the sign-in's browser is while signing in: open, or back while sign-in finishes. */
  readonly signInBrowser?: "open" | "returned" | null;
  readonly signInHint?: AccountSignInProvider | null;
  readonly signedInAs?: string | null;
  readonly signingIn: boolean;
  /** What the person chose for the sign-in under way, when they chose. */
  readonly signingInWith?: AccountSignInChoice | null;
  readonly signingOut?: boolean;
  readonly unavailable?: readonly AccountDeploymentDirectoryUnavailable[];
  /**
   * The account's one Opensteer and why it can't open now, as the account's list says
   * (`opensteerDestination`); null when the list names none, or nothing that can't open.
   */
  readonly cantOpen?: AccountOpensteer | null;
  /** With no Opensteer yet, the account's Cloud Computer that is being set up, or is stopped. */
  readonly cloudComputer?: "setting-up" | "stopped" | null;
  /** What a stopped Cloud Computer's own page says of it (`cloudComputerReasonSentence`). */
  readonly cloudReason?: string | null;
}

export const welcomeCopy = {
  alreadyUse: "Already use Opensteer? Sign in with the same account.",
  cancel: "Cancel",
  cantWake: cantWakeLabel,
  cloudComputer: "Get a Cloud Computer",
  /** The quiet third way, for a person whose company has a sign-in of its own. */
  companySignIn: "Use your company sign-in",
  cloudPreparing: "Usually a few minutes. Opensteer opens here once it's ready.",
  continueInBrowser: "Continue in your browser",
  emptyDetail: "It needs a computer.",
  emptyDetailWithCloud: "It needs a computer or a Cloud Computer.",
  emptyTitle: "Opensteer isn't set up yet.",
  mac: "Get Opensteer for your computer",
  opening: "Opening…",
  /** The account's own page, with every way to sign in (the App Review account's email too). */
  otherWays: "Other ways to sign in",
  reason: "Sign in to reach your agents from anywhere.",
  seeCloudComputer: "See your Cloud Computer",
  signInThere: "Sign in there.",
  signOut: "Sign out",
  signingIn: "Signing in…",
  signingOut: "Signing out…",
  title: "Welcome to Opensteer",
  tryAgain: "Try again",
  unreachableAccountTitle: "Couldn't reach your Opensteer account",
  unreachableAccountDetail: "Check your connection and pull down to try again.",
  unreachableConnects: "It connects by itself when it returns.",
  useDifferentSignIn: "Use a different sign-in",
  waiting: "Opensteer opens here automatically as soon as it's ready.",
} as const;

export type EmptySignInSwitch =
  | {
      readonly kind: "hint";
      readonly label: string;
      readonly provider: AccountSignInProvider;
    }
  | { readonly kind: "different"; readonly label: string };

/** One "Continue with …" button: the provider the account's page goes straight on to. */
export interface WelcomeProvider {
  readonly label: string;
  readonly provider: AccountSignInProvider;
}

/** The signed-out Welcome's ways in. */
export interface WelcomeSignIn {
  /** "Already use Opensteer? Sign in with the same account." */
  readonly already: string;
  readonly disabled: boolean;
  readonly otherWays: string;
  readonly providers: readonly WelcomeProvider[];
}

/** While signing in: the browser is open over the app, or back while sign-in finishes. */
export interface WelcomeWaiting {
  /** Back from the browser: the app is finishing, and there is nothing to press. */
  readonly finishing: boolean;
}

export interface WelcomePresentation {
  /** The computer the agents run on is asleep: "Can't wake it?" has something to say. */
  readonly asleep: boolean;
  /** The account's Cloud Computer has a page that says more: "See your Cloud Computer". */
  readonly cloudComputer: boolean;
  readonly detail: string | null;
  /**
   * What else helps, under its own label ("Still not working?"), for every reason but asleep,
   * which has "Can't wake it?". The same help the website and the desktop app give.
   */
  readonly help: { readonly label: string; readonly tips: readonly string[] } | null;
  readonly failure: string | null;
  readonly footer: string | null;
  readonly macLink: string | null;
  readonly mismatchLine: string | null;
  readonly mode: WelcomeScreenMode;
  readonly signIn: WelcomeSignIn | null;
  readonly signInLine: string | null;
  readonly signedInAs: string | null;
  readonly switchSignIn: EmptySignInSwitch | null;
  readonly title: string;
  readonly waiting: WelcomeWaiting | null;
}

/**
 * Apple and Google, in the order a person here most likely wants: the one a Mac's link said the
 * account uses first; otherwise the platform's own first.
 */
export function signInProviderOrder(
  hint: AccountSignInProvider | null,
  os: string | undefined,
): readonly AccountSignInProvider[] {
  const first = hint ?? (os === "android" ? "google" : "apple");
  return first === "google" ? ["google", "apple"] : ["apple", "google"];
}

/** What the browser asks of the person while it is open. */
export function signInWaitingDetail(provider: AccountSignInChoice | null | undefined): string {
  if (provider === "company") return "Enter your work email there.";
  return provider
    ? `Sign in with ${accountSignInProviderLabel(provider)} there.`
    : welcomeCopy.signInThere;
}

const quiet = {
  asleep: false,
  cloudComputer: false,
  detail: null,
  help: null,
  footer: null,
  macLink: null,
  mismatchLine: null,
  signIn: null,
  signInLine: null,
  switchSignIn: null,
  waiting: null,
} as const satisfies Partial<WelcomePresentation>;

/** What the root welcome, opening, empty, and unreachable states show, shared by iOS and Android. */
export function welcomePresentation(props: WelcomeProps): WelcomePresentation {
  const unavailableEntries = props.unavailable ?? [];

  if (props.mode === "opening") {
    return {
      ...quiet,
      failure: props.failure,
      mode: "opening",
      signedInAs: props.signedInAs ?? null,
      title: welcomeCopy.opening,
    };
  }

  if (props.mode === "empty") {
    const provider = props.account.identity?.signInProvider ?? null;
    const hint = props.signInHint ?? null;
    const mismatch = provider !== null && hint !== null && hint !== provider;
    return {
      ...quiet,
      // A Cloud Computer is named only where the phone offers one (`phoneOffersCloudComputer`).
      detail: props.onCloudComputer ? welcomeCopy.emptyDetailWithCloud : welcomeCopy.emptyDetail,
      failure: props.failure,
      footer: welcomeCopy.waiting,
      macLink: props.portalOrigin ? `${props.portalOrigin}/mac` : null,
      mismatchLine: mismatch
        ? `On your computer you used ${accountSignInProviderLabel(hint)}.`
        : null,
      mode: "empty",
      signInLine: provider ? `Signed in with ${accountSignInProviderLabel(provider)}.` : null,
      signedInAs: props.signedInAs ?? null,
      switchSignIn: mismatch
        ? {
            kind: "hint",
            label: `Sign in with ${accountSignInProviderLabel(hint)} instead`,
            provider: hint,
          }
        : provider
          ? { kind: "different", label: welcomeCopy.useDifferentSignIn }
          : null,
      title: welcomeCopy.emptyTitle,
    };
  }

  if (props.mode === "unreachable") {
    if (props.cloudComputer === "setting-up")
      return {
        ...quiet,
        cloudComputer: true,
        detail: welcomeCopy.cloudPreparing,
        failure: props.failure,
        mode: "unreachable",
        signedInAs: props.signedInAs ?? null,
        title: cloudWords("cloud.preparing.title"),
      };
    const first = unavailableEntries[0];
    // Why it can't open, and what it runs on: the account's list says, or the one this phone
    // couldn't reach does. A Cloud Computer is never called asleep.
    const why =
      (props.cloudComputer === "stopped"
        ? {
            computer: null,
            kind: "cloud" as const,
            cantOpen: "cloud-stopped" as const,
            cloudReason: props.cloudReason ?? null,
          }
        : null) ??
      props.cantOpen ??
      (first?.reason === "host-unavailable"
        ? { computer: first.computer, kind: first.kind, signedOut: first.signedOut }
        : null);
    if (why) {
      const away = cantOpenWords(why.computer, why);
      return {
        ...quiet,
        asleep: away.case === "asleep",
        // A stopped one's page says why, and how to start it again.
        cloudComputer: away.case === "cloud-stopped",
        detail: away.detail,
        failure: props.failure,
        help: away.case === "asleep" ? null : away.help,
        mode: "unreachable",
        signedInAs: props.signedInAs ?? null,
        title: away.title,
      };
    }
    if (first !== undefined) {
      // Anything else is said by its own reason.
      const entry = accountDirectoryUnavailablePresentation(first);
      return {
        ...quiet,
        detail: `${entry.detail} ${welcomeCopy.unreachableConnects}`,
        failure: props.failure,
        mode: "unreachable",
        signedInAs: props.signedInAs ?? null,
        title: `Can't reach ${first.name}`,
      };
    }
    return {
      ...quiet,
      detail: props.failure ?? welcomeCopy.unreachableAccountDetail,
      failure: null,
      mode: "unreachable",
      signedInAs: props.signedInAs ?? null,
      title: welcomeCopy.unreachableAccountTitle,
    };
  }

  // Signing in: the browser is open over the app, then back while the app finishes.
  if (props.signingIn || props.account.status === "authorizing") {
    const finishing = props.signInBrowser === "returned";
    return {
      ...quiet,
      detail: finishing ? null : signInWaitingDetail(props.signingInWith),
      failure: null,
      mode: "signed-out",
      signedInAs: null,
      title: finishing ? welcomeCopy.signingIn : welcomeCopy.continueInBrowser,
      waiting: { finishing },
    };
  }

  // Signed out: the Opensteer mark, "Welcome to Opensteer", why, and Continue with each provider.
  const door = accountDoorPresentation(props.account, false, thisPhoneNoun);
  const accountFailure =
    (props.account.status === "error" || !props.account.available) &&
    (props.account.detail !== null || !props.account.available)
      ? door.description
      : null;

  return {
    ...quiet,
    detail: welcomeCopy.reason,
    failure: props.failure ?? accountFailure,
    mode: "signed-out",
    signIn: {
      already: welcomeCopy.alreadyUse,
      disabled: door.disabled,
      otherWays: welcomeCopy.otherWays,
      providers: signInProviderOrder(props.signInHint ?? null, Platform.OS).map((provider) => ({
        label: `Continue with ${accountSignInProviderLabel(provider)}`,
        provider,
      })),
    },
    signedInAs: null,
    title: welcomeCopy.title,
  };
}

export function shareMacLink(url: string): void {
  void Share.share({ message: url, url }).catch(() => undefined);
}
