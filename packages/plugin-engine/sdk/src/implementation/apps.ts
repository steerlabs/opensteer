import type { ResourceLifecycle } from "../contracts/pluginEngine.ts";
import { AppWorkflowsActive } from "../contracts/apps.ts";
import { AppWebhooksActive } from "../contracts/apps.ts";
import { appSlug } from "../contracts/app-slug.ts";
/** Durable configured apps and immutable versions, sharing one execution path. */
import { Clock, Effect, Redacted, Schema, Semaphore, Struct } from "effect";
import type { HostCrypto } from "./host-crypto.ts";
import { SqlError } from "effect/sql";
import {
  App,
  DeployedApp,
  AppNameTaken,
  AppNotFound,
  AppNotDeployed,
  AppSlugTaken,
  AppRequirements,
  RetainedVersion,
  type AppCopyOrigin,
  type AppCopySnapshot,
} from "../contracts/apps.ts";
import { makeAppAuthoring } from "./app-authoring.ts";
import {
  AppVersionChanged,
  Version,
  VersionBuildFailed,
  BuildMemoryExceeded,
  BuildUnanswered,
  VersionNotFound,
  VersionSummary,
  SourceFiles,
} from "../contracts/version.ts";
import type { PluginEngine } from "../contracts/pluginEngine.ts";
import {
  RuntimeBuildFailed,
  RuntimeAppsDependencyMissing,
  RuntimeProtocolUnsupported,
  type Runtime,
} from "../contracts/runtime.ts";
import {
  AppCodeId,
  AppId,
  VersionId,
  OwnerId,
  StorageError,
  JsonObject,
  type BuildId,
} from "../contracts/shared.ts";
import { StoredApp, StoredVersion } from "../contracts/storage.ts";
import { query, transaction, type Query } from "./database.ts";
import { removeToolSearch } from "./tool-search-store.ts";
import { identifyProvider } from "./provider.ts";
import { setupHelp, setupHelpProblems } from "./help-text.ts";
import type { MarkdownReader } from "../contracts/markdown.ts";
import {
  CodeFiles,
  SourceError,
  splitSource,
  type AppSourceStorage,
  type RepositoryBackend,
} from "../contracts/source.ts";
import type { Registry } from "../contracts/registry.ts";
import { resolvePublication } from "./registry.ts";

import type { BlobStorage } from "../contracts/blobs.ts";
import { readVersionSource, writeVersionSource } from "./version-source.ts";
import { readInitialSource, writeInitialSource } from "./initial-source.ts";
import {
  releasePublicFiles,
  retainPublicFiles,
  servedPath,
  storeBytes,
  writePublicManifest,
  type StoredBytes,
} from "./public-files.ts";

type DeployInput = NonNullable<Parameters<PluginEngine["apps"]["deploy"]>[0]>;

/** Read a configured app, applying an optional owner constraint. */

/** Carry the runtime's stage, location and underlying failure to the deployer. */
const versionBuildFailed = (owner: OwnerId, name: string, error: RuntimeBuildFailed) => {
  const { stage, dependency, location } = error;
  const hint =
    dependency === undefined ? undefined : `Add ${dependency} to package.json dependencies.`;
  const detail =
    error.declaration !== undefined
      ? error.declaration.message
      : error.message.length > 0
        ? error.message
        : hint;
  // Compiler messages already begin with their location.
  const where =
    location === undefined || detail?.includes(location.file) === true
      ? ""
      : ` in ${location.file}${location.line === undefined ? "" : `:${location.line}${location.column === undefined ? "" : `:${location.column}`}`}`;
  return new VersionBuildFailed({
    owner,
    name,
    reason: hint ?? error.declaration?.message ?? "App build failed",
    stage,
    ...(location === undefined ? {} : { location }),
    message: `App build failed at the ${stage} stage${where}${detail === undefined ? "." : `: ${detail}`}`,
  });
};

export const storedApp = (db: Query, input: Parameters<PluginEngine["apps"]["get"]>[0]) =>
  Effect.gen(function* () {
    const row = yield* query(() =>
      db.findFirst("apps", {
        where: (b) =>
          b.and(
            b("id", "=", input.app),
            input.owner === undefined ? true : b("owner", "=", input.owner),
          ),
      }),
    );
    if (row === null) return yield* Effect.fail(new AppNotFound({ app: input.app }));
    return yield* Schema.decodeUnknownEffect(StoredApp)(row).pipe(
      Effect.mapError(() => new StorageError()),
    );
  });

/** Lock the app before changing selections or version; only write its immutable code identity, then reread. */
export const lockApp = (db: Query, input: Parameters<PluginEngine["apps"]["get"]>[0]) =>
  Effect.gen(function* () {
    const app = yield* storedApp(db, input);
    yield* query(() =>
      db.updateMany("apps", {
        where: (b) => b.and(b("id", "=", app.id), b("code", "=", app.code)),
        set: { code: app.code },
      }),
    );
    return yield* storedApp(db, input);
  });

/** Read a version from this app's lineage, including its retained source and requirements. */
export const storedVersion = (
  db: Query,
  app: Pick<StoredApp, "id" | "code" | "activeVersion">,
  version: VersionId | null = app.activeVersion,
  versionOwner?: OwnerId,
) =>
  Effect.gen(function* () {
    if (version === null) return yield* new AppNotDeployed({ app: app.id });
    const row = yield* query(() =>
      db.findFirst("deployments", {
        where: (b) =>
          b.and(
            b("id", "=", version),
            b("code", "=", app.code),
            versionOwner === undefined ? true : b("owner", "=", versionOwner),
          ),
      }),
    );
    if (row === null) return yield* Effect.fail(new VersionNotFound({ app: app.id, version }));
    return yield* Schema.decodeUnknownEffect(StoredVersion)(row).pipe(
      Effect.mapError(() => new StorageError()),
    );
  });

const StoredVersionRequirements = Schema.Struct({ requirements: AppRequirements });

/** Whether any version of the app's code applied SQL migrations. */
const hadMigrations = (db: Query, code: AppCodeId) =>
  query(() =>
    db.findMany("deployments", { select: ["requirements"], where: (b) => b("code", "=", code) }),
  ).pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(rows, (row) =>
        Schema.decodeUnknownEffect(StoredVersionRequirements)(row).pipe(
          Effect.mapError(() => new StorageError()),
        ),
      ),
    ),
    Effect.map((deployed) => deployed.some((version) => version.requirements.sql === true)),
  );
const AppProjection = Schema.Struct({
  app: StoredApp,
  version: Schema.NullOr(StoredVersionRequirements),
});
const projectedApp = (row: { readonly app: unknown; readonly version: unknown }) =>
  Schema.decodeUnknownEffect(AppProjection)(row).pipe(
    Effect.mapError(() => new StorageError()),
    Effect.flatMap(({ app, version }) => {
      if (app.activeVersion !== null && version === null) return Effect.fail(new StorageError());
      return Effect.succeed({
        ...Struct.omit(app, ["deploySequence", "activatedSequence"]),
        requirements: version === null ? { accounts: {} } : version.requirements,
      });
    }),
  );

/** The app `get` returns for a row read with its active version joined. */
export const gotApp = (row: { readonly deployment: unknown }) => {
  const { deployment: version, ...app } = row;
  return projectedApp({ app, version });
};

/** Project an app without reading or decoding its retained source files. */
function project(db: Query, app: StoredApp) {
  if (app.activeVersion === null)
    return Effect.succeed({
      ...Struct.omit(app, ["deploySequence", "activatedSequence"]),
      requirements: { accounts: {} },
    });
  return query(() =>
    db.findFirst("deployments", {
      select: ["requirements"],
      where: (b) => b.and(b("id", "=", app.activeVersion), b("code", "=", app.code)),
    }),
  ).pipe(
    Effect.flatMap((row) =>
      row === null
        ? Effect.fail(new StorageError())
        : Schema.decodeUnknownEffect(StoredVersionRequirements)(row).pipe(
            Effect.mapError(() => new StorageError()),
          ),
    ),

    Effect.map((version): App => ({
      ...Struct.omit(app, ["deploySequence", "activatedSequence"]),
      requirements: version.requirements,
    })),
  );
}

/** Translate atomic name/address constraints without hiding unrelated database failures. */
const appWriteFailure = (app: Pick<StoredApp, "owner" | "name" | "slug">) => (error: unknown) => {
  if (SqlError.isSqlError(error) && Schema.is(SqlError.UniqueViolation)(error.reason)) {
    if (error.reason.constraint === "plugin_engine_apps_owner_name")
      return new AppNameTaken({ owner: app.owner, name: app.name });
    if (error.reason.constraint === "plugin_engine_apps_owner_slug")
      return new AppSlugTaken({ owner: app.owner, slug: app.slug });
  }
  return new StorageError();
};
/** Insert app identity while preserving name and derived-slug uniqueness errors. */
/**
 * A new active version re-registers the app's managed webhooks; removed sources keep removing. It is
 * new intent, so each source runs again with no failures counted. A source without a lease joins
 * the pending queue now (its `leaseUntil`, which `tick` orders pending sources by); one whose lease
 * is held keeps it, and its holder queues it again when it finishes.
 */
const webhookSourcesPending = (db: Query, app: AppId) =>
  Effect.gen(function* () {
    const joined = new Date(yield* Clock.currentTimeMillis);
    yield* query(() =>
      db.updateMany("webhookSources", {
        where: (b) =>
          b.and(b("app", "=", app), b("status", "!=", "removing"), b("lease", "is", null)),
        set: { status: "pending", failure: null, retries: 0, leaseUntil: joined },
      }),
    );
    yield* query(() =>
      db.updateMany("webhookSources", {
        where: (b) =>
          b.and(b("app", "=", app), b("status", "!=", "removing"), b("lease", "is not", null)),
        set: { status: "pending", failure: null, retries: 0 },
      }),
    );
  });

export const createApp = (db: Query, app: StoredApp) => {
  // Storage keeps the column's former name.
  const { activeVersion, ...row } = app;
  return db
    .create("apps", { ...row, activeDeployment: activeVersion })
    .pipe(Effect.mapError(appWriteFailure(app)));
};

/** Bind app operations; all network/build work finishes before any database transaction. */
export const makeApps = (
  db: Query,
  runtime: Runtime,
  crypto: HostCrypto,
  sources: AppSourceStorage,
  repositories: RepositoryBackend,
  registry: Registry,
  blobs: BlobStorage,
  markdown: MarkdownReader,
  lifecycle?: ResourceLifecycle,
) => {
  const authoring = makeAppAuthoring(db, sources, repositories, blobs, crypto, lifecycle);
  /**
   * One change of an app at a time: a deploy's migration and activation, an activation and a
   * removal. One engine process owns the database, so holding the app in this process is enough.
   * Each change checks under the hold that the version it expects is still the active one, so of
   * two concurrent changes the second fails having changed nothing. Executions never wait for it.
   * `hold` holds the app until the current scope closes; waiting for it can be interrupted.
   */
  const changes = new Map<AppId, { readonly semaphore: Semaphore.Semaphore; holders: number }>();
  const hold = (app: AppId) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const entry = changes.get(app) ?? { semaphore: Semaphore.makeUnsafe(1), holders: 0 };
        changes.set(app, entry);
        entry.holders += 1;
        return entry;
      }),
      (entry) =>
        Effect.sync(() => {
          entry.holders -= 1;
          if (entry.holders === 0) changes.delete(app);
        }),
    ).pipe(Effect.flatMap((entry) => entry.semaphore.takeScoped(1)));
  const held =
    (app: AppId) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.scoped(Effect.andThen(hold(app), effect));
  /**
   * The check a deploy's migration makes, for a stored version: the app's applied migrations must
   * be the version's first ones, byte for byte, and a version with no migrations may not follow
   * one that applied some.
   */
  const activatable = (app: StoredApp, build: BuildId, requirements: AppRequirements) =>
    Effect.gen(function* () {
      const refused = (detail: string) => {
        const message = `This version cannot be activated, and the active version is unchanged: ${detail}`;
        return new VersionBuildFailed({
          owner: app.owner,
          name: app.name,
          stage: "migrate",
          reason: message,
          message,
        });
      };
      if (requirements.sql !== true) {
        if (yield* hadMigrations(db, app.code))
          return yield* refused(
            "it has no migrations/, but this app's database has applied migrations, which cannot be removed.",
          );
        return;
      }
      yield* runtime.migrate({ app: app.id, build }).pipe(
        // Only the migration step's own answer says the version does not fit. A build that could
        // not be loaded or reached says nothing about its migrations.
        Effect.mapError((error) =>
          error._tag === "RuntimeBuildUnavailable" ||
          error._tag === "RuntimeProtocolFailed" ||
          error._tag === "RuntimeProtocolUnsupported"
            ? new StorageError()
            : refused(
                `its migrations are not the ones this app's database has applied${error.message.length === 0 ? "." : `: ${error.message}`}`,
              ),
        ),
        Effect.withSpan("sdk.apps.migrate"),
      );
    });
  /**
   * Build source files and read the requirements they declare, as a deploy does before it writes
   * anything; no app, version or source is saved. A deploy's build is retained in the runtime's
   * build store. A `check` writes nothing at all, and reports a compiler that did not answer with
   * its own failure rather than as a failed build.
   */
  const buildSource = <E = never>(
    owner: OwnerId,
    name: string,
    suppliedFiles: unknown,
    check?: { readonly unanswered: () => E },
  ) =>
    Effect.gen(function* () {
      const files = yield* Schema.decodeUnknownEffect(SourceFiles)(suppliedFiles).pipe(
        Effect.mapError(
          () =>
            new VersionBuildFailed({
              owner,
              name,
              reason: "Invalid source files",
              stage: "source",
              message: "App build failed: the source files are invalid.",
            }),
        ),
      );
      const invalidSource = (message: string) =>
        new VersionBuildFailed({
          owner: owner,
          name: name,
          reason: message,
          stage: "source",
          message: `App build failed: ${message}`,
        });
      // Builds load only code; public files are copied to the host's store and served from there.
      const split = splitSource(files);
      const codeFiles = yield* Schema.decodeUnknownEffect(CodeFiles)(split.code).pipe(
        Effect.mapError(() => invalidSource("the source files are invalid.")),
      );
      const built = yield* runtime
        .build({
          files: codeFiles,
          public: split.public.map((file) => servedPath(file.path)),
          ...(check === undefined ? {} : { retain: false }),
        })
        .pipe(
          Effect.mapError((error) =>
            Schema.is(BuildMemoryExceeded)(error)
              ? error
              : check !== undefined &&
                  Schema.is(RuntimeBuildFailed)(error) &&
                  error.unanswered === true
                ? check.unanswered()
                : Schema.is(RuntimeProtocolUnsupported)(error)
                  ? new VersionBuildFailed({
                      owner,
                      name,
                      reason: `${error.message} Declare a supported apps version.`,
                      message: `${error.message} Declare a supported apps version.`,
                    })
                  : Schema.is(RuntimeAppsDependencyMissing)(error)
                    ? new VersionBuildFailed({
                        owner,
                        name,
                        reason: error.message,
                        message: error.message,
                      })
                    : versionBuildFailed(owner, name, error),
          ),
        );
      // Each requirement records its scope; a name is used in one scope only.
      const declared = [
        ...Object.entries(built.requirements.accounts.app).map(
          ([slot, value]) => [slot, "app" as const, value] as const,
        ),
        ...Object.entries(built.requirements.accounts.user).map(
          ([slot, value]) => [slot, "user" as const, value] as const,
        ),
      ];
      const repeated = declared.find(
        ([slot], index) => declared.findIndex(([other]) => other === slot) !== index,
      );
      if (repeated !== undefined) {
        const reason = `The requirement "${repeated[0]}" is declared as both an app and a user account.`;
        return yield* new VersionBuildFailed({
          owner: owner,
          name: name,
          reason,
          message: reason,
        });
      }
      const entries = yield* Effect.forEach(declared, ([slot, scope, value]) =>
        identifyProvider(value.definition, crypto).pipe(
          Effect.map((provider) => ({
            slot,
            scope,
            provider,
            cardinality: value.cardinality,
            health: value.health,
          })),
        ),
      );
      // The connect form renders setup help as Markdown; refuse what it would not show safely.
      // All of it is read at once, and a version without help reads nothing.
      const helpProblems = yield* setupHelpProblems(
        markdown,
        entries.flatMap(({ slot, provider }) =>
          setupHelp(provider.definition).map((help) => ({
            ...help,
            where: `Requirement "${slot}" (provider "${provider.definition.name}") ${help.where}`,
          })),
        ),
      );
      if (helpProblems.length > 0)
        return yield* new VersionBuildFailed({
          owner,
          name,
          reason: "Invalid setup help",
          stage: "declaration",
          message: `App build failed: setup help must be Markdown with absolute https links and no HTML or images. ${helpProblems.map((problem) => `${problem}.`).join(" ")}`,
        });
      const requirements: AppRequirements = {
        ...(built.requirements.capabilities === undefined
          ? {}
          : { capabilities: built.requirements.capabilities }),
        ...(built.requirements.database === undefined
          ? {}
          : { database: built.requirements.database }),
        ...(built.requirements.sql === true ? { sql: true as const } : {}),
        ...(built.requirements.events === undefined ? {} : { events: built.requirements.events }),
        ...(built.requirements.icons === undefined ? {} : { icons: built.requirements.icons }),
        accounts: Object.fromEntries(
          entries.map(({ slot, scope, provider, cardinality, health }) => [
            slot,
            {
              scope,
              provider: provider.id,
              definition: provider.definition,
              cardinality,
              ...(health === undefined ? {} : { health }),
            },
          ]),
        ),
      };
      return { files, built, entries, requirements, codeFiles, split, invalidSource };
    });
  /**
   * `stored` reads the bytes of stored public files that a copy names from another app; an
   * existing app's own stored files are read from its repository.
   */
  const deploy = (
    input: DeployInput,
    copiedFrom: AppCopyOrigin | null = null,
    stored?: StoredBytes,
    reserved?: AppId,
  ) =>
    Effect.gen(function* () {
      // The app as the deploy found it, with its committed activation generation
      // (`activatedSequence`), which every activation advances.
      const before =
        input.app === undefined
          ? null
          : yield* storedApp(db, { app: input.app, owner: input.owner });
      const deployName = before === null ? input.name : before.name;
      if (deployName === undefined) return yield* new StorageError();
      if (before === null) {
        const taken = yield* query(() =>
          db.findFirst("apps", {
            where: (b) => b.and(b("owner", "=", input.owner), b("name", "=", deployName)),
          }),
        );
        if (taken !== null)
          return yield* new AppNameTaken({ owner: input.owner, name: deployName });
      }
      const code =
        before === null ? AppCodeId.make(`code_${yield* crypto.random.uuidV4()}`) : before.code;
      const suppliedFiles =
        input.commit === undefined
          ? input.files
          : yield* sources.read({ code, commit: input.commit });
      const { files, built, entries, requirements, codeFiles, split, invalidSource } =
        yield* buildSource(input.owner, deployName, suppliedFiles);
      // The app's database lives in its data facet, keyed by app ID, so a new app's ID is chosen
      // before its migrations run. A failed migration fails the deploy before anything activates.
      const appId = before?.id ?? reserved ?? AppId.make(`app_${yield* crypto.random.uuidV4()}`);
      // Migrations are the database. A build without any would drop the ones an earlier version
      // applied, whichever version is active now, so the app's whole version history decides.
      // The build is not asked: bundles of earlier protocols cannot answer. Checked under the hold,
      // which every deploy of the app takes before it adds a version.
      const droppedMigrations = (app: AppCodeId) =>
        requirements.sql === true
          ? Effect.void
          : hadMigrations(db, app).pipe(
              Effect.flatMap((had) => {
                if (!had) return Effect.void;
                const message =
                  "App migration failed: this app's database has applied migrations, but the build has no migrations/. Applied migrations cannot be removed: restore them and deploy again. The previous version is still active.";
                return Effect.fail(
                  new VersionBuildFailed({
                    owner: input.owner,
                    name: deployName,
                    stage: "migrate",
                    reason: message,
                    message,
                  }),
                );
              }),
            );
      const publicFiles = yield* retainPublicFiles(
        blobs,
        code,
        split.public,
        stored ?? (before === null ? undefined : ({ object }) => sources.blob(code, object)),
      ).pipe(
        Effect.catchTag(
          "SourceError",
          (error): Effect.Effect<never, VersionBuildFailed | StorageError> =>
            error.reason === "limit"
              ? Effect.fail(
                  invalidSource(
                    "the ui/public/ files exceed PluginEngine's limits: at most 10,000 files, each at most 32 MB and 1 GB in total.",
                  ),
                )
              : error.reason === "invalid-source"
                ? Effect.fail(
                    invalidSource(
                      "a ui/public/ file cannot be read: public paths may not be index.html or under _plugin-engine/, and stored files must name blobs of the app's repository.",
                    ),
                  )
                : Effect.fail(new StorageError()),
        ),
      );
      if (publicFiles.manifest.length > 0)
        yield* writePublicManifest(blobs, built.build, {
          code,
          files: publicFiles.manifest,
        }).pipe(Effect.mapError(() => new StorageError()));
      const retainedFiles: SourceFiles = [...codeFiles, ...publicFiles.retained];
      // Everything else that can fail is done before the migration: the build was retained by
      // `buildSource`, the retained source is written and read back, and the rows are encoded.
      // After the migration commits, only the activation transaction remains.
      const version = {
        id: VersionId.make(`dpl_${yield* crypto.random.uuidV4()}`),
        code,
        owner: input.owner,
        sourceCommit: input.commit ?? null,
        build: built.build,
        createdAt: new Date(yield* Clock.currentTimeMillis),
      };
      yield* writeVersionSource(blobs, version.id, retainedFiles);
      yield* readVersionSource(blobs, version.id);
      // A new app owns an initial workspace independently of this immutable version.
      if (before === null) {
        yield* writeInitialSource(blobs, code, retainedFiles);
        yield* readInitialSource(blobs, code);
      }
      // Apps sharing a provider ID can declare different hosts; the row keeps what they share.
      const providers = yield* Effect.forEach(entries, ({ provider }) =>
        Schema.decodeUnknownEffect(JsonObject)(provider.shared).pipe(
          Effect.map((definition) => ({ id: provider.id, definition })),
          Effect.mapError(() => new StorageError()),
        ),
      );
      const encodedRequirements = yield* Schema.encodeEffect(Schema.toCodecJson(AppRequirements))(
        requirements,
      ).pipe(Effect.mapError(() => new StorageError()));
      // Built outside the hold; the rest of the deploy holds the app, so no other change of it
      // commits until this one has. A deploy expects the activation it started from: if any
      // activation committed meanwhile, it fails here having changed nothing, before it migrates.
      // That includes switching to another version and back to the one it started from: the
      // generation still differs, and the deploy was not built or checked against what that
      // switch left behind.
      yield* hold(appId);
      if (before !== null) {
        const current = yield* storedApp(db, { app: before.id, owner: input.owner });
        // The code identity too: a removed app's id can be taken by another app, whose
        // activations count from one again.
        if (current.code !== before.code || current.activatedSequence !== before.activatedSequence)
          return yield* new AppVersionChanged({
            app: before.id,
            expected: before.activeVersion,
            current: current.activeVersion,
          });
        yield* droppedMigrations(before.code);
      }
      if (lifecycle?.beforeResourceWrite) yield* lifecycle.beforeResourceWrite(appId, "deploy");
      if (lifecycle?.validateDeployment)
        yield* lifecycle.validateDeployment(
          runtime
            .index({
              app: appId,
              build: built.build,
              hostApi: undefined,
              accounts: Redacted.make({ app: {}, user: {} }),
            })
            .pipe(
              Effect.map(({ tools }) => tools.map(({ name }) => name)),
              Effect.mapError(
                (error) =>
                  new VersionBuildFailed({
                    owner: input.owner,
                    name: deployName,
                    stage: "declaration",
                    reason: error.message,
                    message: `The sandbox tool catalog could not be checked: ${error.message}`,
                  }),
              ),
            ),
          input.owner,
          deployName,
          { app: appId, id: built.build, requirements },
        );
      if (requirements.sql === true)
        yield* runtime.migrate({ app: appId, build: built.build }).pipe(
          Effect.mapError((error) => {
            const message = `App migration failed${error.message.length === 0 ? "." : `: ${error.message}`}`;
            return new VersionBuildFailed({
              owner: input.owner,
              name: deployName,
              stage: "migrate",
              reason: message,
              message,
            });
          }),
          Effect.withSpan("sdk.apps.migrate"),
        );
      // The activation. Its order is allocated here, under the hold, so a deploy that got this far
      // always becomes the active version.
      return yield* transaction(db, (tx) =>
        Effect.gen(function* () {
          const row = yield* query(() =>
            tx.findFirst("apps", {
              where: (b) =>
                input.app !== undefined
                  ? b.and(b("id", "=", input.app), b("owner", "=", input.owner))
                  : b.and(b("owner", "=", input.owner), b("name", "=", deployName)),
            }),
          );
          const existing =
            row === null ? undefined : yield* lockApp(tx, { app: row.id, owner: input.owner });
          if (existing !== undefined && existing.code !== code)
            return yield* new AppNameTaken({ owner: input.owner, name: deployName });
          if (before !== null && existing === undefined)
            return yield* new AppNotFound({ app: before.id });
          if (existing !== undefined && input.app === undefined)
            return yield* Effect.fail(new AppNameTaken({ owner: input.owner, name: deployName }));
          for (const provider of providers)
            yield* query(() =>
              tx.upsert("providers", {
                where: (b) => b("id", "=", provider.id),
                create: provider,
                update: { definition: provider.definition },
              }),
            );
          yield* query(() =>
            tx.create("deployments", {
              ...version,
              requirements: encodedRequirements,
              fileCount: files.length,
            }),
          );
          const app = {
            id: appId,
            code,
            repository: existing === undefined ? null : existing.repository,
            owner: input.owner,
            name: existing?.name ?? deployName,
            slug: appSlug(existing?.name ?? deployName),
            activeVersion: version.id,
            copiedFrom: existing === undefined ? copiedFrom : existing.copiedFrom,
            createdAt:
              existing === undefined
                ? new Date(yield* Clock.currentTimeMillis)
                : existing.createdAt,
          };
          const deployedApp = yield* Schema.decodeUnknownEffect(DeployedApp)({
            ...app,
            requirements,
          }).pipe(Effect.mapError(() => new StorageError()));
          if (existing === undefined) {
            yield* createApp(tx, { ...app, deploySequence: 1, activatedSequence: 1 });
            if (lifecycle) yield* lifecycle.appCreated(deployedApp);
          } else {
            const sequence = existing.deploySequence + 1;
            yield* query(() =>
              tx.updateMany("apps", {
                where: (b) => b("id", "=", app.id),
                set: {
                  activeDeployment: version.id,
                  deploySequence: sequence,
                  activatedSequence: sequence,
                },
              }),
            );
          }
          yield* webhookSourcesPending(tx, app.id);
          if (lifecycle?.appDeployed) yield* lifecycle.appDeployed(deployedApp, version);
          return { app: deployedApp, version };
        }),
      );
    }).pipe(Effect.scoped, Effect.withSpan("sdk.apps.deploy"));
  const copy = (
    input: Parameters<PluginEngine["apps"]["copy"]>[0],
    reserved?: { readonly id: AppId; readonly save?: boolean | undefined },
  ) =>
    Effect.gen(function* () {
      const from = input.from;
      const snapshot: AppCopySnapshot & { readonly stored?: StoredBytes } =
        typeof from !== "string"
          ? "package" in from
            ? {
                ...(yield* resolvePublication(registry, from)),
                stored: yield* registry.files(from.package, from.commit).pipe(
                  Effect.map(
                    (read): StoredBytes =>
                      ({ path }) =>
                        read(path).pipe(
                          Effect.mapError(() => new SourceError({ reason: "not-found" })),
                        ),
                  ),
                ),
              }
            : from
          : yield* Effect.gen(function* () {
              const parent = yield* storedApp(db, { app: from });
              if (parent.activeVersion !== null) {
                const version = yield* storedVersion(db, parent, parent.activeVersion);
                return {
                  files: yield* readVersionSource(blobs, version.id),
                  stored: storeBytes(blobs, parent.code),
                  origin: {
                    reference: `app:${parent.id}`,
                    name: parent.name,
                    commit: version.sourceCommit,
                  },
                  activation: "deploy" as const,
                };
              }
              const workspace =
                parent.repository === null
                  ? {
                      files: yield* readInitialSource(blobs, parent.code),
                      revision: { commit: null },
                    }
                  : yield* sources.workspace(parent.code);
              if (workspace === null) return yield* new SourceError({ reason: "not-found" });
              return {
                files: workspace.files,
                stored:
                  parent.repository === null
                    ? storeBytes(blobs, parent.code)
                    : ({ object }: Parameters<StoredBytes>[0]) => sources.blob(parent.code, object),
                origin: {
                  reference: `app:${parent.id}`,
                  name: parent.name,
                  commit: workspace.revision.commit,
                },
                activation: "save" as const,
              };
            });
      const create = { owner: input.owner, name: input.name, files: snapshot.files };
      return snapshot.activation === "deploy" && reserved?.save !== true
        ? (yield* deploy(create, snapshot.origin, snapshot.stored, reserved?.id).pipe(
            // A copy is a new app: no version of it was active, so none changed.
            Effect.catchTag("AppVersionChanged", (error) => Effect.die(error)),
          )).app
        : yield* authoring.create(create, snapshot.origin, snapshot.stored, reserved?.id);
    }).pipe(Effect.withSpan("sdk.apps.copy"));
  return {
    ...authoring,
    deploy: (input: DeployInput) => deploy(input),
    deployAs: (input: Parameters<PluginEngine["apps"]["deployAs"]>[0]) =>
      deploy(input, null, undefined, input.id),
    build: (input: Parameters<PluginEngine["apps"]["build"]>[0]) =>
      buildSource(input.owner, input.name, input.files, {
        unanswered: () => new BuildUnanswered({ owner: input.owner, name: input.name }),
      }).pipe(
        Effect.map(({ requirements }) => ({ requirements })),
        Effect.withSpan("sdk.apps.build"),
      ),
    copy: (input: Parameters<PluginEngine["apps"]["copy"]>[0]) => copy(input),
    copyAs: (input: Parameters<PluginEngine["apps"]["copyAs"]>[0]) => copy(input, input),
    get: (input: Parameters<PluginEngine["apps"]["get"]>[0]) =>
      Effect.gen(function* () {
        const row = yield* query(() =>
          db.findFirst("apps", {
            join: (b) => b.deployment({ select: ["requirements"] }),
            where: (b) =>
              b.and(
                b("id", "=", input.app),
                input.owner === undefined ? true : b("owner", "=", input.owner),
              ),
          }),
        );
        if (row === null) return yield* new AppNotFound({ app: input.app });
        return yield* gotApp(row);
      }).pipe(Effect.withSpan("sdk.apps.get")),
    list: (input: NonNullable<Parameters<PluginEngine["apps"]["list"]>[0]> = {}) =>
      Effect.gen(function* () {
        const rows = yield* query(() =>
          db.findMany("apps", {
            join: (b) => b.deployment({ select: ["requirements"] }),
            where: (b) =>
              b.and(
                input.owner === undefined ? true : b("owner", "=", input.owner),
                input.ids === undefined ? true : b("id", "in", input.ids),
                input.name === undefined ? true : b("name", "=", input.name),
                input.slug === undefined ? true : b("slug", "=", input.slug),
              ),
            orderBy: ["id", "asc"],
          }),
        );
        return yield* Effect.forEach(rows, ({ deployment: version, ...app }) =>
          projectedApp({ app, version }),
        );
      }).pipe(Effect.withSpan("sdk.apps.list")),
    rename: (input: Parameters<PluginEngine["apps"]["rename"]>[0]) =>
      transaction(db, (tx) =>
        Effect.gen(function* () {
          const app = yield* lockApp(tx, input);
          const taken = yield* query(() =>
            tx.findFirst("apps", {
              where: (b) => b.and(b("owner", "=", app.owner), b("name", "=", input.name)),
            }),
          );
          if (taken !== null && taken.id !== app.id)
            return yield* new AppNameTaken({ owner: app.owner, name: input.name });
          const renamed = { ...app, name: input.name, slug: appSlug(input.name) };
          // The derived key and name move atomically; the unique constraint serializes colliding renames.
          yield* tx
            .updateMany("apps", {
              where: (b) => b("id", "=", app.id),
              set: { name: renamed.name, slug: renamed.slug },
            })
            .pipe(Effect.mapError(appWriteFailure(renamed)));
          const projected = yield* project(tx, renamed);
          if (lifecycle?.appRenamed) yield* lifecycle.appRenamed(projected);
          return projected;
        }),
      ).pipe(Effect.withSpan("sdk.apps.rename")),
    remove: (input: Parameters<PluginEngine["apps"]["remove"]>[0]) =>
      transaction(db, (tx) =>
        Effect.gen(function* () {
          const app = yield* query(() =>
            tx.findFirst("apps", {
              where: (b) =>
                input.owner === undefined
                  ? b("id", "=", input.app)
                  : b.and(b("id", "=", input.app), b("owner", "=", input.owner)),
            }),
          );
          if (app !== null) {
            yield* query(() =>
              tx.updateMany("apps", {
                where: (b) => b("id", "=", app.id),
                set: { createdAt: app.createdAt },
              }),
            );
            const live = yield* query(() =>
              tx.findFirst("webhooks", {
                where: (b) => b.and(b("app", "=", app.id), b("status", "!=", "stopped")),
              }),
            );
            if (live !== null) return yield* new AppWebhooksActive({ app: app.id });
            const run = yield* query(() =>
              tx.findFirst("workflowRuns", {
                where: (b) =>
                  b.and(
                    b("app", "=", app.id),
                    b.or(b("status", "=", "queued"), b("status", "=", "running")),
                  ),
              }),
            );
            if (run !== null) return yield* new AppWorkflowsActive({ app: app.id });
            if (lifecycle) yield* lifecycle.appRemoving(app.id);
            yield* query(() =>
              tx.deleteMany("workflowRuns", { where: (b) => b("app", "=", app.id) }),
            );

            yield* query(() => tx.deleteMany("webhooks", { where: (b) => b("app", "=", app.id) }));
            const subscriptions = yield* query(() =>
              tx.findMany("eventSubscriptions", {
                select: ["id"],
                where: (b) => b("app", "=", app.id),
              }),
            );
            // A subscription's ID omits the app, so one left behind would pin its event name
            // to this app after another app takes the name.
            if (subscriptions.length > 0) {
              yield* query(() =>
                tx.deleteMany("eventDeliveries", {
                  where: (b) =>
                    b(
                      "subscription",
                      "in",
                      subscriptions.map((subscription) => subscription.id),
                    ),
                }),
              );
              yield* query(() =>
                tx.deleteMany("eventSubscriptions", { where: (b) => b("app", "=", app.id) }),
              );
            }
            yield* query(() => tx.deleteMany("events", { where: (b) => b("app", "=", app.id) }));
            yield* query(() =>
              tx.deleteMany("appRecords", { where: (b) => b("app", "=", app.id) }),
            );
            yield* query(() =>
              tx.deleteMany("scheduledRuns", { where: (b) => b("app", "=", app.id) }),
            );
            yield* query(() => tx.deleteMany("schedules", { where: (b) => b("app", "=", app.id) }));
            yield* query(() =>
              tx.deleteMany("webhookSources", { where: (b) => b("app", "=", app.id) }),
            );
            yield* query(() =>
              tx.deleteMany("accountChecks", { where: (b) => b("app", "=", app.id) }),
            );
            yield* removeToolSearch(tx, [app.id]);
            yield* query(() => tx.deleteMany("apps", { where: (b) => b("id", "=", app.id) }));
          }
          return { app: input.app, code: app === null ? null : AppCodeId.make(app.code) };
        }),
      ).pipe(
        // The lineage's public files belong to no other app: release them once its row is gone.
        // A failed release leaves files no version can serve; it does not undo the removal.
        Effect.tap(({ code }) =>
          code === null
            ? Effect.void
            : releasePublicFiles(blobs, code).pipe(
                Effect.catch(() =>
                  Effect.logWarning("Releasing a removed app's public files failed", { code }),
                ),
              ),
        ),
        Effect.map(({ app }) => ({ app })),
        held(input.app),
        Effect.withSpan("sdk.apps.remove"),
      ),
    /**
     * Point the app at a stored version. Activating the active version changes nothing. Any other
     * version first passes the check a deploy's migration makes, against what the app's database
     * has applied, so a version the database has moved past is refused and nothing changes.
     */
    activate: (input: Parameters<PluginEngine["apps"]["activate"]>[0]) =>
      Effect.gen(function* () {
        const current = yield* storedApp(db, input);
        if (input.expectedVersion !== undefined && current.activeVersion !== input.expectedVersion)
          return yield* new AppVersionChanged({
            app: current.id,
            expected: input.expectedVersion,
            current: current.activeVersion,
          });
        const stored = yield* storedVersion(db, current, input.version);
        if (stored.id !== current.activeVersion)
          yield* activatable(current, stored.build, stored.requirements);
      }).pipe(
        Effect.andThen(
          transaction(db, (tx) =>
            Effect.gen(function* () {
              const app = yield* lockApp(tx, input);
              if (
                input.expectedVersion !== undefined &&
                app.activeVersion !== input.expectedVersion
              ) {
                return yield* Effect.fail(
                  new AppVersionChanged({
                    app: app.id,
                    expected: input.expectedVersion,
                    current: app.activeVersion,
                  }),
                );
              }
              const version = yield* storedVersion(tx, app, input.version);
              const activated = {
                ...Struct.omit(app, ["deploySequence", "activatedSequence"]),
                activeVersion: version.id,
                requirements: version.requirements,
              };
              if (version.id === app.activeVersion) return activated;
              if (lifecycle?.beforeResourceWrite)
                yield* lifecycle.beforeResourceWrite(app.id, "activate");
              yield* query(() =>
                tx.updateMany("apps", {
                  where: (b) => b("id", "=", app.id),
                  set: {
                    activeDeployment: version.id,
                    deploySequence: app.deploySequence + 1,
                    activatedSequence: app.deploySequence + 1,
                  },
                }),
              );
              yield* webhookSourcesPending(tx, app.id);
              // The version's author is recorded with its activation, as with a deploy's.
              if (lifecycle?.appDeployed)
                yield* lifecycle.appDeployed(
                  yield* Schema.decodeUnknownEffect(DeployedApp)(activated).pipe(
                    Effect.mapError(() => new StorageError()),
                  ),
                  Struct.omit(version, ["requirements", "fileCount"]),
                );
              return activated;
            }),
          ),
        ),
        held(input.app),
        Effect.withSpan("sdk.apps.activate"),
      ),
    versions: (input: Parameters<PluginEngine["apps"]["versions"]>[0]) =>
      transaction(db, (tx) =>
        Effect.gen(function* () {
          const app = yield* storedApp(tx, input);
          const rows = yield* query(() =>
            tx.findMany("deployments", {
              select: ["id", "code", "owner", "createdAt", "fileCount"],
              where: (b) =>
                b.and(
                  b("code", "=", app.code),
                  input.versionOwner === undefined ? true : b("owner", "=", input.versionOwner),
                ),
              orderBy: ["createdAt", "desc"],
            }),
          );
          const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(VersionSummary))(
            rows,
          ).pipe(Effect.mapError(() => new StorageError()));
          return decoded
            .toSorted(
              (a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id),
            )
            .map((version): VersionSummary => ({
              id: version.id,
              code: version.code,
              owner: version.owner,
              createdAt: version.createdAt,
              fileCount: version.fileCount,
            }));
        }),
      ).pipe(Effect.withSpan("sdk.apps.deployments")),
    // Code identity and retained versions are immutable. These bounded reads
    // need no BEGIN/COMMIT round trips; concurrent removal fails closed.
    version: (input: Parameters<PluginEngine["apps"]["version"]>[0]) =>
      Effect.gen(function* () {
        const app = yield* storedApp(db, input);
        const version = yield* storedVersion(db, app, input.version, input.versionOwner);
        return yield* Schema.decodeUnknownEffect(RetainedVersion)(version).pipe(
          Effect.mapError(() => new StorageError()),
        );
      }).pipe(Effect.withSpan("sdk.apps.deployment")),
    source: (input: Parameters<PluginEngine["apps"]["source"]>[0]) =>
      transaction(db, (tx) =>
        Effect.gen(function* () {
          const app = yield* storedApp(tx, input);
          return yield* storedVersion(tx, app, input.version, input.versionOwner);
        }),
      ).pipe(
        Effect.flatMap((version) =>
          readVersionSource(blobs, version.id).pipe(
            Effect.map((files) => Version.make({ ...version, files })),
            Effect.mapError(() => new StorageError()),
          ),
        ),
        Effect.withSpan("sdk.apps.source"),
      ),
  };
};
