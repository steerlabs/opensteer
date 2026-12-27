import type { ResolvedAccounts } from "apps/contracts";
import { canonical, consentDigest, consentTerms } from "./account-consent.js";
import {
  migrateEngineProduct,
  lockEngineApp,
  providedAccounts,
  readEngineLinks,
} from "./engine-storage.js";
export { migrateEngineProduct };
import { pluginAskMessage } from "./plugin-decision.js";
import { createHash } from "node:crypto";
import {
  hiddenTarget,
  OpensteerError,
  type PluginAccountAccess,
  UserIdSchema,
  type UserId,
} from "@opensteer/core";
import type { DatabaseSchema, PluginBindingWidening, PluginStore } from "@opensteer/database";
import { Context, Effect, Option, Redacted, Schema } from "effect";
import type { Transaction } from "kysely";
import type { SqlClient } from "effect/sql";
import type { SandboxPublication } from "./engine-protocol.js";
import {
  AccountId,
  AccountConnectionTargetChanged,
  OAuthBrokerFailed,
  AppId,
  AppRequirements,
  BlobKey,
  OwnerId,
  StorageError,
  StorageHost,
  VersionBuildFailed,
  appSlug,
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
  isHomeRefusal,
  pluginAccountsChanged,
  PluginServiceError,
  operations,
  type PluginConsent,
  type EngineAccountMetadata,
} from "./engine-protocol.js";
import { pluginNamespace } from "./provider-names.js";
import { engineHomeTransaction } from "./engine-home-transaction.js";

import { scopedAccountLinks } from "./plugin-decision.js";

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
/** An activation the Host asked for, with the version it expects to replace and who asked. */
export const ActivateSandbox = Context.Reference<
  | { readonly expectedVersion: number; readonly publisher: SandboxPublication["publisher"] }
  | undefined
>("opensteer/SandboxActivation", { defaultValue: () => undefined });
/** Refuse a version an account linked now would not fit, before its data migrates. */
export const KeepsAccounts = Context.Reference<boolean>("opensteer/KeepsAccounts", {
  defaultValue: () => false,
});
/** Whether the source being deployed has its own page (`ui/index.html`). */
export const SandboxPage = Context.Reference<boolean>("opensteer/SandboxPage", {
  defaultValue: () => false,
});
/** The company's own accounts are being set up or taken back, which nobody else may touch. */
const Providing = Context.Reference<boolean>("opensteer/ProvidingAccounts", {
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
    /** The company gave it with its rules, which are its consent: no review of the person's. */
    provided: Schema.Boolean,
    linkedAt: Schema.Number,
  }),
);
const storage = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.mapError(() => new StorageError()));
/**
 * Links reviewed before a plugin's words stopped counting carry a digest that includes them. Each
 * one that still covers the version its plugin runs takes the digest of its terms alone, so an
 * update that only rewords the help keeps the account.
 */
export const renewConsents = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    const links = yield* sql<{
      app: string;
      requirement: string;
      consent: string;
      requirements: unknown;
    }>`
      select distinct link.app, link.requirement, link.consent, deployment.requirements::jsonb as requirements
      from opensteer_account_links link
      join plugin_engine_apps app on app.id = link.app
      join plugin_engine_deployments deployment on deployment.id = app.active_deployment`;
    for (const { app, requirement, consent, requirements } of links) {
      const required = (yield* decodeRequirements(requirements)).accounts[requirement];
      const reviewed = ConsentSchema.safeParse(JSON.parse(consent)).data;
      if (!required || reviewed?.digest !== consentDigest(required, reviewed!.credential)) continue;
      const renewed = {
        ...reviewed,
        digest: consentDigest(consentTerms(required), reviewed.credential),
      };
      if (renewed.digest !== reviewed.digest)
        yield* sql`update opensteer_account_links set consent = ${canonical(renewed)}
          where app = ${app} and requirement = ${requirement} and consent = ${consent}`;
    }
  });
const decodeRequirements = Schema.decodeUnknownEffect(Schema.toCodecJson(AppRequirements));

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
 */
export function freeAppName(name: string, taken: ReadonlySet<string>): string {
  const base = appSlug(name);
  if (!taken.has(base)) return name;
  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const address = `${base.slice(0, 63 - suffix.length).replace(/-+$/u, "")}${suffix}`;
    if (taken.has(address)) continue;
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
  if (updated.numUpdatedRows !== 1n) throw hiddenTarget("That item is unavailable.", "not_found");
}

export function engineAccounts(options: {
  sql: SqlClient.SqlClient;
  engine: Effect.Effect<PluginEngine>;
  owner: OwnerId;
  blobs: BlobStorage;
  /** Whether a company is in force now. Nothing is provided without one. */
  company(): boolean;
  authorizeBackground(plugin: string): Effect.Effect<void, Error>;
  scheduleAccess(
    plugin: string,
    name: string,
  ): Effect.Effect<PluginAccountAccess | undefined, Error>;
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
    write: (
      tx: Transaction<DatabaseSchema>,
      userId: UserId,
      plugins: typeof PluginStore,
    ) => Promise<unknown>,
  ) =>
    Effect.gen(function* () {
      const [person] = yield* storage(sql<{ owner_id: string }>`
      select owner_id from public.personal_settings where singleton_key = 'personal'`);
      if (!person) return;
      yield* engineHomeTransaction(sql, (database, stores) =>
        stores.commitPersonalMutation(
          database,
          (tx) => write(tx, UserIdSchema.parse(person.owner_id), stores.PluginStore),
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
    sdk[StorageHost].read(
      table,
      // Asked with each read: a live query runs again after the rules came.
      Effect.suspend(() => readEngineLinks(sql, app, options.company())),
    ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(rows)), storage);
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
      return yield* sealsCredentials(version.build);
    });
  const sealsCredentials = (build: string) =>
    Effect.gen(function* () {
      const stored = yield* blobs.get(BlobKey.make(`${build}/worker.json`));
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
      digest: consentDigest(consentTerms(required), credential),
    } satisfies PluginConsent;
  };
  const snapshot = (app: App, required: AccountRequirement) =>
    disclosure(app).pipe(Effect.map((sealed) => consentFor(required, sealed)));
  /**
   * Whether a build keeps every account the plugin works with now: each link the person's review
   * still covers stays covered, and no account it did without becomes required.
   */
  const keepsAccounts = (build: {
    readonly app: AppId;
    readonly id: string;
    readonly requirements: App["requirements"];
  }) =>
    Effect.gen(function* () {
      const app = yield* get(build.app);
      const links = yield* read(yield* engine, build.app);
      const covered = (requirements: App["requirements"], sealed: boolean) => {
        const fits = links.filter((link) => {
          const required = requirements.accounts[link.requirement];
          return (
            required?.scope === link.scope &&
            (link.provided || canonical(consentFor(required, sealed)) === link.consent)
          );
        });
        const ready = Object.entries(requirements.accounts).every(
          ([name, required]) =>
            required.cardinality === "many" || fits.some((link) => link.requirement === name),
        );
        return { fits, ready };
      };
      const now = covered(app.requirements, yield* disclosure(app));
      const next = covered(build.requirements, yield* sealsCredentials(build.id));
      return (
        (next.ready || !now.ready) &&
        now.fits.every(
          (link) =>
            link.provided ||
            !build.requirements.accounts[link.requirement] ||
            next.fits.includes(link),
        )
      );
    });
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
          const state = slot.some(
            (link) => !link.provided && (consent === null || canonical(consent) !== link.consent),
          )
            ? "consent-needs-review"
            : declaration.cardinality === "one" && slot.length === 0
              ? "required-but-missing"
              : "usable";
          return [name, { state, consent }];
        }),
      );
      // A previous version may have accepted many links for a now-single slot.
      // Mirror the resolver's newest-link choice in every account picker and listing.
      const latest = new Map(
        links
          .filter((link) => link.scope === "user")
          .map((link) => [link.requirement, link.account]),
      );
      const given = links.flatMap(({ requirement, scope, account, provided }) =>
        provided ? [{ requirement, scope, account }] : [],
      );
      return {
        readiness,
        // The company's own are nobody's to change, and only the plugin's page shows them.
        ...(given.length ? { provided: given } : {}),
        links: links.flatMap(({ requirement, scope, account, consent, provided, linkedAt }) => {
          if (provided) return [];
          const expected = readiness[requirement]?.consent;
          return {
            requirement,
            scope,
            account,
            linkedAt,
            current:
              expected != null &&
              app.requirements.accounts[requirement]?.scope === scope &&
              (scope !== "user" ||
                app.requirements.accounts[requirement]?.cardinality !== "one" ||
                latest.get(requirement) === account) &&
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
        if (link.provided) continue;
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
      // An earlier version, which may be one somebody made, never gets what the company provides.
      const links = (yield* currentLinks(retained)).filter((link) => !link.provided);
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
  /**
   * The account to ask the person about before this call: one it has no other account for, that
   * asks first. An app that takes any number of accounts runs without them when several ask and
   * the call named none, as it does when none is linked.
   */
  const askingAccount = (
    app: AppId,
    version: VersionId | undefined,
    permission: { access: PluginAccountAccess | undefined; ask: PluginAccountAccess },
    write: boolean,
    tool: string,
  ) =>
    Effect.gen(function* () {
      const { access, ask } = permission;
      if (!access || !ask.length) return undefined;
      const { userLinks } = yield* resolved(yield* get(app), version);
      const allowed = scopedAccountLinks(userLinks, access, write, tool);
      const asking = scopedAccountLinks(userLinks, ask, write, tool);
      for (const [name, slot] of Object.entries(asking))
        if (!allowed[name]?.accounts.length && slot.accounts.length === 1)
          return slot.accounts[0]!.id;
      return undefined;
    });
  const accounts = (
    app: AppId,
    version?: VersionId,
    access?: PluginAccountAccess,
    write = false,
    tool?: string,
    ask?: PluginAccountAccess,
  ) =>
    Effect.gen(function* () {
      const target = yield* get(app);
      const { appLinks, userLinks } = yield* resolved(target, version);
      const scoped = scopedAccountLinks(userLinks, access, write, tool);
      // A required single account must never silently switch to another link. Empty many()
      // is valid for discovery and may coexist with an app-bound requirement.
      if (access)
        for (const [name, slot] of Object.entries(userLinks)) {
          const current = slot.accounts.at(-1);
          if (slot.cardinality !== "one" || !current || scoped[name]?.accounts.length) continue;
          return yield* Effect.fail(
            new PluginServiceError(
              "forbidden",
              ask?.some((row) => row.accountId === current.id)
                ? pluginAskMessage
                : "No linked account is available for this operation.",
            ),
          );
        }
      return yield* resolveLinkedAccounts({
        app,
        version: version ?? target.activeVersion,
        appLinks,
        userLinks: scoped,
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
  /** The accounts a company provides, or this one if it does. No statement without a company. */
  const provided = (account?: string) =>
    Effect.suspend(() =>
      options.company() ? storage(providedAccounts(sql, account)) : Effect.succeed([]),
    );
  const companyManaged = () =>
    Effect.fail(
      new PluginServiceError("forbidden", "Your company manages this account.", "CompanyManaged"),
    );
  /** Refuses anybody but the company to use, change or remove an account it provides. */
  const notProvided = (account: string) =>
    Effect.gen(function* () {
      if (yield* Providing) return;
      if ((yield* provided(account)).length) return yield* companyManaged();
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
          yield* notProvided(accountId);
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
          const slot =
            required.cardinality === "one" || options.company()
              ? (yield* read(sdk, appId)).filter(
                  (row) =>
                    row.requirement === input.requirement &&
                    row.scope === input.scope &&
                    row.account !== accountId,
                )
              : [];
          const providing = yield* Providing;
          if (!providing && slot.some((row) => row.provided)) return yield* companyManaged();
          // What the person linked waits beneath the company's, and is there again after it.
          const replaced = required.cardinality === "one" && !providing ? slot : [];
          for (const row of replaced)
            yield* sdk[StorageHost].write(
              table,
              sql`delete from opensteer_account_links where app = ${appId} and requirement = ${input.requirement} and scope = ${input.scope} and account = ${row.account}`,
            );
          yield* sdk[StorageHost].write(
            table,
            // A request and the review that satisfies it share the Home clock,
            // including when the database server runs on a different machine.
            sql`insert into opensteer_account_links (app, requirement, scope, account, consent, provided, created_at)
                values (${appId}, ${input.requirement}, ${input.scope}, ${accountId}, ${canonical(reviewed)}, ${providing}, ${new Date().toISOString()})
                on conflict (app, requirement, scope, account) do update set
                  consent = excluded.consent, created_at = excluded.created_at`,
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
            yield* notProvided(account);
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
  /**
   * Makes the accounts the company gives a plugin exactly these, under the plugin's lock. One that
   * is there keeps its ID and takes the new fields; one that goes takes its link with it.
   */
  const provideAccounts = (
    app: AppId,
    accounts: Readonly<Record<string, Readonly<Record<string, string>>>>,
  ) =>
    Effect.gen(function* () {
      const sdk = yield* engine;
      return yield* sdk[StorageHost].transaction(
        Effect.gen(function* () {
          yield* lock(app);
          const target = yield* get(app);
          const saved = new Map(
            (yield* sdk.accounts.list({ owner })).map((account) => [account.id, account]),
          );
          const earlier = (yield* read(sdk, app)).filter((link) => link.provided);
          const kept = new Set<AccountId>();
          let problem: string | undefined;
          for (const [name, fields] of Object.entries(accounts)) {
            const required = target.requirements.accounts[name];
            const method = required && methodFor(required, fields);
            if (!required || !method) {
              problem ??= name;
              continue;
            }
            const before = earlier.find(
              ({ requirement, scope, account }) =>
                requirement === name &&
                scope === required.scope &&
                saved.get(account)?.provider === required.provider &&
                saved.get(account)?.method === method,
            );
            if (before) {
              yield* sdk.managedAccounts.replaceCredentials({
                account: before.account,
                owner,
                fields: Redacted.make(fields),
              });
              kept.add(before.account);
              continue;
            }
            const account = yield* sdk.managedAccounts.add({
              owner,
              provider: required.provider,
              method,
              label: required.definition.name,
              fields: Redacted.make(fields),
            });
            yield* link({
              plugin: app,
              requirement: name,
              scope: required.scope,
              account: account.id,
              consent: yield* snapshot(target, required),
            });
            kept.add(account.id);
          }
          for (const { account } of earlier)
            if (!kept.has(account)) yield* sdk.accounts.remove({ owner, account });
          return problem === undefined ? {} : { problem };
        }),
      );
    }).pipe(Effect.provideService(Providing, true));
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
  // Take the Home's shared lock before any engine lock in the claim transaction. A switch
  // then sees every sign-in renewal and webhook change that started before the seal.
  const mayStartWork = () =>
    storage(
      engineHomeTransaction(
        sql,
        async (database, stores) => !(await stores.homeWorkHeldAtClaim(database)),
      ),
    );
  const hooks: ResourceLifecycle = {
    userLinks: ({ app, subject, schedule }) =>
      subject !== owner
        ? Effect.succeed([])
        : storage(
            Effect.gen(function* () {
              const target = yield* get(app);
              const access = schedule ? yield* options.scheduleAccess(app, schedule) : undefined;
              if (!access)
                return (yield* currentLinks(target)).filter((link) => link.scope === "user");
              const { userLinks } = yield* resolved(target);
              return Object.entries(scopedAccountLinks(userLinks, access, true)).flatMap(
                ([requirement, slot]) =>
                  slot.accounts.map(({ id }) => ({ requirement, account: id })),
              );
            }),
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
    validateDeployment: (tools, owner, name, build) =>
      Effect.gen(function* () {
        if ((yield* KeepsAccounts) && !(yield* keepsAccounts(build).pipe(Effect.orDie)))
          return yield* Effect.die(
            new PluginServiceError(
              "consent-changed",
              "This version needs an account linked again.",
              pluginAccountsChanged,
            ),
          );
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
        yield* engineHomeTransaction(sql, (database, stores) =>
          stores.commitPersonalMutation(
            database,
            async (tx) => {
              const plugins = new stores.PluginStore(tx);
              const recorded = await plugins.versionForDeployment(tx, app.id, version.id);
              if (recorded !== null) {
                if (!activation) throw new StorageError();
                await plugins.activateVersion(tx, {
                  ownerId: userId,
                  pluginId: app.id,
                  version: recorded,
                  expectedVersion: activation.expectedVersion,
                  // As for a publish: what they held may have changed since they were asked for.
                  admit: async (inner) =>
                    void (await stores.admitPluginPublisher(inner, userId, activation.publisher)),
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
                commit.binding?.widening === "person" ||
                commit.binding?.widening === "parent-delegation"
                  ? commit.binding.widening
                  : "none";
              await plugins.commitVersion(tx, {
                ...commit,
                binding: commit.binding
                  ? { ...commit.binding, widening }
                  : { originConnectionId: null, subject: { kind: "person" }, widening: "none" },
                // What the publisher held may have narrowed while the sandbox built.
                admit: async (inner) =>
                  void (await stores.admitPluginPublisher(inner, userId, publisher)),
                name: app.name,
                namespace: engineNamespace(app.slug),
                ...(author ? { author } : {}),
                sandbox: {
                  deploymentId: version.id,
                  buildId: version.build,
                  sourceCommit: version.sourceCommit,
                  sourceRef: `deployments/${version.id}/source.json`,
                  hasPage: sandboxPage,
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
              : error instanceof OpensteerError && isHomeRefusal(error.reason)
                ? Effect.die(new PluginServiceError("forbidden", error.message, error.reason))
                : error instanceof OpensteerError && error.reason === "plugin-version-changed"
                  ? Effect.die(
                      new PluginServiceError("invalid", error.message, "PluginVersionChanged"),
                    )
                  : Effect.fail(homeCommitFailed(error)),
          ),
        );
      }),
    // The plugin is hidden in the transaction that removes its sandbox, so an engine refusal
    // leaves it as it was. The publisher then stops its server and deletes the row.
    appRemoving: (app) =>
      Effect.gen(function* () {
        const sdk = yield* engine;
        // What the company provided it is of no use to anything else.
        for (const { account, app: holder } of yield* provided())
          if (holder === app)
            yield* storage(sdk.accounts.remove({ owner, account: AccountId.make(account) }));
        yield* hostRegistryWrite(async (tx, userId, PluginStore) => {
          if (await new PluginStore(tx).owner(app))
            await new PluginStore(tx).markDeleting(userId, app);
        });
      }).pipe(Effect.provideService(Providing, true)),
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
        yield* storage(notProvided(id));
        const affected = yield* purge(id);
        const plugins = yield* RemovingAccount;
        plugins?.push(...affected);
      }),
    accountRenewing: mayStartWork,
    webhookSourceReconciling: mayStartWork,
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
        yield* notProvided(account);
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
    askingAccount,
    resolved,
    scheduleAccounts: (app: AppId, name: string) =>
      Effect.flatMap(options.scheduleAccess(app, name), (access) =>
        accounts(app, undefined, access, true),
      ),
    review,
    link,
    unlink,
    metadata,
    provideAccounts,
    /** The accounts the company provides this plugin now that are for none of these. */
    providedBeside: (app: AppId, requirements: readonly string[]) =>
      Effect.flatMap(engine, (sdk) => read(sdk, app)).pipe(
        Effect.map((links) =>
          links.flatMap((link) =>
            link.provided && !requirements.includes(link.requirement) ? [link.account] : [],
          ),
        ),
      ),
    notProvided,
    provided,
  };
}

/** The one way to sign in that takes these fields and needs no other. */
function methodFor(required: AccountRequirement, fields: Readonly<Record<string, string>>) {
  const methods = Object.entries(required.definition.auth).filter(([, method]) => {
    if (method.type !== "secrets") return false;
    const { properties, required: needed } = method.fields;
    return (
      !!properties &&
      typeof properties === "object" &&
      Object.keys(fields).every((name) => Object.hasOwn(properties, name)) &&
      (!Array.isArray(needed) || needed.every((name) => Object.hasOwn(fields, String(name))))
    );
  });
  return methods.length === 1 ? methods[0]![0] : undefined;
}
