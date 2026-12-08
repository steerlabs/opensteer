import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { CamelCasePlugin, Kysely, PostgresDialect, sql, type Insertable } from "kysely";
import { Pool } from "pg";
import { z } from "zod";
import {
  ControlPlaneAccountIdSchema,
  HostedAppIdSchema,
  HostedAppKeySchema,
} from "@opensteer/control-plane-protocol";
import { AppHostedEnvSchema, AppIdSchema, DeploymentIdSchema } from "@opensteer/core";
import { HostedAppSecretCipher } from "./crypto/cipher.js";
import { createHostedAppsDatabase } from "./database/connection.js";
import type { PublishedAppTable } from "./database/tables.js";
import { migrateHostedAppsDatabase } from "./database/migrations.js";
import { FlyMachinesHostedAppRuntime } from "./runtime/fly-runtime.js";

const environment = z
  .object({
    LEGACY_ACCOUNT_DATABASE_URL: z.url(),
    LEGACY_HOSTED_APPS_SECRET_KEY: z.string(),
    HOSTED_APPS_DATABASE_URL: z.url(),
    HOSTED_APPS_EDGE_SECRET_KEY: z.string(),
    HOSTED_APPS_ENV_SECRET_KEY: z.string(),
    HOSTED_APPS_FLY_API_TOKEN: z.string(),
    HOSTED_APPS_FLY_ORG: z.string(),
    HOSTED_APPS_FLY_REGION: z.string().default("iad"),
    HOSTED_APPS_FLY_EDGE_NETWORK: z.string().default("opensteer-edge"),
  })
  .parse(process.env);

const legacyRow = z.object({
  id: HostedAppIdSchema,
  ownerAccountId: ControlPlaneAccountIdSchema,
  deploymentId: DeploymentIdSchema,
  appId: AppIdSchema,
  appKey: HostedAppKeySchema,
  name: z.string(),
  sourceVersion: z.number().int().positive().nullable(),
  sourceSha256: z.string().nullable(),
  startCommand: z.string().nullable(),
  persistentData: z.boolean(),
  sealedEnv: z.string().nullable(),
  sealedShareSecret: z.string(),
  runtimeVolumeId: z.string().nullable(),
  deployedAt: z.date().nullable(),
  createdAt: z.date(),
});

const legacy = new Kysely<unknown>({
  dialect: new PostgresDialect({
    pool: new Pool({
      connectionString: environment.LEGACY_ACCOUNT_DATABASE_URL,
      connectionTimeoutMillis: 15_000,
      max: 1,
    }),
  }),
  plugins: [new CamelCasePlugin()],
});
const destination = createHostedAppsDatabase({
  connectionString: environment.HOSTED_APPS_DATABASE_URL,
});
const legacyCipher = new HostedAppSecretCipher(environment.LEGACY_HOSTED_APPS_SECRET_KEY);
const edgeCipher = new HostedAppSecretCipher(
  environment.HOSTED_APPS_EDGE_SECRET_KEY,
  "opensteer-hosted-app-edge-v1",
);
const envCipher = new HostedAppSecretCipher(
  environment.HOSTED_APPS_ENV_SECRET_KEY,
  "opensteer-hosted-app-env-v1",
);
const runtime = new FlyMachinesHostedAppRuntime({
  apiToken: environment.HOSTED_APPS_FLY_API_TOKEN,
  orgSlug: environment.HOSTED_APPS_FLY_ORG,
  region: environment.HOSTED_APPS_FLY_REGION,
  edgeNetwork: environment.HOSTED_APPS_FLY_EDGE_NETWORK,
});

try {
  const manifestFile = process.argv[2];
  const restored = z
    .record(HostedAppIdSchema, z.string().regex(/^vol_[a-z0-9]+$/u))
    .parse(manifestFile ? JSON.parse(await readFile(manifestFile, "utf8")) : {});
  await migrateHostedAppsDatabase(destination.database);
  const count = await legacy.transaction().execute(async (source) => {
    await sql`lock table public.hosted_apps, public.hosted_app_access in share row exclusive mode`.execute(
      source,
    );
    await sql`alter table public.hosted_apps add column if not exists publishing_migrated_at timestamptz`.execute(
      source,
    );
    const rows = legacyRow.array().parse(
      (
        await sql`
      select * from public.hosted_apps where publishing_migrated_at is null order by id
    `.execute(source)
      ).rows,
    );
    const apps: Insertable<PublishedAppTable>[] = [];
    const now = new Date();
    for (const row of rows) {
      const restoredVolume = restored[row.id];
      if (row.runtimeVolumeId && !restoredVolume) {
        throw new Error(`Restore the data volume for hosted app ${row.id} before importing it`);
      }
      const flyAppName = restoredVolume
        ? await runtime.verifyRestoredVolume(row.appKey, restoredVolume)
        : null;
      const edgeContext = `hosted-app-edge:${row.id}`;
      const shareContext = `hosted-app-share:${row.id}`;
      const envContext = `hosted-app-env:${row.id}`;
      const env = row.sealedEnv
        ? AppHostedEnvSchema.parse(JSON.parse(legacyCipher.open(envContext, row.sealedEnv)))
        : {};
      apps.push({
        id: row.id,
        ownerAccountId: row.ownerAccountId,
        deploymentId: row.deploymentId,
        appId: row.appId,
        appKey: row.appKey,
        name: row.name,
        kind: "server" as const,
        status: "archived" as const,
        liveVersion: row.sourceVersion,
        liveSha256: row.sourceSha256,
        liveStaticPrefix: null,
        liveImageRef: null,
        liveStartCommand: row.startCommand,
        sourceArchiveKey: null,
        persistentData: row.persistentData,
        envKeys: JSON.stringify(Object.keys(env).sort()),
        sealedEnv: Object.keys(env).length ? envCipher.seal(envContext, JSON.stringify(env)) : null,
        sealedEdgeSecret: edgeCipher.seal(edgeContext, randomBytes(32).toString("base64url")),
        sealedShareSecret: edgeCipher.seal(
          shareContext,
          legacyCipher.open(shareContext, row.sealedShareSecret),
        ),
        flyAppName,
        flyMachineId: null,
        flyVolumeId: restoredVolume ?? null,
        flyUpstreamUrl: null,
        archivedAt: now,
        createdAt: row.createdAt,
        deployedAt: row.deployedAt,
        updatedAt: now,
      });
    }
    const ids = apps.map((app) => app.id);
    const access = (
      await sql<{
        accessId: string;
        publishedAppId: z.infer<typeof HostedAppIdSchema>;
        createdAt: Date;
        expiresAt: Date | null;
        lastUsedAt: Date | null;
        revokedAt: Date | null;
      }>`
      select access_id, hosted_app_id as published_app_id, created_at, expires_at, last_used_at, revoked_at
      from public.hosted_app_access where hosted_app_id = any(${ids}::text[])
    `.execute(source)
    ).rows;
    await destination.database.transaction().execute(async (target) => {
      for (const app of apps) {
        const existing = await target
          .selectFrom("publishedApps")
          .select(["ownerAccountId", "deploymentId", "appId", "appKey", "flyVolumeId"])
          .where("id", "=", app.id)
          .executeTakeFirst();
        if (!existing) await target.insertInto("publishedApps").values(app).execute();
        else if (
          existing.ownerAccountId !== app.ownerAccountId ||
          existing.deploymentId !== app.deploymentId ||
          existing.appId !== app.appId ||
          existing.appKey !== app.appKey ||
          existing.flyVolumeId !== app.flyVolumeId
        ) {
          throw new Error(`Conflicting destination record for hosted app ${app.id}`);
        }
      }
      if (access.length) {
        await target
          .insertInto("publishedAppAccess")
          .values(access)
          .onConflict((conflict) => conflict.column("accessId").doNothing())
          .execute();
      }
    });
    await sql`update public.hosted_apps set publishing_migrated_at = now() where id = any(${ids}::text[])`.execute(
      source,
    );
    return ids.length;
  });
  console.log(`Copied ${count} hosted app records and their share links.`);
} finally {
  await Promise.all([legacy.destroy(), destination.close()]);
}
