import { AccountSignInProviderSchema, type AccountSignInProvider } from "@opensteer/core";
import type { ControlPlaneAccountId } from "@opensteer/control-plane-protocol";
import type { Kysely, Transaction } from "kysely";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";

type Database = Kysely<ControlPlaneDatabaseSchema> | Transaction<ControlPlaneDatabaseSchema>;

export function parseSignInProvider(value: unknown): AccountSignInProvider | undefined {
  const parsed = AccountSignInProviderSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export function signInProviderFromAuthContext(
  context:
    | {
        readonly path?: string | undefined;
        readonly params?: Record<string, unknown> | undefined;
      }
    | null
    | undefined,
): AccountSignInProvider | undefined {
  if (!context?.path) return undefined;
  const raw =
    context.path === "/callback/:id"
      ? context.params?.id
      : context.path.startsWith("/callback/")
        ? context.path.slice("/callback/".length)
        : undefined;
  return parseSignInProvider(raw);
}

/**
 * Which provider this session signed in with: the provider recorded on the session row when
 * present, else the Account's sole provider if it has exactly one. Returns undefined when an
 * Account has more than one provider and the session does not record which one signed in.
 */
export async function resolveSessionSignInProvider(
  database: Database,
  input: {
    readonly accountId: ControlPlaneAccountId;
    readonly sessionId?: string | null;
    readonly sessionSignInProvider?: string | null;
  },
): Promise<AccountSignInProvider | undefined> {
  const direct = parseSignInProvider(input.sessionSignInProvider);
  if (direct) return direct;
  if (input.sessionSignInProvider === undefined && input.sessionId) {
    const session = await database
      .selectFrom("authSessions")
      .select("signInProvider")
      .where("id", "=", input.sessionId)
      .where("userId", "=", input.accountId)
      .executeTakeFirst();
    const recorded = parseSignInProvider(session?.signInProvider);
    if (recorded) return recorded;
  }
  const accounts = await database
    .selectFrom("authAccounts")
    .select("providerId")
    .where("userId", "=", input.accountId)
    .execute();
  const providers = new Set(accounts.map((row) => row.providerId));
  if (providers.size !== 1) return undefined;
  return parseSignInProvider([...providers][0]);
}
