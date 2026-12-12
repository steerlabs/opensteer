import type { ResolvedAccounts } from "apps/contracts";
import { migrateEngineProduct, lockEngineApp, readEngineLinks } from "./engine-storage.js";
export { migrateEngineProduct };
import { createHash } from "node:crypto";
import { OpensteerError, presenceRequiredReason, UserIdSchema, type UserId } from "@opensteer/core";
import {
  admitPluginPublisher,
  PluginStore,
  type DatabaseSchema,
  type PluginBindingWidening,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { Context, Effect, Option, Schema } from "effect";
import type { Transaction } from "kysely";
import type { SqlClient } from "effect/sql";
import type { SandboxPublication } from "./engine-protocol.js";
import {
  AccountId,
  AccountConnectionTargetChanged,
  OAuthBrokerFailed,
  AppId,
  BlobKey,
  CredentialHost,
  OwnerId,
  StorageError,
  StorageHost,
  VersionBuildFailed,
  appSlug,
  linkedRequirements,
  plainAccount,
  resolveLinkedAccounts,
  type AccountRequirement,
  type App,
  type BlobStorage,
  type PluginEngine,
  type ResourceLifecycle,
  type VersionId,
} from "@opensteer/plugin-engine-sdk/core";
import { appProtocol } from "@opensteer/plugin-engine-sdk/node";
import {
  ConsentSchema,
  PluginServiceError,
  operations,
  type PluginConsent,
  type EngineAccountMetadata,
} from "./engine-protocol.js";
import { pluginNamespace } from "./provider-names.js";
import { engineHomeTransaction } from "./engine-home-transaction.js";

const table = ["opensteer_account_links"];
type CreationKind =
  "plugin" | "account" | "connection" | "oauth-client" | "schedule-run" | "schedule-configuration";
const Creation = Context.Reference<
  { key: string; kind: CreationKind; origin?: string | undefined } | undefined
>("opensteer/PluginCreation", { defaultValue: () => undefined });
/**
 * Who wrote the source an install deploys: reviewed catalog source, or source an agent or person
 * gave. Recorded as the version's author in the transaction that makes it active (`appDeployed`).
 */
export const InstallAuthor = Context.Reference<"catalog" | "agent" | undefined>(
  "opensteer/PluginInstallAuthor",
  { defaultValue: () => undefined },
);
export const PublishSandbox = Context.Reference<SandboxPublication | undefined>(
  "opensteer/SandboxPublication",
  { defaultValue: () => undefined },
);
/** An activation the Host asked for, with the version it expects to replace. */
export const ActivateSandbox = Context.Reference<{ readonly expectedVersion: number } | undefined>(
  "opensteer/SandboxActivation",
  { defaultValue: () => undefined },
);
/** Whether the source being deployed has its own page (`ui/index.html`). */
export const SandboxPage = Context.Reference<boolean>("opensteer/SandboxPage", {
  defaultValue: () => false,
});
const RemovingAccount = Context.Reference<string[] | undefined>("opensteer/RemovingAccount", {
  defaultValue: () => undefined,
});
const rows = Schema.Array(
  Schema.Struct({
    requirement: Schema.String,
    scope: Schema.Literals(["app", "user"]),
    account: AccountId,
    consent: Schema.String,
  }),
);
const storage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError(() => new StorageError()));
const canonical = (value: unknown): string =>
  JSON.stringify(value, (_key, field: unknown) =>
    field !== null && typeof field === "object" && !Array.isArray(field)
      ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => a.localeCompare(b)))
      : field,
  );

/** The registry's namespace for an engine app's slug. */
const engineNamespace = (slug: string) =>
  /^(local|plugin)-/u.test(slug)
    ? `plugin-${slug.slice(0, 45)}-${createHash("sha256").update(slug).digest("hex").slice(0, 8)}`
    : slug;

/**
 * The name a new app is made under. The engine keeps one app per name and per address
 * (`tools.<address>`, derived from the name), so a name whose address one of the owner's apps
 * already has takes the next free one (`notes-2`, `notes-3`, …). A publish that names no plugin
 * therefore always makes a new plugin, and nobody learns from a refusal that another exists. The
 * name keeps its own words when its numbered address still holds the number.
 *
 * `reserved` holds the namespaces the owner's other plugins hold in the Home registry. A plugin
 * the Home runs outside the engine has a namespace there and no engine app, and the registry
 * allows one plugin per namespace, so an address whose namespace is reserved is taken too.
 */
export function freeAppName(
  name: string,
  taken: ReadonlySet<string>,
  reserved: ReadonlySet<string>,
): string {
  const free = (address: string) => !taken.has(address) && !reserved.has(engineNamespace(address));
  const base = appSlug(name);
  if (free(base)) return name;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const address = `${base.slice(0, 63 - suffix.length).replace(/-+$/u, "")}${suffix}`;
    if (!free(address)) continue;
    const numbered = `${name} ${n}`;
    return appSlug(numbered) === address ? numbered : address;
  }
}

/**
 * Writes an engine app's name into the plugin row the Host reserved for it. The engine never
 * makes that row: an app with no reserved plugin is refused, so every plugin counts once.
 */
async function writeEngineIdentity(tx: Transaction<DatabaseSchema>, userId: UserId, app: App) {
  const updated = await tx
    .updateTable("plugins")
    .set({ name: app.name, namespace: engineNamespace(app.slug), updatedAt: new Date() })
    .where("id", "=", app.id)
    .where("ownerId", "=", userId)
    .where("deleting", "=", false)
    .executeTakeFirst();
  if (updated.numUpdatedRows !== 1n)
    throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
}

export function engineAccounts(options: {
  sql: SqlClient.SqlClient;
  engine: Effect.Effect<PluginEngine>;
  owner: OwnerId;
  blobs: BlobStorage;
  authorizeBackground(plugin: string): Effect.Effect<void, Error>;
  purgeAccountData?(plugins: { id: string; namespace: string }[]): Effect.Effect<void, Error>;
  /** Says a failure whose cause `StorageError` cannot carry out of the engine. */
  diagnose?(phase: string, detail: string): void;
}) {
  const { sql, engine, owner, blobs } = options;
  // The Home's commit failed for a reason its stores did not name: `StorageError` says nothing
  // about a driver, so the cause stays on the error here and is said once to the Host's log.
  const homeCommitFailed = (cause: unknown) => {
    options.diagnose?.(
      "home-commit-failed",
      (cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)).slice(0, 4_000),
    );
    return Object.assign(new StorageError(), { cause });
  };
  const disconnecting = new Map<AccountId, number>();
  const purge = (account: AccountId, onlyApp?: AppId) =>
    Effect.gen(function* () {
      if (!options.purgeAccountData) return [];
      const links = yield* storage(sql<{ id: string; slug: string }>`
        select distinct apps.id, apps.slug from opensteer_account_links links
        join plugin_engine_apps apps on apps.id = links.app
        where links.account = ${account} and apps.owner = ${owner}
          and (${onlyApp ?? null}::text is null or apps.id = ${onlyApp ?? null})
        order by apps.id
      `);
      if (links.length)
        yield* storage(
          options.purgeAccountData(
            links.map(({ id, slug }) => ({ id, namespace: pluginNamespace(slug) })),
          ),
        );
      return links.map(({ id }) => id);
    });
  const fence = (account: AccountId) =>
    Effect.acquireRelease(
      Effect.sync(() => disconnecting.set(account, (disconnecting.get(account) ?? 0) + 1)),
      () =>
        Effect.sync(() => {
          const remaining = (disconnecting.get(account) ?? 1) - 1;
          if (remaining === 0) disconnecting.delete(account);
          else disconnecting.set(account, remaining);
        }),
    );
  const fenced = <A, E, R>(account: AccountId, work: Effect.Effect<A, E, R>) =>
    Effect.scoped(fence(account).pipe(Effect.andThen(work)));
  const creationReceipt = (key: string, kind: CreationKind) =>
    storage(
      sql<{
        result: unknown;
      }>`select result from opensteer_resource_creations where owner = ${owner} and key = ${key} and kind = ${kind}`,
    ).pipe(Effect.map((rows) => rows[0]));
  const hostRegistryWrite = (
    write: (tx: Transaction<DatabaseSchema>, userId: UserId) => Promise<unknown>,
  ) =>
    Effect.gen(function* () {
      const [person] = yield* storage(sql<{ owner_id: string }>`
      select owner_id from public.personal_settings where singleton_key = 'personal'`);
      if (!person) return;
      yield* engineHomeTransaction(sql, (database) =>
        commitPersonalMutation(
          database,
          (tx) => write(tx, UserIdSchema.parse(person.owner_id)),
          undefined,
          "non-retrying",
        ),
      ).pipe(storage);
    });
  const writeIdentity = (app: App) =>
    hostRegistryWrite((tx, userId) => writeEngineIdentity(tx, userId, app));

  const rememberCreation = (kind: CreationKind, result: unknown) =>
    Effect.gen(function* () {
      const creation = yield* Creation;
      if (creation?.kind === kind)
        yield* storage(
          sql`insert into opensteer_resource_creations (owner, key, kind, result) values (${owner}, ${creation.key}, ${kind}, ${JSON.stringify(result)}::jsonb)`,
        );
    });
  const once = <A, B, E extends Error, R>(
    key: string | undefined,
    kind: CreationKind,
    work: Effect.Effect<A, E, R>,
    recover: (receipt: { result: unknown }) => Effect.Effect<B, Error>,
    origin?: string,
  ) => {
    if (!key) return work;
    return Effect.gen(function* () {
      const receipt = yield* creationReceipt(key, kind);
      return receipt
        ? yield* recover(receipt)
        : yield* work.pipe(Effect.provideService(Creation, { key, kind, origin }));
    }).pipe(
      Effect.catch((error) =>
        Effect.flatMap(creationReceipt(key, kind), (receipt) =>
          receipt ? recover(receipt) : Effect.fail(error),
        ),
      ),
    );
  };
  const read = (sdk: PluginEngine, app: AppId) =>
    sdk[StorageHost].read(table, readEngineLinks(sql, app)).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(rows)),
      storage,
    );
  const lock = (app: AppId) => storage(lockEngineApp(sql, app));
  const get = (app: AppId) => Effect.flatMap(engine, (sdk) => sdk.apps.get({ app, owner }));
  const requirement = (app: App, name: string, scope: "app" | "user") => {
    const required = app.requirements.accounts[name];
    return required?.scope === scope
      ? Effect.succeed(required)
      : Effect.fail(
          new PluginServiceError(
            "consent-changed",
            "Plugin account requirement changed; review it again",
          ),
        );
  };
  const disclosure = (app: App) =>
    Effect.gen(function* () {
      if (!app.activeVersion)
        return yield* Effect.fail(new PluginServiceError("invalid", "Plugin is not deployed"));
      const sdk = yield* engine;
      const version = yield* sdk.apps.version({ app: app.id, owner, version: app.activeVersion });
      const stored = yield* blobs.get(BlobKey.make(`${version.build}/worker.json`));
      if (Option.isNone(stored))
        return yield* Effect.fail(
          new PluginServiceError("engine", "Plugin build metadata is unavailable"),
        );
      const metadata = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(Schema.Struct({ protocol: Schema.Number })),
      )(new TextDecoder().decode(stored.value));
      return (yield* appProtocol(metadata.protocol)).sealedCredentials;
    });
  const consentFor = (required: AccountRequirement, sealed: boolean) => {
    const sites = [...(required.definition.hosts ?? [])].sort();
    // Review precedes account/method selection: disclose the widest runtime exposure.
    const exposed = Object.values(required.definition.auth).some((method) => {
      if ((method.raw?.length ?? 0) > 0 || (method.plain?.length ?? 0) > 0) return true;
      if (method.type !== "secrets") return false;
      const fields = method.fields.properties;
      // The runtime replaces strings only; other credential values remain readable.
      return (
        !fields ||
        typeof fields !== "object" ||
        Array.isArray(fields) ||
        Object.values(fields).some(
          (field) =>
            !field ||
            typeof field !== "object" ||
            Array.isArray(field) ||
            !("type" in field) ||
            field.type !== "string",
        )
      );
    });
    const credential =
      sealed && required.definition.hosts !== undefined && !exposed
        ? ("sealed" as const)
        : ("value" as const);
    return {
      sites,
      credential,
      digest: createHash("sha256").update(canonical({ required, credential })).digest("hex"),
    } satisfies PluginConsent;
  };
  const snapshot = (app: App, required: AccountRequirement) =>
    disclosure(app).pipe(Effect.map((sealed) => consentFor(required, sealed)));
  const metadata = (app: App) =>
    Effect.gen(function* () {
      const required = Object.entries(app.requirements.accounts);
      const links = yield* read(yield* engine, app.id);
      const sealed = required.length
        ? yield* disclosure(app).pipe(Effect.option)
        : Option.none<boolean>();
      const readiness: EngineAccountMetadata["readiness"] = Object.fromEntries(
        required.map(([name, declaration]) => {
          const consent = Option.isSome(sealed) ? consentFor(declaration, sealed.value) : null;
          const slot = links.filter(
            (link) => link.requirement === name && link.scope === declaration.scope,
          );
          const state = slot.some((link) => consent === null || canonical(consent) !== link.consent)
            ? "consent-needs-review"
            : declaration.cardinality === "one" && slot.length === 0
              ? "required-but-missing"
              : "usable";
          return [name, { state, consent }];
        }),
      );
      return {
        readiness,
        links: links.map(({ requirement, scope, account, consent }) => {
          const expected = readiness[requirement]?.consent;
          return {
            requirement,
            scope,
            account,
            current:
              expected != null &&
              app.requirements.accounts[requirement]?.scope === scope &&
              canonical(expected) === consent,
          };
        }),
      };
    });
  const currentLinks = (app: App) =>
    Effect.gen(function* () {
      const sdk = yield* engine;
      const links = (yield* read(sdk, app.id)).filter(
        (link) => app.requirements.accounts[link.requirement]?.scope === link.scope,
      );
      for (const link of links) {
        const required = app.requirements.accounts[link.requirement];
        if (!required) return yield* new StorageError();
        if (canonical(yield* snapshot(app, required)) !== link.consent)
          return yield* Effect.fail(
            new PluginServiceError(
              "consent-changed",
              "Plugin credential declaration changed; the person must review and link the account again",
            ),
          );
      }
      return links;
    });
  const atVersion = (app: App, version?: VersionId) =>
    Effect.gen(function* () {
      const sdk = yield* engine;
      return version === undefined || version === app.activeVersion
        ? app
        : {
            ...app,
            requirements: (yield* sdk.apps.version({ app: app.id, owner, version })).requirements,
            activeVersion: version,
          };
    });
  const permittedLinks = (app: App, retained: App) =>
    Effect.gen(function* () {
      const active = yield* currentLinks(app);
      if (retained === app) return active;
      const links = yield* currentLinks(retained);
      return links.filter((link) =>
        active.some(
          (row) =>
            row.requirement === link.requirement &&
            row.scope === link.scope &&
            row.account === link.account,
        ),
      );
    });
  const resolved = (app: App, version?: VersionId) =>
    Effect.gen(function* () {
      const sdk = yield* engine;
      const retained = yield* atVersion(app, version);
      const links = yield* permittedLinks(app, retained);
      const accounts = new Map(
        (yield* sdk.accounts.list({ owner })).map((account) => [account.id, account]),
      );
      const linked = links.flatMap((link) => {
        const account = accounts.get(link.account);
        return account === undefined ? [] : [{ ...link, account }];
      });
      return {
        appLinks: linkedRequirements(
          retained.requirements.accounts,
          "app",
          linked.filter((link) => link.scope === "app"),
        ),
        userLinks: linkedRequirements(
          retained.requirements.accounts,
          "user",
          linked.filter((link) => link.scope === "user"),
        ),
      };
    });
  const accounts = (app: AppId, version?: VersionId) =>
    Effect.gen(function* () {
      const target = yield* get(app);
      return yield* resolveLinkedAccounts({
        app,
        version: version ?? target.activeVersion,
        ...(yield* resolved(target, version)),
      });
    });
  const syncSource = (sdk: PluginEngine, app: AppId, account: AccountId) =>
    Effect.gen(function* () {
      const links = (yield* read(sdk, app)).filter((link) => link.account === account);
      if (links.length)
        yield* sdk.webhooks.link({
          app,
          account,
          ...(links.some((link) => link.scope === "app") ? {} : { actor: owner }),
        });
      else
        yield* sdk.webhooks
          .unlink({ app, account })
          .pipe(Effect.catchTag("WebhookNotFound", () => Effect.void));
    });
  const review = (input: { plugin: string; requirement: string; scope: "app" | "user" }) =>
    Effect.gen(function* () {
      const app = yield* get(AppId.make(input.plugin));
      return yield* snapshot(app, yield* requirement(app, input.requirement, input.scope));
    });
  const link = (input: {
    plugin: string;
    requirement: string;
    scope: "app" | "user";
    account: string;
    consent: PluginConsent;
  }) =>
    Effect.gen(function* () {
      const sdk = yield* engine;
      const appId = AppId.make(input.plugin);
      const accountId = AccountId.make(input.account);
      return yield* sdk[StorageHost].transaction(
        Effect.gen(function* () {
          yield* lock(appId);
          const app = yield* get(appId);
          const required = yield* requirement(app, input.requirement, input.scope);
          const reviewed = yield* snapshot(app, required);
          if (canonical(reviewed) !== canonical(input.consent))
            return yield* Effect.fail(
              new PluginServiceError("consent-changed", "Plugin declaration changed since review"),
            );
          const account = yield* sdk.accounts.get({ account: accountId, owner });
          if (required.provider !== account.provider)
            return yield* Effect.fail(
              new PluginServiceError("invalid", "Account provider does not match the requirement"),
            );
          const replaced =
            required.cardinality === "one"
              ? (yield* read(sdk, appId)).filter(
                  (row) =>
                    row.requirement === input.requirement &&
                    row.scope === input.scope &&
                    row.account !== accountId,
                )
              : [];
          for (const row of replaced)
            yield* sdk[StorageHost].write(
              table,
              sql`delete from opensteer_account_links where app = ${appId} and requirement = ${input.requirement} and scope = ${input.scope} and account = ${row.account}`,
            );
          yield* sdk[StorageHost].write(
            table,
            sql`insert into opensteer_account_links (app, requirement, scope, account, consent) values (${appId}, ${input.requirement}, ${input.scope}, ${accountId}, ${canonical(reviewed)}) on conflict (app, requirement, scope, account) do update set consent = excluded.consent`,
          );
          for (const row of replaced) yield* syncSource(sdk, appId, row.account);
          yield* syncSource(sdk, appId, accountId);
          return reviewed;
        }),
      );
    });
  const unlink = (input: {
    plugin: string;
    requirement: string;
    scope: "app" | "user";
    account: string;
  }) =>
    Effect.gen(function* () {
      const sdk = yield* engine;
      const app = AppId.make(input.plugin);
      const account = AccountId.make(input.account);
      return yield* fenced(
        account,
        sdk[StorageHost].transaction(
          Effect.gen(function* () {
            yield* lock(app);
            yield* get(app);
            yield* purge(account, app);
            yield* sdk[StorageHost].write(
              table,
              sql`delete from opensteer_account_links where app = ${app} and requirement = ${input.requirement} and scope = ${input.scope} and account = ${account}`,
            );
            yield* syncSource(sdk, app, account);
          }),
        ),
      );
    });
  const appResolving: ResourceLifecycle["appResolving"] = (app, userAccounts, appUses) =>
    Effect.gen(function* () {
      if (app.owner !== owner) return yield* new StorageError();
      yield* storage(options.authorizeBackground(app.id));
      const target = yield* storage(get(app.id));
      const retained = yield* storage(atVersion(target, app.version));
      const links = yield* storage(permittedLinks(target, retained));
      const refused = new Set<AccountId>();
      for (const account of userAccounts)
        if (
          account.owner !== owner ||
          !links.some((row) => row.scope === "user" && row.account === account.id)
        )
          refused.add(account.id);
      for (const use of appUses)
        if (
          use.account.owner !== owner ||
          !links.some(
            (row) =>
              row.scope === "app" &&
              row.requirement === use.requirement &&
              row.account === use.account.id,
          )
        )
          refused.add(use.account.id);
      return new Set(
        [...userAccounts, ...appUses.map((use) => use.account)]
          .filter((account) => !refused.has(account.id))
          .map((account) => account.id),
      );
    });
  const recheckLinks = (plugin: string, accounts: ResolvedAccounts) =>
    Effect.gen(function* () {
      const selected = (["app", "user"] as const).flatMap((scope) =>
        Object.entries(accounts[scope] ?? {}).flatMap(([requirement, slot]) =>
          (Array.isArray(slot) ? slot : [slot]).map(({ id }) => ({ scope, requirement, id })),
        ),
      );
      if (!selected.length) return;
      const links = yield* read(yield* engine, AppId.make(plugin));
      const revoked = yield* storage(sql`
        select id from plugin_engine_oauth_grants
        where id = any(${selected.map(({ id }) => id)}::text[]) and status = 'reconnect'
      `);
      if (
        revoked.length ||
        selected.some(
          ({ scope, requirement, id }) =>
            disconnecting.has(AccountId.make(id)) ||
            !links.some(
              (link) =>
                link.scope === scope && link.requirement === requirement && link.account === id,
            ),
        )
      )
        return yield* Effect.fail(
          new PluginServiceError("forbidden", "A plugin account link changed before dispatch"),
        );
    });
  // `accountCredential`, `accountList` and `accountRejected` answer the accounts a call of the
  // plugin's active version would use, and refuse any other.
  const notLinked = () =>
    new PluginServiceError(
      "forbidden",
      "That account is not linked to this plugin's account requirement",
      "NotLinked",
    );
  const usable = (input: { plugin: string; requirement: string; scope: "app" | "user" }) =>
    Effect.gen(function* () {
      const app = yield* get(AppId.make(input.plugin));
      if (app.requirements.accounts[input.requirement]?.scope !== input.scope)
        return yield* Effect.fail(
          new PluginServiceError(
            "invalid",
            "The plugin declares no such account requirement",
            "NotDeclared",
          ),
        );
      const links = yield* resolved(app);
      const slot = (input.scope === "app" ? links.appLinks : links.userLinks)[input.requirement];
      const newest = plainAccount(slot?.accounts ?? []);
      return {
        app,
        cardinality: slot?.cardinality ?? "one",
        accounts:
          slot?.cardinality === "many" ? slot.accounts : newest === undefined ? [] : [newest],
      };
    });
  const needsReconnection = () =>
    new PluginServiceError(
      "forbidden",
      "That account needs reconnecting before this plugin can use it",
      "NeedsReconnection",
    );
  /** Fail as dispatch does when a link or grant changed while the credential resolved. */
  const stillLinked = (
    input: { plugin: string; requirement: string; scope: "app" | "user" },
    account: ResolvedAccounts["app"][string],
  ) =>
    recheckLinks(
      input.plugin,
      input.scope === "app"
        ? { app: { [input.requirement]: account } }
        : { app: {}, user: { [input.requirement]: account } },
    ).pipe(
      Effect.catchIf(
        (error) => error instanceof PluginServiceError,
        () => Effect.fail(notLinked()),
      ),
    );
  const credential = (input: {
    plugin: string;
    requirement: string;
    scope: "app" | "user";
    account?: string | undefined;
    purpose: "call" | "hook" | "check";
  }) =>
    Effect.gen(function* () {
      const { app, cardinality, accounts } = yield* usable(input);
      if (input.account === undefined && cardinality === "many")
        return yield* Effect.fail(
          new PluginServiceError(
            "invalid",
            "Name the account: this requirement holds several",
            "AccountNotNamed",
          ),
        );
      const chosen =
        input.account === undefined
          ? accounts[0]
          : accounts.find((account) => account.id === input.account);
      if (chosen === undefined) return yield* Effect.fail(notLinked());
      const sdk = yield* engine;
      const linked = yield* sdk[CredentialHost].resolve({
        app: app.id,
        owner,
        requirement: input.requirement,
        scope: input.scope,
        account: chosen.id,
        use: input.purpose === "check" ? "check" : "run",
      });
      yield* stillLinked(input, linked.account);
      return { ...linked, label: chosen.label };
    }).pipe(Effect.catchTag("OAuthReconnectRequired", () => Effect.fail(needsReconnection())));
  const listLinked = (input: { plugin: string; requirement: string; scope: "app" | "user" }) =>
    Effect.map(usable(input), ({ accounts }) => ({
      accounts: accounts.map((account) => ({ account: account.id, label: account.label })),
    }));
  const rejected = (input: {
    plugin: string;
    requirement: string;
    scope: "app" | "user";
    account: string;
    token: string;
  }) =>
    Effect.gen(function* () {
      const { app, accounts } = yield* usable(input);
      const chosen = accounts.find((account) => account.id === input.account);
      if (chosen === undefined) return yield* Effect.fail(notLinked());
      const sdk = yield* engine;
      const target = {
        app: app.id,
        owner,
        requirement: input.requirement,
        scope: input.scope,
        account: chosen.id,
        use: "run" as const,
      };
      const current = yield* sdk[CredentialHost].resolve(target);
      // A credential that no longer holds the refused value was renewed since it was issued, by
      // another rejection or by its lifetime running out: asking again gets the new one.
      if (!Object.values(current.account.fields).includes(input.token)) return { renewed: true };
      const after = yield* sdk[CredentialHost].rejected({
        ...target,
        rejected: current.account.fields,
      });
      return { renewed: canonical(after.account.fields) !== canonical(current.account.fields) };
    }).pipe(Effect.catchTag("OAuthReconnectRequired", () => Effect.fail(needsReconnection())));
  const validateBinding = (generation: string) =>
    sql`
    select link.subject from public.personal_remote_account_link link
    join public.personal_settings settings on settings.singleton_key = 'personal'
    join public.users owner on owner.id = settings.owner_id and owner.disabled_at is null
    where link.singleton_key = 'opensteer-account' and link.state = 'active'
      and link.link_generation = ${generation}
      and exists (select 1 from opensteer_oauth_connections pin where pin.owner_user_id = owner.id
        and pin.account_binding->>'linkGeneration' = link.link_generation
        and pin.account_binding->>'issuer' = link.issuer and pin.account_binding->>'subject' = link.subject)
    for share of link, settings, owner
  `.pipe(
      Effect.flatMap((rows) =>
        rows.length === 1
          ? Effect.void
          : Effect.fail(new OAuthBrokerFailed({ reason: "binding_changed" })),
      ),
      Effect.mapError(() => new OAuthBrokerFailed({ reason: "binding_changed" })),
    );
  const validateConnectionBinding = (connection: string) =>
    Effect.gen(function* () {
      const pins = yield* sql<{
        owner: string;
        binding: { issuer: string; subject: string; linkGeneration: string } | null;
      }>`select owner_user_id as owner, account_binding as binding from opensteer_oauth_connections where connection = ${connection}`;
      const pin = pins[0];
      if (!pin?.owner) return yield* Effect.fail(new StorageError());
      yield* sql.unsafe("LOCK TABLE public.personal_remote_account_link IN SHARE MODE");
      const owners =
        yield* sql`select owner.id from public.personal_settings settings join public.users owner on owner.id = settings.owner_id and owner.disabled_at is null where settings.singleton_key = 'personal' and owner.id = ${pin.owner} for share of settings, owner`;
      const links = yield* sql<{
        issuer: string;
        subject: string;
        generation: string;
      }>`select issuer, subject, link_generation as generation from public.personal_remote_account_link where singleton_key = 'opensteer-account' and state = 'active' for share`;
      const current = links[0];
      if (
        owners.length !== 1 ||
        (pin.binding
          ? !current ||
            current.issuer !== pin.binding.issuer ||
            current.subject !== pin.binding.subject ||
            current.generation !== pin.binding.linkGeneration
          : current !== undefined)
      )
        return yield* Effect.fail(new StorageError());
    });
  const pinConnection = (input: {
    connection: string;
    ownerUserId: string;
    localId: string;
    account: { issuer: string; subject: string; linkGeneration: string } | null;
  }) =>
    sql`update opensteer_oauth_connections set local_attempt = ${input.localId}, owner_user_id = ${input.ownerUserId}, account_binding = ${input.account === null ? null : JSON.stringify(input.account)}::jsonb where connection = ${input.connection}`.pipe(
      Effect.as(null),
    );
  const connectionReview = (connection: string) =>
    sql<{ app: string; requirement: string; scope: "app" | "user"; consent: string }>`
    select app, requirement, scope, consent from opensteer_oauth_connections where connection = ${connection}
  `.pipe(
      Effect.flatMap((rows) =>
        rows[0] ? Effect.succeed(rows[0]) : Effect.fail(new StorageError()),
      ),
    );
  const prepare = (input: {
    plugin: string;
    requirement: string;
    scope: "app" | "user";
    key?: string | undefined;
  }) =>
    Effect.gen(function* () {
      const sdk = yield* engine;
      return yield* once(
        input.key,
        "connection",
        sdk[StorageHost].transaction(
          Effect.gen(function* () {
            yield* lock(AppId.make(input.plugin));
            const consent = yield* review(input);
            const connection = yield* sdk.accountConnections.create({
              owner,
              target: {
                app: AppId.make(input.plugin),
                requirement: input.requirement,
                scope: input.scope,
              },
            });
            yield* sql`insert into opensteer_oauth_connections (connection, app, requirement, scope, consent)
        values (${connection.id}, ${input.plugin}, ${input.requirement}, ${input.scope}, ${canonical(consent)})`;
            const prepared = {
              connection: connection.id,
              consent,
              callbackProvider: Object.values(connection.provider.definition.auth).some(
                (method) => method.type === "oauth2" && "discover" in method,
              )
                ? ("mcp" as const)
                : ("plugin" as const),
            };
            yield* rememberCreation("connection", prepared);
            return prepared;
          }),
        ),
        (receipt) => Effect.try(() => operations.prepareOAuth.output.parse(receipt.result)),
      );
    });
  const reviewedConnection = (connection: string, consent?: PluginConsent) =>
    Effect.gen(function* () {
      const pinned = yield* connectionReview(connection);
      const current = yield* review({
        plugin: pinned.app,
        requirement: pinned.requirement,
        scope: pinned.scope,
      });
      if (
        canonical(current) !== pinned.consent ||
        (consent && canonical(consent) !== pinned.consent)
      )
        return yield* Effect.fail(
          new PluginServiceError("consent-changed", "Plugin declaration changed since review"),
        );
      return pinned;
    });
  const hooks: ResourceLifecycle = {
    userLinks: ({ app, subject }) =>
      subject !== owner
        ? Effect.succeed([])
        : storage(
            Effect.flatMap(get(app), currentLinks).pipe(
              Effect.map((links) => links.filter((link) => link.scope === "user")),
            ),
          ),
    appLinks: ({ app }) =>
      storage(
        Effect.flatMap(get(app), currentLinks).pipe(
          Effect.map((links) => links.filter((link) => link.scope === "app")),
        ),
      ),
    sourceActorLost: (input) =>
      storage(Effect.flatMap(engine, (sdk) => sdk.webhooks.unlink(input))),
    appResolving,
    appsResolving: (owner, apps) =>
      Effect.forEach(apps, (app) =>
        Effect.result(
          appResolving(
            { id: app.id, owner, ...("version" in app ? { version: app.version } : {}) },
            app.accounts,
            app.appUses,
          ),
        ),
      ),
    removalResolving: (_app, accounts, uses) =>
      Effect.succeed(
        new Set(
          [...accounts, ...uses.map((use) => use.account)]
            .filter((account) => account.owner === owner)
            .map((account) => account.id),
        ),
      ),
    accountsResolving: (accounts) =>
      Effect.succeed(
        new Set(accounts.filter((account) => account.owner === owner).map((account) => account.id)),
      ),
    connectionCompleting: () => Effect.void,
    appCreated: (app) =>
      app.owner !== owner
        ? Effect.fail(new StorageError())
        : app.activeVersion === null
          ? writeIdentity(app)
          : Effect.void,
    appRenamed: writeIdentity,
    validateDeployment: (tools, owner, name) =>
      Effect.gen(function* () {
        const publication = yield* PublishSandbox;
        if (!publication?.serverTools?.length) return;
        const names = new Set(publication.serverTools);
        const overlap = (yield* tools).find((tool) => names.has(tool));
        if (overlap !== undefined) {
          const message = `Sandbox and server both declare the tool ${JSON.stringify(overlap)}.`;
          yield* Effect.fail(
            new VersionBuildFailed({ owner, name, stage: "declaration", reason: message, message }),
          );
        }
      }),
    // The Home's commit of the version, in the engine's own transaction: a version the registry
    // already holds is an activation, and any other is the publish the Host reserved and
    // prepared. Whoever installs it is its author, recorded with the version.
    appDeployed: (app, version) =>
      Effect.gen(function* () {
        const publication = yield* PublishSandbox;
        const creation = yield* Creation;
        yield* rememberCreation("plugin", {
          status: "installed",
          plugin: app,
          version,
          origin: creation?.origin,
        });
        const [personal] = yield* storage(sql<{ owner_id: string }>`
          select owner_id from public.personal_settings where singleton_key = 'personal'`);
        // An engine with no Home beside it keeps only its own catalogue.
        if (!personal) return publication ? yield* Effect.fail(new StorageError()) : undefined;
        const userId = UserIdSchema.parse(personal.owner_id);
        const author = yield* InstallAuthor;
        const activation = yield* ActivateSandbox;
        const sandboxPage = yield* SandboxPage;
        yield* engineHomeTransaction(sql, (database) =>
          commitPersonalMutation(
            database,
            async (tx) => {
              const plugins = new PluginStore(tx);
              const recorded = await plugins.versionForDeployment(tx, app.id, version.id);
              if (recorded !== null) {
                if (!activation) throw new StorageError();
                await plugins.activateVersion(tx, {
                  ownerId: userId,
                  pluginId: app.id,
                  version: recorded,
                  expectedVersion: activation.expectedVersion,
                  binding: {
                    originConnectionId: null,
                    subject: { kind: "person" },
                    widening: "none",
                  },
                });
                return;
              }
              const { commit, publisher } = publication ?? {};
              if (!commit || !publisher || commit.ownerId !== userId || commit.pluginId !== app.id)
                throw new StorageError();
              const widening: PluginBindingWidening =
                commit.binding?.widening === "presence-confirmed" ||
                commit.binding?.widening === "parent-delegation"
                  ? commit.binding.widening
                  : "none";
              await plugins.commitVersion(tx, {
                ...commit,
                binding: commit.binding
                  ? { ...commit.binding, widening }
                  : { originConnectionId: null, subject: { kind: "person" }, widening: "none" },
                // What the publisher held may have narrowed while the sandbox built.
                admit: async (inner) => void (await admitPluginPublisher(inner, userId, publisher)),
                name: app.name,
                namespace: engineNamespace(app.slug),
                ...(author ? { author } : {}),
                sandbox: {
                  deploymentId: version.id,
                  buildId: version.build,
                  sourceCommit: version.sourceCommit,
                  sourceRef: `deployments/${version.id}/source.json`,
                  hasPage: sandboxPage,
                  // Beside host code the engine keeps only the version's accounts.
                  ...(commit.host ? { accountsOnly: true as const } : {}),
                },
                pageSource:
                  commit.pageSource !== undefined
                    ? commit.pageSource
                    : sandboxPage
                      ? "sandbox"
                      : null,
              });
            },
            undefined,
            "non-retrying",
          ),
        ).pipe(
          Effect.catch((error) =>
            error instanceof OpensteerError && error.code === "not_found"
              ? Effect.die(
                  new PluginServiceError(
                    "forbidden",
                    "That item is unavailable.",
                    "PluginBindingUnavailable",
                  ),
                )
              : error instanceof OpensteerError && error.reason === "authority-changed"
                ? Effect.die(
                    new PluginServiceError("forbidden", error.message, "PluginAuthorityChanged"),
                  )
                : error instanceof OpensteerError && error.reason === presenceRequiredReason
                  ? Effect.die(
                      new PluginServiceError("forbidden", error.message, "PluginPresenceRequired"),
                    )
                  : Effect.fail(homeCommitFailed(error)),
          ),
        );
      }),
    // The plugin is hidden in the transaction that removes its sandbox, so an engine refusal
    // leaves it as it was. The publisher then stops its server and deletes the row.
    appRemoving: (app) =>
      hostRegistryWrite(async (tx, userId) => {
        if (await new PluginStore(tx).owner(app))
          await new PluginStore(tx).markDeleting(userId, app);
      }),
    appAccountConnected: (input) =>
      Effect.gen(function* () {
        const claim =
          yield* sql`select attempt.id from public.integration_auth_attempts attempt join opensteer_oauth_connections pin on pin.local_attempt = attempt.id where pin.connection = ${input.connection} and attempt.status = 'claimed' and attempt.expires_at > clock_timestamp() for no key update of attempt`.pipe(
            storage,
          );
        if (claim.length !== 1) return yield* Effect.fail(new StorageError());
        yield* validateConnectionBinding(input.connection).pipe(storage);
        const pinned = yield* connectionReview(input.connection).pipe(storage);
        if (
          pinned.app !== input.app ||
          pinned.requirement !== input.requirement ||
          pinned.scope !== input.scope
        )
          return yield* Effect.fail(
            new AccountConnectionTargetChanged({ app: input.app, requirement: input.requirement }),
          );
        yield* link({
          plugin: input.app,
          requirement: input.requirement,
          scope: input.scope,
          account: input.account.id,
          consent: ConsentSchema.parse(JSON.parse(pinned.consent)),
        }).pipe(
          Effect.mapError(
            () =>
              new AccountConnectionTargetChanged({
                app: input.app,
                requirement: input.requirement,
              }),
          ),
        );
        yield* sql`update public.integration_auth_attempts set status = 'completed', completed_at = clock_timestamp(), encrypted_payload = ${Buffer.from("erased")} where id = (select local_attempt from opensteer_oauth_connections where connection = ${input.connection}) and status = 'claimed'`.pipe(
          storage,
        );
      }),
    accountCreated: (account) =>
      account.owner === owner
        ? rememberCreation("account", account)
        : Effect.fail(new StorageError()),
    accountRemoving: ({ id }) =>
      Effect.gen(function* () {
        // FOR UPDATE: this account row is deleted next; take it before reading the links that cascade.
        yield* storage(sql`select id from plugin_engine_accounts where id = ${id} for update`);
        const affected = yield* purge(id);
        const plugins = yield* RemovingAccount;
        plugins?.push(...affected);
      }),
    // Hold the same dispatch fence as disconnect until the SDK's settlement transaction ends.
    accountAuthorizationLost: ({ id }) => fence(id).pipe(Effect.andThen(purge(id)), Effect.asVoid),
    oauthClientCreated: (client) => rememberCreation("oauth-client", client),
  };
  return {
    hooks,
    removeAccount: (account: AccountId) =>
      Effect.gen(function* () {
        const affectedPlugins: string[] = [];
        const sdk = yield* engine;
        yield* fenced(
          account,
          sdk.accounts
            .remove({ owner, account })
            .pipe(Effect.provideService(RemovingAccount, affectedPlugins)),
        );
        return { account, affectedPlugins };
      }),
    once,
    committed: <A, E extends Error, R>(
      key: string | undefined,
      kind: CreationKind,
      work: Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const sdk = yield* engine;
        return yield* sdk[StorageHost].transaction(
          Effect.gen(function* () {
            if (key)
              yield* storage(
                sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([owner, kind, key])}, 0))`,
              );
            return yield* once(
              key,
              kind,
              work.pipe(Effect.tap((result) => rememberCreation(kind, result))),
              (receipt) => Effect.succeed(receipt.result),
            );
          }),
        );
      }),
    standing: (app: AppId) =>
      options.authorizeBackground(app).pipe(Effect.andThen(accounts(app)), Effect.asVoid),
    recheckLinks,
    credential,
    listLinked,
    rejected,
    validateBinding,
    prepare,
    pinConnection,
    reviewedConnection,
    accounts,
    resolved,
    review,
    link,
    unlink,
    metadata,
  };
}
