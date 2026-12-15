import { RailpackHostedAppBuilder } from "./builder/builder.js";
import { parseHostedAppsConfig } from "./config.js";
import { HostedAppSecretCipher } from "./crypto/cipher.js";
import { PublishTokenVerifier } from "./crypto/publish-token.js";
import { createHostedAppsDatabase, PostgresHostedAppsEventBus } from "./database/connection.js";
import { migrateHostedAppsDatabase } from "./database/migrations.js";
import { HostedAppsStore } from "./database/store.js";
import { FlyMachinesHostedAppRuntime } from "./runtime/fly-runtime.js";
import { createHostedAppsServer } from "./server.js";
import { S3ObjectStorage } from "./storage/object-storage.js";
import { HostedAppsWorker } from "./worker/worker.js";

async function main(): Promise<void> {
  const config = parseHostedAppsConfig(process.env);
  const db = createHostedAppsDatabase({
    connectionString: config.HOSTED_APPS_DATABASE_URL,
    maxConnections: config.HOSTED_APPS_DATABASE_MAX_CONNECTIONS,
  });

  if (config.HOSTED_APPS_ROLE !== "edge") {
    await migrateHostedAppsDatabase(db.database);
  }

  const eventBus = new PostgresHostedAppsEventBus(db.database, config.HOSTED_APPS_DATABASE_URL);
  await eventBus.start();

  const edgeCipher = new HostedAppSecretCipher(
    config.HOSTED_APPS_EDGE_SECRET_KEY,
    "opensteer-hosted-app-edge-v1",
  );
  const envCipher = config.HOSTED_APPS_ENV_SECRET_KEY
    ? new HostedAppSecretCipher(config.HOSTED_APPS_ENV_SECRET_KEY, "opensteer-hosted-app-env-v1")
    : undefined;

  const store = new HostedAppsStore(db.database, {
    edgeCipher,
    ...(envCipher ? { envCipher } : {}),
    eventBus,
    hostedAppsDomain: config.HOSTED_APPS_DOMAIN,
    hostedAppsScheme: config.HOSTED_APPS_SCHEME,
    unsharedGraceDays: config.HOSTED_APPS_UNSHARED_GRACE_DAYS,
  });

  const storage = new S3ObjectStorage({
    endpoint: config.HOSTED_APPS_R2_ENDPOINT,
    bucket: config.HOSTED_APPS_R2_STATIC_BUCKET,
    ...(config.HOSTED_APPS_ROLE !== "edge" && config.HOSTED_APPS_R2_ARCHIVE_BUCKET
      ? { archiveBucket: config.HOSTED_APPS_R2_ARCHIVE_BUCKET }
      : {}),
    region: config.HOSTED_APPS_R2_REGION,
    accessKeyId: config.HOSTED_APPS_R2_ACCESS_KEY_ID,
    secretAccessKey: config.HOSTED_APPS_R2_SECRET_ACCESS_KEY,
  });

  const runtime =
    config.HOSTED_APPS_ROLE !== "edge" &&
    config.HOSTED_APPS_FLY_API_TOKEN &&
    config.HOSTED_APPS_FLY_ORG
      ? new FlyMachinesHostedAppRuntime({
          apiToken: config.HOSTED_APPS_FLY_API_TOKEN,
          orgSlug: config.HOSTED_APPS_FLY_ORG,
          region: config.HOSTED_APPS_FLY_REGION,
          edgeNetwork: config.HOSTED_APPS_FLY_EDGE_NETWORK,
        })
      : undefined;

  let worker: HostedAppsWorker | undefined;
  if (config.HOSTED_APPS_ROLE !== "edge") {
    const builder = new RailpackHostedAppBuilder({
      registryPrefix: config.HOSTED_APPS_REGISTRY_PREFIX,
      ...(config.buildkitTls ? { buildkitTls: config.buildkitTls } : {}),
      ...(config.HOSTED_APPS_BUILDKIT_HOST
        ? { buildkitHost: config.HOSTED_APPS_BUILDKIT_HOST }
        : {}),
    });
    worker = new HostedAppsWorker({
      store,
      storage,
      builder,
      runtime: runtime!,
      eventBus,
      maxConcurrentBuilds: config.HOSTED_APPS_MAX_CONCURRENT_BUILDS,
      reconcileIntervalMs: config.HOSTED_APPS_RECONCILE_INTERVAL_MS,
    });
    worker.start();
  }

  const tokenVerifier =
    config.HOSTED_APPS_ROLE !== "edge" && config.HOSTED_APPS_ACCOUNT_ISSUER
      ? new PublishTokenVerifier({
          issuer: config.HOSTED_APPS_ACCOUNT_ISSUER,
          ...(config.HOSTED_APPS_TOKEN_PUBLIC_KEY_PEM
            ? { publicKeyPem: config.HOSTED_APPS_TOKEN_PUBLIC_KEY_PEM }
            : {}),
        })
      : undefined;

  const server = await createHostedAppsServer({
    role: config.HOSTED_APPS_ROLE,
    store,
    storage,
    hostedAppsDomain: config.HOSTED_APPS_DOMAIN,
    ...(config.HOSTED_APPS_PUBLISH_HOST ? { publishHost: config.HOSTED_APPS_PUBLISH_HOST } : {}),
    secureCookies: config.HOSTED_APPS_SCHEME === "https",
    eventBus,
    ...(tokenVerifier ? { tokenVerifier } : {}),
    ...(runtime ? { runtime } : {}),
    ...(worker ? { worker } : {}),
    ...(config.HOSTED_APPS_INTERNAL_TOKEN
      ? { internalToken: config.HOSTED_APPS_INTERNAL_TOKEN }
      : {}),
  });

  await server.app.listen({ host: config.HOSTED_APPS_HOST, port: config.HOSTED_APPS_PORT });

  const shutdown = async () => {
    await worker?.close();
    await server.close();
    await eventBus.close();
    await db.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
