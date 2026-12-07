import type { ResolvedAccounts } from "apps/contracts";
import { migrateEngineProduct, lockEngineApp, readEngineLinks } from "./engine-storage.js";
export { migrateEngineProduct };
import { createHash } from "node:crypto";
import { OpensteerError, UserIdSchema, type UserId } from "@opensteer/core";
import { localMcpLaunchDigest } from "@opensteer/integration-core/digest";
import { LocalMcpLaunchSchema } from "@opensteer/integration-core/local-mcp";
import { isRecord } from "@opensteer/shared/isRecord";
import {
  AgentConnectionStore,
  type DatabaseSchema,
  type AuthoritySubject,
} from "@opensteer/database";
import { commitPersonalMutation } from "@opensteer/database/personal-mutation";
import { Context, Effect, Option, Schema } from "effect";
import { sql as query, type Transaction } from "kysely";
import type { SqlClient } from "effect/sql";
import type { SandboxPublication } from "./engine-protocol.js";
import {
  AccountId,
  AccountConnectionTargetChanged,
  OAuthBrokerFailed,
  AppId,
  BlobKey,
  OwnerId,
  StorageError,
  StorageHost,
  VersionBuildFailed,
  linkedRequirements,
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
export const ActivateSandbox = Context.Reference<boolean>("opensteer/SandboxActivation", {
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

/** Keep backend identities stable while writing the Home catalogue in the engine transaction. */
async function writeEngineIdentity(
  tx: Transaction<DatabaseSchema>,
  userId: UserId,
  app: App,
  origin?: string,
  originConnectionId?: string,
) {
  const namespace = /^(local|plugin)-/u.test(app.slug)
    ? `plugin-${app.slug.slice(0, 45)}-${createHash("sha256").update(app.slug).digest("hex").slice(0, 8)}`
    : app.slug;
  const now = new Date();
  const kind =
    origin && ["catalog", "files", "mcp", "graphql", "openapi"].includes(origin)
      ? origin
      : undefined;
  const current = await tx
    .selectFrom("pluginRegistryPlugins")
    .selectAll()
    .where("id", "=", app.id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (current) {
    if (current.ownerId !== userId || current.deleting)
      throw new OpensteerError({ code: "not_found", message: "That item is unavailable." });
    await tx
      .updateTable("pluginRegistryPlugins")
      .set({
        name: app.name,
        namespace,
        updatedAt: now,
        ...(kind ? { source: query`${JSON.stringify({ ...current.source, kind })}::jsonb` } : {}),
        ...(current.activeVersion === null && originConnectionId ? { originConnectionId } : {}),
      })
      .where("id", "=", app.id)
      .execute();
    return current;
  }
  return tx
    .insertInto("pluginRegistryPlugins")
    .values({
      id: app.id,
      ownerId: userId,
      name: app.name,
      namespace,
      description: null,
      source: query`${JSON.stringify({ kind: kind ?? "engine" })}::jsonb`,
      originConnectionId: originConnectionId ?? null,
      threadId: null,
      runId: null,
      creationKey: null,
      activeVersion: null,
      activeVersionBase: null,
      createdAt: app.createdAt,
      updatedAt: now,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

export function engineAccounts(options: {
  sql: SqlClient.SqlClient;
  engine: Effect.Effect<PluginEngine>;
  owner: OwnerId;
  blobs: BlobStorage;
  authorizeBackground(plugin: string): Effect.Effect<void, Error>;
  purgeAccountData?(plugins: { id: string; namespace: string }[]): Effect.Effect<void, Error>;
}) {
  const { sql, engine, owner, blobs } = options;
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
        if (!publication?.server?.toolNames.length) return;
        const names = new Set(publication.server.toolNames);
        const overlap = (yield* tools).find((tool) => names.has(tool));
        if (overlap !== undefined) {
          const message = `Sandbox and server both declare the tool ${JSON.stringify(overlap)}.`;
          yield* Effect.fail(
            new VersionBuildFailed({ owner, name, stage: "declaration", reason: message, message }),
          );
        }
      }),
    // The saved origin, not a later request's input, labels a recovered install. The plugin's
    // author becomes the active version's: an install's is who wrote its source, and an activated
    // version keeps the author it was installed with.
    appDeployed: (app, version) =>
      Effect.gen(function* () {
        const publication = yield* PublishSandbox;
        const recordDeployment = Effect.gen(function* () {
          const creation = yield* Creation;
          yield* rememberCreation("plugin", {
            status: "installed",
            plugin: app,
            version,
            origin: creation?.origin,
          });
          const author = yield* InstallAuthor;
          yield* storage(sql`insert into public.plugin_agent_settings
            (owner_user_id, plugin_id, access, author, version_authors)
          select personal.owner_id, ${app.id}, 'all', chosen.author,
            jsonb_build_object(${version.id}::text, chosen.author)
          from public.personal_settings personal
          cross join lateral (select coalesce(${author ?? null}::text, (
            select settings.version_authors ->> ${version.id}::text
            from public.plugin_agent_settings settings
            where settings.owner_user_id = personal.owner_id and settings.plugin_id = ${app.id}
          ), 'agent') as author) chosen
          where personal.singleton_key = 'personal'
          on conflict (owner_user_id, plugin_id) do update set author = excluded.author,
            version_authors = plugin_agent_settings.version_authors || excluded.version_authors`);
        });
        const creation = yield* Creation;
        const activation = yield* ActivateSandbox;
        const declared = publication?.binding;
        const [personal] = yield* storage(sql<{ owner_id: string }>`
          select owner_id from public.personal_settings where singleton_key = 'personal'`);
        if (!declared && !personal) return yield* recordDeployment;
        if (!personal || (declared && declared.userId !== personal.owner_id))
          return yield* Effect.fail(new StorageError());
        const userId = UserIdSchema.parse(personal.owner_id);
        const savedSubject = declared?.subject;
        const subject: AuthoritySubject =
          savedSubject?.kind === "connection"
            ? {
                kind: "connection",
                agentConnectionId: savedSubject.agentConnectionId,
                ...(savedSubject.delegated ? { delegated: true } : {}),
              }
            : (savedSubject ?? { kind: "person" });
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        yield* engineHomeTransaction(sql, (database) =>
          commitPersonalMutation(
            database,
            async (tx) => {
              const bind = await new AgentConnectionStore(tx).preparePluginBindingCommit(tx, {
                userId,
                pluginId: app.id,
                originConnectionId: declared?.originConnectionId ?? null,
                subject,
                connection: declared?.connection,
              });
              const plugin = await writeEngineIdentity(
                tx,
                userId,
                app,
                creation?.origin,
                publication?.originConnectionId,
              );
              const saved = await tx
                .selectFrom("pluginRegistryVersions")
                .select(["version", "server", "pageSource"])
                .where("pluginId", "=", app.id)
                .where(
                  query<boolean>`sandbox is not null and sandbox->>'deploymentId' = ${version.id}`,
                )
                .executeTakeFirst();
              const numeric = saved?.version ?? plugin.latestVersion + 1;
              if (!saved) {
                const server = publication?.server;
                const preparation = server
                  ? await tx
                      .selectFrom("pluginRegistryVersions as version")
                      .innerJoin("pluginRegistryPlugins as plugin", "plugin.id", "version.pluginId")
                      .innerJoin("pluginServers as placement", "placement.pluginId", "plugin.id")
                      .select([
                        "version.server",
                        "plugin.source",
                        "placement.generation",
                        "placement.approvedLaunchDigest",
                      ])
                      .where("plugin.id", "=", server.componentId)
                      .where("plugin.ownerId", "=", userId)
                      .where("version.version", "=", server.version)
                      .where("version.prunedAt", "is", null)
                      .where("placement.desiredState", "=", "stopped")
                      .where(
                        query<boolean>`plugin.source->'serverPreparation'->>'key' = ${server.pendingKey}`,
                      )
                      .executeTakeFirst()
                  : undefined;
                if (server && !preparation?.server) throw new StorageError();
                let backing = preparation?.server;
                let approvedLaunchDigest = preparation?.approvedLaunchDigest ?? null;
                if (backing && backing.kind !== "http" && plugin.activeVersion !== null) {
                  const previous = await tx
                    .selectFrom("pluginRegistryVersions")
                    .select("server")
                    .where("pluginId", "=", app.id)
                    .where("version", "=", plugin.activeVersion)
                    .executeTakeFirst();
                  if (previous?.server && previous.server.kind !== "http") {
                    const launch = LocalMcpLaunchSchema.parse(backing.launch);
                    const retained =
                      launch.type === "stdio" && previous.server.dataKey
                        ? { ...launch, pluginId: previous.server.dataKey }
                        : launch;
                    if (approvedLaunchDigest === localMcpLaunchDigest(launch))
                      approvedLaunchDigest = localMcpLaunchDigest(retained);
                    backing = {
                      ...backing,
                      launch: retained,
                      backendServerId: previous.server.backendServerId,
                      installationId: previous.server.installationId,
                      dataKey: previous.server.dataKey,
                    };
                  }
                }
                await tx
                  .insertInto("pluginRegistryVersions")
                  .values({
                    pluginId: app.id,
                    version: numeric,
                    sandbox: query`${JSON.stringify({
                      deploymentId: version.id,
                      buildId: version.build,
                      sourceCommit: version.sourceCommit,
                      sourceRef: `deployments/${version.id}/source.json`,
                      hasPage: publication?.sandboxPage ?? null,
                    })}::jsonb`,
                    pages: publication?.pages
                      ? query`${JSON.stringify(publication.pages)}::jsonb`
                      : null,
                    server: backing ? query`${JSON.stringify(backing)}::jsonb` : null,
                    pageSource: publication?.pageSource ?? null,
                    packageDigest: null,
                    packageFormat: null,
                    packageManifest: null,
                    createdByRun: null,
                    publishCallerKey: creation?.key
                      ? query`jsonb_build_array('engine', ${owner}::text)::text`
                      : null,
                    publishKey: creation?.key ?? null,
                    createdAt: version.createdAt,
                    prunedAt: null,
                  })
                  .execute();
                if (server && preparation) {
                  const prior = await tx
                    .selectFrom("pluginServers")
                    .select(["generation", "desiredState"])
                    .where("pluginId", "=", app.id)
                    .forNoKeyUpdate()
                    .executeTakeFirst();
                  if (prior?.desiredState === "running") throw new StorageError();
                  const generation =
                    Math.max(Number(prior?.generation ?? 0), Number(preparation.generation)) + 1;
                  if (prior)
                    await tx.deleteFrom("pluginServers").where("pluginId", "=", app.id).execute();
                  await tx
                    .updateTable("pluginServers")
                    .set({
                      pluginId: app.id,
                      version: numeric,
                      generation,
                      approvedLaunchDigest,
                    })
                    .where("pluginId", "=", server.componentId)
                    .execute();
                  await query`insert into plugin_server_secrets (plugin_id, computer_id, sealed_record_id, encrypted_payload, updated_at)
                    select ${app.id}, computer_id, sealed_record_id, encrypted_payload, updated_at
                    from plugin_server_secrets where plugin_id = ${server.componentId}
                    on conflict (plugin_id, computer_id, sealed_record_id) do update set
                      encrypted_payload = excluded.encrypted_payload,
                      updated_at = excluded.updated_at`.execute(tx);
                  const tools = await tx
                    .selectFrom("pluginServerTools")
                    .select(["id", "generation"])
                    .where("pluginId", "=", server.componentId)
                    .where("version", "=", server.version)
                    .where("status", "=", "active")
                    .orderBy("id")
                    .forNoKeyUpdate()
                    .execute();
                  if (tools.length) {
                    await tx
                      .updateTable("pluginServerTools")
                      .set({ pluginId: app.id, version: numeric, generation })
                      .where(
                        "id",
                        "in",
                        tools.map(({ id }) => id),
                      )
                      .execute();
                    await tx
                      .updateTable("pluginServerToolDefinitions")
                      .set({ pluginId: app.id, version: numeric, generation })
                      .where("pluginId", "=", server.componentId)
                      .where("version", "=", server.version)
                      .where("generation", "=", tools[0]!.generation)
                      .execute();
                  }
                  await tx
                    .updateTable("pluginRegistryPlugins")
                    .set({
                      source: query`source || ${JSON.stringify(
                        backing &&
                          backing.kind !== "http" &&
                          isRecord(preparation.source.installation)
                          ? {
                              installation: {
                                ...preparation.source.installation,
                                id: backing.installationId,
                              },
                            }
                          : {},
                      )}::jsonb`,
                    })
                    .where("id", "=", app.id)
                    .execute();
                  await tx
                    .deleteFrom("pluginRegistryPlugins")
                    .where("id", "=", server.componentId)
                    .execute();
                }
              }
              await tx
                .updateTable("pluginRegistryPlugins")
                .set({
                  activeVersion: numeric,
                  latestVersion: Math.max(plugin.latestVersion, numeric),
                })
                .where("id", "=", app.id)
                .execute();
              if (numeric !== plugin.activeVersion && (activation || !publication?.server)) {
                const backing = saved?.server;
                await tx
                  .updateTable("pluginServers")
                  .set(({ eb }) => ({
                    version: backing ? numeric : null,
                    ...(backing && backing.kind !== "http" && backing.computerId
                      ? { computerId: backing.computerId, port: null }
                      : {}),
                    desiredState: "stopped",
                    launchPending: false,
                    launchDigest: null,
                    generation: eb("generation", "+", 1),
                  }))
                  .where("pluginId", "=", app.id)
                  .where("desiredState", "=", "stopped")
                  .execute();
              }
              await run(recordDeployment);
              await bind?.(app.id, numeric);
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
              : Effect.fail(new StorageError()),
          ),
        );
      }),
    appRemoving: (app) =>
      hostRegistryWrite((tx, userId) =>
        tx
          .deleteFrom("pluginRegistryPlugins")
          .where("id", "=", app)
          .where("ownerId", "=", userId)
          .execute(),
      ),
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
