import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import https from "node:https";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  CloudComputerTransferCopyingClaimResponseSchema,
  type TransferClaim,
} from "../packages/control-plane-protocol/src/main-computer-completion.js";
import { DeploymentIdSchema } from "../packages/core/src/index.js";

const execFileAsync = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const deployHome = join(root, "deploy/home");
const adoptScript = join(deployHome, "managed-adopt.py");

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
  readonly onTransferStatus?: (
    body: Record<string, unknown>,
    requestCount: number,
  ) => { status: number; body: unknown; headers?: Record<string, string> };
  readonly onNotHolding?: (
    body: Record<string, unknown>,
    requestCount: number,
  ) => { status: number; body: unknown };
}

async function startFakeAccount(dir: string, handlers: FakeAccountHandlers) {
  const { cert, key } = generateSelfSignedCert(dir);
  let claimRequests = 0;
  let downloadRequests = 0;
  let statusRequests = 0;
  let notHoldingRequests = 0;
  const authHeaders: string[] = [];
  const statusBodies: Record<string, unknown>[] = [];
  const notHoldingBodies: Record<string, unknown>[] = [];
  const claimBodies: unknown[] = [];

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
          claimBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          if (req.headers.authorization !== expectedBasicAuth) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(
              JSON.stringify({ error: { code: "unauthorized", message: "Bad credentials" } }),
            );
            return;
          }
          const reply = handlers.onClaim(claimRequests);
          if (reply.status === 200) {
            CloudComputerTransferCopyingClaimResponseSchema.parse(reply.body);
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
        if (
          req.method === "POST" &&
          url.pathname === `/v1/cloud-computers/${computerId}/transfer/status` &&
          handlers.onTransferStatus
        ) {
          statusRequests += 1;
          authHeaders.push(String(req.headers.authorization ?? ""));
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
          statusBodies.push(parsed);
          const reply = handlers.onTransferStatus(parsed, statusRequests);
          res.writeHead(reply.status, {
            "content-type": "application/json",
            ...reply.headers,
          });
          res.end(JSON.stringify(reply.body));
          return;
        }
        if (
          req.method === "POST" &&
          url.pathname === `/v1/cloud-computers/${computerId}/transfer/not-holding` &&
          handlers.onNotHolding
        ) {
          notHoldingRequests += 1;
          authHeaders.push(String(req.headers.authorization ?? ""));
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
            string,
            unknown
          >;
          notHoldingBodies.push(parsed);
          const reply = handlers.onNotHolding(parsed, notHoldingRequests);
          res.writeHead(reply.status, { "content-type": "application/json" });
          res.end(JSON.stringify(reply.body));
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
    getClaimBodies: () => claimBodies,
    getDownloadRequests: () => downloadRequests,
    getStatusRequests: () => statusRequests,
    getNotHoldingRequests: () => notHoldingRequests,
    getStatusBodies: () => statusBodies,
    getNotHoldingBodies: () => notHoldingBodies,
    getAuthHeaders: () => authHeaders,
  };
}

function makeClaim(
  origin: string,
  archiveBytes: Buffer,
  overrides: Partial<{
    transferId: string;
    archiveId: string;
    dataKey: string;
    completionToken: string;
    claimExpiresAt: string;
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
      url: `${origin}${overrides.urlPath ?? "/archives/arc_1"}`,
      downloadToken: `otd_${"D".repeat(43)}`,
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
    /** adopt leaves the Host user's secret copies behind, as a power loss mid-adopt would. */
    readonly leaveRunCopies?: boolean;
    readonly receiveExitCodes?: readonly (number | "wait" | "slow")[];
  },
) {
  const opsPath = join(dir, "fake-ops.sh");
  const logPath = join(dir, "ops.log");
  const counterPath = join(dir, "status-index");
  const adoptCounterPath = join(dir, "adopt-index");
  const modesPath = join(dir, "modes.log");
  const adoptDirPath = join(dir, "adopt-dir");
  const receivedPath = join(dir, "received");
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
# Whether managed-adopt.sh's secret copies exist as each action starts.
if [[ $action == adopt ]]; then dirname -- "$2" > "${adoptDirPath}"; fi
if [[ -f "${adoptDirPath}" && -e "$(cat "${adoptDirPath}")/run" ]]; then
  printf 'run-copies-present %s\n' "$action" >> "${logPath}"
fi
case "$action" in
  adopt)
    ${modeCheck}
    ${options.leaveRunCopies ? 'mkdir -p "$(dirname -- "$2")/run" && cp "$2" "$(dirname -- "$2")/run/data.key"' : ""}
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
  receive)
    cat >> "${receivedPath}"; printf '\\n' >> "${receivedPath}"
    codes=(${(options.receiveExitCodes ?? [0]).join(" ")})
    idx=$(wc -l < "${receivedPath}")
    code=\${codes[$((idx - 1))]:-\${codes[\${#codes[@]}-1]}}
    # "wait" runs on, as it does until the source's agents have stopped. "slow" can be stopped
    # only once it has been told to in vain.
    if [[ $code == slow ]]; then
      while [[ ! -f "${receivedPath}.missed" ]]; do sleep 0.02; done
      code=wait
    fi
    if [[ $code == wait ]]; then
      echo "$$" > "${receivedPath}.pid"; while :; do sleep 0.02; done
    fi
    exit "$code"
    ;;
  receive-stop)
    if [[ -f "${receivedPath}.pid" ]]; then
      if kill "$(cat "${receivedPath}.pid")"; then rm "${receivedPath}.pid"; fi
    else
      touch "${receivedPath}.missed"
    fi
    ;;
  *)
    exit 2
    ;;
esac
`,
    { mode: 0o700 },
  );
  return { opsPath, logPath, modesPath, receivedPath };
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
    expect(combinedOutput).not.toContain(claim.archive.downloadToken);
    expect(combinedOutput).not.toContain(oidcClientSecret);

    // After Host confirms completion, tokens, data key, archive, and claim metadata are removed.
    const adoptDir = join(home, "boot/adopt");
    for (const removed of [
      "completion.token",
      "data.key",
      "download.token",
      "archive.sealed",
      "claim.json",
    ]) {
      expect(existsSync(join(adoptDir, removed)), removed).toBe(false);
    }
    expect(JSON.parse(readFileSync(join(adoptDir, "state.json"), "utf8"))).toMatchObject({
      phase: "completed",
      transferId: claim.transferId,
    });

    const opsLog = readFileSync(ops.logPath, "utf8");
    expect(opsLog).toContain(
      `adopt ${join(adoptDir, "archive.sealed")} ${join(adoptDir, "data.key")} ${join(adoptDir, "completion.token")} ${claim.transferId} ${claim.fromEpoch}`,
    );
    expect(opsLog).toContain("start");
    expect(opsLog).not.toContain("reset-attempt");
  });

  describe("when the source sends the Home's files first", () => {
    const offerAt = (origin: string, transferId = "dtr_transfer_1") => ({
      transferId,
      deploymentId,
      archiveId: "arc_00000000-0000-4000-8000-000000000001",
      copies: [
        {
          name: "host",
          url: `${origin}/maintenance/v1/transfers/dtr/copies/host`,
          dataKey: Buffer.alloc(32, 3).toString("base64"),
          downloadToken: `otd_${"D".repeat(43)}`,
        },
      ],
    });
    const actions = (logPath: string) =>
      readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .map((line) => line.split(" ")[0]);

    it("receives them beside its questions, hands over the key by standard input alone, then adopts", async () => {
      const work = makeTempDir("adopt-files-");
      const home = join(work, "home");
      const archiveBytes = randomBytes(1024);
      let offer!: ReturnType<typeof offerAt>;
      let claim!: TransferClaim;
      const account = await startFakeAccount(work, {
        onClaim: (n) =>
          n === 1
            ? { status: 200, body: { claim: null } }
            : n < 20
              ? { status: 200, body: { claim: null, copy: offer } }
              : { status: 200, body: { claim } },
        onDownload: () => ({ status: 200, body: archiveBytes, contentLength: 1024 }),
      });
      offer = offerAt(account.origin);
      claim = makeClaim(account.origin, archiveBytes);
      mkdirSync(join(home, "boot/arrived/arc"), { recursive: true });
      const ops = createFakeOpsScript(work, {
        hostStatuses: ["down", "ok"],
        // Fails once, then runs until it is stopped.
        receiveExitCodes: [1, "wait"],
      });
      const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(result.code, result.stderr).toBe(0);
      expect(account.getClaimBodies()[0]).toEqual({ archive: "source", copies: true });
      expect(actions(ops.logPath).filter((action) => action !== "host-status")).toEqual([
        "receive",
        "receive",
        "receive-stop",
        "adopt",
        "start",
      ]);
      const received = readFileSync(ops.receivedPath, "utf8").trim().split("\n");
      expect(received.map((line) => JSON.parse(line) as unknown)).toEqual([offer, offer]);
      const { dataKey } = offer.copies[0]!;
      expect(readFileSync(ops.logPath, "utf8")).not.toContain(dataKey);
      expect(result.stdout + result.stderr).not.toContain(dataKey);
      // What arrived goes once the Home runs, not before.
      expect(existsSync(join(home, "boot/arrived"))).toBe(false);
    });

    it("goes on trying however often receiving has failed", async () => {
      const program = [
        "import importlib.util, json, sys, time, types",
        `spec = importlib.util.spec_from_file_location("adopt", ${JSON.stringify(adoptScript)})`,
        "module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)",
        "adopter = object.__new__(module.AdoptionController)",
        "adopter.receiving = types.SimpleNamespace(poll=lambda: 6)",
        "adopter.receiving_transfer = None; adopter.max_backoff = 30.0",
        // A disk that was full for about 17 hours.
        "adopter.receive_failures = 2000; adopter.next_receive = 0.0",
        "adopter._receive(None)",
        "print(json.dumps(adopter.receive_failures))",
      ].join("\n");
      const { stdout } = await execFileAsync("python3", ["-I", "-c", program]);
      expect(stdout.trim().split("\n").at(-1)).toBe("2001");
    });

    it("stops receiving when the move is given up, and keeps waiting for another", async () => {
      const work = makeTempDir("adopt-files-ended-");
      const home = join(work, "home");
      let first!: ReturnType<typeof offerAt>;
      let second!: ReturnType<typeof offerAt>;
      const account = await startFakeAccount(work, {
        onClaim: (n) =>
          n < 4
            ? { status: 200, body: { claim: null, copy: first } }
            : n < 6
              ? { status: 200, body: { claim: null } }
              : n < 9
                ? { status: 200, body: { claim: null, copy: second } }
                : { status: 404, body: { error: { code: "not_found", message: "Gone" } } },
      });
      first = offerAt(account.origin);
      second = offerAt(account.origin, "dtr_transfer_2");
      const ops = createFakeOpsScript(work, {
        hostStatuses: ["down"],
        receiveExitCodes: ["wait"],
      });
      const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(result.code, result.stderr).toBe(78);
      // A stop that comes before there is anything to stop is said again.
      expect(actions(ops.logPath).filter((action, at, all) => action !== all[at - 1])).toEqual([
        "receive",
        "receive-stop",
        "receive",
        "receive-stop",
      ]);
    });

    it("stops one that has only just begun", async () => {
      const work = makeTempDir("adopt-files-begun-");
      const home = join(work, "home");
      let offer!: ReturnType<typeof offerAt>;
      const account = await startFakeAccount(work, {
        onClaim: (n) =>
          n === 1
            ? { status: 200, body: { claim: null, copy: offer } }
            : { status: 404, body: { error: { code: "not_found", message: "Gone" } } },
      });
      offer = offerAt(account.origin);
      const ops = createFakeOpsScript(work, {
        hostStatuses: ["down"],
        receiveExitCodes: ["slow"],
      });
      const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(result.code, result.stderr).toBe(78);
      const stops = actions(ops.logPath).filter((action) => action === "receive-stop");
      expect(stops.length).toBeGreaterThan(1);
    });

    it("asks for the archive at once when the files are here", async () => {
      const work = makeTempDir("adopt-files-soon-");
      const home = join(work, "home");
      let offer!: ReturnType<typeof offerAt>;
      const asked: number[] = [];
      const account = await startFakeAccount(work, {
        onClaim: (n) => {
          asked.push(Date.now());
          return n < 2
            ? { status: 200, body: { claim: null, copy: offer } }
            : { status: 404, body: { error: { code: "not_found", message: "Gone" } } };
        },
      });
      offer = offerAt(account.origin);
      const ops = createFakeOpsScript(work, { hostStatuses: ["down"], receiveExitCodes: [0] });
      // As a Cloud Computer asks while nothing goes on.
      const result = await runAdopt(home, account.origin, account.cert, ops.opsPath, [
        "--poll-interval-seconds",
        "12",
      ]);
      expect(result.code, result.stderr).toBe(78);
      expect(asked).toHaveLength(2);
      expect(asked[1]! - asked[0]!).toBeLessThan(2_000);
    });

    it("goes on asking as while the files came, and never more often than the Account answers", async () => {
      const program = [
        "import importlib.util, io, json, sys, types",
        `spec = importlib.util.spec_from_file_location("adopt", ${JSON.stringify(adoptScript)})`,
        "module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)",
        "adopter = object.__new__(module.AdoptionController)",
        "adopter.poll_interval = 12.0; adopter.poll_jitter = 0.0; adopter.max_backoff = 60.0",
        "adopter.receiving = None; adopter.receiving_transfer = None; adopter.received = False",
        "adopter.receive_failures = 0; adopter.next_receive = 0.0; adopter.ops_cmd = 'ops'",
        "clock = [0.0]; module.log = lambda text: None",
        "module.time = types.SimpleNamespace(monotonic=lambda: clock[0])",
        "def rest(seconds): clock[0] += max(seconds, 0.001)",
        "module.sleep_interruptible = rest",
        // The files come for 95 s; run again, it ends after a second each time.
        "runs = [95.0]",
        "def start(*args, **options):",
        "    ends = clock[0] + (runs.pop() if runs else 1.0)",
        "    poll = lambda: 0 if clock[0] >= ends else None",
        "    return types.SimpleNamespace(poll=poll, stdin=io.StringIO())",
        "module.subprocess = types.SimpleNamespace(Popen=start, PIPE=None)",
        "asked = []",
        "while clock[0] < 600:",
        "    asked.append(clock[0]); clock[0] += 0.05",
        "    adopter._receive({'transferId': 'dtr_transfer_1'}); adopter._wait_for_archive()",
        "most = max(sum(1 for at in asked if begin <= at < begin + 60) for begin in asked)",
        "gaps = [b - a for a, b in zip(asked, asked[1:]) if a >= 95]",
        "print(json.dumps([most, max(gaps), sorted(gaps)[len(gaps) // 2]]))",
      ].join("\n");
      const { stdout } = await execFileAsync("python3", ["-I", "-c", program]);
      const [mostInAMinute, longestWait, usualWait] = JSON.parse(stdout.trim()) as [
        number,
        number,
        number,
      ];
      // `BootRateLimit` in the Account's routes for Cloud Computers.
      expect(mostInAMinute).toBeLessThanOrEqual(20);
      expect(longestWait).toBeLessThan(5);
      expect(usualWait).toBeGreaterThan(3.9);
    });

    it("asks an Account from before copies as it always did", async () => {
      const work = makeTempDir("adopt-files-old-");
      const home = join(work, "home");
      const account = await startFakeAccount(work, {
        onClaim: (n) =>
          n === 1
            ? { status: 400, body: { error: { code: "bad_request", message: "Unknown field" } } }
            : { status: 401, body: { error: { code: "unauthorized", message: "Gone" } } },
      });
      const ops = createFakeOpsScript(work, { hostStatuses: ["down"] });
      const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(result.code, result.stderr).toBe(78);
      expect(account.getClaimBodies()).toEqual([
        { archive: "source", copies: true },
        { archive: "source" },
      ]);
    });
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
        fromEpoch: 1,
        archiveId: "arc_reuse",
        sizeBytes: archiveBytes.byteLength,
        url: freshClaim.archive.url,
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

    // Second scenario: the source refuses the download (403), then the fresh claim's URL succeeds.
    const work2 = makeTempDir("adopt-url-403-");
    const home2 = join(work2, "home");
    const archive2 = randomBytes(1024);
    const account2 = await startFakeAccount(work2, {
      onClaim: (n) => ({
        status: 200,
        body: {
          claim: makeClaim(account2.origin, archive2, {
            urlPath: n === 1 ? "/archives/refused" : "/archives/fresh",
            completionToken: `otc_${(n === 1 ? "1" : "2").repeat(43)}`,
          }),
        },
      }),
      onDownload: (pathname) => {
        if (pathname === "/archives/refused") return { status: 403, body: Buffer.from("refused") };
        return { status: 200, body: archive2 };
      },
    });
    const ops2 = createFakeOpsScript(work2, { hostStatuses: ["ok"] });
    const res2 = await runAdopt(home2, account2.origin, account2.cert, ops2.opsPath);
    expect(res2.code, res2.stderr).toBe(0);
    expect(account2.getClaimRequests()).toBe(2);
    expect(account2.getDownloadRequests()).toBe(2);
  });

  it("rests before it asks again when a fresh claim's download is refused too", async () => {
    const work = makeTempDir("adopt-refused-again-");
    const archive = randomBytes(1024);
    const asked: number[] = [];
    let claim!: TransferClaim;
    const account = await startFakeAccount(work, {
      onClaim: () => ({ status: 200, body: { claim } }),
      onDownload: (_path, n) => {
        asked.push(performance.now());
        return n < 5
          ? { status: 403, body: Buffer.from("refused") }
          : { status: 200, body: archive };
      },
    });
    claim = makeClaim(account.origin, archive);
    const ops = createFakeOpsScript(work, { hostStatuses: ["ok"] });
    const result = await runAdopt(join(work, "home"), account.origin, account.cert, ops.opsPath);
    expect(result.code, result.stderr).toBe(0);
    const rests = asked.slice(1).map((at, index) => at - asked[index]!);
    expect(rests).toHaveLength(4);
    // The first refusal may be an old token, so its fresh claim is tried at once.
    for (const rest of rests.slice(1)) expect(rest).toBeGreaterThan(190);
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
              archiveId: "arc_2",
              urlPath: "/archives/2",
            }),
          },
        };
      },
      onTransferStatus: () => ({ status: 200, body: { status: "cancelled" } }),
      onNotHolding: () => ({ status: 200, body: { recorded: true, waiting: true } }),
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
      writeFileSync(join(adoptDir, "download.token"), `${claim.archive.downloadToken}\n`, {
        mode: 0o600,
      });
      writeFileSync(
        join(adoptDir, "claim.json"),
        JSON.stringify({
          transferId: claim.transferId,
          deploymentId,
          fromEpoch: claim.fromEpoch,
          archiveId: claim.archive.manifest.archiveId,
          sizeBytes: archiveBytes.byteLength,
          url: claim.archive.url,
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
      writeFileSync(join(adoptDir, "download.token"), `${claim.archive.downloadToken}\n`, {
        mode: 0o600,
      });
      writeFileSync(
        join(adoptDir, "claim.json"),
        JSON.stringify({
          transferId: claim.transferId,
          deploymentId,
          fromEpoch: claim.fromEpoch,
          archiveId: claim.archive.manifest.archiveId,
          sizeBytes: archiveBytes.byteLength,
          url: claim.archive.url,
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
      writeFileSync(join(adoptDir, "download.token"), `${claim.archive.downloadToken}\n`, {
        mode: 0o600,
      });
      writeFileSync(
        join(adoptDir, "claim.json"),
        JSON.stringify({
          transferId: claim.transferId,
          deploymentId,
          fromEpoch: claim.fromEpoch,
          archiveId: claim.archive.manifest.archiveId,
          sizeBytes: archiveBytes.byteLength,
          url: claim.archive.url,
          claimExpiresAt: claim.claimExpiresAt,
        }),
        { mode: 0o600 },
      );
      writeFileSync(
        join(adoptDir, "state.json"),
        JSON.stringify({ phase: "adopting", transferId: claim.transferId }),
        { mode: 0o600 },
      );
      // The Host user's copies a power loss mid-adopt left behind, and that adopt left again.
      mkdirSync(join(adoptDir, "run"), { mode: 0o700 });
      writeFileSync(join(adoptDir, "run/data.key"), `${claim.archive.dataKey}\n`, { mode: 0o600 });

      const ops = createFakeOpsScript(work, { hostStatuses: ["ok"], leaveRunCopies: true });
      const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(res.code, res.stderr).toBe(0);
      const lines = readFileSync(ops.logPath, "utf8").trim().split("\n");
      expect(lines[0]).toMatch(/^reset-attempt/u);
      expect(lines[1]).toMatch(/^adopt /u);
      // Gone before the retry, and again as soon as that adopt returned.
      expect(lines).not.toContain("run-copies-present adopt");
      expect(lines).not.toContain("run-copies-present host-status");
      expect(existsSync(join(adoptDir, "run"))).toBe(false);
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

  it("reconciles waiting adopted targets with the Account: keeps volumes on 404, stops and reports not-holding on replaced or cancelled claims", async () => {
    const archiveBytes = randomBytes(1024);

    // 1. Generic 404 on /transfer/status never erases volumes; once Host confirms ok it completes.
    {
      const work = makeTempDir("adopt-status-404-");
      const home = join(work, "home");
      const token = `otc_${"N".repeat(43)}`;
      const account = await startFakeAccount(work, {
        onClaim: () => {
          throw new Error("Must not re-claim while adopted Host is waiting");
        },
        onTransferStatus: () => ({
          status: 404,
          body: { error: { code: "not_found", message: "Transfer not found" } },
        }),
        onNotHolding: () => {
          throw new Error("Must not report not-holding on a 404");
        },
      });
      const adoptDir = join(home, "boot/adopt");
      mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(adoptDir, "completion.token"), `${token}\n`, { mode: 0o600 });
      writeFileSync(
        join(adoptDir, "state.json"),
        JSON.stringify({ phase: "adopted", transferId: "dtr_404_wait" }),
        { mode: 0o600 },
      );
      const ops = createFakeOpsScript(work, {
        hostStatuses: ["waiting", "waiting", "waiting", "ok"],
      });
      const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(res.code, res.stderr).toBe(0);
      expect(account.getStatusRequests()).toBeGreaterThanOrEqual(1);
      expect(account.getNotHoldingRequests()).toBe(0);
      expect(readFileSync(ops.logPath, "utf8")).not.toContain("reset-attempt");
      expect(res.stderr).not.toContain(token);
      expect(account.getStatusBodies()[0]).toEqual({
        transferId: "dtr_404_wait",
        completionTokenSha256: createHash("sha256").update(token).digest("base64url"),
      });
    }

    // 2. Explicit claim-replaced / completed-elsewhere / cancelled stops waiting, wipes volumes,
    //    reports not-holding to the Account, and exits 78.
    for (const reason of ["claim-replaced", "completed-elsewhere", "cancelled"] as const) {
      const work = makeTempDir(`adopt-status-${reason}-`);
      const home = join(work, "home");
      const token = `otc_${"X".repeat(43)}`;
      const account = await startFakeAccount(work, {
        onClaim: () => {
          throw new Error("Must not loop back to claim after explicit terminal transfer status");
        },
        onTransferStatus: (_body, n) => ({
          status: 200,
          body: { status: n === 1 ? "active" : reason },
        }),
        onNotHolding: () => ({ status: 200, body: { recorded: true } }),
      });
      const adoptDir = join(home, "boot/adopt");
      mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(adoptDir, "archive.sealed"), archiveBytes, { mode: 0o600 });
      writeFileSync(join(adoptDir, "completion.token"), `${token}\n`, { mode: 0o600 });
      writeFileSync(
        join(adoptDir, "state.json"),
        JSON.stringify({ phase: "adopted", transferId: `dtr_${reason}` }),
        { mode: 0o600 },
      );
      const ops = createFakeOpsScript(work, { hostStatuses: ["waiting"] });
      const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
      expect(res.code, res.stderr).toBe(78);
      expect(account.getStatusRequests()).toBeGreaterThanOrEqual(2);
      expect(account.getNotHoldingRequests()).toBe(1);
      expect(account.getNotHoldingBodies()[0]).toEqual({
        transferId: `dtr_${reason}`,
        reason,
      });
      expect(readFileSync(ops.logPath, "utf8")).toContain("reset-attempt");
      expect(existsSync(join(adoptDir, "completion.token"))).toBe(false);
      expect(existsSync(join(adoptDir, "archive.sealed"))).toBe(false);
      expect(res.stderr).not.toContain(token);
    }
  });

  it("keeps the adopted transfer across a failed status check until the Account confirms cancellation", async () => {
    const work = makeTempDir("adopt-status-retry-");
    const home = join(work, "home");
    const adoptDir = join(home, "boot/adopt");
    mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
    const transferId = "dtr_retry";
    const state = join(adoptDir, "state.json");
    writeFileSync(state, JSON.stringify({ phase: "adopted", transferId }), { mode: 0o600 });
    const ops = createFakeOpsScript(work, { hostStatuses: ["superseded"] });
    const account = await startFakeAccount(work, {
      // End an incorrect return to polling promptly.
      onClaim: () => ({ status: 401, body: { error: { code: "unauthorized", message: "Gone" } } }),
      onTransferStatus: (_body, n) => {
        expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ phase: "adopted", transferId });
        expect(readFileSync(ops.logPath, "utf8")).not.toContain("reset-attempt");
        return n === 1 ? { status: 503, body: {} } : { status: 200, body: { status: "cancelled" } };
      },
      onNotHolding: () => ({ status: 200, body: { recorded: true } }),
    });
    const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(result.code, result.stderr).toBe(78);
    expect(account.getStatusBodies()).toEqual([{ transferId }, { transferId }]);
    expect(account.getClaimRequests()).toBe(0);
    expect(account.getNotHoldingBodies()).toEqual([{ transferId, reason: "cancelled" }]);
    expect(readFileSync(ops.logPath, "utf8")).toContain("reset-attempt");
    expect(existsSync(state)).toBe(false);
  });

  it("keeps an unacknowledged not-holding report and exits for a restart, then sends it again and stops once acknowledged", async () => {
    const work = makeTempDir("adopt-not-holding-pending-");
    const home = join(work, "home");
    let accountUp = false;
    const account = await startFakeAccount(work, {
      onClaim: () => {
        throw new Error("Must not claim again after the transfer was cancelled");
      },
      onTransferStatus: () => ({ status: 200, body: { status: "cancelled" } }),
      onNotHolding: () =>
        accountUp
          ? { status: 200, body: { recorded: true } }
          : { status: 503, body: { error: { code: "unavailable", message: "down" } } },
    });
    const adoptDir = join(home, "boot/adopt");
    mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(adoptDir, "state.json"),
      JSON.stringify({ phase: "adopted", transferId: "dtr_pending" }),
      { mode: 0o600 },
    );
    const ops = createFakeOpsScript(work, { hostStatuses: ["waiting"] });

    // The Account is out of reach: the report stays on disk and systemd is asked to run again.
    const first = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(first.code, first.stderr).toBe(1);
    expect(account.getNotHoldingRequests()).toBe(5);
    expect(JSON.parse(readFileSync(join(adoptDir, "state.json"), "utf8"))).toEqual({
      phase: "not_holding",
      transferId: "dtr_pending",
      reason: "cancelled",
    });

    // The next run sends it again; once acknowledged, the record goes and it stops for good.
    accountUp = true;
    const second = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(second.code, second.stderr).toBe(78);
    expect(account.getNotHoldingRequests()).toBe(6);
    expect(account.getNotHoldingBodies().at(-1)).toEqual({
      transferId: "dtr_pending",
      reason: "cancelled",
    });
    expect(existsSync(join(adoptDir, "state.json"))).toBe(false);
  });

  it("goes back to claiming when the Account answers a newer transfer for this computer is open", async () => {
    const work = makeTempDir("adopt-not-holding-waiting-");
    const home = join(work, "home");
    const account = await startFakeAccount(work, {
      // Back to claim polling: nothing ready yet, then the purchase is called off to end the run.
      onClaim: (n) =>
        n === 1
          ? { status: 200, body: { claim: null } }
          : { status: 401, body: { error: { code: "unauthorized", message: "Gone" } } },
      onTransferStatus: () => ({ status: 200, body: { status: "cancelled" } }),
      onNotHolding: () => ({ status: 200, body: { recorded: true, waiting: true } }),
    });
    const adoptDir = join(home, "boot/adopt");
    mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(adoptDir, "state.json"),
      JSON.stringify({ phase: "adopted", transferId: "dtr_replaced" }),
      { mode: 0o600 },
    );
    const ops = createFakeOpsScript(work, { hostStatuses: ["waiting"] });
    const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(account.getNotHoldingRequests()).toBe(1);
    expect(account.getClaimRequests()).toBe(2);
    expect(res.stderr).toContain("waiting for it");
    expect(res.code, res.stderr).toBe(78);
  });

  it("waits after a cancelled transfer reports waiting and completes a later transfer", async () => {
    const work = makeTempDir("adopt-not-holding-second-move-");
    const home = join(work, "home");
    const archiveBytes = Buffer.from("second-transfer-archive");
    let secondClaim: ReturnType<typeof makeClaim> | undefined;
    const account = await startFakeAccount(work, {
      onClaim: (n) =>
        n === 1
          ? { status: 200, body: { claim: null } }
          : { status: 200, body: { claim: secondClaim } },
      onDownload: () => ({ status: 200, body: archiveBytes }),
      onTransferStatus: () => ({ status: 200, body: { status: "cancelled" } }),
      onNotHolding: () => ({ status: 200, body: { recorded: true, waiting: true } }),
    });
    secondClaim = makeClaim(account.origin, archiveBytes, {
      transferId: "dtr_second",
    });
    const adoptDir = join(home, "boot/adopt");
    mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(adoptDir, "state.json"),
      JSON.stringify({ phase: "adopted", transferId: "dtr_cancelled" }),
      { mode: 0o600 },
    );
    const ops = createFakeOpsScript(work, { hostStatuses: ["waiting", "ok"] });
    const res = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(res.code, res.stderr).toBe(0);
    expect(account.getNotHoldingRequests()).toBe(1);
    expect(account.getNotHoldingBodies()).toEqual([
      { transferId: "dtr_cancelled", reason: "cancelled" },
    ]);
    expect(account.getClaimRequests()).toBe(2);
    expect(account.getDownloadRequests()).toBe(1);
    const opsLog = readFileSync(ops.logPath, "utf8");
    expect(opsLog).toContain("reset-attempt");
    expect(opsLog).toContain("dtr_second 1");
    expect(JSON.parse(readFileSync(join(adoptDir, "state.json"), "utf8"))).toEqual({
      phase: "completed",
      transferId: "dtr_second",
    });
  });
});

const composeAvailable = spawnSync("docker", ["compose", "version"]).status === 0;

describe("managed-adopt.sh adopt (the Compose run of the Host's adoption tool)", () => {
  it("runs the tool under the no-network Compose layer, with one fixed private copy of its secrets", () => {
    const work = makeTempDir("adopt-ops-");
    const home = join(work, "home");
    const adoptDir = join(home, "boot/adopt");
    // A release of its own, whose Host image is known.
    const release = join(work, "release");
    cpSync(deployHome, release, { recursive: true });
    writeFileSync(
      join(release, "images.env"),
      "OPENSTEER_HOME_HOST_IMAGE=example.invalid/host@sha256:1\n",
    );
    mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "config.env"),
      "COMPOSE_PROJECT_NAME='opensteer-home'\nOPENSTEER_HOME_HOSTNAME=cc.example.test\n",
    );
    const archive = join(adoptDir, "archive.sealed");
    writeFileSync(archive, "sealed archive bytes", { mode: 0o600 });
    writeFileSync(join(adoptDir, "data.key"), "key\n", { mode: 0o600 });
    writeFileSync(join(adoptDir, "completion.token"), "token\n", { mode: 0o600 });
    // A copy a power loss left behind is replaced, never kept beside the new one.
    mkdirSync(join(adoptDir, "run"), { mode: 0o755 });
    writeFileSync(join(adoptDir, "run/stale"), "old");
    const calls = join(work, "calls");
    const run = join(adoptDir, "run");
    // Compose is reached through `env -i … docker compose`; the stand-ins record what it was given.
    const stubs = `
env() {
  printf '%s\\n' "$*" >> "${calls}"
  if [[ " $* " == *" run "* ]]; then
    printf 'stdin=%s\\n' "$(cat)" >> "${calls}"
    printf 'run=%s\\n' "$(ls "${run}" | tr '\\n' ' ')" >> "${calls}"
    case $(uname -s) in Darwin) m=$(/usr/bin/stat -f %Lp "${run}") ;; *) m=$(stat -c %a "${run}") ;; esac
    printf 'mode=%s\\n' "$m" >> "${calls}"
  fi
}
install() {
  local args=()
  while (($#)); do case $1 in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
  command install "\${args[@]}"
}
docker() {
  printf '%s\\n' "$*" >> "${calls}.docker"
  if [[ $* == "volume inspect "* ]]; then echo "${work}/volume"; fi
}
write_caddyfile() { :; }
export -f env install docker`;
    const result = spawnSync(
      "bash",
      [
        "-c",
        `${stubs}\nexec bash "${join(release, "managed-adopt.sh")}" adopt "$@"`,
        "managed-adopt.sh",
        archive,
        join(adoptDir, "data.key"),
        join(adoptDir, "completion.token"),
        "dtr_1",
        "5",
      ],
      { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
    );
    expect(result.status, result.stderr).toBe(0);
    const said = readFileSync(calls, "utf8");
    const runLine = said.split("\n").find((line) => line.includes(" run "))!;
    expect(runLine).not.toContain("--network");
    expect(runLine).toContain("--from-epoch 5");
    // The no-network layer is the last file, so no other layer gives the Host a network back.
    const files = [...runLine.matchAll(/ -f (\S+)/gu)].map((match) => match[1]);
    expect(files.at(-1)).toBe(join(release, "compose.adopt.yaml"));
    expect(runLine).toContain(`-v ${run}/data.key:/run/adopt/data.key:ro`);
    expect(said).toContain("stdin=sealed archive bytes\n");
    expect(said).toContain("run=completion.token data.key \n");
    expect(said).toContain("mode=700\n");
    expect(existsSync(run)).toBe(false);

    // Whoever reads the archive's database sees the folder it lies in, and nothing else.
    // It lies in a volume, on the disk the Home's own are on.
    const reading = join(work, "volume");
    expect(statSync(reading).mode & 0o777).toBe(0o700);
    expect(runLine).toContain(`-v ${reading}:/run/adopt/reading `);
    expect(runLine).toContain("--reading /run/adopt/reading");
    const reader = readFileSync(`${calls}.docker`, "utf8")
      .split("\n")
      .find((line) => line.startsWith("run "))!;
    for (const flag of [
      "--network none",
      "--read-only",
      "--cap-drop ALL",
      "--security-opt no-new-privileges",
      "--user 10001:10001",
    ])
      expect(reader).toContain(flag);
    expect(
      [...reader.matchAll(/ (?:-v|--mount|-e|--env|--env-file) (\S+)/gu)].map((m) => m[1]),
    ).toEqual(["opensteer-home-reading:/run/reading:ro"]);
    expect(reader).toMatch(
      / example\.invalid\/host@sha256:1 dist\/deployment-transfer\.js read-dump /u,
    );
    expect(readFileSync(`${calls}.docker`, "utf8").trimEnd()).toMatch(
      /\nrm -f opensteer-home-read-dump\nvolume rm -f opensteer-home-reading$/u,
    );

    // A restore hands over its fence the same way: one private copy, no network, nothing in the
    // command line but the epoch. Never while a Host of this Home runs.
    const credential = join(adoptDir, "host.credential");
    writeFileSync(credential, "osc_secret\n", { mode: 0o600 });
    const restored = (host = "") =>
      spawnSync(
        "bash",
        [
          "-c",
          `${stubs.replace("env() {", `env() { [[ " $* " != *" ps -q host "* ]] || { printf '%s' "${host}"; return; }`)}
           exec bash "${join(release, "managed-adopt.sh")}" restored 7 "${credential}"`,
        ],
        { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
      );
    writeFileSync(calls, "");
    const running = restored("0123abc");
    expect(running.status).not.toBe(0);
    expect(running.stderr).toContain("Stop this Home");
    expect(readFileSync(calls, "utf8")).toBe("");
    const done = restored();
    expect(done.status, done.stderr).toBe(0);
    const fenced = readFileSync(calls, "utf8");
    const fenceLine = fenced.split("\n").find((line) => line.includes(" run "))!;
    expect(fenceLine).toContain(
      "deployment-transfer.js restored --epoch 7 --host-credential-file /run/adopt/host.credential",
    );
    expect(fenceLine).toContain(`-f ${join(release, "compose.adopt.yaml")}`);
    expect(fenced).toContain("run=host.credential \n");
    expect(fenced).toContain("mode=700\n");
    expect(fenced).not.toContain("osc_secret");
    expect(existsSync(run)).toBe(false);

    // Older handoffs have no copy time. A reviewed copy supplies it independently of the lease.
    expect(fenceLine).not.toContain("--snapshot-created-at");
    writeFileSync(
      join(home, "boot/restore-lease.json"),
      JSON.stringify({ epoch: 7, snapshotCreatedAt: "2026-12-24T11:54:45-08:00" }),
      { mode: 0o600 },
    );
    writeFileSync(calls, "");
    const timed = restored();
    expect(timed.status, timed.stderr).toBe(0);
    expect(readFileSync(calls, "utf8")).toContain(
      "--snapshot-created-at 2026-12-24T11:54:45-08:00",
    );

    // A reset also takes a one-off adopt container a power loss left, which holds the volumes.
    const reset = spawnSync(
      "bash",
      ["-c", `${stubs}\nexec bash "${join(release, "managed-adopt.sh")}" reset-attempt`],
      { encoding: "utf8", env: { ...process.env, OPENSTEER_HOME_DIR: home } },
    );
    expect(reset.status, reset.stderr).toBe(0);
    expect(readFileSync(calls, "utf8").trim().split("\n").at(-1)).toMatch(
      / down --volumes --remove-orphans$/u,
    );
    // Every release carries the layer.
    expect(readFileSync(join(deployHome, "common.sh"), "utf8")).toMatch(
      /release_files=\([^)]*compose\.adopt\.yaml/u,
    );
  });

  it.skipIf(!composeAvailable)(
    "gives the Host no network but its PostgreSQL socket, as Compose itself reads the layers",
    () => {
      const work = makeTempDir("adopt-compose-");
      const env = join(work, "env");
      writeFileSync(
        env,
        ["HOST", "GATEWAY", "RUNNER", "BROWSER_RUNTIME", "BROWSER_EGRESS", "CHANNEL_RUNTIME"]
          .map((name) => `OPENSTEER_HOME_${name}_IMAGE=example.invalid/${name.toLowerCase()}:1`)
          .concat(["OPENSTEER_HOME_HOSTNAME=cc.example.test", "OPENSTEER_HOME_RELEASE_DIR=/tmp"])
          .join("\n"),
      );
      const config = execFileSync(
        "docker",
        [
          "compose",
          "--project-directory",
          work,
          "--env-file",
          env,
          ...["compose.yaml", "compose.ipv6.yaml", "compose.adopt.yaml"].flatMap((file) => [
            "-f",
            join(deployHome, file),
          ]),
          "config",
          "--format",
          "json",
          "--no-path-resolution",
        ],
        { encoding: "utf8" },
      );
      const host = (
        JSON.parse(config) as {
          services: {
            host: {
              network_mode?: string;
              volumes: { source: string; target: string }[];
            };
          };
        }
      ).services.host;
      expect(host.network_mode).toBe("none");
      expect(host.volumes.map((volume) => `${volume.source}:${volume.target}`)).toContain(
        "postgres-socket:/var/run/postgresql",
      );
    },
  );
});

describe("managed-adopt.sh receive (the files that come before the archive)", () => {
  it("runs with the Home's network, one container by a fixed name, the offer on standard input", () => {
    const work = makeTempDir("receive-ops-");
    const home = join(work, "home");
    mkdirSync(join(home, "boot"), { recursive: true });
    writeFileSync(
      join(home, "config.env"),
      "COMPOSE_PROJECT_NAME='opensteer-home'\nOPENSTEER_HOME_HOSTNAME=cc.example.test\n",
    );
    const calls = join(work, "calls");
    const stubs = `
env() { printf '%s\\n' "$*" >> "${calls}"; printf 'stdin=%s\\n' "$(cat)" >> "${calls}"; return 5; }
docker() { printf 'docker %s\\n' "$*" >> "${calls}"; }
install() {
  local args=()
  while (($#)); do case $1 in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
  command install "\${args[@]}"
}
export -f env docker install`;
    const result = spawnSync(
      "bash",
      ["-c", `${stubs}\nexec bash "${join(deployHome, "managed-adopt.sh")}" receive`],
      {
        encoding: "utf8",
        input: '{"the":"offer"}',
        env: { ...process.env, OPENSTEER_HOME_DIR: home },
      },
    );
    // The tool's own status says why it ended.
    expect(result.status, result.stderr).toBe(5);
    const said = readFileSync(calls, "utf8");
    expect(said).toMatch(/^docker rm -f opensteer-home-receive\n/u);
    const line = said.split("\n").find((entry) => entry.includes(" run "))!;
    expect(line).not.toContain("compose.adopt.yaml");
    expect(line).toContain("--name opensteer-home-receive");
    expect(line).toContain(`-v ${home}/boot/arrived:/arrived host node`);
    expect(line).not.toContain("offer");
    expect(said).toContain('stdin={"the":"offer"}\n');
    expect(statSync(join(home, "boot/arrived")).mode & 0o777).toBe(0o700);
  });
});

describe("managed-adopt.sh and Opensteer's own tables", () => {
  it("makes them beside the files, once for each version, and hands them to adopt", () => {
    const work = makeTempDir("tables-ops-");
    const home = join(work, "home");
    const adoptDir = join(home, "boot/adopt");
    mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(home, "config.env"),
      "COMPOSE_PROJECT_NAME='opensteer-home'\nOPENSTEER_HOME_HOSTNAME=cc.example.test\n",
    );
    // A release of its own, whose Host image is known.
    const release = join(work, "release");
    cpSync(deployHome, release, { recursive: true });
    const version = (name: string) =>
      writeFileSync(
        join(release, "images.env"),
        `OPENSTEER_HOME_HOST_IMAGE=example.invalid/${name}\n`,
      );
    version("one");
    const calls = join(work, "calls");
    const stubs = `
env() {
  printf '%s\\n' "$*" >> "${calls}"
  if [[ " $* " == *" prepare --into "* ]]; then
    for folder in "${home}"/boot/tables/*; do printf '{}' > "$folder/own-tables.json"; done
  fi
}
docker() { if [[ $* == "volume inspect "* ]]; then echo "${work}/volume"; fi; }
install() {
  local args=()
  while (($#)); do case $1 in -o|-g) shift 2 ;; *) args+=("$1"); shift ;; esac; done
  command install "\${args[@]}"
}
write_caddyfile() { :; }
export -f env docker install`;
    const ops = (...args: string[]) => {
      writeFileSync(calls, "");
      const result = spawnSync(
        "bash",
        ["-c", `${stubs}\nexec bash "${join(release, "managed-adopt.sh")}" "$@"`, "ops", ...args],
        {
          encoding: "utf8",
          input: "{}",
          env: { ...process.env, OPENSTEER_HOME_DIR: home },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      return readFileSync(calls, "utf8").split("\n");
    };
    const adopt = () => {
      const [archive, key, token] = ["archive.sealed", "data.key", "completion.token"].map(
        (name) => {
          writeFileSync(join(adoptDir, name), "x", { mode: 0o600 });
          return join(adoptDir, name);
        },
      );
      return ops("adopt", archive!, key!, token!, "dtr_1", "5").find((line) =>
        line.includes(" adopt "),
      )!;
    };

    const prepare = ops("receive").find((line) => line.includes(" prepare --into "))!;
    expect(prepare).toContain("--name opensteer-home-prepare");
    const files = [...prepare.matchAll(/ -f (\S+)/gu)].map((match) => match[1]);
    expect(files.at(-1)).toBe(join(release, "compose.adopt.yaml"));
    const [folder] = readdirSync(join(home, "boot/tables"));
    expect(folder).toMatch(/^[0-9a-f]{32}$/u);
    // They are there: nothing is made a second time.
    expect(ops("receive").filter((line) => line.includes(" prepare "))).toEqual([]);
    const adopting = adopt();
    expect(adopting).toContain(`-v ${home}/boot/tables/${folder}:/run/adopt/tables:ro`);
    expect(adopting).toContain("--tables /run/adopt/tables");
    // Another version has other tables. Until it made its own, adopt makes them itself.
    version("two");
    expect(adopt()).not.toContain("--tables");
    ops("receive");
    expect(readdirSync(join(home, "boot/tables"))).not.toContain(folder);
    expect(adopt()).toContain("--tables");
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

    // 2. The real `opensteer-home maintain` catches superseded: writes the marker, stops the pod.
    // Only its root and Home-directory checks give way to this test's Home, and its lock and
    // recovery to no-ops; every line of the maintain branch runs as shipped.
    const command = readFileSync(join(deployHome, "opensteer-home"), "utf8");
    const prelude = /^\[\[ \$EUID == 0 \]\][^\n]*\n[\s\S]*?\n {2}exit 1\nfi\n/mu;
    expect(command).toMatch(prelude);
    const stubs = `sync() { :; }
lock_release() { :; }
recover_home() { :; }
compose() { printf 'compose %s\\n' "$*" >> "${callsLog}"; }
pod_snapshot() { echo 'host running healthy 101'; }
host_is_superseded() { return 0; }
`;
    const testable = command
      .replace(prelude, `own="${join(deployHome, "opensteer-home")}"\nhome_dir="${home}"\n`)
      .replace('case "${1:-}" in', `${stubs}case "\${1:-}" in`);
    expect(testable).toContain(stubs);
    const commandPath = join(work, "opensteer-home");
    writeFileSync(commandPath, testable, { mode: 0o700 });
    const maintainCatch = spawnSync("bash", [commandPath, "maintain"], { encoding: "utf8" });
    expect(maintainCatch.status, maintainCatch.stderr).toBe(0);
    expect(maintainCatch.stdout).toContain("This Home moved to another computer; stopping it.");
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

describe("managed-adopt.py download from the computer Opensteer moves from", () => {
  it("sends the download token, never follows a redirect, and continues a dropped download", async () => {
    const work = makeTempDir("adopt-source-");
    const home = join(work, "home");
    const archiveBytes = randomBytes(300_000);
    let claim!: TransferClaim;
    const account = await startFakeAccount(work, {
      onClaim: () => ({ status: 200, body: { claim } }),
    });
    const seen: { auth?: string; range?: string; path: string }[] = [];
    const names = new Set<string | undefined>();
    const source = https.createServer(
      { cert: readFileSync(join(work, "cert.pem")), key: readFileSync(join(work, "key.pem")) },
      (req, res) => {
        names.add(req.headers["user-agent"]);
        seen.push({
          path: req.url ?? "",
          ...(req.headers.authorization ? { auth: req.headers.authorization } : {}),
          ...(req.headers.range ? { range: req.headers.range } : {}),
        });
        if (req.url === "/elsewhere") {
          res.writeHead(200);
          res.end(archiveBytes);
          return;
        }
        if (seen.length === 1) {
          res.writeHead(302, { location: "/elsewhere" });
          res.end();
          return;
        }
        if (seen.length === 2) {
          res.writeHead(200, { "content-length": String(archiveBytes.byteLength) });
          res.write(archiveBytes.subarray(0, 100_000), () => res.destroy());
          return;
        }
        const start = Number(/^bytes=(\d+)-$/u.exec(req.headers.range ?? "")?.[1] ?? 0);
        res.writeHead(206, {
          "content-length": String(archiveBytes.byteLength - start),
          "content-range": `bytes ${start}-${archiveBytes.byteLength - 1}/${archiveBytes.byteLength}`,
        });
        res.end(archiveBytes.subarray(start));
      },
    );
    await new Promise<void>((done) => source.listen(0, "127.0.0.1", done));
    activeServers.push(source);
    const port = (source.address() as { port: number }).port;
    claim = makeClaim(`https://127.0.0.1:${port}`, archiveBytes, {
      urlPath: "/maintenance/v1/transfers/dtr_transfer_1/archive",
    });
    const ops = createFakeOpsScript(work, { hostStatuses: ["ok"] });
    const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(result.code, result.stderr).toBe(0);
    expect(seen.some(({ path }) => path === "/elsewhere")).toBe(false);
    expect(seen.every(({ auth }) => auth === `Bearer ${claim.archive.downloadToken}`)).toBe(true);
    expect(seen.at(-1)?.range).toMatch(/^bytes=\d+-$/u);
    // Cloudflare stands before the source's address and refuses Python's own name for its client.
    expect([...names]).toEqual(["opensteer-home"]);
    expect(result.stderr).not.toContain(claim.archive.downloadToken);
    expect(readFileSync(ops.logPath, "utf8")).toContain("adopt ");
  });
});

describe("managed-adopt.py keeps a dropped download across a fresh claim", () => {
  /** The source's Host: answers `plan(n)` for the n-th request, else the rest of the archive. */
  async function startSource(
    work: string,
    archive: Buffer,
    plan: (n: number, res: import("node:http").ServerResponse) => boolean = () => false,
  ) {
    const ranges: (string | undefined)[] = [];
    const server = https.createServer(
      { cert: readFileSync(join(work, "cert.pem")), key: readFileSync(join(work, "key.pem")) },
      (req, res) => {
        ranges.push(req.headers.range);
        if (plan(ranges.length, res)) return;
        const start = Number(/^bytes=(\d+)-$/u.exec(req.headers.range ?? "")?.[1] ?? 0);
        res.writeHead(start > 0 ? 206 : 200, {
          "content-length": String(archive.byteLength - start),
          ...(start > 0
            ? { "content-range": `bytes ${start}-${archive.byteLength - 1}/${archive.byteLength}` }
            : {}),
        });
        res.end(archive.subarray(start));
      },
    );
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    activeServers.push(server);
    return { origin: `https://127.0.0.1:${(server.address() as { port: number }).port}`, ranges };
  }

  it("continues the part after the source answers 404 and the same archive is claimed again", async () => {
    const work = makeTempDir("adopt-keep-part-404-");
    const home = join(work, "home");
    const archive = randomBytes(300_000);
    let claim!: TransferClaim;
    const account = await startFakeAccount(work, {
      onClaim: () => ({ status: 200, body: { claim } }),
    });
    const source = await startSource(work, archive, (n, res) => {
      if (n === 1) {
        res.writeHead(200, { "content-length": String(archive.byteLength) });
        res.write(archive.subarray(0, 100_000), () => res.destroy());
        return true;
      }
      if (n === 2) {
        res.writeHead(404);
        res.end();
        return true;
      }
      return false;
    });
    claim = makeClaim(source.origin, archive, {
      urlPath: "/maintenance/v1/transfers/dtr_transfer_1/archive",
    });
    const ops = createFakeOpsScript(work, { hostStatuses: ["ok"] });
    const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(result.code, result.stderr).toBe(0);
    expect(account.getClaimRequests()).toBe(2);
    expect(source.ranges).toHaveLength(3);
    expect(source.ranges[1]).toMatch(/^bytes=[1-9]\d*-$/u);
    // The 404 kept the part: the download after the fresh claim continues from the same byte.
    expect(source.ranges[2]).toBe(source.ranges[1]);
    expect(readFileSync(ops.logPath, "utf8")).toContain("adopt ");
  });

  it.each([
    ["the same archive continues the part", "arc_1", "bytes=1000-"],
    ["another archive starts over", "arc_other", undefined],
  ])("re-claims a lapsed claim with a part on disk: %s", async (_name, archiveId, range) => {
    const work = makeTempDir("adopt-lapsed-part-");
    const home = join(work, "home");
    const archive = randomBytes(4096);
    let origin = "";
    const account = await startFakeAccount(work, {
      onClaim: () => ({ status: 200, body: { claim: makeClaim(origin, archive, { archiveId }) } }),
    });
    const source = await startSource(work, archive);
    origin = source.origin;
    const lapsed = makeClaim(source.origin, archive);
    const adoptDir = join(home, "boot/adopt");
    mkdirSync(adoptDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(adoptDir, "archive.sealed.part"), archive.subarray(0, 1000), {
      mode: 0o600,
    });
    writeFileSync(join(adoptDir, "completion.token"), `${lapsed.completionToken}\n`, {
      mode: 0o600,
    });
    writeFileSync(join(adoptDir, "data.key"), `${lapsed.archive.dataKey}\n`, { mode: 0o600 });
    writeFileSync(join(adoptDir, "download.token"), `${lapsed.archive.downloadToken}\n`, {
      mode: 0o600,
    });
    writeFileSync(
      join(adoptDir, "claim.json"),
      JSON.stringify({
        transferId: lapsed.transferId,
        deploymentId,
        fromEpoch: 1,
        archiveId: "arc_1",
        sizeBytes: archive.byteLength,
        url: lapsed.archive.url,
        claimExpiresAt: new Date(Date.now() - 10_000).toISOString(),
      }),
      { mode: 0o600 },
    );
    writeFileSync(
      join(adoptDir, "state.json"),
      JSON.stringify({ phase: "claimed", transferId: lapsed.transferId }),
      { mode: 0o600 },
    );
    const ops = createFakeOpsScript(work, { hostStatuses: ["ok"] });
    const result = await runAdopt(home, account.origin, account.cert, ops.opsPath);
    expect(result.code, result.stderr).toBe(0);
    expect(account.getClaimRequests()).toBe(1);
    expect(source.ranges).toEqual([range]);
  });
});
