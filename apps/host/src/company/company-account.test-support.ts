import { randomUUID } from "node:crypto";
import type { DatabaseSchema } from "@opensteer/database";
import type { Kysely } from "kysely";

const issuer = "https://accounts.company.invalid";

/** An Opensteer Account a Home can be signed in to, and what that Home is started with. */
export function workAccount() {
  let verified: string | undefined;
  const account = {
    /** Whether it answers a Home that signs out of it. */
    letsGo: true,
    options: {
      personalAccountIssuer: new URL(issuer),
      accountDirectoryFetch: (async (input) =>
        new URL(String(input)).pathname === "/v1/host/owner-profile" && verified
          ? Response.json({
              name: "Ann",
              revision: 1,
              receipt: `${"r".repeat(64)}.b.c`,
              email: verified,
            })
          : Response.json(
              account.letsGo
                ? {
                    error: {
                      code: "not_found",
                      message: "There is no such link.",
                      reason: "personal-account-link-not-found",
                      retryable: false,
                    },
                  }
                : {},
              { status: 404 },
            )) as typeof fetch,
    },
    /** Signs the Home in to it. `email` is the address it has verified. */
    link: async (database: Kysely<DatabaseSchema>, email = "ann@acme.example") => {
      verified = email;
      await database
        .insertInto("personalRemoteAccountLink")
        .values({
          singletonKey: "opensteer-account",
          accountOperation: null,
          challengeId: `phc_${randomUUID()}`,
          grantId: `phg_${randomUUID()}`,
          issuer,
          hostCredential: `osc_${"a".repeat(43)}`,
          linkGeneration: "n".repeat(43),
          state: "active",
          subject: `acct_${randomUUID()}`,
          linkedAt: new Date(),
          updatedAt: new Date(),
        })
        .execute();
    },
  };
  return account;
}
