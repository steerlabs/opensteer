import type { AccountDeploymentDirectoryUnavailable } from "@opensteer/client/connections";
import { mainComputerAwayWords } from "@opensteer/client/feedback";
import { accountSignInProviderLabel, type AccountSignInProvider } from "@opensteer/core";
import type { DesktopAccountAuthState } from "@opensteer/protocol/desktop";
import { Share } from "react-native";
import { thisPhoneNoun } from "../computers/phone-noun.js";
import {
  accountDirectoryUnavailablePresentation,
  accountDoorPresentation,
} from "./account-door.js";

export type WelcomeScreenMode = "empty" | "opening" | "signed-out" | "unreachable";

export interface WelcomeProps {
  readonly account: DesktopAccountAuthState["account"];
  readonly failure: string | null;
  readonly mode: WelcomeScreenMode;
  readonly onAccount: () => void;
  readonly onCloudComputer?: () => void;
  readonly onRefresh?: () => Promise<void> | void;
  readonly onSignOut?: () => void;
  readonly onSwitchSignIn?: (provider: AccountSignInProvider) => void;
  readonly portalOrigin: string | null;
  readonly refreshing?: boolean;
  readonly signInHint?: AccountSignInProvider | null;
  readonly signedInAs?: string | null;
  readonly signingIn: boolean;
  readonly signingOut?: boolean;
  readonly unavailable?: readonly AccountDeploymentDirectoryUnavailable[];
}

export const welcomeCopy = {
  cloudComputer: "Get a Cloud Computer",
  emptyDetail: "It needs a Mac.",
  emptyDetailWithCloud: "It needs a Mac or a Cloud Computer.",
  emptyTitle: "Opensteer isn't set up yet.",
  mac: "Get Opensteer for Mac",
  opening: "Opening…",
  signOut: "Sign out",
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

export interface WelcomePresentation {
  readonly account: { readonly disabled: boolean; readonly label: string } | null;
  readonly detail: string | null;
  readonly failure: string | null;
  readonly footer: string | null;
  readonly macLink: string | null;
  readonly mismatchLine: string | null;
  readonly mode: WelcomeScreenMode;
  readonly signInLine: string | null;
  readonly signedInAs: string | null;
  readonly switchSignIn: EmptySignInSwitch | null;
  readonly title: string;
}

/** What the root welcome, opening, empty, and unreachable states show, shared by iOS and Android. */
export function welcomePresentation(props: WelcomeProps): WelcomePresentation {
  const door = accountDoorPresentation(props.account, props.signingIn, thisPhoneNoun);
  const unavailableEntries = props.unavailable ?? [];

  if (props.mode === "opening") {
    return {
      account: null,
      detail: null,
      failure: props.failure,
      footer: null,
      macLink: null,
      mismatchLine: null,
      mode: "opening",
      signInLine: null,
      signedInAs: props.signedInAs ?? null,
      switchSignIn: null,
      title: welcomeCopy.opening,
    };
  }

  if (props.mode === "empty") {
    const provider = props.account.identity?.signInProvider ?? null;
    const hint = props.signInHint ?? null;
    const mismatch = provider !== null && hint !== null && hint !== provider;
    return {
      account: null,
      // A Cloud Computer is named only where the phone offers one (`phoneOffersCloudComputer`).
      detail: props.onCloudComputer ? welcomeCopy.emptyDetailWithCloud : welcomeCopy.emptyDetail,
      failure: props.failure,
      footer: welcomeCopy.waiting,
      macLink: props.portalOrigin ? `${props.portalOrigin}/mac` : null,
      mismatchLine: mismatch ? `On your Mac you used ${accountSignInProviderLabel(hint)}.` : null,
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
    const first = unavailableEntries[0];
    if (first !== undefined) {
      const entry = accountDirectoryUnavailablePresentation(first);
      // Not answering is the main computer asleep or signed out; anything else is said by its own reason.
      const away =
        first.reason === "host-unavailable"
          ? mainComputerAwayWords(first.name, first.signedOut === true)
          : null;
      return {
        account: null,
        detail: away?.detail ?? `${entry.detail} ${welcomeCopy.unreachableConnects}`,
        failure: props.failure,
        footer: null,
        macLink: null,
        mismatchLine: null,
        mode: "unreachable",
        signInLine: null,
        signedInAs: props.signedInAs ?? null,
        switchSignIn: null,
        title: away?.title ?? `Can't reach ${first.name}`,
      };
    }
    return {
      account: null,
      detail: props.failure ?? welcomeCopy.unreachableAccountDetail,
      failure: null,
      footer: null,
      macLink: null,
      mismatchLine: null,
      mode: "unreachable",
      signInLine: null,
      signedInAs: props.signedInAs ?? null,
      switchSignIn: null,
      title: welcomeCopy.unreachableAccountTitle,
    };
  }

  // Signed out: Opensteer mark, "Welcome to Opensteer", one primary sign-in button.
  const accountFailure =
    (props.account.status === "error" || !props.account.available) &&
    (props.account.detail !== null || !props.account.available)
      ? door.description
      : null;

  return {
    account: { disabled: door.disabled, label: door.title },
    detail: null,
    failure: props.failure ?? accountFailure,
    footer: null,
    macLink: null,
    mismatchLine: null,
    mode: "signed-out",
    signInLine: null,
    signedInAs: null,
    switchSignIn: null,
    title: welcomeCopy.title,
  };
}

export function shareMacLink(url: string): void {
  void Share.share({ message: url, url }).catch(() => undefined);
}
