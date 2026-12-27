import type { EnvironmentId, HarnessInstanceId } from "@opensteer/core";
import type { Kysely } from "kysely";
import type { HarnessInstanceRecord } from "./harness-store.js";
import type { DatabaseSchema } from "./schema.js";

export type KnownAccount = Pick<
  HarnessInstanceRecord,
  "cameFrom" | "driverKind" | "environmentId" | "id" | "removedAt" | "sourceId"
>;

/**
 * Every account of the person's on every computer, removed ones too: a line can lead over any of
 * them. One a company gave takes nobody's place.
 */
export function knownAccounts(database: Kysely<DatabaseSchema>): Promise<readonly KnownAccount[]> {
  return database
    .selectFrom("harnessInstances")
    .select(["cameFrom", "driverKind", "environmentId", "id", "removedAt", "sourceId"])
    .where("providedBy", "is", null)
    .orderBy("id")
    .execute();
}

/**
 * The accounts that took each other's place whenever the main computer changed, in both
 * directions: the one asked for, and then the nearest first.
 */
export function accountLine(
  accounts: readonly KnownAccount[],
  asked: HarnessInstanceId,
): readonly KnownAccount[] {
  const line = accounts.filter(({ id }) => id === asked);
  for (const { cameFrom, id } of line)
    line.push(
      ...accounts.filter(
        (account) =>
          !line.includes(account) && (account.id === cameFrom || account.cameFrom === id),
      ),
    );
  return line;
}

/** Whether each is the other's nearest on its computer: no two of one computer share a place. */
export function sameLine(
  accounts: readonly KnownAccount[],
  one: Pick<KnownAccount, "environmentId" | "id">,
  other: Pick<KnownAccount, "environmentId" | "id">,
): boolean {
  const nearest = (from: HarnessInstanceId, on: EnvironmentId) =>
    accountLine(accounts, from).find(({ environmentId }) => environmentId === on)?.id;
  return (
    nearest(one.id, other.environmentId) === other.id &&
    nearest(other.id, one.environmentId) === one.id
  );
}
