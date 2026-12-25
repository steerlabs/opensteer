import type { CompanyState } from "@opensteer/protocol";
import { accessModeOptions } from "../host/access-modes.js";
import { formatTimeAgo } from "../host/thread-list-model.js";
import {
  companyIsTold,
  companyJoinFacts,
  companyMaySee,
  companyServerHost,
  companyWords,
} from "./company-words.js";

export interface CompanyMark {
  readonly label: string;
  /** `off`: there, and not on: nothing is wrong and nothing works. */
  readonly tone: "ok" | "warn" | "bad" | "off";
}

const waiting: CompanyMark = { label: "Waiting", tone: "warn" };
const needsAttention: CompanyMark = { label: "Needs attention", tone: "bad" };
const statusMarks: Record<CompanyState["status"], CompanyMark> = {
  // True without its server too, which may be out of reach.
  active: { label: "Joined", tone: "ok" },
  waiting,
  "join-again": { label: "Not connected", tone: "warn" },
  "not-joined": { label: "Not joined", tone: "warn" },
  ended: { label: "Ended", tone: "bad" },
  untrusted: needsAttention,
};

type Given = CompanyState["provides"]["accounts" | "plugins"][number];
const givenMarks: Record<Given["state"], CompanyMark> = {
  ready: { label: "Ready", tone: "ok" },
  installed: { label: "Installed", tone: "ok" },
  offered: { label: "Available", tone: "off" },
  off: { label: "Off", tone: "off" },
  waiting,
  error: needsAttention,
};

/** One thing the company gives, a row each. */
export interface CompanyItem {
  readonly key: string;
  readonly name: string;
  /** What it is, and the Home's reason when it doesn't work. */
  readonly detail: string | null;
  readonly mark: CompanyMark | null;
  readonly kind: "account" | "plugin" | null;
  /** The AI account or plugin it became, to open; null while there is none. */
  readonly id: string | null;
  /** A plugin the person can add from the catalog. */
  readonly offered: boolean;
}

function items(kind: "account" | "plugin", given: readonly Given[]): readonly CompanyItem[] {
  return given.map((thing) => ({
    key: `${kind}:${thing.key}`,
    name: thing.name,
    detail: [
      kind === "account" ? "AI account" : "Plugin",
      thing.problem ?? ("required" in thing && thing.required ? "Always on" : null),
    ]
      .filter(Boolean)
      .join(" · "),
    mark: givenMarks[thing.state],
    kind,
    id: thing.id ?? null,
    offered: thing.state === "offered",
  }));
}

const plain = (name: string, detail: string | null = null): CompanyItem => ({
  key: name,
  name,
  detail,
  mark: null,
  kind: null,
  id: null,
  offered: false,
});

/** Whether the way on is to join, for the first time or again. */
export function companyNeedsJoin({ status }: Pick<CompanyState, "status">): boolean {
  return status === "not-joined" || status === "ended" || status === "join-again";
}

/** The one way on: ask the server now, or join it again. Null for rules IT put here. */
const wayOn = (state: CompanyState): "check" | "join" | null =>
  state.source === "folder" ? null : companyNeedsJoin(state) ? "join" : "check";

const help = (state: CompanyState) =>
  state.supportUrl ? { label: `Get help from ${state.name}`, url: state.supportUrl } : null;

/** What the company limits, a sentence each. */
function limitLines({ limits, name }: CompanyState): readonly string[] {
  // Full access is no limit.
  const mode =
    limits.access !== "full-access" &&
    accessModeOptions.find((option) => option.mode === limits.access);
  const { accounts, agents, computers, phones, plugins } = limits.refused;
  const devices = [computers && "computers", phones && "phones"].filter(Boolean);
  const lines = [
    ...(mode ? [`Agents get “${mode.label}” access at most.`] : []),
    ...(accounts ? [`Only AI accounts from ${name} can be used.`] : []),
    ...(plugins ? [`Only plugins from ${name} can be used.`] : []),
    ...(agents ? ["Agents from outside Opensteer can’t connect."] : []),
    ...(devices.length ? [`Other ${devices.join(" and ")} can’t be added.`] : []),
  ];
  return lines.length > 0 ? lines : ["Nothing is limited."];
}

/** The way out of a company, or putting one away that ended; `confirm` is asked first. */
function leaving(name: string, inForce: boolean) {
  return inForce
    ? {
        title: `Leave ${name}`,
        detail: "What it gave goes away and its limits end. Your chats stay.",
        press: "Leave…",
        confirm: {
          title: `Leave ${name}?`,
          lines: [
            `The AI accounts, plugins and instructions from ${name} go away, and work that uses them stops.`,
            "Its limits end.",
            "Your chats and everything of your own stay.",
          ],
          press: "Leave",
        },
        words: { label: "leave your company", done: "left" },
      }
    : {
        title: `Forget ${name}`,
        detail: "Takes it out of Settings. Nothing else changes.",
        press: "Forget",
        confirm: null,
        words: { label: `forget ${name}`, done: "forgotten" },
      };
}

/** The Company page: one read of the state, said whole. */
export function companyPageView(state: CompanyState, now: Date) {
  const { joinedAt, lastAnswerAt, name, person, provides, server, source } = state;
  const gives: readonly CompanyItem[] = [
    ...(provides.instructions
      ? [plain("Instructions", "Your agents read them with every task.")]
      : []),
    ...(provides.skills.length > 0 ? [plain("Skills", provides.skills.join(", "))] : []),
    ...items("account", provides.accounts),
    ...items("plugin", provides.plugins),
  ];
  const joined =
    joinedAt && `joined ${new Date(joinedAt).toLocaleDateString(undefined, { dateStyle: "long" })}`;
  // Not once it ended, or while it can't be read.
  const inForce = !["ended", "untrusted", "not-joined"].includes(state.status);
  return {
    name,
    mark:
      state.status === "active" && source === "folder"
        ? { label: "On", tone: "ok" as const }
        : statusMarks[state.status],
    detail:
      [
        state.problem,
        source === "server" && lastAnswerAt
          ? `Last contact ${formatTimeAgo(lastAnswerAt, now)}.`
          : null,
      ]
        .filter(Boolean)
        .join(" ") || null,
    facts: [
      ...(person
        ? [{ label: person.name, value: [person.email, joined].filter(Boolean).join(" · ") }]
        : []),
      ...(server ? [{ label: companyWords.joinField, value: companyServerHost(server) }] : []),
    ],
    /** Whether what it gives and limits is in force. */
    inForce,
    headings: {
      gives: `What ${name} gives you`,
      limits: `What ${name} limits`,
      sees: `What ${name} sees`,
    },
    gives: gives.length > 0 ? gives : [plain("Nothing yet.")],
    limits: limitLines(state),
    /** What the company may see, and what it is told where it has a server to tell. */
    sees: [companyMaySee(name), ...(source === "server" ? [companyIsTold(name)] : [])],
    action: wayOn(state),
    leave: state.canLeave ? leaving(name, inForce) : null,
    /** Why there is no Leave, when IT tied this computer to the company. */
    keeps:
      state.canLeave || !state.locked
        ? null
        : `This computer belongs to ${name}, so only ${name} can end this.`,
    help: help(state),
  };
}

const lineTitles: Partial<Record<CompanyState["status"], (name: string) => string>> = {
  waiting: (name) => `New work is waiting for ${name}`,
  untrusted: () => "New work is waiting",
  "join-again": (name) => `Join ${name} again`,
};

/** Beside a message box while the company holds new work, or asks to be joined again. */
export function companyLine(state: CompanyState | null) {
  const title = state && lineTitles[state.status];
  return title ? { title: title(state.name), detail: state.problem, action: wayOn(state) } : null;
}

/**
 * The whole screen of a computer that waits for its company. Null `state`: the Home said it waits,
 * and not yet for whom. `finishOn` names the computer that waits, for whoever isn't at it.
 */
export function companyGateView(state: CompanyState | null, finishOn: string | null) {
  if (!state)
    return {
      key: "unknown",
      title: "Opensteer is waiting for your company",
      detail: null,
      facts: null,
      join: null,
      help: null,
    };
  const { name, server } = state;
  const ended = state.status === "ended";
  return {
    key: state.status,
    title: ended
      ? `Opensteer is stopped on ${finishOn ?? "this computer"}`
      : `Join ${name} to use Opensteer${finishOn ? "" : " here"}`,
    detail: [
      ended || !finishOn ? state.problem : `${finishOn} belongs to ${name}.`,
      finishOn && `Join in Opensteer on ${finishOn}.`,
    ]
      .filter(Boolean)
      .join(" "),
    facts: ended ? null : companyJoinFacts(name, true),
    /** Null where joining can't be done: `detail` says on which computer it can. */
    join:
      finishOn || !server
        ? null
        : { label: ended ? companyWords.joinAgain : `Join ${name}`, server },
    help: help(state),
  };
}
