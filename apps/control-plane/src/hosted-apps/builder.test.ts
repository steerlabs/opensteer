import type { HostedAppId, HostedAppKey } from "@opensteer/control-plane-protocol";
import { createAppArchive } from "@opensteer/shared/appArchive";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadControlPlaneConfig } from "../config.js";
import { RailpackHostedAppBuilder } from "./builder.js";
import { FlyMachinesHostedAppRuntime } from "./fly-runtime.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function writeStubScript(dir: string, name: string, body: string): Promise<string> {
  const filePath = join(dir, name);
  await writeFile(filePath, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  return filePath;
}

describe("RailpackHostedAppBuilder", () => {
  it("hints zero-dependency Python apps, targets linux/amd64, and writes ephemeral Fly registry auth", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opensteer-builder-test-"));
    tempDirs.push(dir);
    const traceFile = join(dir, "trace.log");
    const dockerAuthSnapshot = join(dir, "docker-auth.json");
    const dockerConfigDirRecord = join(dir, "docker-config-dir.txt");

    const railpackBin = await writeStubScript(
      dir,
      "railpack",
      `echo "RAILPACK:$*" >> "${traceFile}"
echo "START:$RAILPACK_START_CMD" >> "${traceFile}"
test -f "$2/requirements.txt"
printf '{}' > "$4"
printf '{}' > "$6"`,
    );
    const buildctlBin = await writeStubScript(
      dir,
      "buildctl",
      `echo "BUILDCTL:$*" >> "${traceFile}"
if [ -n "\${DOCKER_CONFIG:-}" ] && [ -f "$DOCKER_CONFIG/config.json" ]; then
  cp "$DOCKER_CONFIG/config.json" "${dockerAuthSnapshot}"
  printf '%s' "$DOCKER_CONFIG" > "${dockerConfigDirRecord}"
fi`,
    );

    const builder = new RailpackHostedAppBuilder({
      registryPrefix: "registry.fly.io",
      proxyImage: "us-west1-docker.pkg.dev/opensteer-admin/staging/hosted-app-proxy:v1",
      flyApiToken: "fly_test_secret_token",
      railpackBin,
      buildctlBin,
    });

    const created = createAppArchive([
      { path: "server.py", content: Buffer.from("print('hello')\n", "utf8") },
    ]);
    const result = await builder.build({
      hostedAppId: "happ_111111111111111111111111" as HostedAppId,
      appKey: "abcdefghijkl" as HostedAppKey,
      sourceSha256: "a".repeat(64),
      archive: created.archive,
      startCommand: "/opt/homebrew/bin/python3 -B server.py",
    });

    expect(result.imageRef).toBe("registry.fly.io/os-app-abcdefghijkl:aaaaaaaaaaaa");
    expect(result.startCommand).toBe("python3 -B server.py");

    const trace = await readFile(traceFile, "utf8");
    expect(trace).toContain("RAILPACK:prepare");
    expect(trace).toContain("START:python3 -B server.py");
    expect(trace).toContain("--opt platform=linux/amd64");
    expect(trace).toContain(
      "type=image,name=registry.fly.io/os-app-abcdefghijkl:base-aaaaaaaaaaaa",
    );
    expect(trace).toContain("type=image,name=registry.fly.io/os-app-abcdefghijkl:aaaaaaaaaaaa");

    const authJson = JSON.parse(await readFile(dockerAuthSnapshot, "utf8")) as {
      auths: Record<string, { auth: string }>;
    };
    expect(authJson.auths["registry.fly.io"]?.auth).toBe(
      Buffer.from("x:fly_test_secret_token", "utf8").toString("base64"),
    );

    // Ephemeral workDir (including DOCKER_CONFIG) must be cleaned up after build.
    const dockerConfigDir = await readFile(dockerConfigDirRecord, "utf8");
    await expect(readFile(join(dockerConfigDir, "config.json"), "utf8")).rejects.toThrow();
  });

  it("uses Dockerfile directly when present and skips railpack", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opensteer-builder-dockerfile-test-"));
    tempDirs.push(dir);
    const traceFile = join(dir, "trace.log");

    const railpackBin = await writeStubScript(
      dir,
      "railpack",
      `echo "RAILPACK_CALLED" >> "${traceFile}"\nexit 1`,
    );
    const buildctlBin = await writeStubScript(
      dir,
      "buildctl",
      `echo "BUILDCTL:$*" >> "${traceFile}"`,
    );

    const builder = new RailpackHostedAppBuilder({
      registryPrefix: "registry.example/apps",
      proxyImage: "registry.example/opensteer-app-proxy:v1",
      railpackBin,
      buildctlBin,
    });

    const created = createAppArchive([
      { path: "Dockerfile", content: Buffer.from("FROM alpine:3.21\n", "utf8") },
      { path: "index.js", content: Buffer.from("console.log('ok')\n", "utf8") },
    ]);
    const result = await builder.build({
      hostedAppId: "happ_222222222222222222222222" as HostedAppId,
      appKey: "mnopqrstuvwx" as HostedAppKey,
      sourceSha256: "b".repeat(64),
      archive: created.archive,
      startCommand: "node index.js",
    });

    expect(result.imageRef).toBe("registry.example/apps/os-app-mnopqrstuvwx:bbbbbbbbbbbb");
    const trace = await readFile(traceFile, "utf8");
    expect(trace).not.toContain("RAILPACK_CALLED");
    expect(trace).toContain("--frontend dockerfile.v0 --opt platform=linux/amd64");
  });

  it("loads OPENSTEER_HOSTED_APPS_* from OPENSTEER_MANAGED_HOME_CONFIG_DIRECTORY", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opensteer-hosted-config-test-"));
    tempDirs.push(dir);
    await writeFile(join(dir, "OPENSTEER_HOSTED_APPS_DOMAIN"), "opensteerapps.com\n");
    await writeFile(join(dir, "OPENSTEER_HOSTED_APPS_DOMAIN_TRIAL"), "1\n");
    await writeFile(join(dir, "OPENSTEER_HOSTED_APPS_FLY_ORG"), "opensteer-apps\n");
    await writeFile(join(dir, "OPENSTEER_HOSTED_APPS_FLY_API_TOKEN"), "fly_org_secret_value\n");
    await writeFile(
      join(dir, "OPENSTEER_HOSTED_APPS_PROXY_IMAGE"),
      "us-west1-docker.pkg.dev/opensteer-admin/staging/hosted-app-proxy@sha256:3ec74047fc76273d2d0cbc856886702f7b10c1ab62786b38a042ab13f5da7099\n",
    );

    const config = loadControlPlaneConfig({
      NODE_ENV: "production",
      OPENSTEER_CONTROL_PLANE_DATABASE_URL: "postgresql://user:pass@127.0.0.1:5432/control_plane",
      OPENSTEER_CONTROL_PLANE_PUBLIC_URL: "https://accounts.opensteer.com",
      OPENSTEER_CONTROL_PLANE_AUTH_SECRET: "a".repeat(48),
      OPENSTEER_PORTAL_ORIGIN: "https://app.opensteer.com",
      OPENSTEER_ADOPTION_OPERATION_KEY: randomBytes(32).toString("base64url"),
      OPENSTEER_PERSONAL_ACCOUNT_LINK_OPERATION_KEY: randomBytes(32).toString("base64url"),
      OPENSTEER_GOOGLE_CLIENT_ID: "google-client-id",
      OPENSTEER_GOOGLE_CLIENT_SECRET: "google-client-secret",
      OPENSTEER_CONNECT_DOMAIN: "opensteerapp.com",
      OPENSTEER_CONNECT_CLOUDFLARE_ACCOUNT_ID: "0".repeat(32),
      OPENSTEER_CONNECT_CLOUDFLARE_ZONE_ID: "1".repeat(32),
      OPENSTEER_CONNECT_CLOUDFLARE_API_TOKEN: "cf_token_12345678901234567890",
      OPENSTEER_CONNECT_CREDENTIAL_DERIVATION_SECRET: "b".repeat(48),
      OPENSTEER_MANAGED_HOME_CONFIG_DIRECTORY: dir,
    });

    expect(config.hostedApps).toEqual({
      domain: "opensteerapps.com",
      domainTrial: true,
      flyApiToken: "fly_org_secret_value",
      flyOrgSlug: "opensteer-apps",
      flyRegion: "iad",
      registryPrefix: "registry.fly.io",
      proxyImage:
        "us-west1-docker.pkg.dev/opensteer-admin/staging/hosted-app-proxy@sha256:3ec74047fc76273d2d0cbc856886702f7b10c1ab62786b38a042ab13f5da7099",
      maxAppsPerAccount: 20,
    });
  });

  it("passes ephemeral BuildKit mTLS files to buildctl and removes them after build", async () => {
    const dir = await mkdtemp(join(tmpdir(), "opensteer-builder-mtls-test-"));
    tempDirs.push(dir);
    const traceFile = join(dir, "trace.log");
    const tlsDirRecord = join(dir, "tls-dir.txt");

    const buildctlBin = await writeStubScript(
      dir,
      "buildctl",
      `echo "BUILDCTL:$*" >> "${traceFile}"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --tlscacert)
      test -f "$2"
      dirname "$2" > "${tlsDirRecord}"
      shift 2
      ;;
    --tlscert|--tlskey)
      test -f "$2"
      shift 2
      ;;
    *) shift ;;
  esac
done`,
    );

    const builder = new RailpackHostedAppBuilder({
      registryPrefix: "registry.fly.io",
      proxyImage: "registry.fly.io/opensteer-app-proxy:v1",
      flyApiToken: "FlyV1 test_org_token",
      buildkitHost: "tcp://opensteer-buildkit.fly.dev:443",
      buildkitTls: {
        caPem: "test-ca-pem",
        certPem: "test-cert-pem",
        keyPem: "test-key-pem",
      },
      buildctlBin,
    });

    const created = createAppArchive([
      { path: "Dockerfile", content: Buffer.from("FROM alpine:3.21\n", "utf8") },
    ]);
    await builder.build({
      hostedAppId: "happ_333333333333333333333333" as HostedAppId,
      appKey: "qrstuvwxyzab" as HostedAppKey,
      sourceSha256: "c".repeat(64),
      archive: created.archive,
      startCommand: "node server.js",
    });

    const trace = await readFile(traceFile, "utf8");
    expect(trace).toContain("--addr tcp://opensteer-buildkit.fly.dev:443");
    expect(trace).toContain("--tlscacert");
    expect(trace).toContain("--tlscert");
    expect(trace).toContain("--tlskey");

    const tlsDir = (await readFile(tlsDirRecord, "utf8")).trim();
    await expect(readFile(join(tlsDir, "key.pem"), "utf8")).rejects.toThrow();
  });

  it("creates the Fly app, normalizes FlyV1 auth, and allocates shared_v4 IP idempotently", async () => {
    const calls: Array<{ url: string; auth: string | null; body: string }> = [];
    let ipAllocated = false;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ url, auth: headers.get("authorization"), body });

      if (url.endsWith("/apps")) {
        return new Response(JSON.stringify({ ok: true }), { status: 201 });
      }
      if (url.endsWith("/graphql")) {
        const parsed = JSON.parse(body) as { query: string };
        if (parsed.query.includes("ipAddresses")) {
          return new Response(
            JSON.stringify({
              data: {
                app: {
                  ipAddresses: {
                    nodes: ipAllocated ? [{ type: "shared_v4", address: "66.241.124.1" }] : [],
                  },
                },
              },
            }),
            { status: 200 },
          );
        }
        if (parsed.query.includes("allocateIpAddress")) {
          ipAllocated = true;
          return new Response(
            JSON.stringify({
              data: {
                allocateIpAddress: {
                  ipAddress: { id: "ip_1", address: "66.241.124.1", type: "shared_v4" },
                },
              },
            }),
            { status: 200 },
          );
        }
      }
      return new Response("unexpected", { status: 500 });
    };

    const runtime = new FlyMachinesHostedAppRuntime({
      apiToken: "FlyV1 fm2_example_token",
      orgSlug: "opensteer-apps",
      region: "iad",
      apiBaseUrl: "https://machines.test/v1",
      graphqlUrl: "https://graphql.test/graphql",
      fetch: mockFetch,
    });

    await runtime.ensureApp("os-app-test1234");
    await runtime.ensureApp("os-app-test1234");

    expect(calls.every((call) => call.auth === "FlyV1 fm2_example_token")).toBe(true);
    expect(calls.filter((call) => call.body.includes("allocateIpAddress"))).toHaveLength(1);
  });
});
