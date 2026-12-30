import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";

/** Who waits for a Cloud Computer. */
export interface WaitingLine {
  /** How many wait before this person, and them. Null when they aren't in line. */
  place(accountId: ControlPlaneAccountId): Promise<{ readonly number: number } | null>;
  /** Gets in line, keeping an earlier turn, or gives the place up. */
  stand(accountId: ControlPlaneAccountId, inLine: boolean): Promise<void>;
}

/** The one part of the store's admissions this page uses. */
interface Admissions {
  place(
    accountId: ControlPlaneAccountId,
    what: "computer",
  ): Promise<{ readonly number: number; readonly since: Date } | null>;
  line(accountId: ControlPlaneAccountId, what: "computer", inLine: boolean): Promise<unknown>;
}

/** The store's waiting line, or null for a store that keeps none. */
export function waitingLine(store: object): WaitingLine | null {
  const { browserOnly: admissions } = store as { readonly browserOnly?: Admissions };
  if (!admissions) return null;
  return {
    place: (accountId) => admissions.place(accountId, "computer"),
    stand: async (accountId, inLine) => {
      await admissions.line(accountId, "computer", inLine);
    },
  };
}
