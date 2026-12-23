import type { PluginAccountReviewView } from "@opensteer/protocol";
import type { PluginConsentLine } from "./index.js";

/**
 * The connect window: one idea a screen and one main button, wherever it is opened from. Web and
 * the phone draw the same parts in the same order, each in its own look; `usePluginConnect`
 * decides what they are.
 */
export interface PluginConnectView {
  readonly screen: "connect" | "create-app" | "app-codes" | "waiting" | "done";
  readonly title: string;
  /** Where setup is, of `pluginOwnAppSteps`. */
  readonly step: number | null;
  readonly text: string | null;
  /** What connecting agrees to, before the button that agrees to it. */
  readonly facts: readonly PluginConsentLine[];
  /** Saved accounts to use instead of adding one. */
  readonly accounts: PluginConnectPick | null;
  /** Several ways in at one service, such as its regions. */
  readonly ways: PluginConnectPick | null;
  /** Something to paste at the service, copied exactly. */
  readonly copy: { readonly label: string; readonly value: string } | null;
  /** What to allow the person's own app at the service. */
  readonly permissions: readonly string[];
  readonly fields: readonly PluginConnectField[];
  readonly error: string | null;
  /** Null when nothing can be done here, and while `loading`. */
  readonly primary: PluginConnectPress | null;
  /** The main button is being made ready; its place is kept. */
  readonly loading: boolean;
  readonly note: string | null;
  /** To the screen before this one, keeping what was typed. The phone's own Back takes it too. */
  readonly back: (() => void) | null;
  readonly links: readonly PluginConnectPress[];
}
export const pluginOwnAppSteps = 2;

export interface PluginConnectPress {
  readonly label: string;
  /** The page it opens. */
  readonly url?: string;
  /** It leaves for the browser, as a `url` does. */
  readonly opens?: boolean;
  readonly busy?: boolean;
  readonly disabled?: boolean;
  readonly press: () => void;
}
export interface PluginConnectPick {
  readonly label: string;
  readonly choices: readonly {
    readonly value: string;
    readonly label: string;
    readonly detail: string | null;
  }[];
  readonly value: string;
  readonly pick: (value: string) => void;
}
export interface PluginConnectField {
  readonly key: string;
  readonly label: string;
  readonly description: string | null;
  readonly optional: boolean;
  /** Drawn hidden, as a password is. */
  readonly secret: boolean;
  readonly numeric: boolean;
  readonly choices: readonly string[] | null;
  readonly value: string;
  readonly change: (value: string) => void;
}

/**
 * The saved accounts worth offering, and the one to start on. One already linked is nothing to
 * choose, unless the plugin changed what it asks for: then using it again is why the person came.
 */
export function pluginConnectAccounts(review: PluginAccountReviewView) {
  const linked = new Set(review.linked);
  // An older Host doesn't say which links are out of date, so any of them may be.
  const stale = new Set(review.stale ?? review.linked);
  const offered = review.accounts
    .filter(({ id }) => !linked.has(id) || stale.has(id))
    .sort((a, b) => a.label.localeCompare(b.label));
  return { offered, first: offered.find(({ id }) => stale.has(id)) ?? offered[0] ?? null };
}
