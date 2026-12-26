import { companyHomeSays, parseCompanyFolder, type CompanyRules } from "@opensteer/core";
import type { CompanyRow } from "@opensteer/database";
import type { SystemFolderContent } from "@opensteer/shared/systemFolder";

/** What the System folder of this computer means now. */
export type CompanyFolderMeaning =
  | { readonly kind: "none" }
  | { readonly kind: "unusable"; readonly problem: string }
  /** The computer belongs to the company at this server. */
  | { readonly kind: "lock"; readonly server: string }
  | {
      readonly kind: "rules";
      readonly rules: CompanyRules;
      readonly secrets: ReadonlyMap<string, string>;
    };

export function meaningOf(content: SystemFolderContent): CompanyFolderMeaning {
  if (content.kind === "none") return content;
  if (content.kind === "unusable") {
    const says = content.passing ? companyHomeSays.passing : companyHomeSays.unusable;
    return { kind: "unusable", problem: says(content.problem) };
  }
  const parsed = parseCompanyFolder(content);
  if (!parsed.ok) return { kind: "unusable", problem: companyHomeSays.unusable(parsed.problem) };
  return "lock" in parsed
    ? { kind: "lock", server: parsed.lock }
    : { kind: "rules", rules: parsed.rules, secrets: parsed.secrets };
}

/**
 * What a folder that is suddenly not there means until it counts as gone: a lock stays, the row of
 * a Home that waits to join holds it, and its rules are suspended.
 */
export function beingReplaced(
  before: CompanyFolderMeaning,
  row: CompanyRow | undefined,
): CompanyFolderMeaning {
  if (before.kind === "lock" || (before.kind === "none" && row?.source !== "folder")) return before;
  return { kind: "unusable", problem: companyHomeSays.replaced };
}

/*
 * What follows from the row and the folder, and from nothing else. A Home killed at any point
 * comes to the same again.
 */
type Row = CompanyRow;

/** The company's server knows this Home by a key, as far as this Home knows. */
export const isJoined = (row: Row | undefined): row is Row & { readonly keySealed: Buffer } =>
  row !== undefined && row.keySealed !== null && row.leftAt === null;

/**
 * Whether this Home waits for its company and answers nobody but to join it: a locked computer
 * whose Home has not joined that company, or was ended by it. A Home that joined under a lock
 * stays locked wherever it moves.
 */
export function companyGateClosed(row: Row | undefined, folder: CompanyFolderMeaning): boolean {
  return folder.kind === "lock"
    ? !(isJoined(row) && row.locked && row.server === folder.server)
    : row?.locked === true && !isJoined(row);
}

/** The company as a sentence names it. */
export function companyName(row: Row, folder: CompanyFolderMeaning): string {
  // A computer may be locked to another company than the one this Home had joined.
  const server = folder.kind === "lock" ? folder.server : row.server;
  return (
    (server === row.server ? row.name : null) ??
    (server === null ? "Your administrator" : new URL(server).host)
  );
}

/** Why new work waits, other than for a new answer; `usable`: the rules of the row are. */
export function companyHolds(
  row: Row,
  folder: CompanyFolderMeaning,
  usable: boolean,
): string | null {
  if (folder.kind === "unusable") return folder.problem;
  const name = companyName(row, folder);
  if (companyGateClosed(row, folder))
    return row.lastAnswer === "ended"
      ? companyHomeSays.stopped(name)
      : companyHomeSays.unjoined(name);
  return isJoined(row) && !usable ? companyHomeSays.ruleless(name) : null;
}
