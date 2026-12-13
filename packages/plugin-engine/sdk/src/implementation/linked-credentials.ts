/** One linked account's credential for a host that runs the app's code itself (`CredentialHost`). */
import { Effect } from "effect";
import { AccountSelectionInvalid } from "../contracts/apps.ts";
import type { CredentialHost, CredentialTarget, LinkedCredential } from "../contracts/account.ts";
import type { FirstPartyOAuthClient } from "../contracts/oauth.ts";
import type { ProviderDefinition } from "../contracts/provider.ts";
import { StorageError } from "../contracts/shared.ts";
import type { StoredAccount } from "../contracts/storage.ts";
import { storedAccount } from "./accounts.ts";
import { storedApp, storedVersion } from "./apps.ts";
import type { Query } from "./database.ts";
import type { makeOAuth } from "./oauth.ts";
import { type AccountCredential, invocationAccount } from "./provider.ts";

export const makeCredentialHost = (
  db: Query,
  oauth: Pick<ReturnType<typeof makeOAuth>, "credentialsSelected" | "renewRejected">,
  clients: ReadonlyMap<string, FirstPartyOAuthClient>,
): CredentialHost => {
  /** The account as an invocation of the app's active version selects it for `requirement`. */
  const selected = (target: CredentialTarget) =>
    Effect.gen(function* () {
      const app = yield* storedApp(db, { app: target.app, owner: target.owner });
      const version = yield* storedVersion(db, app);
      const required = Object.hasOwn(version.requirements.accounts, target.requirement)
        ? version.requirements.accounts[target.requirement]
        : undefined;
      const invalid = (reason: AccountSelectionInvalid["reason"]) =>
        new AccountSelectionInvalid({ app: app.id, slot: target.requirement, reason });
      if (required === undefined || required.scope !== target.scope)
        return yield* invalid("unknown_slot");
      const account = yield* storedAccount(db, target.account, target.owner);
      if (account.provider !== required.provider) return yield* invalid("provider_mismatch");
      return {
        use:
          target.use === "check"
            ? ({ kind: "check" } as const)
            : ({
                kind: "run",
                app: { id: app.id, owner: app.owner, version: version.id },
              } as const),
        selection: {
          account,
          provider: required.definition,
          user: required.scope === "user",
          appUses: required.scope === "app" ? [target.requirement] : [],
        },
      };
    });
  const linked = (
    account: StoredAccount,
    definition: ProviderDefinition,
    credential: AccountCredential,
  ): LinkedCredential => ({
    account: invocationAccount(account, definition, credential, clients),
    expiresAt: credential.expiresAt ?? null,
    scopes: credential.scopes ?? null,
  });
  // A refusal is the storage failure callers that do not distinguish it have always seen.
  const refused = () => Effect.fail(new StorageError());
  return {
    resolve: (target) =>
      Effect.gen(function* () {
        const { use, selection } = yield* selected(target);
        const [credential] = yield* oauth.credentialsSelected(use, [selection]);
        if (credential === undefined) return yield* new StorageError();
        return linked(selection.account, selection.provider, credential);
      }).pipe(
        Effect.catchTag("AccountUseRefused", refused),
        Effect.withSpan("sdk.credentials.resolve"),
      ),
    rejected: ({ rejected, ...target }) =>
      Effect.gen(function* () {
        const { use, selection } = yield* selected(target);
        const credential = yield* oauth.renewRejected(
          use,
          selection.account,
          selection.provider,
          rejected,
          [selection],
        );
        return linked(selection.account, selection.provider, credential);
      }).pipe(Effect.withSpan("sdk.credentials.rejected")),
  };
};
