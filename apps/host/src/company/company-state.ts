import { companyHomeSays, type CompanyRules } from "@opensteer/core";
import { companyHold, type CompanyRow } from "@opensteer/database";
import type {
  CompanyAccountState,
  CompanyPluginState,
  CompanyState,
  CompanyStatus,
} from "@opensteer/protocol";
import { companyName, isJoined, type CompanyFolderMeaning } from "./company-standing.js";

/** What a Home tells its company's server went wrong: a code and a key of the company's, no more. */
type CompanyProblemCode =
  | "rules-invalid"
  /** Something in the rules is of a later version than this Opensteer; the rest counts. */
  | "opensteer-outdated"
  | "account-engine-missing"
  | "account-own-computer"
  | "account-engine-outdated"
  | "account-secret-missing"
  | "account-refused"
  | "account-unreachable"
  | "account-no-models"
  | "plugin-invalid"
  | "plugin-secret-missing"
  | "plugin-catalog-unavailable"
  | "plugin-not-in-catalog"
  | "plugin-needs-computer"
  | "plugin-unreachable";

/** What goes wrong in the company's own hands is told to IT in more words than to the person. */
type Explained = "rules-invalid" | "plugin-invalid";
/** One of the state's items. With a `problem`, a finished sentence for the person, goes its code. */
type Reported<Item, State, Kind extends "account" | "plugin"> = Omit<Item, "problem" | "state"> & {
  readonly state: State;
} & (
    | { readonly problem?: undefined; readonly code?: undefined; readonly detail?: undefined }
    | {
        readonly problem: string;
        readonly code:
          | Exclude<Extract<CompanyProblemCode, `${Kind}-${string}`>, Explained>
          | "opensteer-outdated";
        readonly detail?: undefined;
      }
    | {
        readonly problem: string;
        readonly code: Extract<Explained, `${Kind}-${string}`>;
        /** What is wrong in it, for IT. Nothing of this computer or the person. */
        readonly detail?: string;
      }
  );
type Provides = CompanyState["provides"];
export type CompanyAccountReport = Reported<
  Provides["accounts"][number],
  CompanyAccountState,
  "account"
>;
export type CompanyPluginReport = Reported<
  Provides["plugins"][number],
  CompanyPluginState,
  "plugin"
>;

/** What the apps show of a Home that has a company or a lock, all of it worked out from this. */
export function companyState(from: {
  readonly row: CompanyRow;
  readonly folder: CompanyFolderMeaning;
  /** The gate is (`CompanyInForce.closed`). */
  readonly closed: boolean;
  readonly now: Date;
  /** Those in force. */
  readonly rules: CompanyRules | null;
  /** This Home can open its key. One another Home sealed stays closed: only joining gives one. */
  readonly knows: boolean;
  readonly limits: CompanyState["limits"];
  /** The newest rules cannot be used. */
  readonly refused: boolean;
  /** Null until somebody worked on what is in force. */
  readonly accounts: readonly CompanyAccountReport[] | null;
  readonly plugins: readonly CompanyPluginReport[] | null;
}): CompanyState {
  const { row, folder, rules } = from;
  const name = companyName(row, folder);
  const locked = row.locked || folder.kind === "lock";
  const joined = row.source === "folder" || (!from.closed && isJoined(row));
  return {
    source: row.source,
    server: folder.kind === "lock" ? folder.server : row.server,
    name,
    supportUrl: rules?.supportUrl ?? row.supportUrl,
    ...standing(),
    joined,
    locked,
    canLeave: row.source === "server" && !locked && folder.kind !== "unusable",
    person: row.person && { name: row.person.name, email: row.person.email },
    joinedAt: row.joinedAt?.toISOString() ?? null,
    lastAnswerAt: row.lastAnswerAt?.toISOString() ?? null,
    freshUntil: row.freshUntil?.toISOString() ?? null,
    revision: rules?.revision ?? null,
    limits: from.limits,
    provides: {
      instructions: rules?.instructions != null,
      skills: [...(rules?.skills.keys() ?? [])],
      accounts: [...(rules?.accounts ?? [])].map(([key, { name }]) =>
        shown({ key, name, state: "waiting" }, from.accounts),
      ),
      plugins: [...(rules?.plugins ?? [])].map(([key, { name, required }]) =>
        shown({ key, name: name ?? key, required, state: "waiting" }, from.plugins),
      ),
    },
  };

  /** How long new work still goes on without another answer; null without such a limit. */
  function hours(): number | null {
    if (companyHold(row, from.now) !== null) return 0;
    return row.freshUntil && Math.ceil((row.freshUntil.getTime() - from.now.getTime()) / 3_600_000);
  }

  function standing(): { readonly status: CompanyStatus; readonly problem: string | null } {
    const held = companyHold(row, from.now);
    if (folder.kind === "unusable") return { status: "untrusted", problem: held };
    const words = rules && unknownWords(rules);
    if (row.source === "folder")
      return { status: "active", problem: words ? companyHomeSays.unknown(name, words) : null };
    const active = {
      status: "active",
      problem: from.refused
        ? companyHomeSays.outdated(name)
        : words
          ? companyHomeSays.later(name)
          : null,
    } as const;
    if (!joined)
      return row.lastAnswer === "ended"
        ? { status: "ended", problem: held ?? companyHomeSays.ended(name) }
        : { status: "not-joined", problem: held };
    // It says what to do, also once work waits for it.
    if (row.lastAnswer === "unknown" || !from.knows)
      return { status: "join-again", problem: companyHomeSays.forgotten(name, hours()) };
    return held === null ? active : { status: "waiting", problem: held };
  }
}

/** All of the rules that this version goes on without, in few enough letters for whoever reads it. */
export const unknownWords = ({ later }: CompanyRules): string => later.join(", ").slice(0, 500);

/** What became of an item, once somebody worked on it. Its code and detail are for the company. */
function shown<Item extends { readonly key: string }>(
  item: Item,
  reports:
    readonly { readonly key: string; readonly code?: unknown; readonly detail?: unknown }[] | null,
): Item {
  const report = reports?.find(({ key }) => key === item.key);
  if (!report) return item;
  const { code: _code, detail: _detail, ...rest } = report;
  return rest as unknown as Item;
}
