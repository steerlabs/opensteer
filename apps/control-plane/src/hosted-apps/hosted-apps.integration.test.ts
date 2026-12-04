import {
  AppIdSchema,
  DeploymentIdSchema,
  HostInstanceIdSchema,
  HostKeyFingerprintSchema,
} from "@opensteer/core";
import {
  ControlPlaneAccountIdSchema,
  encodeHostedAppDeployBody,
  hostedAppCapabilitiesPath,
  hostedAppDeployContentType,
  hostedAppDeployPath,
  hostedAppShareQueryParam,
  normalizePortableStartCommand,
  type HostedAppSummary,
} from "@opensteer/control-plane-protocol";
import { createAppArchive, extractAppArchive } from "@opensteer/shared/appArchive";
import Fastify, { type FastifyInstance } from "fastify";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { Kysely } from "kysely";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createControlPlaneDatabase } from "../database/database.js";
import { migrateControlPlaneToLatest } from "../database/migrations.js";
import type { ControlPlaneDatabaseSchema } from "../database/schema.js";
import type { HostAuthority } from "../database/store.js";
import { MemoryHostedAppBuilder } from "./builder.js";
import { HostedAppSecretCipher } from "./cipher.js";
import {
  HostedAppDeployError,
  type HostedAppDeployRuntimeInput,
  type HostedAppRuntime,
} from "./fly-runtime.js";
import { HostedAppsGateway } from "./gateway.js";
import { registerHostedAppRoutes } from "./routes.js";
import { HostedAppsService } from "./service.js";
import { HostedAppsStore } from "./store.js";

const execFileAsync = promisify(execFile);
const databaseUrl = process.env.OPENSTEER_CONTROL_PLANE_TEST_DATABASE_URL;
// Skipped when no PostgreSQL test database URL is configured in the environment.
const integration = databaseUrl ? describe : describe.skip;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const proxySourceDir = path.resolve(__dirname, "../../hosted-app-proxy");

async function allocateFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Could not allocate loopback port"));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

/**
 * Real-process test runtime that runs the actual compiled Go `opensteer-app-proxy`
 * binary wrapping an extracted app archive (like the user's local Python stdlib
 * `127.0.0.1:$PORT` server) with a real persistent `./data` volume directory.
 */
class LocalGoProxyHostedAppRuntime implements HostedAppRuntime {
  readonly #proxyBinaryPath: string;
  readonly #archivesByImage = new Map<string, Uint8Array>();
  readonly #processes = new Map<
    string,
    {
      child: ChildProcess;
      workDir: string;
      volumeDir: string | null;
      publicPort: number;
      logs: string;
    }
  >();

  constructor(proxyBinaryPath: string) {
    this.#proxyBinaryPath = proxyBinaryPath;
  }

  registerArchive(imageRef: string, archive: Uint8Array): void {
    this.#archivesByImage.set(imageRef, archive);
  }

  /** Like the Fly runtime: the app must answer, or the live image is put back. */
  async deploy(input: HostedAppDeployRuntimeInput): Promise<{
    runtimeAppName: string;
    runtimeMachineId: string;
    runtimeVolumeId: string | null;
    upstreamUrl: string;
  }> {
    let failure: HostedAppDeployError;
    try {
      const deployed = await this.#start(input);
      await input.onStage?.("checking");
      if (await this.#answers(deployed.upstreamUrl, input.edgeSecret)) return deployed;
      failure = new HostedAppDeployError(
        "checking",
        "The app did not answer requests (HTTP 502).",
        false,
      );
    } catch {
      failure = new HostedAppDeployError("starting", "The cloud machine did not start.", false);
    }
    if (input.rollback) {
      await this.#start({
        ...input,
        imageRef: input.rollback.imageRef,
        env: input.rollback.env,
        persistentData: input.rollback.persistentData,
      });
    }
    throw failure;
  }

  async #answers(upstreamUrl: string, edgeSecret: string): Promise<boolean> {
    return vi
      .waitFor(
        async () => {
          const response = await fetch(`${upstreamUrl}/`, {
            headers: { "x-opensteer-edge-auth": edgeSecret },
          });
          await response.body?.cancel();
          if (response.status >= 502 && response.status <= 504) throw new Error("No answer yet");
          return true;
        },
        { timeout: 3_000, interval: 50 },
      )
      .catch(() => false);
  }

  async #start(input: HostedAppDeployRuntimeInput) {
    const appName = input.existingRuntimeAppName ?? `os-app-${input.appKey}`;
    const existing = this.#processes.get(appName);
    let volumeDir = existing?.volumeDir ?? null;
    if (existing) {
      await this.#killProcess(existing.child);
      await rm(existing.workDir, { recursive: true, force: true }).catch(() => undefined);
    }

    const workDir = await mkdtemp(path.join(tmpdir(), `os-hosted-app-${input.appKey}-`));
    if (input.persistentData && !volumeDir) {
      volumeDir = await mkdtemp(path.join(tmpdir(), `os-hosted-vol-${input.appKey}-`));
    }

    const archive = this.#archivesByImage.get(input.imageRef);
    if (!archive) throw new Error(`Missing archive for image ${input.imageRef}`);
    for (const entry of extractAppArchive(archive)) {
      const target = path.join(workDir, entry.path);
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, entry.content, { mode: entry.mode ?? 0o644 });
    }

    // Like a Fly app's address, the public port stays the same across deploys of one app.
    const publicPort = existing?.publicPort ?? (await allocateFreePort());
    const appPort = await allocateFreePort();
    const startCommand = normalizePortableStartCommand(input.startCommand);

    const child = spawn(this.#proxyBinaryPath, ["--", "/bin/sh", "-c", startCommand], {
      cwd: workDir,
      env: {
        ...process.env,
        ...input.env,
        OPENSTEER_PUBLIC_BIND: "127.0.0.1",
        OPENSTEER_PUBLIC_PORT: String(publicPort),
        OPENSTEER_APP_PORT: String(appPort),
        OPENSTEER_EDGE_SECRET: input.edgeSecret,
        ...(volumeDir ? { OPENSTEER_DATA_DIR: volumeDir } : {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const record = {
      child,
      workDir,
      volumeDir,
      publicPort,
      logs: "",
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      record.logs += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      record.logs += chunk.toString("utf8");
    });
    this.#processes.set(appName, record);

    // Wait until the Go proxy is accepting TCP connections.
    await vi.waitFor(
      () =>
        new Promise<void>((resolve, reject) => {
          const socket = net.connect(publicPort, "127.0.0.1", () => {
            socket.end();
            resolve();
          });
          socket.once("error", reject);
        }),
      { timeout: 5_000, interval: 50 },
    );

    return {
      runtimeAppName: appName,
      runtimeMachineId: input.existingMachineId ?? `mach_${input.appKey.slice(0, 12)}`,
      runtimeVolumeId: volumeDir
        ? (input.existingVolumeId ?? `vol_${input.appKey.slice(0, 12)}`)
        : null,
      upstreamUrl: `http://127.0.0.1:${publicPort}`,
    };
  }

  async destroy(deployment: { readonly runtimeAppName: string }) {
    const entry = this.#processes.get(deployment.runtimeAppName);
    if (!entry) return;
    this.#processes.delete(deployment.runtimeAppName);
    await this.#killProcess(entry.child);
    await rm(entry.workDir, { recursive: true, force: true }).catch(() => undefined);
    if (entry.volumeDir) {
      await rm(entry.volumeDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async getLogs(deployment: { readonly runtimeAppName: string }) {
    const entry = this.#processes.get(deployment.runtimeAppName);
    return { logs: entry?.logs ?? "", truncated: false };
  }

  async closeAll(): Promise<void> {
    for (const appName of this.#processes.keys()) {
      await this.destroy({ runtimeAppName: appName });
    }
  }

  async #killProcess(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.killed) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 2_000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }
}

integration(
  "Hosted server apps end-to-end (Control Plane + Go proxy + Python 127.0.0.1 server)",
  () => {
    const databaseName = `opensteer_cp_hosted_apps_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
    const hostedAppsDomain = "apps.opensteer.test";
    let maintenance: Pool;
    let database: Kysely<ControlPlaneDatabaseSchema>;
    let buildDir: string;
    let proxyBinaryPath: string;
    let runtime: LocalGoProxyHostedAppRuntime;
    let server: FastifyInstance;
    let listenPort: number;
    let authority: HostAuthority;
    let ownerAccountId: ReturnType<typeof ControlPlaneAccountIdSchema.parse>;
    let service: HostedAppsService;
    /** Holds builds while a test looks at an app mid-deploy. */
    let buildGate: Promise<void> = Promise.resolve();
    let memoryBuilder: MemoryHostedAppBuilder;

    function urlForDatabase(name: string): string {
      const url = new URL(databaseUrl ?? "postgres://unconfigured");
      url.pathname = `/${name}`;
      return url.toString();
    }

    beforeAll(async () => {
      // Compile the real Go opensteer-app-proxy binary once for this test suite.
      buildDir = await mkdtemp(path.join(tmpdir(), "opensteer-proxy-bin-"));
      proxyBinaryPath = path.join(buildDir, "opensteer-app-proxy");
      await execFileAsync("go", ["build", "-o", proxyBinaryPath, "."], { cwd: proxySourceDir });

      maintenance = new Pool({ connectionString: urlForDatabase("postgres") });
      await maintenance.query(`drop database if exists ${databaseName}`);
      await maintenance.query(`create database ${databaseName}`);
      database = createControlPlaneDatabase({
        connectionString: urlForDatabase(databaseName),
        maxConnections: 4,
      });
      await migrateControlPlaneToLatest(database);

      ownerAccountId = ControlPlaneAccountIdSchema.parse(`acct_${randomUUID()}`);
      const deploymentId = DeploymentIdSchema.parse(`dep_${randomUUID()}`);
      const hostInstanceId = HostInstanceIdSchema.parse(`hst_${randomUUID()}`);
      await database
        .insertInto("users")
        .values({
          id: ownerAccountId,
          email: "hosted-test@example.test",
          emailVerified: true,
          displayName: "Hosted Tester",
          image: null,
          deletionAttemptId: null,
          deletionFencedUntil: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .execute();
      await database
        .insertInto("deployments")
        .values({
          id: deploymentId,
          ownerAccountId,
          name: "My Mac",
          reachability: "routed",
          activeHostInstanceId: hostInstanceId,
          hostKeyFingerprint: HostKeyFingerprintSchema.parse(`sha256:${"a".repeat(43)}`),
          canonicalOrigin: "http://127.0.0.1:4141",
          lifecycle: "active",
          oidcClientId: null,
          authorityEnvelope: null,
          accountLink: JSON.stringify({
            issuer: "https://account.opensteer.test",
            subject: ownerAccountId,
            generation: "a".repeat(43),
          }),
          createdAt: new Date(),
          updatedAt: new Date(),
        })
        .execute();

      authority = {
        deploymentId,
        credentialHash: "test-cred-hash",
        hostInstanceId,
      };

      const cipher = new HostedAppSecretCipher(randomBytes(32).toString("base64url"));
      memoryBuilder = new MemoryHostedAppBuilder();
      runtime = new LocalGoProxyHostedAppRuntime(proxyBinaryPath);
      const wrappedBuilder = {
        async build(input: Parameters<MemoryHostedAppBuilder["build"]>[0]) {
          await buildGate;
          const result = await memoryBuilder.build(input);
          runtime.registerArchive(result.imageRef, input.archive);
          return result;
        },
      };

      const store = new HostedAppsStore(database, {
        cipher,
        hostedAppsDomain,
        hostedAppsScheme: "http",
        maxAppsPerAccount: 2,
      });
      const gateway = new HostedAppsGateway({
        store,
        hostedAppsDomain,
        secureCookies: false,
      });
      service = new HostedAppsService({
        store,
        builder: wrappedBuilder,
        runtime,
        gateway,
      });

      server = Fastify({ logger: false });
      server.addHook("onRequest", async (request, reply) => {
        if (!gateway.matchesHost(request.headers.host)) return;
        reply.hijack();
        await gateway.handleHttp(request.raw, reply.raw);
      });
      registerHostedAppRoutes(server, {
        store: {
          async authenticateHostCredential(authorization) {
            if (authorization !== "Bearer osc_test_token") {
              throw new Error("Unauthorized");
            }
            return authority;
          },
        },
        service,
      });
      const address = await server.listen({ host: "127.0.0.1", port: 0 });
      listenPort = Number(new URL(address).port);
    }, 30_000);

    afterAll(async () => {
      await runtime?.closeAll();
      await server?.close();
      await database?.destroy();
      await maintenance?.query(`drop database if exists ${databaseName}`);
      await maintenance?.end();
      if (buildDir) {
        await rm(buildDir, { recursive: true, force: true }).catch(() => undefined);
      }
    });

    function rawGatewayRequest(options: {
      readonly host: string;
      readonly path: string;
      readonly headers?: Record<string, string>;
    }): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: listenPort,
            path: options.path,
            method: "GET",
            headers: {
              host: options.host,
              ...options.headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.once("error", reject);
        req.end();
      });
    }

    const auth = { authorization: "Bearer osc_test_token" } as const;
    const base = () => `http://127.0.0.1:${listenPort}`;

    async function summary(appId: string) {
      const response = await fetch(`${base()}/v1/host/hosted-apps/${encodeURIComponent(appId)}`, {
        headers: auth,
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { hostedApp: HostedAppSummary }).hostedApp;
    }

    async function deploy(
      metadata: Parameters<typeof encodeHostedAppDeployBody>[0],
      archive: Uint8Array,
    ) {
      const response = await fetch(`${base()}${hostedAppDeployPath}`, {
        method: "POST",
        headers: { ...auth, "content-type": hostedAppDeployContentType },
        body: encodeHostedAppDeployBody(metadata, archive),
      });
      expect(response.status).toBe(200);
      return ((await response.json()) as { hostedApp: HostedAppSummary }).hostedApp;
    }

    it("deploys a 127.0.0.1 Python stdlib app, gates access via share links & cookies, preserves ./data across redeploys, and cuts off traffic on revoke", async () => {
      // 1. Capabilities check
      const capsRes = await fetch(`${base()}${hostedAppCapabilitiesPath}`, { headers: auth });
      expect(capsRes.status).toBe(200);
      expect(await capsRes.json()).toMatchObject({
        enabled: true,
        hostedAppsDomain,
        maxAppsPerAccount: 2,
      });

      // 2. Build a real Python stdlib server shaped like erdos-617-explorer:
      //    binds 127.0.0.1:$PORT, uses /opt/homebrew/bin/python3 in startCommand,
      //    reads & persists ./data/counter.txt on /count, and supports SSE streaming at /events.
      const serverPy = `
import json, os, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ["PORT"])

class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        print(f"REQ {self.path}", flush=True)

    def do_GET(self):
        if self.path == "/events":
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            self.wfile.write(b"data: hello\\n\\n")
            self.wfile.flush()
            time.sleep(10)
            return
        if self.path != "/count":
            self.send_response(200)
            self.end_headers()
            return

        counter_path = os.path.join("data", "counter.txt")
        count = int(open(counter_path).read().strip()) if os.path.exists(counter_path) else 0
        count += 1
        with open(counter_path, "w", encoding="utf-8") as fh:
            fh.write(str(count))

        payload = {
            "count": count,
            "seed": open(os.path.join("data", "seed.txt")).read().strip(),
            "webhookUrl": os.environ.get("OPENSTEER_WEBHOOK_URL", ""),
            "hasEdgeSecret": "OPENSTEER_EDGE_SECRET" in os.environ,
            "cookieHeader": self.headers.get("Cookie", ""),
            "version": os.environ.get("APP_RELEASE_LABEL", "unlabelled"),
        }
        body = json.dumps(payload).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
`;
      const archive = createAppArchive([
        { path: "server.py", content: Buffer.from(serverPy, "utf8") },
        { path: "data/seed.txt", content: Buffer.from("erdos-617-seed", "utf8") },
      ]);
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);

      // 3. Registering gives the app its address and link secret with nothing live yet.
      const registerRes = await fetch(
        `${base()}/v1/host/hosted-apps/${encodeURIComponent(appId)}`,
        {
          method: "PUT",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ name: "Erdos 617 Explorer" }),
        },
      );
      expect(registerRes.status).toBe(200);
      const registered = ((await registerRes.json()) as { hostedApp: HostedAppSummary }).hostedApp;
      expect(registered).toMatchObject({ live: null, operation: null, failure: null });
      const appHost = `${registered.appKey}.${hostedAppsDomain}`;

      // 4. A link can be made at once; until something is live it says so instead of refusing.
      const accessId = randomUUID();
      const grantRes = await fetch(
        `${base()}/v1/host/hosted-apps/${encodeURIComponent(appId)}/access/grant`,
        {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify({ accessId }),
        },
      );
      expect(grantRes.status).toBe(200);
      const { access } = (await grantRes.json()) as { access: { accessId: string; link: string } };
      const shareToken = new URL(access.link).searchParams.get(hostedAppShareQueryParam);
      expect(shareToken).toBeTruthy();
      const redeemPath = `/?${hostedAppShareQueryParam}=${encodeURIComponent(shareToken!)}`;
      const beforeDeployRedeem = await rawGatewayRequest({ host: appHost, path: redeemPath });
      expect(beforeDeployRedeem.status).toBe(303);
      expect(beforeDeployRedeem.headers.location).toBe("/");
      const earlySetCookie = Array.isArray(beforeDeployRedeem.headers["set-cookie"])
        ? beforeDeployRedeem.headers["set-cookie"][0]
        : beforeDeployRedeem.headers["set-cookie"];
      expect(earlySetCookie).toContain("opensteer-app-share=");
      const earlyCookiePair = earlySetCookie!.split(";")[0]!;
      const beforeDeploy = await rawGatewayRequest({
        host: appHost,
        path: "/",
        headers: { cookie: earlyCookiePair },
      });
      expect(beforeDeploy.status).toBe(503);
      expect(beforeDeploy.body).toContain("Unavailable right now");

      // 5. The deploy answers before it builds: the stage is on the record, not in the request.
      let releaseBuild!: () => void;
      buildGate = new Promise((resolve) => (releaseBuild = resolve));
      const accepted = await deploy(
        {
          appId,
          expectedHostedAppId: registered.hostedAppId,
          name: "Erdos 617 Explorer",
          sourceVersion: 1,
          sourceSha256: archive.sha256,
          startCommand: "/opt/homebrew/bin/python3 -B server.py",
          persistentData: true,
          env: {
            OPENSTEER_WEBHOOK_URL: "https://hooks.example.test/hooks/v1/demo",
            APP_RELEASE_LABEL: "v1",
          },
        },
        archive.archive,
      );
      expect(accepted).toMatchObject({
        live: null,
        operation: { stage: "building", sourceVersion: 1 },
        failure: null,
      });
      const whileBuilding = await rawGatewayRequest({
        host: appHost,
        path: "/",
        headers: { cookie: earlyCookiePair },
      });
      expect(whileBuilding.status).toBe(503);
      expect(whileBuilding.body).toContain("Starting…");
      expect(whileBuilding.body).toContain('http-equiv="refresh"');
      // A second deploy while one runs is refused rather than queued behind it.
      const busy = await fetch(`${base()}${hostedAppDeployPath}`, {
        method: "POST",
        headers: { ...auth, "content-type": hostedAppDeployContentType },
        body: encodeHostedAppDeployBody(
          {
            appId,
            name: "Erdos 617 Explorer",
            sourceVersion: 1,
            sourceSha256: archive.sha256,
            startCommand: "python3 -B server.py",
          },
          archive.archive,
        ),
      });
      expect(busy.status).toBe(409);
      releaseBuild();
      await service.idle();

      const deployed = await summary(appId);
      expect(deployed).toMatchObject({
        live: { sourceVersion: 1 },
        operation: null,
        failure: null,
        persistentData: true,
        envKeys: ["APP_RELEASE_LABEL", "OPENSTEER_WEBHOOK_URL"],
      });

      // 6. Unauthenticated request to the app host (and even to /v1/host/... on the app host) gets opaque 403!
      const denied = await rawGatewayRequest({ host: appHost, path: "/" });
      expect(denied.status).toBe(403);
      const apiIsolation = await rawGatewayRequest({
        host: appHost,
        path: hostedAppCapabilitiesPath,
        headers: auth,
      });
      expect(apiIsolation.status).toBe(403);

      // 7. Redeem share link -> 303 redirect to clean URL + HttpOnly share cookie.
      const redeem = await rawGatewayRequest({ host: appHost, path: redeemPath });
      expect(redeem.status).toBe(303);
      expect(redeem.headers.location).toBe("/");
      const setCookie = Array.isArray(redeem.headers["set-cookie"])
        ? redeem.headers["set-cookie"][0]
        : redeem.headers["set-cookie"];
      expect(setCookie).toContain("opensteer-app-share=");
      expect(setCookie).toContain("HttpOnly");
      const cookiePair = setCookie!.split(";")[0]!;

      // 8. Visit with cookie (plus an app-owned cookie) -> reaches Python 127.0.0.1:$PORT server!
      const firstVisit = await rawGatewayRequest({
        host: appHost,
        path: "/count",
        headers: { cookie: `${cookiePair}; app_theme=dark` },
      });
      expect(firstVisit.status).toBe(200);
      expect(JSON.parse(firstVisit.body)).toEqual({
        count: 1,
        seed: "erdos-617-seed",
        webhookUrl: "https://hooks.example.test/hooks/v1/demo",
        hasEdgeSecret: false,
        cookieHeader: "app_theme=dark",
        version: "v1",
      });

      // 9. Redeploying the same source with an environment patch reuses the live image (no build),
      //    keeps the other saved keys, removes the nulled one, and keeps ./data.
      const buildsBefore = memoryBuilder.builds.length;
      await deploy(
        {
          appId,
          name: "Erdos 617 Explorer",
          sourceVersion: 2,
          sourceSha256: archive.sha256,
          startCommand: "/opt/homebrew/bin/python3 -B server.py",
          env: { APP_RELEASE_LABEL: null },
        },
        archive.archive,
      );
      await service.idle();
      expect(memoryBuilder.builds.length).toBe(buildsBefore);
      expect(await summary(appId)).toMatchObject({
        live: { sourceVersion: 2 },
        envKeys: ["OPENSTEER_WEBHOOK_URL"],
      });
      const secondVisit = await rawGatewayRequest({
        host: appHost,
        path: "/count",
        headers: { cookie: cookiePair },
      });
      expect(secondVisit.status).toBe(200);
      expect(JSON.parse(secondVisit.body)).toMatchObject({
        count: 2,
        seed: "erdos-617-seed",
        webhookUrl: "https://hooks.example.test/hooks/v1/demo",
        version: "unlabelled",
      });

      // 10. A version that never listens fails at checking, and links keep serving the live one.
      const broken = createAppArchive([
        { path: "server.py", content: Buffer.from("import time\ntime.sleep(60)\n", "utf8") },
      ]);
      await deploy(
        {
          appId,
          name: "Erdos 617 Explorer",
          sourceVersion: 3,
          sourceSha256: broken.sha256,
          startCommand: "python3 -B server.py",
        },
        broken.archive,
      );
      await service.idle();
      const afterFailure = await summary(appId);
      expect(afterFailure).toMatchObject({
        live: { sourceVersion: 2 },
        operation: null,
        failure: { stage: "checking", sourceVersion: 3 },
      });
      expect(afterFailure.failure!.message).toContain("did not answer requests");
      const stillServing = await rawGatewayRequest({
        host: appHost,
        path: "/count",
        headers: { cookie: cookiePair },
      });
      expect(stillServing.status).toBe(200);
      expect(JSON.parse(stillServing.body)).toMatchObject({ count: 3 });
      const failureLogs = await fetch(
        `${base()}/v1/host/hosted-apps/${encodeURIComponent(appId)}/logs`,
        { headers: auth },
      );
      expect(((await failureLogs.json()) as { logs: string }).logs).toContain(
        "Last deploy failed while checking",
      );

      // 11. Open an active SSE stream, then revoke the share link -> active stream aborts immediately and future requests get 403!
      let streamClosedEarly = false;
      await new Promise<void>((resolve, reject) => {
        const sseReq = http.request(
          {
            host: "127.0.0.1",
            port: listenPort,
            path: "/events",
            method: "GET",
            headers: { host: appHost, cookie: cookiePair },
          },
          (res) => {
            expect(res.statusCode).toBe(200);
            res.once("data", () => {
              void fetch(
                `${base()}/v1/host/hosted-apps/${encodeURIComponent(appId)}/access/revoke`,
                {
                  method: "POST",
                  headers: { ...auth, "content-type": "application/json" },
                  body: JSON.stringify({ accessId }),
                },
              );
            });
            res.once("close", () => {
              streamClosedEarly = true;
              resolve();
            });
            res.once("error", () => {
              streamClosedEarly = true;
              resolve();
            });
          },
        );
        sseReq.once("error", () => {
          streamClosedEarly = true;
          resolve();
        });
        sseReq.end();
        setTimeout(() => reject(new Error("SSE stream was not aborted on revoke")), 4_000).unref();
      });
      expect(streamClosedEarly).toBe(true);

      const afterRevoke = await rawGatewayRequest({
        host: appHost,
        path: "/count",
        headers: { cookie: cookiePair },
      });
      expect(afterRevoke.status).toBe(403);

      // 12. Fetch logs & tear down on account deletion.
      const logsRes = await fetch(
        `${base()}/v1/host/hosted-apps/${encodeURIComponent(appId)}/logs`,
        { headers: auth },
      );
      expect(logsRes.status).toBe(200);
      const logsJson = (await logsRes.json()) as { logs: string };
      expect(logsJson.logs).toContain("REQ /count");

      await service.destroyAllForAccount(ownerAccountId);
      expect(await service.list(authority)).toEqual([]);
    }, 60_000);

    it("reads a deploy whose replica died as interrupted once its lease lapses, and lets the next one start", async () => {
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const registered = await service.register(authority, appId, "Interrupted");
      await database
        .updateTable("hostedApps")
        .set({
          operationLeaseId: randomUUID(),
          operationLeaseExpiresAt: new Date(Date.now() - 1_000),
          operationStage: "building",
          operationSourceVersion: 4,
          operationStartedAt: new Date(Date.now() - 200_000),
        })
        .where("id", "=", registered.hostedAppId)
        .execute();

      expect(await summary(appId)).toMatchObject({
        live: null,
        operation: null,
        failure: {
          stage: "building",
          sourceVersion: 4,
          message: "Interrupted before it finished. Try again.",
        },
      });

      const archive = createAppArchive([
        {
          path: "server.py",
          content: Buffer.from(
            'import os\nfrom http.server import BaseHTTPRequestHandler, ThreadingHTTPServer\nclass H(BaseHTTPRequestHandler):\n    def do_GET(self):\n        self.send_response(204)\n        self.end_headers()\nThreadingHTTPServer(("127.0.0.1", int(os.environ["PORT"])), H).serve_forever()\n',
            "utf8",
          ),
        },
      ]);
      await deploy(
        {
          appId,
          name: "Interrupted",
          sourceVersion: 5,
          sourceSha256: archive.sha256,
          startCommand: "python3 -B server.py",
        },
        archive.archive,
      );
      await service.idle();
      expect(await summary(appId)).toMatchObject({
        live: { sourceVersion: 5 },
        operation: null,
        failure: null,
      });
      await service.remove(authority, appId);
    }, 30_000);

    it("refuses to resurrect a deleted app when expectedHostedAppId no longer exists", async () => {
      const appId = AppIdSchema.parse(`app_${randomUUID()}`);
      const registered = await service.register(authority, appId, "Ephemeral");
      await service.remove(authority, appId);

      const archive = createAppArchive([
        { path: "server.py", content: Buffer.from("print('hi')\n", "utf8") },
      ]);
      const response = await fetch(`${base()}${hostedAppDeployPath}`, {
        method: "POST",
        headers: { ...auth, "content-type": hostedAppDeployContentType },
        body: encodeHostedAppDeployBody(
          {
            appId,
            expectedHostedAppId: registered.hostedAppId,
            name: "Ephemeral",
            sourceVersion: 1,
            sourceSha256: archive.sha256,
            startCommand: "python3 -B server.py",
          },
          archive.archive,
        ),
      });
      expect(response.status).toBe(404);
      expect(await service.list(authority)).toEqual([]);
    }, 30_000);
  },
);
