import {
  AppIdSchema,
  DeploymentIdSchema,
  HostInstanceIdSchema,
  HostKeyFingerprintSchema,
} from "@opensteer/core";
import {
  ControlPlaneAccountIdSchema,
  decodeHostedAppDeployBody,
  encodeHostedAppDeployBody,
  hostedAppCapabilitiesPath,
  hostedAppDeployContentType,
  hostedAppDeployPath,
  hostedAppShareQueryParam,
  normalizePortableStartCommand,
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
import type { HostedAppDeployRuntimeInput, HostedAppRuntime } from "./fly-runtime.js";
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

  async deploy(input: HostedAppDeployRuntimeInput) {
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

    const publicPort = await allocateFreePort();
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

  async stop(deployment: { readonly runtimeAppName: string }) {
    const entry = this.#processes.get(deployment.runtimeAppName);
    if (!entry) return;
    await this.#killProcess(entry.child);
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
      const memoryBuilder = new MemoryHostedAppBuilder();
      runtime = new LocalGoProxyHostedAppRuntime(proxyBinaryPath);
      const wrappedBuilder = {
        async build(input: Parameters<MemoryHostedAppBuilder["build"]>[0]) {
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

    it("deploys a 127.0.0.1 Python stdlib app, gates access via share links & cookies, preserves ./data across redeploys, and cuts off traffic on revoke", async () => {
      // 1. Capabilities check
      const capsRes = await fetch(`http://127.0.0.1:${listenPort}${hostedAppCapabilitiesPath}`, {
        headers: { authorization: "Bearer osc_test_token" },
      });
      expect(capsRes.status).toBe(200);
      expect(await capsRes.json()).toMatchObject({
        enabled: true,
        hostedAppsDomain,
        maxAppsPerAccount: 2,
      });

      // 2. Build a real Python stdlib server shaped like erdos-617-explorer:
      //    binds 127.0.0.1:$PORT, uses /opt/homebrew/bin/python3 in startCommand,
      //    reads & persists ./data/counter.txt, and supports SSE streaming at /events.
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
            "version": os.environ.get("APP_RELEASE_LABEL", "v1"),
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
      const deployPayload = encodeHostedAppDeployBody(
        {
          appId,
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
      expect(decodeHostedAppDeployBody(deployPayload).metadata.appId).toBe(appId);

      const deployRes = await fetch(`http://127.0.0.1:${listenPort}${hostedAppDeployPath}`, {
        method: "POST",
        headers: {
          authorization: "Bearer osc_test_token",
          "content-type": hostedAppDeployContentType,
        },
        body: deployPayload,
      });
      expect(deployRes.status).toBe(200);
      const { hostedApp } = (await deployRes.json()) as {
        hostedApp: { appKey: string; state: string; envKeys: string[]; persistentData: boolean };
      };
      expect(hostedApp.state).toBe("running");
      expect(hostedApp.persistentData).toBe(true);
      expect(hostedApp.envKeys).toEqual(["APP_RELEASE_LABEL", "OPENSTEER_WEBHOOK_URL"]);

      const appHost = `${hostedApp.appKey}.${hostedAppsDomain}`;

      // 3. Unauthenticated request to the app host (and even to /v1/host/... on the app host) gets opaque 403!
      const denied = await rawGatewayRequest({ host: appHost, path: "/" });
      expect(denied.status).toBe(403);
      const apiIsolation = await rawGatewayRequest({
        host: appHost,
        path: hostedAppCapabilitiesPath,
        headers: { authorization: "Bearer osc_test_token" },
      });
      expect(apiIsolation.status).toBe(403);

      // 4. Grant a share link via the host management API.
      const accessId = randomUUID();
      const grantRes = await fetch(
        `http://127.0.0.1:${listenPort}/v1/host/hosted-apps/${encodeURIComponent(appId)}/access/grant`,
        {
          method: "POST",
          headers: {
            authorization: "Bearer osc_test_token",
            "content-type": "application/json",
          },
          body: JSON.stringify({ accessId }),
        },
      );
      expect(grantRes.status).toBe(200);
      const { access } = (await grantRes.json()) as { access: { accessId: string; link: string } };
      const shareUrl = new URL(access.link);
      const shareToken = shareUrl.searchParams.get(hostedAppShareQueryParam);
      expect(shareToken).toBeTruthy();

      // 5. Redeem share link -> 303 redirect to clean URL + HttpOnly share cookie.
      const redeem = await rawGatewayRequest({
        host: appHost,
        path: `/?${hostedAppShareQueryParam}=${encodeURIComponent(shareToken!)}`,
      });
      expect(redeem.status).toBe(303);
      expect(redeem.headers.location).toBe("/");
      const setCookie = Array.isArray(redeem.headers["set-cookie"])
        ? redeem.headers["set-cookie"][0]
        : redeem.headers["set-cookie"];
      expect(setCookie).toContain("opensteer-app-share=");
      expect(setCookie).toContain("HttpOnly");
      const cookiePair = setCookie!.split(";")[0]!;

      // 6. Visit with cookie (plus an app-owned cookie) -> reaches Python 127.0.0.1:$PORT server!
      const firstVisit = await rawGatewayRequest({
        host: appHost,
        path: "/",
        headers: { cookie: `${cookiePair}; app_theme=dark` },
      });
      expect(firstVisit.status).toBe(200);
      const firstJson = JSON.parse(firstVisit.body) as {
        count: number;
        seed: string;
        webhookUrl: string;
        hasEdgeSecret: boolean;
        cookieHeader: string;
        version: string;
      };
      expect(firstJson).toEqual({
        count: 1,
        seed: "erdos-617-seed",
        webhookUrl: "https://hooks.example.test/hooks/v1/demo",
        hasEdgeSecret: false,
        cookieHeader: "app_theme=dark",
        version: "v1",
      });

      // 7. Redeploy WITHOUT passing `env` -> preserves existing encrypted env AND preserves ./data/counter.txt!
      const redeployPayload = encodeHostedAppDeployBody(
        {
          appId,
          name: "Erdos 617 Explorer",
          sourceVersion: 2,
          sourceSha256: archive.sha256,
          startCommand: "/opt/homebrew/bin/python3 -B server.py",
        },
        archive.archive,
      );
      const redeployRes = await fetch(`http://127.0.0.1:${listenPort}${hostedAppDeployPath}`, {
        method: "POST",
        headers: {
          authorization: "Bearer osc_test_token",
          "content-type": hostedAppDeployContentType,
        },
        body: redeployPayload,
      });
      expect(redeployRes.status).toBe(200);

      const secondVisit = await rawGatewayRequest({
        host: appHost,
        path: "/",
        headers: { cookie: cookiePair },
      });
      expect(secondVisit.status).toBe(200);
      expect(JSON.parse(secondVisit.body)).toMatchObject({
        count: 2,
        seed: "erdos-617-seed",
        webhookUrl: "https://hooks.example.test/hooks/v1/demo",
      });

      // 8. Open an active SSE stream, then revoke the share link -> active stream aborts immediately and future requests get 403!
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
                `http://127.0.0.1:${listenPort}/v1/host/hosted-apps/${encodeURIComponent(appId)}/access/revoke`,
                {
                  method: "POST",
                  headers: {
                    authorization: "Bearer osc_test_token",
                    "content-type": "application/json",
                  },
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
        path: "/",
        headers: { cookie: cookiePair },
      });
      expect(afterRevoke.status).toBe(403);

      // 9. Fetch logs & tear down on account deletion.
      const logsRes = await fetch(
        `http://127.0.0.1:${listenPort}/v1/host/hosted-apps/${encodeURIComponent(appId)}/logs`,
        { headers: { authorization: "Bearer osc_test_token" } },
      );
      expect(logsRes.status).toBe(200);
      const logsJson = (await logsRes.json()) as { logs: string };
      expect(logsJson.logs).toContain("REQ /");

      await service.destroyAllForAccount(ownerAccountId);
      expect(await service.list(authority)).toEqual([]);
    }, 30_000);
  },
);
