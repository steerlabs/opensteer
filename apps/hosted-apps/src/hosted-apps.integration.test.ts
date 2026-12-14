import {
  ControlPlaneAccountIdSchema,
  hostedAppUploadPath,
  type DeployHostedAppMetadata,
  hostedAppDeployPath,
  hostedAppAccessGrantPath,
  hostedAppAccessRevokePath,
  hostedAppByAppIdPath,
  hostedAppCancelPath,
  hostedAppInternalAccountDeletePath,
  hostedAppInternalTokenAudience,
  hostedAppExecPath,
  hostedAppLogsPath,
  hostedAppOperationPath,
  CancelHostedAppResponseSchema,
  HostedAppOperationStatusSchema,
  HostedAppSummarySchema,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import { AppIdSchema, DeploymentIdSchema } from "@opensteer/core";
import {
  cloneTestDatabase,
  ownTestDatabaseProducer,
} from "@opensteer/database/test-support/database";
import { createAppArchive } from "@opensteer/shared/appArchive";
import { withTimeout } from "@opensteer/shared/withTimeout";
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { createLocalJWKSet, exportJWK, SignJWT } from "jose";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryHostedAppBuilder } from "./builder/builder.js";
import { HostedAppSecretCipher } from "./crypto/cipher.js";
import { PublishTokenVerifier, signPublishToken } from "./crypto/publish-token.js";
import {
  createHostedAppsDatabase,
  MemoryHostedAppsEventBus,
  PostgresHostedAppsEventBus,
} from "./database/connection.js";
import { hostedAppsMigrator, migrateHostedAppsDatabase } from "./database/migrations.js";
import { deployLeaseTtlMs, HostedAppsStore } from "./database/store.js";
import { hostedAppEdgeAuthHeader, MemoryHostedAppRuntime } from "./runtime/fly-runtime.js";
import { createHostedAppsServer } from "./server.js";
import { MemoryObjectStorage } from "./storage/object-storage.js";
import { HostedAppsWorker } from "./worker/worker.js";

describe("apps/hosted-apps standalone service (integration)", () => {
  const issuer = "https://accounts.opensteer.test";
  const hostedAppsDomain = "opensteerapp.test";
  const keys = generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  // What the Account serves at its keys path; the service is given nothing else.
  const accountKeys = exportJWK(createPublicKey(keys.publicKey)).then((jwk) =>
    createLocalJWKSet({ keys: [{ ...jwk, alg: "EdDSA" }] }),
  );
  /** The Account's own call about one account, signed as its deletion hook signs it. */
  async function internalToken(accountId: string, options?: { issuer?: string; ttl?: number }) {
    const iat = Math.floor(Date.now() / 1_000);
    return new SignJWT({})
      .setProtectedHeader({ alg: "EdDSA", typ: "JWT" })
      .setIssuer(options?.issuer ?? issuer)
      .setAudience(hostedAppInternalTokenAudience)
      .setSubject(accountId)
      .setIssuedAt(iat)
      .setExpirationTime(iat + (options?.ttl ?? 60))
      .sign(createPrivateKey(keys.privateKey));
  }
  const edgeKey = randomBytes(32).toString("base64url");
  const envKey = randomBytes(32).toString("base64url");

  let db: ReturnType<typeof createHostedAppsDatabase>;
  let databaseUrl: string;
  let closeDatabase: () => Promise<void>;
  let closeDatabaseConnection: () => Promise<void>;
  let upstreamServer: http.Server;
  let upstreamPort: number;
  let lastUpstreamEdgeHeader: string | undefined;
  let lastUpstreamCookieHeader: string | undefined;

  function edgeRequest(
    port: number,
    path: string,
    headers: Record<string, string>,
  ): Promise<{
    readonly status: number;
    readonly headers: http.IncomingHttpHeaders;
    readonly body: string;
  }> {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path, headers }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
      req.on("error", reject);
      req.end();
    });
  }

  beforeAll(async () => {
    const fixture = await cloneTestDatabase("host");
    databaseUrl = fixture.url;
    closeDatabase = fixture.drop;
    const producer = await ownTestDatabaseProducer(fixture.url, async () => {
      const database = createHostedAppsDatabase({
        connectionString: fixture.url,
        maxConnections: 5,
      });
      return { database, close: () => database.close() };
    });
    db = producer.database;
    closeDatabaseConnection = producer.close;
    await migrateHostedAppsDatabase(db.database);

    upstreamServer = http.createServer((req, res) => {
      lastUpstreamEdgeHeader = req.headers[hostedAppEdgeAuthHeader] as string | undefined;
      lastUpstreamCookieHeader = req.headers.cookie;
      if (req.url === "/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: ready\n\n");
        return;
      }
      res.writeHead(200, {
        "content-type": "text/plain",
        // Deliberately try to inject a parent-domain cookie to verify Edge strips it.
        "set-cookie": [
          "app_session=ok; Path=/; HttpOnly",
          `evil=1; Domain=.${hostedAppsDomain}; Path=/`,
        ],
      });
      res.end(`upstream:${req.url}`);
    });
    await new Promise<void>((resolve) => upstreamServer.listen(0, "127.0.0.1", resolve));
    upstreamPort = (upstreamServer.address() as AddressInfo).port;
  });

  afterAll(async () => {
    if (upstreamServer) {
      await new Promise<void>((resolve) => upstreamServer.close(() => resolve()));
    }
    await closeDatabaseConnection?.();
    await closeDatabase?.();
  });

  beforeEach(async () => {
    lastUpstreamEdgeHeader = undefined;
    lastUpstreamCookieHeader = undefined;
    await db.database.deleteFrom("publishedApps").execute();
  });

  async function makeToken(
    accountId = ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`),
    deploymentId = DeploymentIdSchema.parse(`dep_${randomUUID()}`),
    maxApps = 20,
  ) {
    const signed = await signPublishToken({
      privateKeyPem: keys.privateKey,
      issuer,
      accountId,
      deploymentId,
      maxApps,
    });
    return { accountId, deploymentId, token: signed.token };
  }

  async function createHarness(options?: {
    nowRef?: { current: Date };
    answers?: () => boolean;
    onBuild?: (input: { signal?: AbortSignal }) => Promise<void>;
    startWorker?: boolean;
  }) {
    const nowRef = options?.nowRef ?? { current: new Date() };
    const eventBus = new MemoryHostedAppsEventBus();
    const storage = new MemoryObjectStorage();
    const edgeCipher = new HostedAppSecretCipher(edgeKey, "opensteer-hosted-app-edge-v1");
    const envCipher = new HostedAppSecretCipher(envKey, "opensteer-hosted-app-env-v1");
    const store = new HostedAppsStore(db.database, {
      edgeCipher,
      envCipher,
      eventBus,
      hostedAppsDomain,
      hostedAppsScheme: "http",
      unsharedGraceDays: 7,
      now: () => nowRef.current,
    });
    const builder = new MemoryHostedAppBuilder(
      options?.onBuild ? { onBuild: options.onBuild } : undefined,
    );
    const runtime = new MemoryHostedAppRuntime({
      upstreamUrlForApp: () => `http://127.0.0.1:${upstreamPort}`,
      ...(options?.answers ? { answers: options.answers } : {}),
    });
    const worker = new HostedAppsWorker({
      store,
      storage,
      builder,
      runtime,
      eventBus,
      pollIntervalMs: 60_000,
      reconcileIntervalMs: 60_000,
      now: () => nowRef.current,
    });
    if (options?.startWorker !== false) worker.start();

    const server = await createHostedAppsServer({
      role: "all",
      store,
      storage,
      hostedAppsDomain,
      publishHost: "publish.opensteerapp.test",
      secureCookies: false,
      eventBus,
      tokenVerifier: new PublishTokenVerifier({ issuer, keys: await accountKeys }),
      runtime,
      worker,
    });
    await server.app.listen({ host: "127.0.0.1", port: 0 });
    const port = (server.app.server.address() as AddressInfo).port;
    const control = async (
      url: string,
      init: { method?: "PUT" | "POST" | "DELETE"; headers: Record<string, string>; body?: string },
    ) => {
      const response = await server.app.inject({
        url,
        method: init.method ?? "GET",
        headers: init.headers,
        ...(init.body ? { payload: init.body } : {}),
      });
      return new Response(response.body, { status: response.statusCode });
    };

    return {
      nowRef,
      eventBus,
      storage,
      store,
      builder,
      runtime,
      worker,
      server,
      control,
      port,
      async close() {
        await worker.close();
        await server.close();
        await eventBus.close();
      },
    };
  }

  /**
   * Registers, reserves an upload (for the metadata's operation, when it names one), uploads and
   * deploys. A refused reservation is the answer when there is one.
   */
  async function publishAttempt(
    harness: Awaited<ReturnType<typeof createHarness>>,
    token: string,
    metadata: DeployHostedAppMetadata,
    archive: Uint8Array,
  ) {
    const headers = {
      host: "publish.opensteerapp.test",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    const register = await harness.control(hostedAppByAppIdPath(metadata.appId), {
      method: "PUT",
      headers,
      body: JSON.stringify({ name: metadata.name, kind: metadata.kind }),
    });
    expect(register.status, await register.clone().text()).toBe(200);
    const { hostedApp } = (await register.json()) as { hostedApp: HostedAppSummary };
    const reserve = await harness.control(hostedAppUploadPath(metadata.appId), {
      method: "POST",
      headers,
      body: JSON.stringify({
        hostedAppId: hostedApp.hostedAppId,
        sizeBytes: archive.byteLength,
        ...(metadata.operationId ? { operationId: metadata.operationId } : {}),
      }),
    });
    if (reserve.status !== 200)
      return { response: reserve, uploadId: null, hostedAppId: hostedApp.hostedAppId };
    const { uploadId, url } = (await reserve.json()) as { uploadId: string; url: string };
    const [, bucket, ...key] = new URL(url).pathname.split("/");
    expect(bucket).toBe("archives");
    await harness.storage.put(key.join("/"), archive);
    const response = await deployAgain(harness, token, metadata, {
      uploadId,
      hostedAppId: hostedApp.hostedAppId,
    });
    return { response, uploadId, hostedAppId: hostedApp.hostedAppId };
  }

  /** Sends one deploy request naming an upload, as a publisher retrying it would. */
  function deployAgain(
    harness: Awaited<ReturnType<typeof createHarness>>,
    token: string,
    metadata: DeployHostedAppMetadata,
    upload: { readonly uploadId: string; readonly hostedAppId: string },
  ) {
    return harness.control(hostedAppDeployPath(metadata.appId), {
      method: "POST",
      headers: {
        host: "publish.opensteerapp.test",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        metadata: { ...metadata, expectedHostedAppId: upload.hostedAppId },
        uploadId: upload.uploadId,
      }),
    });
  }

  async function publish(
    harness: Awaited<ReturnType<typeof createHarness>>,
    token: string,
    metadata: DeployHostedAppMetadata,
    archive: Uint8Array,
  ): Promise<Response> {
    return (await publishAttempt(harness, token, metadata, archive)).response;
  }

  it("upgrades populated 0004 data without rotating links or deleting a detached disk", async () => {
    const fixture = await cloneTestDatabase("host");
    const producer = await ownTestDatabaseProducer(fixture.url, async () => {
      const database = createHostedAppsDatabase({ connectionString: fixture.url });
      return { database, close: () => database.close() };
    });
    const { database, pool } = producer.database;
    try {
      expect(
        (await hostedAppsMigrator(database).migrateTo("0004_deploy_operations")).error,
      ).toBeUndefined();
      const server = `had_${randomUUID()}`,
        page = `had_${randomUUID()}`;
      const access = randomUUID();
      for (const [id, kind] of [
        [server, "server"],
        [page, "static"],
      ] as const) {
        const release = `hdp_${randomUUID()}`;
        await pool.query(
          `insert into published_apps
          (id,owner_account_id,deployment_id,app_id,app_key,name,kind,status,live_version,live_sha256,live_deploy_id,
          sealed_edge_secret,sealed_share_secret,fly_app_name,live_image_ref)
          values ($1,'owner','home',$2,$3,'Notes',$4,'live',1,repeat('a',64),$5,'edge','share',$6,$7)`,
          [
            id,
            `app_${randomUUID()}`,
            randomUUID().replaceAll("-", ""),
            kind,
            release,
            "os-" + kind,
            kind === "server" ? "registry/notes:v1" : null,
          ],
        );
        await pool.query(
          `insert into published_app_deploys
          (id,published_app_id,kind,source_version,source_sha256,status,cleanup_fly_app_name,cleanup_fly_volume_id)
          values ($1,$2,$3,1,repeat('a',64),'succeeded',$4,$5)`,
          [
            release,
            id,
            kind,
            kind === "static" ? "os-static" : null,
            kind === "static" ? "vol_keep" : null,
          ],
        );
      }
      await pool.query(
        "insert into published_app_access (access_id,published_app_id) values ($1,$2)",
        [access, server],
      );
      await migrateHostedAppsDatabase(database);
      await migrateHostedAppsDatabase(database);
      const upgraded =
        await pool.query(`select a.id,a.sealed_share_secret,a.fly_volume_id,d.image_ref,d.cleanup_fly_volume_id,l.access_id
        from published_apps a join published_app_deploys d on a.live_deploy_id=d.id
        left join published_app_access l on a.id=l.published_app_id`);
      expect(upgraded.rows).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: server,
            image_ref: "registry/notes:v1",
            access_id: access,
            sealed_share_secret: "share",
          }),
          expect.objectContaining({
            id: page,
            fly_volume_id: "vol_keep",
            cleanup_fly_volume_id: null,
          }),
        ]),
      );
    } finally {
      await producer.close();
      await fixture.drop();
    }
  });

  it("publishes static bundles, serves them at the edge, and refuses revoked links and traversal", async () => {
    const h = await createHarness();
    const replicaBus = new PostgresHostedAppsEventBus(db.database, databaseUrl);
    await replicaBus.start();
    const replica = await createHostedAppsServer({
      role: "edge",
      store: h.store,
      storage: h.storage,
      hostedAppsDomain,
      secureCookies: false,
      eventBus: replicaBus,
    });
    await replica.app.listen({ host: "127.0.0.1", port: 0 });
    const replicaPort = (replica.app.server.address() as AddressInfo).port;
    try {
      const { token } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([
        { path: "index.html", content: new TextEncoder().encode("<h1>Hello Static</h1>") },
        { path: "assets/app.js", content: new TextEncoder().encode("console.log(1);") },
      ]);
      const deployRes = await publish(
        h,
        token,
        {
          kind: "static",
          appId,
          name: "Static Demo",
          sourceVersion: 1,
          sourceSha256: archive.sha256,
        },
        archive.archive,
      );
      expect(deployRes.status).toBe(200);
      const { hostedApp } = (await deployRes.json()) as { hostedApp: HostedAppSummary };
      expect(hostedApp.kind).toBe("static");
      expect(hostedApp.status).toBe("live");
      expect(hostedApp.live?.sourceVersion).toBe(1);
      expect(h.runtime.deployments.size).toBe(0); // Zero Fly VMs for static apps!

      const accessId = randomUUID();
      const grantRes = await h.control(hostedAppAccessGrantPath(appId), {
        method: "POST",
        headers: {
          host: "publish.opensteerapp.test",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ accessId }),
      });
      expect(grantRes.status).toBe(200);
      const { access } = (await grantRes.json()) as { access: { link: string } };
      const linkUrl = new URL(access.link);

      // 1. Redeem link -> 303 redirect stripping ?opensteer-share=... into HttpOnly cookie
      const redeem = await edgeRequest(h.port, `${linkUrl.pathname}${linkUrl.search}`, {
        host: `${hostedApp.appKey}.${hostedAppsDomain}`,
      });
      expect(redeem.status).toBe(303);
      expect(redeem.headers.location).toBe("/");
      const rawSetCookie = redeem.headers["set-cookie"]?.[0] ?? "";
      const cookie = rawSetCookie.split(";")[0]!;

      // 2. Serve index.html and JS asset from R2
      const htmlRes = await edgeRequest(h.port, "/", {
        host: `${hostedApp.appKey}.${hostedAppsDomain}`,
        cookie,
      });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers["x-content-type-options"]).toBe("nosniff");
      expect(htmlRes.body).toBe("<h1>Hello Static</h1>");

      const routeHeaders = { host: `${hostedApp.appKey}.${hostedAppsDomain}`, cookie };
      const navigation = await edgeRequest(h.port, "/settings", {
        ...routeHeaders,
        accept: "text/html",
      });
      expect(navigation.body).toBe(htmlRes.body);
      expect((await edgeRequest(h.port, "/settings", routeHeaders)).status).toBe(404);

      const jsRes = await edgeRequest(h.port, "/assets/app.js", {
        host: `${hostedApp.appKey}.${hostedAppsDomain}`,
        cookie,
      });
      expect(jsRes.status).toBe(200);
      expect(jsRes.headers["content-type"]).toContain("text/javascript");

      // 3. Traversal blocked
      const traversal = await edgeRequest(h.port, "/..%2F..%2Fetc/passwd", {
        host: `${hostedApp.appKey}.${hostedAppsDomain}`,
        cookie,
      });
      expect(traversal.status).toBe(400);

      const headers = { host: `${hostedApp.appKey}.${hostedAppsDomain}`, cookie };
      expect((await edgeRequest(replicaPort, "/", headers)).status).toBe(200);

      const expiringAccess = randomUUID();
      const controlHeaders = {
        host: "publish.opensteerapp.test",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      };
      const expiresAt = new Date(h.nowRef.current.getTime() + 60_000);
      const expiringGrant = await h.control(hostedAppAccessGrantPath(appId), {
        method: "POST",
        headers: controlHeaders,
        body: JSON.stringify({ accessId: expiringAccess, expiresAt: expiresAt.toISOString() }),
      });
      expect(expiringGrant.status).toBe(200);
      h.nowRef.current = expiresAt;
      const afterExpiry = await h.control(hostedAppByAppIdPath(appId), { headers: controlHeaders });
      const afterExpiryBody = (await afterExpiry.json()) as { hostedApp: unknown };
      expect(HostedAppSummarySchema.parse(afterExpiryBody.hostedApp).access).toEqual([
        expect.objectContaining({ accessId }),
      ]);

      // A Postgres notification invalidates a second edge's warmed cache.
      const revokeRes = await h.control(hostedAppAccessRevokePath(appId), {
        method: "POST",
        headers: {
          host: "publish.opensteerapp.test",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      expect(revokeRes.status).toBe(200);

      const afterRevoke = await edgeRequest(h.port, "/", {
        host: `${hostedApp.appKey}.${hostedAppsDomain}`,
        cookie,
      });
      expect(afterRevoke.status).toBe(403);
      await vi.waitFor(async () => {
        expect((await edgeRequest(replicaPort, "/", headers)).status).toBe(403);
      });
    } finally {
      await replica.close();
      await replicaBus.close();
      await h.close();
    }
  });

  it("retires partially prepared files and keeps the previously published page", async () => {
    const h = await createHarness();
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const initial = createAppArchive([{ path: "index.html", content: Buffer.from("First") }]);
      const metadata = {
        kind: "static" as const,
        appId,
        name: "Page",
        sourceVersion: 1,
        sourceSha256: initial.sha256,
      };
      expect((await publish(h, token, metadata, initial.archive)).status).toBe(200);
      const live = await h.store.getRow(accountId, deploymentId, appId);
      h.nowRef.current = new Date(h.nowRef.current.getTime() + 1);
      const replacement = createAppArchive([
        { path: "index.html", content: Buffer.from("Second") },
        { path: "app.js", content: Buffer.from("console.log('ready');") },
      ]);
      const put = h.storage.put.bind(h.storage);
      vi.spyOn(h.storage, "put").mockImplementation(async (key, body, options) => {
        if (key.endsWith("/app.js")) throw new Error("Object storage unavailable");
        await put(key, body, options);
      });
      const refused = await publish(
        h,
        token,
        { ...metadata, sourceVersion: 2, sourceSha256: replacement.sha256 },
        replacement.archive,
      );
      expect(refused.status).toBe(500);
      const failed = await h.store.getLatestDeploy(live!.id);
      expect(failed?.status).toBe("failed");
      expect(await h.storage.get(failed!.staticPrefix + "index.html")).not.toBeNull();
      await h.worker.reconcileOnce();
      expect(await h.storage.get(failed!.staticPrefix + "index.html")).not.toBeNull();
      h.nowRef.current = new Date(failed!.leaseExpiresAt!.getTime());
      await h.worker.reconcileOnce();
      expect(await h.storage.get(failed!.staticPrefix + "index.html")).toBeNull();
      expect((await h.store.getRow(accountId, deploymentId, appId))?.liveStaticPrefix).toBe(
        live!.liveStaticPrefix,
      );
      expect(await h.storage.get(live!.liveStaticPrefix + "index.html")).not.toBeNull();
    } finally {
      await h.close();
    }
  });

  it("waits for a pending archive write before removing a deleted app", async () => {
    const h = await createHarness();
    let finishCopy = () => {};
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([{ path: "server.js", content: Buffer.from("// server") }]);
      const put = h.storage.put.bind(h.storage);
      const pending = new Promise<void>((resolve) => {
        finishCopy = resolve;
      });
      // The verified archive is written to the attempt's own key; R2 may finish it late.
      const copyArchive = vi
        .spyOn(h.storage, "put")
        .mockImplementation(async (key, body, options) => {
          if (!key.startsWith("archives/")) return put(key, body, options);
          // Simulate a provider that already accepted the write before cancellation.
          await pending;
          await put(key, body, options?.contentType ? { contentType: options.contentType } : {});
        });
      const publishing = publish(
        h,
        token,
        {
          kind: "server",
          appId,
          name: "Server",
          sourceVersion: 1,
          sourceSha256: archive.sha256,
          startCommand: "node server.js",
        },
        archive.archive,
      );
      // The publisher's own staged upload is a put too; wait for the held copy of the archive.
      await vi.waitFor(() =>
        expect(copyArchive.mock.calls.some(([key]) => key.startsWith("archives/"))).toBe(true),
      );
      const app = await h.store.getRow(accountId, deploymentId, appId);
      await h.store.markDeleting({ accountId, deploymentId, appId });
      await h.worker.reconcileOnce();
      expect(await h.store.getLatestDeploy(app!.id)).toMatchObject({ status: "preparing" });

      finishCopy();
      expect((await publishing).status).toBe(409);
      const cancelled = await h.store.getLatestDeploy(app!.id);
      expect(cancelled?.status).toBe("cancelled");
      expect(await h.storage.get(cancelled!.archiveKey!)).not.toBeNull();
      h.nowRef.current = new Date(cancelled!.leaseExpiresAt!.getTime());
      await h.worker.reconcileOnce();
      expect(await h.storage.get(cancelled!.archiveKey!)).toBeNull();
      expect(await h.store.getRow(accountId, deploymentId, appId)).toBeNull();
    } finally {
      finishCopy();
      await h.close();
    }
  });

  it("closes a response stream when its share expires", async () => {
    const h = await createHarness();
    let request: http.ClientRequest | undefined;
    try {
      const { token } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([{ path: "server.js", content: Buffer.from("// server") }]);
      const deploy = await publish(
        h,
        token,
        {
          kind: "server",
          appId,
          name: "Stream",
          sourceVersion: 1,
          sourceSha256: archive.sha256,
          startCommand: "node server.js",
        },
        archive.archive,
      );
      expect(deploy.status).toBe(200);
      await h.worker.idle();
      const grant = await h.control(hostedAppAccessGrantPath(appId), {
        method: "POST",
        headers: {
          host: "publish.opensteerapp.test",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          accessId: randomUUID(),
          expiresAt: new Date(Date.now() + 2_000).toISOString(),
        }),
      });
      expect(grant.status).toBe(200);
      const { access } = (await grant.json()) as { access: { link: string } };
      const link = new URL(access.link);
      const redeemed = await edgeRequest(h.port, link.pathname + link.search, { host: link.host });
      const cookie = redeemed.headers["set-cookie"]?.[0]?.split(";")[0];
      expect(cookie).toBeDefined();
      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        request = http.get(
          {
            hostname: "127.0.0.1",
            port: h.port,
            path: "/stream",
            headers: { host: link.host, cookie },
          },
          resolve,
        );
        request.on("error", reject);
      });
      expect(response.statusCode).toBe(200);
      const received: string[] = [];
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => received.push(chunk));
      await withTimeout(new Promise<void>((resolve) => response.once("close", resolve)), 4_000, {
        timeoutError: () => new Error("The expired stream remained open"),
      });
      expect(received).toEqual(["data: ready\n\n"]);
      expect(response.destroyed).toBe(true);
    } finally {
      request?.destroy();
      await h.close();
    }
  });

  it("retires the prior Machine and keeps the app volume across a switch to static and back to server", async () => {
    const h = await createHarness();
    let finishRetirement = () => {};
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const server = createAppArchive([{ path: "server.js", content: Buffer.from("// server") }]);
      const metadata = {
        kind: "server" as const,
        appId,
        name: "Mixed app",
        sourceVersion: 1,
        sourceSha256: server.sha256,
        startCommand: "node server.js",
        persistentData: true,
      };
      expect((await publish(h, token, metadata, server.archive)).status).toBe(200);
      await h.worker.idle();
      const prior = await h.store.getRow(accountId, deploymentId, appId);
      expect(prior?.flyVolumeId).toBeTruthy();

      const retirement = new Promise<void>((resolve) => {
        finishRetirement = resolve;
      });
      const destroyMachine = h.runtime.destroyMachine.bind(h.runtime);
      const removeMachine = vi
        .spyOn(h.runtime, "destroyMachine")
        .mockImplementation(async (name, id) => {
          if (id === prior?.flyMachineId) await retirement;
          await destroyMachine(name, id);
        });
      const page = createAppArchive([{ path: "index.html", content: Buffer.from("Page") }]);
      const pageDeploy = await publish(
        h,
        token,
        {
          kind: "static",
          appId,
          name: metadata.name,
          sourceVersion: 2,
          sourceSha256: page.sha256,
        },
        page.archive,
      );
      expect(pageDeploy.status).toBe(200);
      await vi.waitFor(() => {
        expect(removeMachine).toHaveBeenCalledWith(prior?.flyAppName, prior?.flyMachineId);
      });

      h.nowRef.current = new Date(h.nowRef.current.getTime() + 1);
      expect(
        (await publish(h, token, { ...metadata, sourceVersion: 3 }, server.archive)).status,
      ).toBe(200);
      finishRetirement();
      await h.worker.idle();
      expect(h.runtime.deletedVolumes).toEqual([]);
      const current = await h.store.getRow(accountId, deploymentId, appId);
      expect(current).toMatchObject({
        kind: "server",
        liveVersion: 3,
        flyVolumeId: prior?.flyVolumeId,
        flyAppName: prior?.flyAppName,
      });
      expect(current?.flyMachineId).not.toBe(prior?.flyMachineId);
      expect(h.runtime.deployments.get(current!.flyAppName!)).toMatchObject({
        machineId: current?.flyMachineId,
        volumeId: current?.flyVolumeId,
      });
      expect(h.runtime.destroyedApps).toEqual([]);
    } finally {
      finishRetirement();
      await h.close();
    }
  });

  /** Each attempt a moment after the last, as a real clock orders them. */
  function publishNext(...args: Parameters<typeof publish>) {
    const [harness] = args;
    harness.nowRef.current = new Date(harness.nowRef.current.getTime() + 1_000);
    return publish(...args);
  }

  function controlHeaders(token: string) {
    return {
      host: "publish.opensteerapp.test",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
  }

  async function operationStatus(
    harness: Awaited<ReturnType<typeof createHarness>>,
    token: string,
    appId: string,
    operationId: string,
  ) {
    const response = await harness.control(hostedAppOperationPath(appId, operationId), {
      headers: controlHeaders(token),
    });
    const text = await response.text();
    return {
      status: response.status,
      text,
      operation:
        response.status === 200
          ? HostedAppOperationStatusSchema.parse(
              (JSON.parse(text) as { operation: unknown }).operation,
            )
          : null,
    };
  }

  async function summaryOf(
    harness: Awaited<ReturnType<typeof createHarness>>,
    token: string,
    appId: string,
  ) {
    const response = await harness.control(hostedAppByAppIdPath(appId), {
      headers: controlHeaders(token),
    });
    const text = await response.text();
    return { text, hostedApp: HostedAppSummarySchema.parse(JSON.parse(text).hostedApp) };
  }

  it("requires a fresh verified preview of this version against the same live release", async () => {
    const h = await createHarness();
    try {
      const { token } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([{ path: "server.js", content: Buffer.from("// test") }]);
      const server = {
        kind: "server" as const,
        appId,
        name: "Preview",
        sourceVersion: 1,
        sourceSha256: archive.sha256,
        startCommand: "node server.js",
      };
      const preview = async () => {
        h.nowRef.current = new Date(h.nowRef.current.getTime() + 1000);
        const operationId = randomUUID();
        const check = await publish(
          h,
          token,
          { ...server, operationId, previewOnly: "node check.js" },
          archive.archive,
        );
        expect(check.status).toBe(200);
        await h.worker.idle();
        const summary = (await summaryOf(h, token, appId)).hostedApp;
        expect(summary.releases?.preview).toMatchObject({ operationId, state: "verified" });
        return { fromPreview: operationId, expectedHostedAppId: summary.hostedAppId };
      };
      const promote = (proof: Awaited<ReturnType<typeof preview>>, sourceVersion = 1) =>
        h.control(hostedAppDeployPath(appId), {
          method: "POST",
          headers: controlHeaders(token),
          body: JSON.stringify({
            metadata: { ...server, ...proof, sourceVersion, operationId: randomUUID() },
          }),
        });
      const first = await preview();
      // A worker predating private checks would always advance a finished build to starting.
      await expect(
        db.database
          .updateTable("publishedAppDeploys")
          .set({ status: "starting" })
          .where("operationId", "=", first.fromPreview)
          .execute(),
      ).rejects.toMatchObject({ constraint: "published_app_preview_build_only" });
      expect((await promote(first, 2)).status).toBe(409);
      expect((await promote(first)).status).toBe(200);
      await h.worker.idle();
      expect((await promote(first)).status).toBe(409);
      const next = await preview();
      h.nowRef.current = new Date(h.nowRef.current.getTime() + 25 * 3600000);
      await h.worker.reconcileOnce();
      expect((await promote(next)).status).toBe(409);
      expect(h.runtime.deployments.size).toBe(1);
      expect((await summaryOf(h, token, appId)).hostedApp.live?.sourceVersion).toBe(1);
    } finally {
      await h.close();
    }
  });

  it("binds maintenance to the owner, Home and release, and excludes competing changes", async () => {
    const h = await createHarness();
    const gate = Promise.withResolvers<void>();
    try {
      const { token, accountId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([{ path: "server.js", content: Buffer.from("// v1") }]);
      const server = {
        kind: "server" as const,
        appId,
        name: "Server",
        sourceVersion: 1,
        sourceSha256: archive.sha256,
        startCommand: "node server.js",
        operationId: randomUUID(),
      };
      const first = await publishAttempt(h, token, server, archive.archive);
      expect(first.response.status).toBe(200);
      await h.worker.idle();
      const current = (await summaryOf(h, token, appId)).hostedApp.releases!.current!;
      const input = {
        hostedAppId: first.hostedAppId,
        operationId: randomUUID(),
        command: "pwd",
        expectedReleaseId: current.id,
      };
      const exec = (auth = token, override = {}) =>
        h.control(hostedAppExecPath(appId), {
          method: "POST",
          headers: controlHeaders(auth),
          body: JSON.stringify({ ...input, ...override }),
        });
      expect((await exec((await makeToken()).token)).status).toBe(404);
      expect((await exec((await makeToken(accountId)).token)).status).toBe(404);
      expect((await exec(token, { machineId: "other" })).status).toBe(400);
      expect((await exec(token, { timeoutSeconds: 31 })).status).toBe(400);
      const started = Promise.withResolvers<void>();
      const run = vi.spyOn(h.runtime, "exec").mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return { exitCode: 0, stdout: "success", stderr: "" };
      });
      const active = exec();
      await started.promise;
      expect((await exec()).status).toBe(409);
      expect((await exec(token, { operationId: randomUUID() })).status).toBe(409);
      const competing = await publish(
        h,
        token,
        { ...server, operationId: randomUUID() },
        archive.archive,
      );
      expect(competing.status).toBe(409);
      gate.resolve();
      expect((await active).status).toBe(200);
      expect((await exec()).status).toBe(409);
      expect(run).toHaveBeenCalledTimes(1);
      run.mockRejectedValueOnce(new Error("private upstream detail"));
      const uncertain = { operationId: randomUUID() };
      const lost = await exec(token, uncertain);
      expect(lost.status).toBe(500);
      expect(await lost.text()).not.toContain("private upstream detail");
      expect((await exec(token, uncertain)).status).toBe(409);
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve();
      await h.close();
    }
  });

  it("replays an attempt by the Home's operation ID, ships only the archive it names, and keeps links on the live copy", async () => {
    const h = await createHarness();
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const first = createAppArchive([{ path: "index.html", content: Buffer.from("Version one") }]);
      const firstOperation = randomUUID();
      const metadata = {
        kind: "static" as const,
        appId,
        name: "Notes",
        sourceVersion: 1,
        sourceSha256: first.sha256,
        operationId: firstOperation,
      };
      const original = await publishAttempt(h, token, metadata, first.archive);
      expect(original.response.status).toBe(200);
      const upload = { uploadId: original.uploadId!, hostedAppId: original.hostedAppId };
      const app = (await h.store.getRow(accountId, deploymentId, appId))!;
      const deploys = () =>
        db.database
          .selectFrom("publishedAppDeploys")
          .select(["id", "operationId", "status"])
          .where("publishedAppId", "=", app.id)
          .orderBy("createdAt")
          .execute();

      // The Home lost the answer and sends the same attempt again: the first attempt is the answer.
      const replay = await deployAgain(h, token, metadata, upload);
      expect(replay.status, await replay.clone().text()).toBe(200);
      const replayed = HostedAppSummarySchema.parse(
        ((await replay.json()) as { hostedApp: unknown }).hostedApp,
      );
      expect(replayed.live).toMatchObject({
        sourceVersion: 1,
        sourceSha256: first.sha256,
        operationId: firstOperation,
      });
      expect(await deploys()).toEqual([
        expect.objectContaining({ operationId: firstOperation, status: "succeeded" }),
      ]);
      // An operation that reached the service never takes a new upload: the Home reads it instead.
      const reuploaded = await publishNext(h, token, metadata, first.archive);
      expect(reuploaded.status).toBe(409);
      expect((await h.store.getRow(accountId, deploymentId, appId))?.uploadId).toBeNull();

      // The same attempt with other contents is refused and records nothing.
      const edited = createAppArchive([{ path: "index.html", content: Buffer.from("Edited") }]);
      const conflicting = await deployAgain(
        h,
        token,
        { ...metadata, sourceSha256: edited.sha256 },
        upload,
      );
      expect(conflicting.status).toBe(409);
      expect(await deploys()).toHaveLength(1);

      // Bytes other than the ones a publish names never ship.
      const mismatched = await publishNext(
        h,
        token,
        { ...metadata, operationId: randomUUID(), sourceVersion: 2 },
        edited.archive,
      );
      expect(mismatched.status).toBe(400);
      expect((await summaryOf(h, token, appId)).hostedApp.live).toMatchObject({
        sourceVersion: 1,
        sourceSha256: first.sha256,
      });

      const accessId = randomUUID();
      const grant = await h.control(hostedAppAccessGrantPath(appId), {
        method: "POST",
        headers: controlHeaders(token),
        body: JSON.stringify({ accessId }),
      });
      const link = new URL(((await grant.json()) as { access: { link: string } }).access.link);
      const host = `${replayed.appKey}.${hostedAppsDomain}`;
      const redeem = await edgeRequest(h.port, `${link.pathname}${link.search}`, { host });
      const cookie = (redeem.headers["set-cookie"]?.[0] ?? "").split(";")[0]!;
      const page = async () => (await edgeRequest(h.port, "/", { host, cookie })).body;
      expect(await page()).toBe("Version one");

      // A source edit after publish ships only as a new attempt naming its own archive; the same
      // link moves to it once it is live, and a rollback is one more attempt naming version 1.
      const secondOperation = randomUUID();
      expect(
        (
          await publishNext(
            h,
            token,
            {
              ...metadata,
              sourceVersion: 2,
              sourceSha256: edited.sha256,
              operationId: secondOperation,
            },
            edited.archive,
          )
        ).status,
      ).toBe(200);
      expect(await page()).toBe("Edited");
      expect((await operationStatus(h, token, appId, firstOperation)).operation).toMatchObject({
        state: "succeeded",
        terminal: true,
        live: false,
        sourceVersion: 1,
        sourceSha256: first.sha256,
      });
      const rollback = randomUUID();
      expect(
        (await publishNext(h, token, { ...metadata, operationId: rollback }, first.archive)).status,
      ).toBe(200);
      expect(await page()).toBe("Version one");
      expect((await operationStatus(h, token, appId, rollback)).operation).toMatchObject({
        state: "succeeded",
        terminal: true,
        live: true,
      });
      expect((await summaryOf(h, token, appId)).hostedApp.access).toEqual([
        expect.objectContaining({ accessId }),
      ]);

      // An attempt the service never saw is not found; it is never reported as settled.
      expect((await operationStatus(h, token, appId, randomUUID())).status).toBe(404);
    } finally {
      await h.close();
    }
  });

  it("cancels exactly the named attempt and fences one that has not arrived", async () => {
    const thirdGate = Promise.withResolvers<void>();
    let releaseBuild!: () => void;
    const buildGate = new Promise<void>((resolve) => {
      releaseBuild = resolve;
    });
    let failBuild = false;
    const h = await createHarness({
      onBuild: async ({ signal }) => {
        await new Promise<void>((resolve, reject) => {
          const onAbort = () => reject(new Error("aborted"));
          if (signal?.aborted) return onAbort();
          signal?.addEventListener("abort", onAbort, { once: true });
          void buildGate.then(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        if (failBuild) throw new Error("ModuleNotFoundError: No module named 'flask'");
      },
    });
    try {
      const { token } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([
        { path: "server.js", content: Buffer.from("console.log('one');") },
      ]);
      const server = {
        kind: "server" as const,
        appId,
        name: "Server",
        sourceVersion: 1,
        sourceSha256: archive.sha256,
        startCommand: "node server.js",
        env: { API_KEY: "super-secret-value" },
      };
      const liveOperation = randomUUID();
      expect(
        (await publishNext(h, token, { ...server, operationId: liveOperation }, archive.archive))
          .status,
      ).toBe(200);
      releaseBuild();
      await h.worker.idle();
      expect((await operationStatus(h, token, appId, liveOperation)).operation).toMatchObject({
        state: "succeeded",
        terminal: true,
        live: true,
      });

      // Disconnect before upload: the Home cancels an attempt the service has not seen. It is
      // fenced, so the request still on its way can never start it, and that is terminal evidence.
      const early = randomUUID();
      const fence = await h.control(hostedAppCancelPath(appId), {
        method: "POST",
        headers: controlHeaders(token),
        body: JSON.stringify({ operationId: early }),
      });
      expect(fence.status).toBe(200);
      expect(CancelHostedAppResponseSchema.parse(await fence.json())).toMatchObject({
        cancelled: false,
        removed: false,
        operation: { operationId: early, state: "cancelled", terminal: true, live: false },
      });
      const late = await publishNext(h, token, { ...server, operationId: early }, archive.archive);
      expect(late.status).toBe(409);
      expect((await summaryOf(h, token, appId)).hostedApp.operation).toBeNull();

      // An interrupted replacement: the next attempt fails mid-build and the live copy stays.
      failBuild = true;
      const v2 = createAppArchive([
        { path: "server.js", content: Buffer.from("console.log('two');") },
      ]);
      const failing = randomUUID();
      expect(
        (
          await publishNext(
            h,
            token,
            { ...server, sourceVersion: 2, sourceSha256: v2.sha256, operationId: failing },
            v2.archive,
          )
        ).status,
      ).toBe(200);
      await h.worker.idle();
      const afterFailure = await summaryOf(h, token, appId);
      expect(afterFailure.hostedApp.live).toMatchObject({
        sourceVersion: 1,
        operationId: liveOperation,
      });
      expect(afterFailure.hostedApp.failure).toMatchObject({
        sourceVersion: 2,
        sourceSha256: v2.sha256,
        operationId: failing,
      });
      expect((await operationStatus(h, token, appId, failing)).operation).toMatchObject({
        state: "failed",
        terminal: true,
        live: false,
        failure: { stage: "building" },
      });

      // Disconnect during build: cancelling another attempt's ID leaves the running one alone;
      // cancelling the running one by its ID stops it, and its end is terminal evidence.
      failBuild = false;
      const builds = h.builder.builds.length;
      const thirdBuild = vi.spyOn(h.builder, "build").mockImplementationOnce(async (input) => {
        // Keep cleanup pending until we have observed the intermediate cancellation state.
        await thirdGate.promise;
        input.signal?.throwIfAborted();
        throw new Error("unreachable");
      });
      const running = randomUUID();
      expect(
        (
          await publishNext(
            h,
            token,
            { ...server, sourceVersion: 3, sourceSha256: v2.sha256, operationId: running },
            v2.archive,
          )
        ).status,
      ).toBe(200);
      await vi.waitFor(async () => {
        expect(thirdBuild).toHaveBeenCalledOnce();
        expect((await operationStatus(h, token, appId, running)).operation?.state).toBe("building");
      });
      const other = await h.control(hostedAppCancelPath(appId), {
        method: "POST",
        headers: controlHeaders(token),
        body: JSON.stringify({ operationId: failing }),
      });
      expect(CancelHostedAppResponseSchema.parse(await other.json())).toMatchObject({
        cancelled: false,
        operation: { operationId: failing, state: "failed", terminal: true },
      });
      expect((await operationStatus(h, token, appId, running)).operation).toMatchObject({
        state: "building",
        terminal: false,
        cancelling: false,
      });
      const stop = await h.control(hostedAppCancelPath(appId), {
        method: "POST",
        headers: controlHeaders(token),
        body: JSON.stringify({ operationId: running }),
      });
      expect(CancelHostedAppResponseSchema.parse(await stop.json())).toMatchObject({
        cancelled: true,
        operation: { operationId: running, cancelling: true, terminal: false },
      });
      thirdGate.resolve();
      await h.worker.idle();
      expect(thirdBuild.mock.calls[0]![0].signal?.aborted).toBe(true);
      expect((await operationStatus(h, token, appId, running)).operation).toMatchObject({
        state: "cancelled",
        terminal: true,
        live: false,
      });
      expect(h.builder.builds.length).toBe(builds);
      const settled = await summaryOf(h, token, appId);
      expect(settled.hostedApp.live).toMatchObject({
        sourceVersion: 1,
        operationId: liveOperation,
      });

      // Environment values never leave the service: not in a summary, status or cancel answer.
      for (const operationId of [liveOperation, failing, running, early]) {
        expect((await operationStatus(h, token, appId, operationId)).text).not.toContain(
          "super-secret-value",
        );
      }
      expect(settled.text).not.toContain("super-secret-value");
      expect(settled.hostedApp.envKeys).toEqual(["API_KEY"]);
    } finally {
      thirdGate.resolve();
      await h.close();
    }
  });

  /** Reserves the app's upload slot, optionally for a Home operation. */
  async function reserve(
    harness: Awaited<ReturnType<typeof createHarness>>,
    token: string,
    appId: string,
    hostedAppId: string,
    operationId?: string,
  ) {
    const response = await harness.control(hostedAppUploadPath(appId), {
      method: "POST",
      headers: controlHeaders(token),
      body: JSON.stringify({
        hostedAppId,
        sizeBytes: 1_024,
        ...(operationId ? { operationId } : {}),
      }),
    });
    const text = await response.text();
    return {
      status: response.status,
      text,
      uploadId:
        response.status === 200 ? (JSON.parse(text) as { uploadId: string }).uploadId : null,
    };
  }

  async function register(
    harness: Awaited<ReturnType<typeof createHarness>>,
    token: string,
    appId: string,
    kind: "static" | "server",
  ) {
    const response = await harness.control(hostedAppByAppIdPath(appId), {
      method: "PUT",
      headers: controlHeaders(token),
      body: JSON.stringify({ name: "Notes", kind }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { hostedApp: HostedAppSummary }).hostedApp.hostedAppId;
  }

  function cancelOperation(
    harness: Awaited<ReturnType<typeof createHarness>>,
    token: string,
    appId: string,
    operationId: string,
  ) {
    return harness.control(hostedAppCancelPath(appId), {
      method: "POST",
      headers: controlHeaders(token),
      body: JSON.stringify({ operationId }),
    });
  }

  it("fences an operation cancelled before the app's cloud record exists", async () => {
    const h = await createHarness();
    try {
      const { token } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([{ path: "index.html", content: Buffer.from("Hello") }]);
      const operationId = randomUUID();

      // Disconnect before register: the stop is terminal evidence even with no record yet.
      const stop = await cancelOperation(h, token, appId, operationId);
      expect(stop.status).toBe(200);
      expect(CancelHostedAppResponseSchema.parse(await stop.json())).toMatchObject({
        removed: true,
        hostedApp: null,
        operation: { operationId, state: "cancelled", terminal: true, live: false },
      });

      // The request still on its way registers the app and tries to deploy: it never starts.
      const metadata = {
        kind: "static" as const,
        appId,
        name: "Notes",
        sourceVersion: 1,
        sourceSha256: archive.sha256,
        operationId,
      };
      const late = await publish(h, token, metadata, archive.archive);
      expect(late.status).toBe(409);
      // A publisher that reserved without naming the operation is refused at deploy as well.
      const hostedAppId = await register(h, token, appId, "static");
      const legacy = await reserve(h, token, appId, hostedAppId);
      expect(legacy.status).toBe(200);
      await h.storage.put(`uploads/${hostedAppId}/${legacy.uploadId}.tar.gz`, archive.archive);
      const deploy = await deployAgain(h, token, metadata, {
        uploadId: legacy.uploadId!,
        hostedAppId,
      });
      expect(deploy.status).toBe(409);
      expect(await deploy.text()).toContain("This app publish was cancelled");
      expect((await summaryOf(h, token, appId)).hostedApp).toMatchObject({
        live: null,
        operation: null,
      });
      expect((await operationStatus(h, token, appId, operationId)).operation).toMatchObject({
        state: "cancelled",
        terminal: true,
        live: false,
      });
    } finally {
      await h.close();
    }
  });

  it("never lets a cancel naming one operation release another's upload", async () => {
    const h = await createHarness();
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([{ path: "index.html", content: Buffer.from("Two") }]);
      const hostedAppId = await register(h, token, appId, "static");
      const first = randomUUID();
      const second = randomUUID();

      const upload = await reserve(h, token, appId, hostedAppId, second);
      expect(upload.status).toBe(200);
      await h.storage.put(`uploads/${hostedAppId}/${upload.uploadId}.tar.gz`, archive.archive);
      expect((await cancelOperation(h, token, appId, first)).status).toBe(200);
      expect(await h.store.getRow(accountId, deploymentId, appId)).toMatchObject({
        uploadId: upload.uploadId,
      });
      // Another operation cannot take the reservation, nor deploy from it.
      expect((await reserve(h, token, appId, hostedAppId, randomUUID())).status).toBe(409);
      const metadata = {
        kind: "static" as const,
        appId,
        name: "Notes",
        sourceVersion: 1,
        sourceSha256: archive.sha256,
      };
      const stolen = await deployAgain(
        h,
        token,
        { ...metadata, operationId: randomUUID() },
        { uploadId: upload.uploadId!, hostedAppId },
      );
      expect(stolen.status).toBe(409);
      const deployed = await deployAgain(
        h,
        token,
        { ...metadata, operationId: second },
        { uploadId: upload.uploadId!, hostedAppId },
      );
      expect(deployed.status, await deployed.clone().text()).toBe(200);
      expect((await operationStatus(h, token, appId, second)).operation).toMatchObject({
        state: "succeeded",
        live: true,
      });

      // A cancel naming the operation the reservation was made for releases it.
      const third = randomUUID();
      expect((await reserve(h, token, appId, hostedAppId, third)).status).toBe(200);
      expect((await cancelOperation(h, token, appId, third)).status).toBe(200);
      expect(await h.store.getRow(accountId, deploymentId, appId)).toMatchObject({
        uploadId: null,
        uploadOperationId: null,
      });
    } finally {
      await h.close();
    }
  });

  it("lets a retry of an attempt in preparation leave the original's upload alone", async () => {
    const h = await createHarness();
    let release = () => {};
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([{ path: "index.html", content: Buffer.from("First") }]);
      const hostedAppId = await register(h, token, appId, "static");
      const operationId = randomUUID();
      const upload = await reserve(h, token, appId, hostedAppId, operationId);
      const staged = `uploads/${hostedAppId}/${upload.uploadId}.tar.gz`;
      await h.storage.put(staged, archive.archive);
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const get = h.storage.get.bind(h.storage);
      vi.spyOn(h.storage, "get").mockImplementation(async (key: string) => {
        if (key === staged) await gate;
        return get(key);
      });
      const metadata = {
        kind: "static" as const,
        appId,
        name: "Notes",
        sourceVersion: 1,
        sourceSha256: archive.sha256,
        operationId,
      };
      const named = { uploadId: upload.uploadId!, hostedAppId };
      const original = deployAgain(h, token, metadata, named);
      await vi.waitFor(async () =>
        expect((await operationStatus(h, token, appId, operationId)).operation?.state).toBe(
          "preparing",
        ),
      );

      // The publisher's retry of the same request is answered by the attempt in preparation.
      const retry = await deployAgain(h, token, metadata, named);
      expect(retry.status, await retry.clone().text()).toBe(200);
      expect(await h.store.getRow(accountId, deploymentId, appId)).toMatchObject({
        uploadId: upload.uploadId,
      });
      release();
      expect((await original).status).toBe(200);
      expect((await operationStatus(h, token, appId, operationId)).operation).toMatchObject({
        state: "succeeded",
        live: true,
      });

      // A replay naming another operation's upload neither releases nor deletes it.
      const next = randomUUID();
      const other = await reserve(h, token, appId, hostedAppId, next);
      const otherStaged = `uploads/${hostedAppId}/${other.uploadId}.tar.gz`;
      const v2 = createAppArchive([{ path: "index.html", content: Buffer.from("Second") }]);
      await h.storage.put(otherStaged, v2.archive);
      const misnamed = await deployAgain(h, token, metadata, {
        uploadId: other.uploadId!,
        hostedAppId,
      });
      expect(misnamed.status).toBe(200);
      expect(await get(otherStaged)).not.toBeNull();
      expect(await h.store.getRow(accountId, deploymentId, appId)).toMatchObject({
        uploadId: other.uploadId,
      });
      const shipped = await deployAgain(
        h,
        token,
        { ...metadata, sourceVersion: 2, sourceSha256: v2.sha256, operationId: next },
        { uploadId: other.uploadId!, hostedAppId },
      );
      expect(shipped.status, await shipped.clone().text()).toBe(200);
    } finally {
      release();
      await h.close();
    }
  });

  it("refuses a server archive that does not match its digest before queuing, live image or not", async () => {
    const h = await createHarness();
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const good = createAppArchive([{ path: "server.js", content: Buffer.from("// one") }]);
      const other = createAppArchive([{ path: "server.js", content: Buffer.from("// other") }]);
      const server = {
        kind: "server" as const,
        appId,
        name: "Server",
        sourceVersion: 1,
        sourceSha256: good.sha256,
        startCommand: "node server.js",
      };
      const mismatched = await publishNext(h, token, server, other.archive);
      expect(mismatched.status).toBe(400);
      expect(await mismatched.text()).toContain("does not match the version this publish names");
      expect((await publishNext(h, token, server, good.archive)).status).toBe(200);
      await h.worker.idle();
      const builds = h.builder.builds.length;
      const live = (await h.store.getRow(accountId, deploymentId, appId))!;
      expect(live.liveImageRef).not.toBeNull();

      // Naming the live digest would reuse its image: other bytes are still refused, not stored.
      const reuse = await publishNext(
        h,
        token,
        { ...server, sourceVersion: 2, operationId: randomUUID() },
        other.archive,
      );
      expect(reuse.status).toBe(400);
      await h.worker.idle();
      expect(h.builder.builds).toHaveLength(builds);
      expect(await h.store.getRow(accountId, deploymentId, appId)).toMatchObject({
        liveVersion: 1,
        sourceArchiveKey: live.sourceArchiveKey,
      });
      const invalid = await publishNext(
        h,
        token,
        { ...server, sourceVersion: 3 },
        Buffer.from("not an archive"),
      );
      expect(invalid.status).toBe(400);
      expect(await invalid.text()).toContain("Server app archive is invalid");
    } finally {
      await h.close();
    }
  });

  it("replays an operation only for exactly the same request, and refuses a cancelled one alike", async () => {
    let releaseBuild = () => {};
    let gate = Promise.resolve();
    const h = await createHarness({
      onBuild: async ({ signal }) => {
        await new Promise<void>((resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          void gate.then(resolve);
        });
      },
    });
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([{ path: "server.js", content: Buffer.from("// one") }]);
      const server = {
        kind: "server" as const,
        appId,
        name: "Server",
        sourceVersion: 1,
        sourceSha256: archive.sha256,
        startCommand: "node server.js",
        persistentData: false,
        env: { B: "two", A: "one" },
        operationId: randomUUID(),
      };
      const first = await publishAttempt(h, token, server, archive.archive);
      expect(first.response.status).toBe(200);
      await h.worker.idle();
      const named = { uploadId: first.uploadId!, hostedAppId: first.hostedAppId };

      // The same request, env in another order, is the same attempt.
      const same = await deployAgain(h, token, { ...server, env: { A: "one", B: "two" } }, named);
      expect(same.status, await same.clone().text()).toBe(200);
      // Another env value, or another data choice, is another request under the same name.
      for (const changed of [
        { ...server, env: { A: "one", B: "changed" } },
        { ...server, env: { A: "one" } },
        { ...server, persistentData: true },
      ]) {
        const refused = await deployAgain(h, token, changed, named);
        expect(refused.status).toBe(409);
        expect(await refused.text()).toContain("already sent different contents");
      }
      // The keyed request digest never holds an env value.
      const recorded = await db.database
        .selectFrom("publishedAppDeploys")
        .select("requestDigest")
        .where("operationId", "=", server.operationId)
        .executeTakeFirstOrThrow();
      expect(recorded.requestDigest).toMatch(/^[0-9a-f]{64}$/);

      // A publisher that crashed after reserving retries at once for the same operation.
      const retried = randomUUID();
      const hostedAppId = first.hostedAppId;
      const crashed = await reserve(h, token, appId, hostedAppId, retried);
      const again = await reserve(h, token, appId, hostedAppId, retried);
      expect(again.status).toBe(200);
      expect(again.uploadId).not.toBe(crashed.uploadId);
      expect(await h.store.getRow(accountId, deploymentId, appId)).toMatchObject({
        uploadId: again.uploadId,
        uploadOperationId: retried,
      });
      expect((await cancelOperation(h, token, appId, retried)).status).toBe(200);

      // Cancelled after arrival, mid-build: a replay is refused just as one fenced before arrival.
      gate = new Promise<void>((resolve) => {
        releaseBuild = resolve;
      });
      const v2 = createAppArchive([{ path: "server.js", content: Buffer.from("// two") }]);
      const building = {
        ...server,
        sourceVersion: 2,
        sourceSha256: v2.sha256,
        operationId: randomUUID(),
      };
      const started = await publishAttempt(h, token, building, v2.archive);
      expect(started.response.status).toBe(200);
      await vi.waitFor(async () =>
        expect(
          (await operationStatus(h, token, appId, building.operationId)).operation?.state,
        ).toBe("building"),
      );
      expect((await cancelOperation(h, token, appId, building.operationId)).status).toBe(200);
      await h.worker.idle();
      releaseBuild();
      await vi.waitFor(async () =>
        expect(
          (await operationStatus(h, token, appId, building.operationId)).operation?.state,
        ).toBe("cancelled"),
      );
      const afterArrival = await deployAgain(h, token, building, {
        uploadId: started.uploadId!,
        hostedAppId,
      });
      const beforeArrival = await deployAgain(
        h,
        token,
        { ...building, operationId: retried },
        { uploadId: started.uploadId!, hostedAppId },
      );
      expect([afterArrival.status, beforeArrival.status]).toEqual([409, 409]);
      expect(await afterArrival.json()).toEqual(await beforeArrival.json());
    } finally {
      releaseBuild();
      await h.close();
    }
  });

  it("rolls back a retained static bundle without another upload and rejects stale selections", async () => {
    const h = await createHarness();
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const page = { kind: "static" as const, appId, name: "Notes" };
      const one = createAppArchive([{ path: "index.html", content: Buffer.from("One") }]);
      const two = createAppArchive([{ path: "index.html", content: Buffer.from("Two") }]);
      const metadata = { ...page, sourceVersion: 1, sourceSha256: one.sha256 };
      expect((await publishNext(h, token, metadata, one.archive)).status).toBe(200);
      const original = await h.store.getRow(accountId, deploymentId, appId);
      expect(
        (
          await publishNext(
            h,
            token,
            { ...page, sourceVersion: 2, sourceSha256: two.sha256 },
            two.archive,
          )
        ).status,
      ).toBe(200);
      const { hostedApp } = await summaryOf(h, token, appId);
      const { current, previous } = hostedApp.releases!;
      expect(previous?.id).toBe(original?.liveDeployId);
      await h.worker.reconcileOnce();
      const activate = (operationId: string) =>
        h.control(hostedAppDeployPath(appId), {
          method: "POST",
          headers: controlHeaders(token),
          body: JSON.stringify({
            metadata: {
              ...metadata,
              operationId,
              expectedHostedAppId: hostedApp.hostedAppId,
              reuse: { id: previous!.id, expectedCurrentId: current!.id },
            },
          }),
        });
      const op = randomUUID();
      expect((await activate(op)).status).toBe(200);
      expect((await activate(op)).status).toBe(200);
      expect((await activate(randomUUID())).status).toBe(409);
      await h.worker.reconcileOnce();
      const live = await h.store.getRow(accountId, deploymentId, appId);
      expect(live?.liveStaticPrefix).toBe(original?.liveStaticPrefix);
      expect(live?.previousDeployId).toBe(current?.id);
      expect((await operationStatus(h, token, appId, op)).operation?.live).toBe(true);
      expect((await h.storage.open(`${live?.liveStaticPrefix}index.html`, "HEAD"))?.ok).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("reports live only for the exact release links serve", async () => {
    const h = await createHarness();
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const v1 = createAppArchive([{ path: "index.html", content: Buffer.from("One") }]);
      const v2 = createAppArchive([{ path: "index.html", content: Buffer.from("Two") }]);
      const page = { kind: "static" as const, appId, name: "Notes" };
      const ops = [randomUUID(), randomUUID(), randomUUID()] as const;
      // All at one instant: the clock never orders them.
      const sent = [
        { ...page, sourceVersion: 1, sourceSha256: v1.sha256, operationId: ops[0] },
        { ...page, sourceVersion: 2, sourceSha256: v2.sha256, operationId: ops[1] },
        { ...page, sourceVersion: 1, sourceSha256: v1.sha256, operationId: ops[2] },
      ];
      const lives = async () =>
        Promise.all(
          ops.map(async (op) => (await operationStatus(h, token, appId, op)).operation?.live),
        );
      expect((await publish(h, token, sent[0]!, v1.archive)).status).toBe(200);
      expect((await publish(h, token, sent[1]!, v2.archive)).status).toBe(200);
      expect(await lives()).toEqual([false, true, undefined]);
      // A rollback names version 1 again: only the rollback serves it.
      expect((await publish(h, token, sent[2]!, v1.archive)).status).toBe(200);
      expect(await lives()).toEqual([false, false, true]);
      expect((await summaryOf(h, token, appId)).hostedApp.live).toMatchObject({
        sourceVersion: 1,
        operationId: ops[2],
      });

      // An archived app serves no release.
      const app = (await h.store.getRow(accountId, deploymentId, appId))!;
      await db.database
        .updateTable("publishedApps")
        .set({ status: "archived", archivedAt: h.nowRef.current })
        .where("id", "=", app.id)
        .execute();
      expect(await lives()).toEqual([false, false, false]);
    } finally {
      await h.close();
    }
  });

  it("proxies server apps, preserves persistent data when archived, and reports unmatched runtimes without destroying their disks", async () => {
    const nowRef = { current: new Date() };
    const h = await createHarness({ nowRef });
    try {
      const started = nowRef.current;
      const deploy = h.runtime.deploy.bind(h.runtime);
      vi.spyOn(h.runtime, "deploy").mockImplementationOnce(async (input) => {
        nowRef.current = new Date(started.getTime() + 5_000);
        return deploy(input);
      });
      const { token } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([
        { path: "server.js", content: new TextEncoder().encode("console.log('ok');") },
      ]);

      const deployRes = await publish(
        h,
        token,
        {
          kind: "server",
          appId,
          name: "Server App",
          sourceVersion: 1,
          sourceSha256: archive.sha256,
          startCommand: "node server.js",
          persistentData: true,
          env: { API_KEY: "super-secret" },
        },
        archive.archive,
      );
      expect(deployRes.status).toBe(200);
      await h.worker.idle();

      const getRes = await h.control(hostedAppByAppIdPath(appId), {
        headers: { host: "publish.opensteerapp.test", authorization: `Bearer ${token}` },
      });
      const { hostedApp } = (await getRes.json()) as { hostedApp: HostedAppSummary };
      expect(hostedApp.status).toBe("live");
      expect(hostedApp.persistentData).toBe(true);
      expect(hostedApp.envKeys).toEqual(["API_KEY"]);
      expect(h.runtime.deployments.size).toBe(1);
      const logs = vi.spyOn(h.runtime, "getLogs");
      expect(
        (await h.control(hostedAppLogsPath(appId), { headers: controlHeaders(token) })).status,
      ).toBe(200);
      expect(logs).toHaveBeenCalledWith(expect.objectContaining({ since: started }));

      // Grant link and verify Edge proxies to upstream injecting X-Opensteer-Edge-Auth,
      // stripping share cookie, and filtering parent-domain Set-Cookie!
      const accessId = randomUUID();
      const grantRes = await h.control(hostedAppAccessGrantPath(appId), {
        method: "POST",
        headers: {
          host: "publish.opensteerapp.test",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ accessId }),
      });
      const { access } = (await grantRes.json()) as { access: { link: string } };
      const linkUrl = new URL(access.link);
      const redeem = await edgeRequest(h.port, `${linkUrl.pathname}${linkUrl.search}`, {
        host: `${hostedApp.appKey}.${hostedAppsDomain}`,
      });
      expect(redeem.status).toBe(303);
      const rawSetCookie = redeem.headers["set-cookie"]?.[0] ?? "";
      const cookie = rawSetCookie.split(";")[0]!;

      const proxied = await edgeRequest(h.port, "/hello", {
        host: `${hostedApp.appKey}.${hostedAppsDomain}`,
        cookie,
      });
      expect(proxied.status).toBe(200);
      expect(proxied.body).toBe("upstream:/hello");
      expect(lastUpstreamEdgeHeader).toBeTruthy();
      expect(lastUpstreamCookieHeader).toBeUndefined();
      const setCookies = Array.isArray(proxied.headers["set-cookie"])
        ? proxied.headers["set-cookie"]
        : proxied.headers["set-cookie"]
          ? [proxied.headers["set-cookie"]]
          : [];
      expect(setCookies.some((c) => c.includes("app_session=ok"))).toBe(true);
      expect(setCookies.some((c) => c.includes("evil=1"))).toBe(false);

      // Flush batched visits so last_visited_at is recorded.
      await h.server.gateway!.flushVisits();

      // A shared app remains wakeable by the same visitor even after months of inactivity.
      nowRef.current = new Date(nowRef.current.getTime() + 180 * 86_400_000);
      const buildsBefore = h.builder.builds.length;
      await h.worker.reconcileOnce();
      expect(h.runtime.deployments.size).toBe(1);
      expect(h.runtime.deletedVolumes).toHaveLength(0);
      expect((await h.store.getSummaryById(hostedApp.hostedAppId))?.persistentData).toBe(true);
      const revisit = await edgeRequest(h.port, "/", {
        host: `${hostedApp.appKey}.${hostedAppsDomain}`,
        cookie,
      });
      expect(revisit.status).toBe(200);
      expect(h.builder.builds.length).toBe(buildsBefore);

      const republished = await publish(
        h,
        token,
        {
          kind: "server",
          appId,
          name: "Server App",
          sourceVersion: 2,
          sourceSha256: archive.sha256,
          startCommand: "node server.js",
          persistentData: false,
        },
        archive.archive,
      );
      expect(republished.status, await republished.text()).toBe(200);
      await h.worker.idle();
      expect(h.runtime.deletedVolumes).toHaveLength(0);
      expect(
        (
          await edgeRequest(h.port, "/", {
            host: `${hostedApp.appKey}.${hostedAppsDomain}`,
            cookie,
          })
        ).status,
      ).toBe(200);

      const madePrivate = await h.control(hostedAppAccessRevokePath(appId), {
        method: "POST",
        headers: {
          host: "publish.opensteerapp.test",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(madePrivate.status).toBe(200);
      const { hostedApp: privateApp } = (await madePrivate.json()) as {
        hostedApp: HostedAppSummary;
      };
      const deadline = nowRef.current.getTime() + 7 * 86_400_000;
      expect(privateApp.status).toBe("unshared");
      expect(privateApp.cleanupAt).toBe(new Date(deadline).toISOString());
      nowRef.current = new Date(deadline - 1);
      expect((await h.worker.reconcileOnce()).tornDownUnshared).toBe(0);
      nowRef.current = new Date(deadline);
      expect((await h.worker.reconcileOnce()).tornDownUnshared).toBe(1);
      expect(h.runtime.deployments.size).toBe(0);

      // A restored database can temporarily omit a real hosted app.
      h.runtime.deployments.set("os-app-v2-orphaned1234567890", {
        input: null as never,
        imageRef: "x",
        machineId: "mach_orphan",
        volumeId: null,
        upstreamUrl: "http://127.0.0.1:1",
        logs: "",
        createdAt: new Date(nowRef.current.getTime() - 10 * 60 * 1_000),
      });
      const sweep = await h.worker.reconcileOnce();
      expect(sweep.unreferencedApps).toEqual(["os-app-v2-orphaned1234567890"]);
      expect(h.runtime.deployments.has("os-app-v2-orphaned1234567890")).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("cancels an active build and fences Account deletion against existing publish tokens", async () => {
    let releaseBuild!: () => void;
    let buildStarted!: () => void;
    const buildStartedPromise = new Promise<void>((r) => {
      buildStarted = r;
    });
    const buildGate = new Promise<void>((r) => {
      releaseBuild = r;
    });

    const h = await createHarness({
      onBuild: async ({ signal }) => {
        buildStarted();
        await new Promise<void>((resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error("aborted"));
            return;
          }
          const onAbort = () => reject(new Error("aborted"));
          signal?.addEventListener("abort", onAbort, { once: true });
          void buildGate.then(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      },
    });
    try {
      const { token, accountId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([
        { path: "server.js", content: new TextEncoder().encode("console.log('a');") },
      ]);

      const deployed = await publish(
        h,
        token,
        {
          kind: "server",
          appId,
          name: "Cancel Me",
          sourceVersion: 1,
          sourceSha256: archive.sha256,
          startCommand: "node server.js",
        },
        archive.archive,
      );
      expect(deployed.status, await deployed.text()).toBe(200);
      await withTimeout(buildStartedPromise, 5_000, {
        timeoutError: () => new Error("Worker did not start the build"),
      });

      // Cancel mid-build with removeIfNeverLive=true!
      const cancelRes = await h.control(hostedAppCancelPath(appId), {
        method: "POST",
        headers: {
          host: "publish.opensteerapp.test",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ removeIfNeverLive: true }),
      });
      expect(cancelRes.status).toBe(200);
      await h.worker.idle();

      // Cloud record and Fly resources are completely gone!
      const afterCancel = await h.control(hostedAppByAppIdPath(appId), {
        headers: { host: "publish.opensteerapp.test", authorization: `Bearer ${token}` },
      });
      expect(afterCancel.status).toBe(404);
      expect(h.runtime.deployments.size).toBe(0);

      // The Account deletion hook removes apps only with the Account's own short token for that
      // exact account: never a Host's publish token, another account's, another issuer's, or a
      // long-lived one.
      const otherAccount = ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`);
      for (const authorization of [
        "Bearer wrong",
        `Bearer ${token}`,
        `Bearer ${await internalToken(otherAccount)}`,
        `Bearer ${await internalToken(accountId, { issuer: "https://elsewhere.test" })}`,
        `Bearer ${await internalToken(accountId, { ttl: 3_600 })}`,
      ]) {
        const badDel = await h.control(hostedAppInternalAccountDeletePath(accountId), {
          method: "DELETE",
          headers: { host: "publish.opensteerapp.test", authorization },
        });
        expect(badDel.status).toBe(401);
      }

      const okDel = await h.control(hostedAppInternalAccountDeletePath(accountId), {
        method: "DELETE",
        headers: {
          host: "publish.opensteerapp.test",
          authorization: `Bearer ${await internalToken(accountId)}`,
        },
      });
      expect(okDel.status).toBe(200);
      const stale = await h.control(hostedAppByAppIdPath(appId), {
        method: "PUT",
        headers: {
          host: "publish.opensteerapp.test",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "Deleted Account", kind: "static" }),
      });
      expect(stale.status).toBe(401);
      releaseBuild();
    } finally {
      await h.close();
    }
  });

  it("immediately destroys Fly VM on failed first deploy while keeping build/runtime logs readable", async () => {
    const h = await createHarness({ answers: () => false });
    try {
      const { token } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const destroy = h.runtime.destroy.bind(h.runtime);
      vi.spyOn(h.runtime, "destroy").mockImplementationOnce(async (resources) => {
        const recorded = await db.database
          .selectFrom("publishedAppDeploys")
          .select("buildLogs")
          .executeTakeFirstOrThrow();
        expect(recorded.buildLogs).toContain("started node server.js");
        await destroy(resources);
      });
      const archive = createAppArchive([
        { path: "server.js", content: new TextEncoder().encode("process.exit(1);") },
      ]);
      const deployed = await publish(
        h,
        token,
        {
          kind: "server",
          appId,
          name: "Broken First Deploy",
          sourceVersion: 1,
          sourceSha256: archive.sha256,
          startCommand: "node server.js",
        },
        archive.archive,
      );
      await h.worker.idle();

      expect(deployed.status, await deployed.text()).toBe(200);

      // Failed first deploy destroyed Fly VM immediately ($0 leak)!
      expect(h.runtime.deployments.size).toBe(0);
      expect(h.runtime.destroyedApps.length).toBe(1);

      // Failure & logs are still preserved in Postgres for Fix / Logs!
      const logsRes = await h.control(hostedAppLogsPath(appId), {
        headers: { host: "publish.opensteerapp.test", authorization: `Bearer ${token}` },
      });
      expect(logsRes.status).toBe(200);
      const logsPayload = (await logsRes.json()) as { logs: string };
      expect(logsPayload.logs).toContain("Last deploy failed while checking");
      expect(logsPayload.logs).toContain("started node server.js");
    } finally {
      await h.close();
    }
  });

  it.each([
    { persistentData: true, outcome: "cancelled" },
    { persistentData: false, outcome: "cancelled" },
    { persistentData: true, outcome: "failed" },
  ])(
    "keeps the committed release after a $outcome promotion (persistentData=$persistentData)",
    async ({ persistentData, outcome }) => {
      const h = await createHarness();
      try {
        const { token, accountId, deploymentId } = await makeToken();
        const appId = AppIdSchema.parse(`app_${randomUUID()}`);
        const archive = createAppArchive([
          { path: "server.js", content: Buffer.from("// server") },
        ]);
        const metadata = {
          kind: "server" as const,
          appId,
          name: "Release",
          sourceVersion: 1,
          sourceSha256: archive.sha256,
          startCommand: "node server.js",
          persistentData: true,
        };
        expect((await publish(h, token, metadata, archive.archive)).status).toBe(200);
        await h.worker.idle();
        const original = await h.store.getRow(accountId, deploymentId, appId);
        expect(original?.liveVersion).toBe(1);
        const runtimeName = original!.flyAppName!;
        const destroyMachine = vi.spyOn(h.runtime, "destroyMachine");
        const commit = h.store.markServerDeploySucceeded.bind(h.store);
        vi.spyOn(h.store, "markServerDeploySucceeded").mockImplementationOnce(async (input) => {
          expect(h.runtime.deployments.get(runtimeName)?.imageRef).toBe(input.imageRef);
          expect(input.imageRef).not.toBe(original?.liveImageRef);
          const serving = await h.store.getRow(accountId, deploymentId, appId);
          expect(serving?.flyMachineId).toBe(original?.flyMachineId);
          expect(serving?.flyVolumeId).toBe(original?.flyVolumeId);
          if (persistentData) {
            expect(input.flyMachineId).toBe(original?.flyMachineId);
          } else {
            expect(input.flyMachineId).not.toBe(original?.flyMachineId);
            expect(input.flyVolumeId).toBeNull();
          }

          if (outcome === "failed") throw new Error("commit interrupted");
          const cancelled = await h.control(hostedAppCancelPath(appId), {
            method: "POST",
            headers: {
              host: "publish.opensteerapp.test",
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: "{}",
          });
          expect(cancelled.status).toBe(200);
          return commit(input);
        });
        h.nowRef.current = new Date(h.nowRef.current.getTime() + 1);
        const replacing = await publish(
          h,
          token,
          {
            ...metadata,
            sourceVersion: 2,
            startCommand: "node replacement.js",
            persistentData,
          },
          archive.archive,
        );
        expect(replacing.status).toBe(200);
        await h.worker.idle();
        expect(await h.store.getLatestDeploy(original!.id)).toMatchObject({
          status: outcome,
          ...(outcome === "failed"
            ? { errorMessage: expect.stringContaining("commit interrupted") }
            : {}),
        });
        expect(h.runtime.deployments.get(runtimeName)).toMatchObject({
          imageRef: original?.liveImageRef,
          volumeId: original?.flyVolumeId,
        });
        expect((await h.store.getRow(accountId, deploymentId, appId))?.liveVersion).toBe(1);
        expect(h.runtime.deletedVolumes).toEqual([]);
        expect(destroyMachine).toHaveBeenCalledTimes(persistentData ? 0 : 1);
        expect(destroyMachine).not.toHaveBeenCalledWith(runtimeName, original?.flyMachineId);

        if (!persistentData) {
          h.nowRef.current = new Date(h.nowRef.current.getTime() + 1);
          expect(
            (
              await publish(
                h,
                token,
                { ...metadata, sourceVersion: 3, persistentData },
                archive.archive,
              )
            ).status,
          ).toBe(200);
          await h.worker.idle();
          expect(await h.store.getRow(accountId, deploymentId, appId)).toMatchObject({
            liveVersion: 3,
            persistentData: false,
            flyVolumeId: original?.flyVolumeId,
          });
          expect(destroyMachine).toHaveBeenCalledWith(runtimeName, original?.flyMachineId);
          expect(h.runtime.deletedVolumes).toEqual([]);
        }
      } finally {
        await h.close();
      }
    },
  );

  it("closes an interrupted runtime after its lease expires and preserves committed data", async () => {
    const h = await createHarness({ startWorker: false });
    try {
      const { token, accountId, deploymentId } = await makeToken();
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const archive = createAppArchive([{ path: "server.js", content: Buffer.from("// server") }]);
      const metadata = {
        kind: "server" as const,
        appId,
        name: "Release",
        sourceVersion: 1,
        sourceSha256: archive.sha256,
        startCommand: "node server.js",
        persistentData: true,
      };
      expect((await publish(h, token, metadata, archive.archive)).status).toBe(200);
      await h.worker.pump();
      await h.worker.idle();
      const original = await h.store.getRow(accountId, deploymentId, appId);
      expect(original?.flyVolumeId).toBeTruthy();

      h.nowRef.current = new Date(h.nowRef.current.getTime() + 1);
      expect(
        (await publish(h, token, { ...metadata, sourceVersion: 2 }, archive.archive)).status,
      ).toBe(200);
      const claimed = await h.store.claimNextQueuedDeploy("interrupted-worker");
      expect(claimed).toBeTruthy();
      const deployId = claimed!.deploy.id;
      expect(await h.store.setDeployStage(deployId, "interrupted-worker", "checking")).toBe(true);
      h.nowRef.current = new Date(h.nowRef.current.getTime() + deployLeaseTtlMs);
      expect((await h.store.renewDeployLease(deployId, "interrupted-worker")).held).toBe(false);
      expect(await h.store.setDeployStage(deployId, "interrupted-worker", "starting")).toBe(false);

      expect((await h.worker.reconcileOnce()).reclaimedDeploys).toBe(1);
      expect(await h.store.getLatestDeploy(original!.id)).toMatchObject({
        status: "failed",
        errorStage: "checking",
      });
      expect(await h.store.getRow(accountId, deploymentId, appId)).toMatchObject({
        status: "archived",
        flyMachineId: null,
        flyUpstreamUrl: null,
        flyVolumeId: original?.flyVolumeId,
      });
      expect(h.runtime.deployments.size).toBe(0);
      expect(h.runtime.deletedVolumes).toEqual([]);

      const draftId = AppIdSchema.parse(`app_${randomUUID()}`);
      expect(
        (await publish(h, token, { ...metadata, appId: draftId }, archive.archive)).status,
      ).toBe(200);
      const draft = await h.store.claimNextQueuedDeploy("interrupted-worker");
      expect(draft?.app.appId).toBe(draftId);
      const cancel = await h.control(hostedAppCancelPath(draftId), {
        method: "POST",
        headers: {
          host: "publish.opensteerapp.test",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ removeIfNeverLive: true }),
      });
      expect(cancel.status).toBe(200);
      h.nowRef.current = new Date(h.nowRef.current.getTime() + deployLeaseTtlMs);
      expect((await h.worker.reconcileOnce()).reclaimedDeploys).toBe(1);
      expect(await h.store.getRow(accountId, deploymentId, draftId)).toBeNull();
      expect(await h.storage.get(draft!.deploy.archiveKey!)).toBeNull();
    } finally {
      await h.close();
    }
  });
});
