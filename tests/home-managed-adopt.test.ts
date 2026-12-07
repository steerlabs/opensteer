import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  CloudComputerTransferClaimResponseSchema,
  type TransferClaim,
} from "../packages/control-plane-protocol/src/main-computer-completion.js";
import { DeploymentIdSchema } from "../packages/core/src/index.js";
import { sealArchive } from "../packages/deployment-archive/src/sealing.js";

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const deployHome = join(root, "deploy/home");
const adoptScript = join(deployHome, "managed-adopt.py");
const unsealScript = join(deployHome, "unseal-adopt.mjs");

const computerId = "cc_9f04810f-1a2b-48d6-8e66-9698269adee3";
const deploymentId = DeploymentIdSchema.parse("dep_9f04810f-1a2b-48d6-8e66-9698269adee3");
const oidcClientId = "occ_9f04810f-1a2b-48d6-8e66-9698269adee3";
const oidcClientSecret = `ocs_${"S".repeat(43)}`;
const expectedBasicAuth = `Basic ${Buffer.from(`${oidcClientId}:${oidcClientSecret}`).toString("base64")}`;

const tempDirs: string[] = [];
const activeServers: https.Server[] = [];

afterEach(async () => {
  for (const server of activeServers.splice(0)) {
    await new Promise<void>((done) => server.close(() => done()));
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function generateSelfSignedCert(dir: string): { cert: string; key: string } {
  const cert = join(dir, "cert.pem");
  const key = join(dir, "key.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { stdio: "ignore" },
  );
  return { cert, key };
}

interface FakeAccountHandlers {
  readonly onClaim: (requestCount: number) => {
    status: number;
    body: unknown;
    headers?: Record<string, string>;
  };
  readonly onDownload?: (
    pathname: string,
    requestCount: number,
  ) => { status: number; body: Buffer; contentLength?: number };
}

async function startFakeAccount(dir: string, handlers: FakeAccountHandlers) {
  const { cert, key } = generateSelfSignedCert(dir);
  let claimRequests = 0;
  let downloadRequests = 0;
  const authHeaders: string[] = [];

  const server = https.createServer(
    { cert: readFileSync(cert), key: readFileSync(key) },
    (req, res) => {
      const url = new URL(req.url ?? "/", "https://localhost");
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        if (
          req.method === "POST" &&
          url.pathname === `/v1/cloud-computers/${computerId}/transfer/claim`
        ) {
          claimRequests += 1;
          authHeaders.push(String(req.headers.authorization ?? ""));
          if (req.headers.authorization !== expectedBasicAuth) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(
              JSON.stringify({ error: { code: "unauthorized", message: "Bad credentials" } }),
            );
            return;
          }
          const reply = handlers.onClaim(claimRequests);
          if (reply.status === 200) {
            CloudComputerTransferClaimResponseSchema.parse(reply.body);
          }
          res.writeHead(reply.status, {
            "content-type": "application/json",
            ...reply.headers,
          });
          res.end(JSON.stringify(reply.body));
          return;
        }
        if (req.method === "GET" && url.pathname.startsWith("/archives/") && handlers.onDownload) {
          downloadRequests += 1;
          const reply = handlers.onDownload(url.pathname, downloadRequests);
          res.writeHead(reply.status, {
            "content-type": "application/octet-stream",
            ...(reply.contentLength !== undefined
              ? { "content-length": String(reply.contentLength) }
              : {}),
          });
          res.end(reply.body);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    },
  );

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  activeServers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  return {
    origin: `https://127.0.0.1:${address.port}`,
    cert,
    getClaimRequests: () => claimRequests,
    getDownloadRequests: () => downloadRequests,
    getAuthHeaders: () => authHeaders,
  };
}

function makeClaim(
  origin: string,
  archiveBytes: Buffer,
  overrides: Partial<{
    transferId: string;
    backupId: string;
    archiveId: string;
    dataKey: string;
    completionToken: string;
    claimExpiresAt: string;
    urlExpiresAt: string;
    urlPath: string;
  }> = {},
): TransferClaim {
  const now = Date.now();
  return {
    transferId: overrides.transferId ?? "dtr_transfer_1",
    deploymentId,
    kind: "change",
    fromEpoch: 1,
    archive: {
      backupId: overrides.backupId ?? "bkp_1",
      sizeBytes: archiveBytes.byteLength,
      manifest: {
        archiveId: overrides.archiveId ?? "arc_1",
        createdAt: new Date(now).toISOString(),
        quiesced: true,
        sourceEpoch: 1,
        hostVersion: "0.1.219",
        postgresMajor: 18,
        latestMigration: "0167_example",
      },
      dataKey: overrides.dataKey ?? randomBytes(32).toString("base64"),
      url: `${origin}${overrides.urlPath ?? "/archives/bkp_1"}`,
      urlExpiresAt: overrides.urlExpiresAt ?? new Date(now + 10 * 60_000).toISOString(),
    },
    completionToken: overrides.completionToken ?? `otc_${"T".repeat(43)}`,
    claimExpiresAt: overrides.claimExpiresAt ?? new Date(now + 30 * 60_000).toISOString(),
  };
}

function createFakeOpsScript(
  dir: string,
  options: {
    readonly hostStatuses: readonly string[];
    readonly adoptExitCodes?: readonly number[];
    readonly inspectModes?: boolean;
  },
) {
  const opsPath = join(dir, "fake-ops.sh");
  const logPath = join(dir, "ops.log");
  const counterPath = join(dir, "status-index");
  const adoptCounterPath = join(dir, "adopt-index");
  const modesPath = join(dir, "modes.log");
  writeFileSync(counterPath, "0");
  writeFileSync(adoptCounterPath, "0");

  const statusList = options.hostStatuses.map((s) => `'${s}'`).join(" ");
  const adoptList = (options.adoptExitCodes ?? [0]).map((c) => `${c}`).join(" ");
  const modeCheck = options.inspectModes
    ? `
    stat_mode() {
      case $(uname -s) in
        Darwin) /usr/bin/stat -f %Lp "$1" ;;
        *) stat -c %a "$1" ;;
      esac
    }
    printf 'archive=%s datakey=%s token=%s\\n' "$(stat_mode "$1")" "$(stat_mode "$2")" "$(stat_mode "$3")" >> "${modesPath}"
    `
    : "";

  writeFileSync(
    opsPath,
    `#!/usr/bin/env bash
set -euo pipefail
action=$1
shift || true
printf '%s %s\\n' "$action" "$*" >> "${logPath}"
case "$action" in
  adopt)
    ${modeCheck}
    codes=(${adoptList})
    idx=$(cat "${adoptCounterPath}")
    printf '%s' "$((idx + 1))" > "${adoptCounterPath}"
    if (( idx < \${#codes[@]} )); then code=\${codes[$idx]}; else code=\${codes[\${#codes[@]}-1]}; fi
    exit "$code"
    ;;
  start)
    exit 0
    ;;
  host-status)
    statuses=(${statusList})
    idx=$(cat "${counterPath}")
    printf '%s' "$((idx + 1))" > "${counterPath}"
    if (( idx < \${#statuses[@]} )); then echo "\${statuses[$idx]}"; else echo "\${statuses[\${#statuses[@]}-1]}"; fi
    exit 0
    ;;
  reset-attempt)
    exit 0
    ;;
  *)
    exit 2
    ;;
esac
`,
    { mode: 0o700 },
  );
  return { opsPath, logPath, modesPath };
}

async function runAdopt(
  homeDir: string,
  accountOrigin: string,
  certPath: string,
  opsCmd: string,
  extraArgs: readonly string[] = [],
) {
  const secretsDir = join(homeDir, "secrets");
  mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
  const secretFile = join(secretsDir, "oidc_client_secret");
  writeFileSync(secretFile, `${oidcClientSecret}\n`, { mode: 0o600 });

  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolveRun) => {
    const child = spawn(
      "python3",
      [
        "-I",
        adoptScript,
        "--home-dir",
        homeDir,
        "--account-origin",
        accountOrigin,
        "--cloud-computer-id",
        computerId,
        "--oidc-client-id",
        oidcClientId,
        "--oidc-client-secret-file",
        secretFile,
        "--adopts-deployment-id",
        deploymentId,
        "--ops-cmd",
        opsCmd,
        "--poll-interval-seconds",
        "0.05",
        "--poll-jitter-seconds",
        "0.02",
        "--host-poll-interval-seconds",
        "0.05",
        "--max-backoff-seconds",
        "0.2",
        ...extraArgs,
      ],
      {
        env: { ...process.env, CURL_CA_BUNDLE: certPath },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    child.on("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

describe("managed Cloud Computer adopting boot (managed-adopt.py)", () => {
  it("polls through null claims, downloads with exact size check, writes 0600 token/key, adopts, waits for Host ok, and removes secrets and archive", async () => {
    const work = makeTempDir("adopt-happy-");
    const home = join(work, "home");
    const archiveBytes = randomBytes(4096);
    const dataKey = randomBytes(32).toString("base64");
    const completionToken = `otc_${"A".repeat(43)}`;

    let claim!: TransferClaim;
    const account = await startFakeAccount(work, {
      onClaim: (n) => {
        if (n <= 2) return { status: 200, body: { claim: null } };
        return { status: 200, body: { claim } };
      },
      onDownload: () => ({
        status: 200,
        body: archiveBytes,
        contentLength: archiveBytes.byteLength,
      }),
    });
    claim = makeClaim(account.origin, archiveBytes, { dataKey, completionToken });

    const ops = createFakeOpsScript(work, {
      hostStatuses: ["down", "waiting", "waiting", "ok"],
      inspectModes: true,
    });

    const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(result.code, result.stderr).toBe(0);
    expect(account.getClaimRequests()).toBe(3);
    expect(account.getDownloadRequests()).toBe(1);
    expect(account.getAuthHeaders().every((h) => h === expectedBasicAuth)).toBe(true);

    // Token, data key, and downloaded archive all had mode 0600 when adopt ran.
    expect(readFileSync(ops.modesPath, "utf8").trim()).toBe("archive=600 datakey=600 token=600");

    // Secrets never leak to logs.
    const combinedOutput = result.stdout + result.stderr;
    expect(combinedOutput).not.toContain(completionToken);
    expect(combinedOutput).not.toContain(dataKey);
    expect(combinedOutput).not.toContain(oidcClientSecret);

    // After Host confirms completion, token, data key, archive, and claim metadata are removed.
    const adoptDir = join(home, "boot/adopt");
    for (const removed of ["completion.token", "data.key", "archive.sealed", "claim.json"]) {
      expect(existsSync(join(adoptDir, removed)), removed).toBe(false);
    }
    expect(JSON.parse(readFileSync(join(adoptDir, "state.json"), "utf8"))).toMatchObject({
      phase: "completed",
      transferId: claim.transferId,
    });

    const opsLog = readFileSync(ops.logPath, "utf8");
    expect(opsLog).toContain(`adopt ${join(adoptDir, "archive.sealed")} `);
    expect(opsLog).toContain("start");
    expect(opsLog).not.toContain("reset-attempt");
  });

  it("re-claims when claimExpiresAt lapses before adopt (reusing verified archive) and when download URL returns 403", async () => {
    const work = makeTempDir("adopt-expiry-");
    const home = join(work, "home");
    const archiveBytes = randomBytes(2048);
    const freshToken = `otc_${"F".repeat(43)}`;

    let freshClaim!: TransferClaim;
    const account = await startFakeAccount(work, {
      onClaim: () => ({ status: 200, body: { claim: freshClaim } }),
      onDownload: () => ({ status: 200, body: archiveBytes }),
    });
    freshClaim = makeClaim(account.origin, archiveBytes, {
      transferId: "dtr_reuse",
      backupId: "bkp_reuse",
      archiveId: "arc_reuse",
      completionToken: freshToken,
    });

    // Seed state=downloaded with an already-lapsed claimExpiresAt and verified archive on disk.
    const adoptDir = join(home, "boot/adopt");
    mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(adoptDir, "archive.sealed"), archiveBytes, { mode: 0o600 });
    writeFileSync(join(adoptDir, "completion.token"), `otc_${"O".repeat(43)}\n`, { mode: 0o600 });
    writeFileSync(join(adoptDir, "data.key"), `${freshClaim.archive.dataKey}\n`, { mode: 0o600 });
    writeFileSync(
      join(adoptDir, "claim.json"),
      JSON.stringify({
        transferId: "dtr_reuse",
        deploymentId,
        kind: "change",
        fromEpoch: 1,
        backupId: "bkp_reuse",
        archiveId: "arc_reuse",
        sizeBytes: archiveBytes.byteLength,
        url: freshClaim.archive.url,
        urlExpiresAt: new Date(Date.now() - 60_000).toISOString(),
        claimExpiresAt: new Date(Date.now() - 10_000).toISOString(),
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(adoptDir, "state.json"),
      JSON.stringify({ phase: "downloaded", transferId: "dtr_reuse" }),
      { mode: 0o600 },
    );

    const ops = createFakeOpsScript(work, { hostStatuses: ["ok"] });
    const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(result.code, result.stderr).toBe(0);
    // Re-claimed fresh token, did NOT re-download the already-verified archive.
    expect(account.getClaimRequests()).toBe(1);
    expect(account.getDownloadRequests()).toBe(0);
    expect(existsSync(join(adoptDir, "archive.sealed"))).toBe(false);

    // Second scenario: download returns 403 (expired signed URL), then fresh claim's URL succeeds.
    const work2 = makeTempDir("adopt-url-403-");
    const home2 = join(work2, "home");
    const archive2 = randomBytes(1024);
    const account2 = await startFakeAccount(work2, {
      onClaim: (n) => ({
        status: 200,
        body: {
          claim: makeClaim(account2.origin, archive2, {
            urlPath: n === 1 ? "/archives/expired" : "/archives/fresh",
            completionToken: `otc_${(n === 1 ? "1" : "2").repeat(43)}`,
          }),
        },
      }),
      onDownload: (pathname) => {
        if (pathname === "/archives/expired") return { status: 403, body: Buffer.from("expired") };
        return { status: 200, body: archive2 };
      },
    });
    const ops2 = createFakeOpsScript(work2, { hostStatuses: ["ok"] });
    const res2 = await runAdopt(home2, account2.origin, account2.cert, ops2.opsPath);
    expect(res2.code, res2.stderr).toBe(0);
    expect(account2.getClaimRequests()).toBe(2);
    expect(account2.getDownloadRequests()).toBe(2);
  });

  it("rejects truncated or oversized archive downloads and retries cleanly", async () => {
    const work = makeTempDir("adopt-size-");
    const home = join(work, "home");
    const archiveBytes = randomBytes(1024);

    let claim!: TransferClaim;
    const account = await startFakeAccount(work, {
      onClaim: () => ({ status: 200, body: { claim } }),
      onDownload: (_path, n) => {
        if (n === 1) return { status: 200, body: archiveBytes.subarray(0, 512) };
        if (n === 2)
          return { status: 200, body: Buffer.concat([archiveBytes, Buffer.from("extra")]) };
        return { status: 200, body: archiveBytes };
      },
    });
    claim = makeClaim(account.origin, archiveBytes);
    const ops = createFakeOpsScript(work, { hostStatuses: ["ok"] });
    const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(result.code, result.stderr).toBe(0);
    expect(account.getDownloadRequests()).toBe(3);
  });

  it("handles adoption called off: transfer cancelled (null claim / Host superseded before completion) returns to waiting, purchase cancelled (401) cleans up and exits 78", async () => {
    // 1. Transfer cancelled after adopt -> Host reports superseded -> reset-attempt -> back to waiting -> second transfer succeeds.
    const work = makeTempDir("adopt-cancelled-");
    const home = join(work, "home");
    const archive1 = randomBytes(1024);
    const archive2 = randomBytes(1536);

    const account = await startFakeAccount(work, {
      onClaim: (n) => {
        if (n === 1)
          return {
            status: 200,
            body: {
              claim: makeClaim(account.origin, archive1, {
                transferId: "dtr_cancelled",
                urlPath: "/archives/1",
              }),
            },
          };
        if (n === 2) return { status: 200, body: { claim: null } };
        return {
          status: 200,
          body: {
            claim: makeClaim(account.origin, archive2, {
              transferId: "dtr_second",
              backupId: "bkp_2",
              archiveId: "arc_2",
              urlPath: "/archives/2",
            }),
          },
        };
      },
      onDownload: (pathname) => ({
        status: 200,
        body: pathname === "/archives/1" ? archive1 : archive2,
      }),
    });
    const ops = createFakeOpsScript(work, {
      hostStatuses: ["superseded", "ok"],
    });
    const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(result.code, result.stderr).toBe(0);
    const opsLog = readFileSync(ops.logPath, "utf8");
    expect(opsLog).toContain("reset-attempt");
    expect(opsLog).toContain("dtr_cancelled");
    expect(opsLog).toContain("dtr_second");

    // 2. Purchase cancelled / computer deleted (401) -> cleans up partial attempt files and exits 78.
    const work401 = makeTempDir("adopt-401-");
    const home401 = join(work401, "home");
    const adoptDir401 = join(home401, "boot/adopt");
    mkdirSync(adoptDir401, { recursive: true, mode: 0o700 });
    writeFileSync(join(adoptDir401, "completion.token"), `otc_${"Z".repeat(43)}\n`, {
      mode: 0o600,
    });
    writeFileSync(join(adoptDir401, "archive.sealed"), randomBytes(64), { mode: 0o600 });

    const account401 = await startFakeAccount(work401, {
      onClaim: () => ({
        status: 401,
        body: { error: { code: "unauthorized", message: "Deleted" } },
      }),
    });
    const ops401 = createFakeOpsScript(work401, { hostStatuses: ["down"] });
    const res401 = await runAdopt(home401, account401.origin, account401.cert, ops401.opsPath);
    expect(res401.code).toBe(78);
    expect(existsSync(join(adoptDir401, "completion.token"))).toBe(false);
    expect(existsSync(join(adoptDir401, "archive.sealed"))).toBe(false);
  });

  it("resumes cleanly after restart at every step (claimed, downloaded, adopting, adopted, completed)", async () => {
    const archiveBytes = randomBytes(1024);

    // Step 0: Restart in "claimed" with a leftover partial download -> removes .part, downloads, adopts, completes.
    {
      const work = makeTempDir("adopt-resume-claimed-");
      const home = join(work, "home");
      const account = await startFakeAccount(work, {
        onClaim: () => {
          throw new Error("Must not re-claim when existing claim is still valid");
        },
        onDownload: () => ({ status: 200, body: archiveBytes }),
      });
      const claim = makeClaim(account.origin, archiveBytes);
      const adoptDir = join(home, "boot/adopt");
      mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(adoptDir, "archive.sealed.part"), randomBytes(128), { mode: 0o600 });
      writeFileSync(join(adoptDir, "completion.token"), `${claim.completionToken}\n`, {
        mode: 0o600,
      });
      writeFileSync(join(adoptDir, "data.key"), `${claim.archive.dataKey}\n`, { mode: 0o600 });
      writeFileSync(
        join(adoptDir, "claim.json"),
        JSON.stringify({
          transferId: claim.transferId,
          deploymentId,
          kind: claim.kind,
          fromEpoch: claim.fromEpoch,
          backupId: claim.archive.backupId,
          archiveId: claim.archive.manifest.archiveId,
          sizeBytes: archiveBytes.byteLength,
          url: claim.archive.url,
          urlExpiresAt: claim.archive.urlExpiresAt,
          claimExpiresAt: claim.claimExpiresAt,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(adoptDir, "state.json"),
        JSON.stringify({ phase: "claimed", transferId: claim.transferId }),
        { mode: 0o600 },
      );

      const ops = createFakeOpsScript(work, { hostStatuses: ["ok"] });
      const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(res.code, res.stderr).toBe(0);
      expect(account.getClaimRequests()).toBe(0);
      expect(account.getDownloadRequests()).toBe(1);
      expect(existsSync(join(adoptDir, "archive.sealed.part"))).toBe(false);
    }

    // Step 1: Restart in "downloaded" with valid claim -> skips download and goes straight to adopt.
    {
      const work = makeTempDir("adopt-resume-downloaded-");
      const home = join(work, "home");
      const account = await startFakeAccount(work, {
        onClaim: () => {
          throw new Error("Must not re-claim when existing claim is still valid");
        },
        onDownload: () => {
          throw new Error("Must not re-download verified archive on resume");
        },
      });
      const claim = makeClaim(account.origin, archiveBytes);
      const adoptDir = join(home, "boot/adopt");
      mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(adoptDir, "archive.sealed"), archiveBytes, { mode: 0o600 });
      writeFileSync(join(adoptDir, "completion.token"), `${claim.completionToken}\n`, {
        mode: 0o600,
      });
      writeFileSync(join(adoptDir, "data.key"), `${claim.archive.dataKey}\n`, { mode: 0o600 });
      writeFileSync(
        join(adoptDir, "claim.json"),
        JSON.stringify({
          transferId: claim.transferId,
          deploymentId,
          kind: claim.kind,
          fromEpoch: claim.fromEpoch,
          backupId: claim.archive.backupId,
          archiveId: claim.archive.manifest.archiveId,
          sizeBytes: archiveBytes.byteLength,
          url: claim.archive.url,
          urlExpiresAt: claim.archive.urlExpiresAt,
          claimExpiresAt: claim.claimExpiresAt,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(adoptDir, "state.json"),
        JSON.stringify({ phase: "downloaded", transferId: claim.transferId }),
        { mode: 0o600 },
      );

      const ops = createFakeOpsScript(work, { hostStatuses: ["ok"] });
      const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(res.code, res.stderr).toBe(0);
      expect(account.getClaimRequests()).toBe(0);
      expect(account.getDownloadRequests()).toBe(0);
      expect(readFileSync(ops.logPath, "utf8")).not.toContain("reset-attempt");
    }

    // Step A: Restart in "adopting" (crashed mid-adopt before Host ever started) -> MUST reset-attempt before re-running adopt.
    {
      const work = makeTempDir("adopt-resume-adopting-");
      const home = join(work, "home");
      const account = await startFakeAccount(work, {
        onClaim: () => ({ status: 200, body: { claim: null } }),
      });
      const claim = makeClaim(account.origin, archiveBytes);
      const adoptDir = join(home, "boot/adopt");
      mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(adoptDir, "archive.sealed"), archiveBytes, { mode: 0o600 });
      writeFileSync(join(adoptDir, "completion.token"), `${claim.completionToken}\n`, {
        mode: 0o600,
      });
      writeFileSync(join(adoptDir, "data.key"), `${claim.archive.dataKey}\n`, { mode: 0o600 });
      writeFileSync(
        join(adoptDir, "claim.json"),
        JSON.stringify({
          transferId: claim.transferId,
          deploymentId,
          kind: claim.kind,
          fromEpoch: claim.fromEpoch,
          backupId: claim.archive.backupId,
          archiveId: claim.archive.manifest.archiveId,
          sizeBytes: archiveBytes.byteLength,
          url: claim.archive.url,
          urlExpiresAt: claim.archive.urlExpiresAt,
          claimExpiresAt: claim.claimExpiresAt,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(adoptDir, "state.json"),
        JSON.stringify({ phase: "adopting", transferId: claim.transferId }),
        { mode: 0o600 },
      );

      const ops = createFakeOpsScript(work, { hostStatuses: ["ok"] });
      const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(res.code, res.stderr).toBe(0);
      const lines = readFileSync(ops.logPath, "utf8").trim().split("\n");
      expect(lines[0]).toMatch(/^reset-attempt/u);
      expect(lines[1]).toMatch(/^adopt /u);
      expect(account.getClaimRequests()).toBe(0);
      expect(account.getDownloadRequests()).toBe(0);
    }

    // Step B: Restart in "adopted" (Host may already have completed!) -> NEVER calls reset-attempt or transfer/claim.
    {
      const work = makeTempDir("adopt-resume-adopted-");
      const home = join(work, "home");
      const account = await startFakeAccount(work, {
        onClaim: () => {
          throw new Error("Must not call transfer/claim when resuming an adopted Home");
        },
      });
      const adoptDir = join(home, "boot/adopt");
      mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(adoptDir, "archive.sealed"), archiveBytes, { mode: 0o600 });
      writeFileSync(join(adoptDir, "completion.token"), `otc_${"K".repeat(43)}\n`, { mode: 0o600 });
      writeFileSync(join(adoptDir, "data.key"), `${randomBytes(32).toString("base64")}\n`, {
        mode: 0o600,
      });
      writeFileSync(
        join(adoptDir, "state.json"),
        JSON.stringify({ phase: "adopted", transferId: "dtr_unknown_outcome" }),
        { mode: 0o600 },
      );

      const ops = createFakeOpsScript(work, { hostStatuses: ["down", "waiting", "ok"] });
      const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(res.code, res.stderr).toBe(0);
      const opsLog = readFileSync(ops.logPath, "utf8");
      expect(opsLog).not.toContain("reset-attempt");
      expect(opsLog).not.toContain("adopt ");
      expect(opsLog).toContain("start");
      expect(account.getClaimRequests()).toBe(0);
      expect(existsSync(join(adoptDir, "completion.token"))).toBe(false);
      expect(existsSync(join(adoptDir, "archive.sealed"))).toBe(false);
    }

    // Step C: Restart in "completed" -> exits 0 immediately with no Account or ops calls.
    {
      const work = makeTempDir("adopt-resume-completed-");
      const home = join(work, "home");
      const adoptDir = join(home, "boot/adopt");
      mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(adoptDir, "state.json"), JSON.stringify({ phase: "completed" }), {
        mode: 0o600,
      });
      const account = await startFakeAccount(work, {
        onClaim: () => {
          throw new Error("Must not poll when already completed");
        },
      });
      const ops = createFakeOpsScript(work, { hostStatuses: ["down"] });
      const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(res.code, res.stderr).toBe(0);
      expect(account.getClaimRequests()).toBe(0);
      expect(existsSync(ops.logPath)).toBe(false);
    }
  });
});

describe("unseal-adopt.mjs archive decryption bridge", () => {
  async function sealBytes(plaintext: Buffer, key: Buffer, archiveId: string, depId: string) {
    const chunks: Buffer[] = [];
    const stream = Readable.from([plaintext]).pipe(
      sealArchive(key, { archiveId, deploymentId: depId }, { chunkBytes: 1024 }),
    );
    for await (const chunk of stream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  function runUnseal(
    sealed: Buffer,
    keyFile: string,
    expectedArchiveId: string,
    expectedDeploymentId: string,
    childScript: string,
  ) {
    return spawnSync(
      process.execPath,
      [
        unsealScript,
        "--data-key-file",
        keyFile,
        "--expected-archive-id",
        expectedArchiveId,
        "--expected-deployment-id",
        expectedDeploymentId,
        "--",
        childScript,
      ],
      { input: sealed, encoding: "utf8" },
    );
  }

  it("unseals a multi-chunk sealed archive to child stdin and forwards exit codes", async () => {
    const work = makeTempDir("unseal-ok-");
    const key = randomBytes(32);
    const keyFile = join(work, "data.key");
    writeFileSync(keyFile, `${key.toString("base64")}\n`, { mode: 0o600 });
    const plaintext = randomBytes(5000);
    const sealed = await sealBytes(plaintext, key, "arc_test_1", deploymentId);

    const outFile = join(work, "captured.bin");
    const captureScript = join(work, "capture.mjs");
    writeFileSync(
      captureScript,
      `import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
await pipeline(process.stdin, createWriteStream(${JSON.stringify(outFile)}));
`,
    );
    const ok = runUnseal(sealed, keyFile, "arc_test_1", deploymentId, captureScript);
    expect(ok.status, ok.stderr).toBe(0);
    expect(readFileSync(outFile)).toEqual(plaintext);

    // Child exit code 3 (update-required) is preserved even if child exits before reading EOF.
    const exit3Script = join(work, "exit3.mjs");
    writeFileSync(exit3Script, "process.exit(3);\n");
    const needsUpdate = runUnseal(sealed, keyFile, "arc_test_1", deploymentId, exit3Script);
    expect(needsUpdate.status).toBe(3);
  });

  it("rejects non-0600 key file, wrong key, tampered ciphertext, truncated stream, trailing bytes, and header mismatch", async () => {
    const work = makeTempDir("unseal-fail-");
    const key = randomBytes(32);
    const wrongKey = randomBytes(32);
    const keyFile = join(work, "data.key");
    const looseKeyFile = join(work, "loose.key");
    const wrongKeyFile = join(work, "wrong.key");
    writeFileSync(keyFile, `${key.toString("base64")}\n`, { mode: 0o600 });
    writeFileSync(looseKeyFile, `${key.toString("base64")}\n`, { mode: 0o644 });
    writeFileSync(wrongKeyFile, `${wrongKey.toString("base64")}\n`, { mode: 0o600 });

    const plaintext = randomBytes(3000);
    const sealed = await sealBytes(plaintext, key, "arc_ok", deploymentId);
    const drainScript = join(work, "drain.mjs");
    writeFileSync(drainScript, "process.stdin.resume();\n");

    // Non-0600 key file
    expect(runUnseal(sealed, looseKeyFile, "arc_ok", deploymentId, drainScript).status).not.toBe(0);
    // Wrong key
    expect(runUnseal(sealed, wrongKeyFile, "arc_ok", deploymentId, drainScript).status).not.toBe(0);
    // Header archiveId mismatch
    expect(runUnseal(sealed, keyFile, "arc_other", deploymentId, drainScript).status).not.toBe(0);
    // Header deploymentId mismatch
    expect(
      runUnseal(sealed, keyFile, "arc_ok", "dep_00000000-0000-4000-8000-000000000000", drainScript)
        .status,
    ).not.toBe(0);
    // Tampered ciphertext byte
    const tampered = Buffer.from(sealed);
    tampered[tampered.byteLength - 20] = (tampered[tampered.byteLength - 20] ?? 0) ^ 0xff;
    expect(runUnseal(tampered, keyFile, "arc_ok", deploymentId, drainScript).status).not.toBe(0);
    // Truncated stream
    expect(
      runUnseal(
        sealed.subarray(0, sealed.byteLength - 10),
        keyFile,
        "arc_ok",
        deploymentId,
        drainScript,
      ).status,
    ).not.toBe(0);
    // Trailing bytes after final chunk
    expect(
      runUnseal(
        Buffer.concat([sealed, Buffer.from([0])]),
        keyFile,
        "arc_ok",
        deploymentId,
        drainScript,
      ).status,
    ).not.toBe(0);
  });
});

describe("Host mounts, PostgreSQL 18 tools, and backup deduplication", () => {
  it("mounts agent-home at /workspaces and sets OPENSTEER_POSTGRES_BIN_DIR in compose.yaml and Containerfile", () => {
    const compose = parseYaml(readFileSync(join(deployHome, "compose.yaml"), "utf8"), {
      merge: true,
    }) as {
      services: { host: { environment: Record<string, string>; volumes: string[] } };
    };
    expect(compose.services.host.environment.OPENSTEER_AGENT_HOME).toBe("/workspaces");
    expect(compose.services.host.environment.OPENSTEER_POSTGRES_BIN_DIR).toBe(
      "/usr/lib/postgresql/18/bin",
    );
    expect(compose.services.host.volumes).toContain("agent-home:/workspaces");

    const containerfile = readFileSync(join(root, "deploy/container/Containerfile"), "utf8");
    expect(containerfile).toContain("postgresql-client-18");
    expect(containerfile).toContain("OPENSTEER_POSTGRES_BIN_DIR=/usr/lib/postgresql/18/bin");
  });

  it("removes the duplicate host-level restic backup timer and status on managed Homes while keeping it on self-hosted Homes", () => {
    const work = makeTempDir("backup-dedup-");
    const home = join(work, "home");
    const units = join(work, "units");
    const log = join(work, "systemctl.log");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    mkdirSync(units, { recursive: true });
    const bin = join(work, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "systemctl"),
      `#!/usr/bin/env bash\nprintf 'systemctl %s\\n' "$*" >> "${log}"\n[[ $1 != show ]] || echo no\n`,
      { mode: 0o755 },
    );

    const runScheduler = () =>
      spawnSync("bash", [join(deployHome, "install-scheduler.sh"), home, "opensteer-home"], {
        encoding: "utf8",
        env: { ...process.env, OPENSTEER_HOME_UNIT_DIR: units, PATH: `${bin}:${process.env.PATH}` },
      });

    // Self-hosted Home keeps the restic backup timer.
    expect(runScheduler().status).toBe(0);
    expect(existsSync(join(units, "opensteer-home-backup.timer"))).toBe(true);
    expect(existsSync(join(units, "opensteer-home-backup.service"))).toBe(true);

    // Managed Home removes any legacy backup timer and installs only update + maintain.
    writeFileSync(join(home, "managed"), "");
    expect(runScheduler().status).toBe(0);
    expect(existsSync(join(units, "opensteer-home-backup.timer"))).toBe(false);
    expect(existsSync(join(units, "opensteer-home-backup.service"))).toBe(false);
    expect(readFileSync(log, "utf8")).toContain(
      "systemctl disable --now opensteer-home-backup.timer",
    );

    // backup.sh skips scheduled-backup cleanly on managed Homes and cleans stale last-backup.json;
    // machine-status.sh omits lastBackup on managed Homes.
    writeFileSync(
      join(home, "last-backup.json"),
      JSON.stringify({ result: "ok", at: "2020-01-01T00:00:00Z" }),
    );
    const machineStatus = execFileSync(
      "bash",
      [
        "-c",
        `source "${join(deployHome, "machine-status.sh")}"; home_dir=$OPENSTEER_HOME_DIR; pod_snapshot() { echo 'host running healthy 101'; }; machine_status_json`,
      ],
      { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
    );
    expect(JSON.parse(machineStatus)).not.toHaveProperty("lastBackup");

    const scheduledBackup = spawnSync(
      "bash",
      [
        "-c",
        `source "${join(deployHome, "common.sh")}"; source "${join(deployHome, "backup.sh")}"; backup_command scheduled-backup`,
      ],
      { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
    );
    expect(scheduledBackup.status, scheduledBackup.stderr).toBe(0);
    expect(existsSync(join(home, "last-backup.json"))).toBe(false);

    const manualBackup = spawnSync(
      "bash",
      [
        "-c",
        `source "${join(deployHome, "common.sh")}"; source "${join(deployHome, "backup.sh")}"; backup_command backup`,
      ],
      { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
    );
    expect(manualBackup.status).not.toBe(0);
    expect(manualBackup.stderr).toContain("Opensteer Account");
  });
});

describe("moving away from a Cloud Computer (superseded handling)", () => {
  it("records superseded on maintain when Host /healthz reports superseded, stops pod, and keeps start/maintain/update/managed-unit stopped on reboot without looping", () => {
    const work = makeTempDir("superseded-");
    const home = join(work, "home");
    const release = join(home, "releases/1.0.0-test");
    mkdirSync(join(home, "boot"), { recursive: true, mode: 0o700 });
    mkdirSync(release, { recursive: true, mode: 0o700 });
    symlinkSync("releases/1.0.0-test", join(home, "current"));
    writeFileSync(join(home, "config.env"), "OPENSTEER_HOME_HOSTNAME=cc.example.test\n");
    writeFileSync(join(home, "managed"), "");
    writeFileSync(join(home, "boot/completed"), "");
    writeFileSync(join(home, "boot/original-token-path"), join(work, "orig-token"));

    const callsLog = join(work, "calls.log");
    const runSnippet = (script: string) =>
      spawnSync(
        "bash",
        [
          "-c",
          `set -euo pipefail
source "${join(deployHome, "common.sh")}"
source "${join(deployHome, "backup.sh")}"
source "${join(deployHome, "update.sh")}"
source "${join(deployHome, "machine-status.sh")}"
sync() { :; }
compose() { printf 'compose %s\\n' "$*" >> "${callsLog}"; }
start_pod() { printf 'start_pod\\n' >> "${callsLog}"; }
systemctl() { printf 'systemctl %s\\n' "$*" >> "${callsLog}"; }
${script}`,
        ],
        { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
      );

    // 1. Host /healthz returns { ok: true, superseded: true } -> host_is_superseded is true.
    const checkSuperseded = runSnippet(`
      host_container() { echo ''; }
      compose() { printf 'HTTP/1.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n{"ok":true,"superseded":true}'; }
      host_is_superseded
    `);
    expect(checkSuperseded.status).toBe(0);

    // Normal /healthz { ok: true } -> host_is_superseded is false.
    const checkNormal = runSnippet(`
      host_container() { echo ''; }
      compose() { printf 'HTTP/1.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n{"ok":true}'; }
      host_is_superseded
    `);
    expect(checkNormal.status).not.toBe(0);

    // 2. Simulate opensteer-home maintain catching superseded -> writes marker and stops pod.
    const maintainCatch = runSnippet(`
      pod_snapshot() { echo 'host running healthy 101'; }
      host_is_superseded() { return 0; }
      if [[ -f "$home_dir/superseded" ]]; then exit 99; fi
      snapshot=$(pod_snapshot)
      pid=$(snapshot_host_pid "$snapshot")
      if [[ -n $pid ]] && host_is_superseded; then
        durable_marker "$home_dir/superseded"
        compose down
      fi
    `);
    expect(maintainCatch.status).toBe(0);
    expect(existsSync(join(home, "superseded"))).toBe(true);
    expect(readFileSync(callsLog, "utf8")).toContain("compose down");

    // 3. On reboot with superseded marker, finish_managed_boot (from install.sh) exits 0 without starting unit!
    rmSync(callsLog);
    const installText = readFileSync(join(deployHome, "install.sh"), "utf8");
    const fnMatch = /^finish_managed_boot\(\) \{[\s\S]*?^\}/mu.exec(installText);
    expect(fnMatch).not.toBeNull();
    const rebootManaged = runSnippet(`
      pod_snapshot() { echo ''; }
      unit_prefix=opensteer-home
      token_path="$home_dir/boot/token"
      ${fnMatch![0]}
      finish_managed_boot completed
    `);
    expect(rebootManaged.status, rebootManaged.stderr).toBe(0);
    expect(existsSync(callsLog) ? readFileSync(callsLog, "utf8") : "").not.toContain(
      "systemctl start",
    );
    expect(existsSync(callsLog) ? readFileSync(callsLog, "utf8") : "").not.toContain("start_pod");
  });

  it("validates adoptsDeploymentId in managed-boot.sh (accepting valid, rejecting invalid or missing managedHome)", async () => {
    const work = makeTempDir("boot-adopts-");
    const { cert, key } = generateSelfSignedCert(work);
    let responseBody: Record<string, unknown> = {};
    const server = https.createServer(
      { cert: readFileSync(cert), key: readFileSync(key) },
      (_req, res) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(responseBody));
      },
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    activeServers.push(server);
    const port = (server.address() as { port: number }).port;
    const origin = `https://localhost:${port}`;

    const spec = join(work, "spec.json");
    const token = join(work, "token");
    const out = join(work, "out.json");
    writeFileSync(
      spec,
      JSON.stringify({
        cloudComputerId: computerId,
        hostname: "cc.example.test",
        accountOrigin: origin,
        installerUrl: "https://releases.example.test/installer.sh",
        installerSha256: "a".repeat(64),
      }),
      { mode: 0o600 },
    );
    writeFileSync(token, `${"b".repeat(43)}\n`, { mode: 0o600 });
    writeFileSync(
      join(work, "stat"),
      `#!/bin/bash
[[ "$1" == -c && "$2" == '%u:%a' && -f "$3" ]] || exit 1
case $(uname -s) in Darwin) mode=$(/usr/bin/stat -f %Lp "$3") ;; *) mode=$(/usr/bin/stat -c %a "$3") ;; esac
printf '0:%s\\n' "$mode"
`,
      { mode: 0o700 },
    );

    const images = Object.fromEntries(
      ["host", "runner", "browser-runtime", "browser-egress", "channel-runtime", "gateway"].map(
        (svc) => [svc, `registry.example.test/${svc}@sha256:${"c".repeat(64)}`],
      ),
    );
    const base = {
      hostname: "cc.example.test",
      accountOrigin: origin,
      setupCodeDigest: "d".repeat(64),
      release: { version: "0.1.219", images },
      ipv6Enabled: false,
      managedHome: {
        cloudComputerId: computerId,
        generation: 1,
        oidc: { clientId: oidcClientId, clientSecret: oidcClientSecret },
      },
      backup: {
        endpoint: "https://storage.example.test",
        bucket: "homes",
        prefix: computerId,
        repository: `s3:https://storage.example.test/homes/${computerId}`,
        accessKeyId: "ak",
        secretAccessKey: "sk",
        password: "pw",
      },
    };
    const env = { ...process.env, PATH: `${work}:${process.env.PATH}`, CURL_CA_BUNDLE: cert };

    // Valid adoptsDeploymentId succeeds.
    responseBody = { ...base, adoptsDeploymentId: deploymentId };
    await execFileAsync("bash", [join(deployHome, "managed-boot.sh"), "boot", spec, token, out], {
      env,
    });
    expect(JSON.parse(readFileSync(out, "utf8")).adoptsDeploymentId).toBe(deploymentId);
    expect(statSync(out).mode & 0o777).toBe(0o600);

    // Invalid adoptsDeploymentId is rejected.
    responseBody = { ...base, adoptsDeploymentId: "not-a-deployment-id" };
    await expect(
      execFileAsync("bash", [join(deployHome, "managed-boot.sh"), "boot", spec, token, out], {
        env,
      }),
    ).rejects.toThrow(/invalid Home boot configuration/u);

    // adoptsDeploymentId without managedHome is rejected.
    const { managedHome: _omitted, ...withoutManagedHome } = base;
    responseBody = { ...withoutManagedHome, adoptsDeploymentId: deploymentId };
    await expect(
      execFileAsync("bash", [join(deployHome, "managed-boot.sh"), "boot", spec, token, out], {
        env,
      }),
    ).rejects.toThrow(/invalid Home boot configuration/u);
  });
});
