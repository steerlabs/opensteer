import type { MachineSummary } from "@opensteer/protocol";
import { isHomeDevice } from "./devices.js";

/** One thing the Mac holds for agents that is not a switch: passwords, Chrome sign-ins, iMessage. */
export interface OnThisMacRow {
  readonly id: "passwords" | "chrome" | "imessage";
  readonly title: string;
  readonly detail: string;
  /** Opens the Passwords window here, goes to the page that manages it, or nothing. */
  readonly action:
    | { readonly kind: "open-passwords"; readonly label: string }
    | { readonly kind: "go"; readonly label: string; readonly to: string }
    | null;
}

export interface OnThisMacInput {
  readonly machine: MachineSummary;
  /** This window is Opensteer's desktop app on that Mac. */
  readonly here: boolean;
  /** Connected Chrome profiles and the sites agents may sign in to; null while unread. */
  readonly chrome: {
    readonly sources: readonly { readonly name: string; readonly connected: boolean }[];
    readonly sites: readonly unknown[];
  } | null;
  /** The iMessage accounts agents answer through; null while unread. */
  readonly imessage:
    | readonly {
        readonly displayName: string;
        readonly handle: string | null;
        readonly status: "connected" | "needs-attention" | "paused" | "revoked";
      }[]
    | null;
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The "On this Mac" rows on a Mac's page. Null for anything that is not a Mac. Passwords and cards
 * stay in the Mac's own Passwords window: only the Mac itself opens it.
 */
export function onThisMacRows(input: OnThisMacInput): readonly OnThisMacRow[] | null {
  const { machine } = input;
  if (machine.device?.platform !== "macos" || machine.phoneDisplay) return null;
  const rows: OnThisMacRow[] = [
    {
      id: "passwords",
      title: "Saved passwords and cards",
      detail: input.here
        ? "Agents ask before Opensteer fills one in"
        : `Managed on ${machine.name}`,
      action: input.here ? { kind: "open-passwords", label: "Open" } : null,
    },
  ];
  if (input.chrome) {
    const connected = input.chrome.sources.filter((source) => source.connected).length;
    const siteCount = input.chrome.sites.length;
    rows.push({
      id: "chrome",
      title: "Chrome sign-ins",
      detail:
        input.chrome.sources.length === 0
          ? "No Chrome connected"
          : `${count(siteCount, "site", "sites")} · ${count(connected, "Chrome profile", "Chrome profiles")} connected`,
      action: { kind: "go", label: "Manage", to: "/settings/sign-ins/chrome" },
    });
  }
  const imessage = (input.imessage ?? []).filter((account) => account.status !== "revoked");
  const account = imessage[0];
  if (account || isHomeDevice(machine)) {
    rows.push({
      id: "imessage",
      title: "iMessage",
      detail: !account
        ? "Not connected"
        : account.status === "connected"
          ? // The account's handle is an address: Messaging draws it as one, so it is not said here.
            "Connected"
          : account.status === "paused"
            ? "Paused"
            : "Needs attention",
      action: { kind: "go", label: account ? "Manage" : "Set up", to: "/settings/messaging" },
    });
  }
  return rows;
}
