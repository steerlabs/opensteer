import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import { sql, type Kysely } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

/** One sign-in of an app, all of one person's sign-ins in it, or everybody's. */
export type RefreshTokenScope =
  | { readonly authorizationCodeId: string }
  | { readonly clientId: string; readonly userId?: ControlPlaneAccountId };

/**
 * Ends the sign-ins these refresh tokens keep. Lock them in the same order as sign-out, and repeat
 * in separate transactions until a pass finds none, so a successor committed while an earlier pass
 * waited is retired in id order too.
 */
export async function deleteRefreshTokens(
  database: Kysely<ControlPlaneDatabaseSchema>,
  scope: RefreshTokenScope,
) {
  let deleted = 0;
  do {
    deleted = await database.transaction().execute(async (tx) => {
      const tokens = tx.selectFrom("oauthRefreshToken").select("id");
      const family =
        "authorizationCodeId" in scope
          ? tokens.where("authorizationCodeId", "=", scope.authorizationCodeId)
          : tokens
              .where("clientId", "=", scope.clientId)
              .$if(scope.userId !== undefined, (all) => all.where("userId", "=", scope.userId!));
      // FOR UPDATE: these rows are about to be deleted.
      const locked = await family.orderBy("id").forUpdate().execute();
      if (!locked.length) return 0;
      await tx
        .deleteFrom("oauthRefreshToken")
        .where(sql<boolean>`id = any(${locked.map(({ id }) => id)}::text[])`)
        .execute();
      return locked.length;
    });
  } while (deleted > 0);
}
