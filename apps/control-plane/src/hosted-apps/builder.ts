import {
  normalizePortableStartCommand,
  type HostedAppId,
  type HostedAppKey,
} from "@opensteer/control-plane-protocol";
import { extractAppArchive } from "@opensteer/shared/appArchive";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const defaultBuildTimeoutMs = 5 * 60 * 1_000;
const defaultRailpackFrontendImage = "ghcr.io/railwayapp/railpack-frontend:latest";
const defaultBuildPlatform = "linux/amd64";
const maxBuildLogBytes = 32 * 1_024;

export interface HostedAppBuildInput {
  readonly hostedAppId: HostedAppId;
  readonly appKey: HostedAppKey;
  readonly sourceSha256: string;
  readonly archive: Uint8Array;
  readonly startCommand: string;
  readonly signal?: AbortSignal;
}

export interface HostedAppBuildResult {
  readonly imageRef: string;
  readonly startCommand: string;
  readonly logs: string;
}

export interface HostedAppBuilder {
  build(input: HostedAppBuildInput): Promise<HostedAppBuildResult>;
}

export interface RailpackHostedAppBuilderConfig {
  /** OCI registry + namespace prefix, e.g. `registry.fly.io` (images become `<prefix>/os-app-<appKey>:<sha12>`). */
  readonly registryPrefix: string;
  /** Container image providing `/opensteer-app-proxy` (built from `apps/control-plane/hosted-app-proxy/Dockerfile`). */
  readonly proxyImage: string;
  /** Fly.io API token used to authenticate ephemeral `DOCKER_CONFIG` pushes to `registry.fly.io`. */
  readonly flyApiToken?: string;
  /** Target OCI platform for built app images (defaults to `linux/amd64` for Fly.io Firecracker microVMs). */
  readonly platform?: string;
  /** Railpack CLI binary path (defaults to `railpack` on PATH). */
  readonly railpackBin?: string;
  /** BuildKit CLI binary path (defaults to `buildctl` on PATH). */
  readonly buildctlBin?: string;
  /** BuildKit daemon address (e.g. `tcp://opensteer-buildkit.fly.dev:443` with `buildkitTls`, or `unix:///run/buildkit/buildkitd.sock`). */
  readonly buildkitHost?: string;
  /** Optional mutual TLS credentials for remote `tls://` BuildKit daemons. */
  readonly buildkitTls?: {
    readonly caPem: string;
    readonly certPem: string;
    readonly keyPem: string;
  };
  /** Railpack BuildKit frontend image (defaults to `ghcr.io/railwayapp/railpack-frontend:latest`). */
  readonly railpackFrontendImage?: string;
  /** Maximum build duration in milliseconds (defaults to 5 minutes). */
  readonly timeoutMs?: number;
}

/**
 * Builds an immutable OCI container image from a server app's source archive
 * using Railway's Railpack (or the app's own Dockerfile when present), and
 * layers `/usr/local/bin/opensteer-app-proxy` as the container entrypoint so
 * loopback-bound apps (`127.0.0.1:$PORT`) work untouched and direct bypasses
 * without `X-Opensteer-Edge-Auth` are rejected at the container boundary.
 */
export class RailpackHostedAppBuilder implements HostedAppBuilder {
  readonly #config: RailpackHostedAppBuilderConfig;

  constructor(config: RailpackHostedAppBuilderConfig) {
    this.#config = config;
  }

  async build(input: HostedAppBuildInput): Promise<HostedAppBuildResult> {
    const startCommand = normalizePortableStartCommand(input.startCommand);
    const entries = extractAppArchive(input.archive);
    const workDir = await mkdtemp(join(tmpdir(), `opensteer-hosted-build-${input.appKey}-`));
    const sourceDir = join(workDir, "src");
    const wrapperDir = join(workDir, "wrapper");
    const dockerConfigDir = join(workDir, "docker-config");
    const buildkitTlsDir = join(workDir, "buildkit-tls");
    const homeDir = join(workDir, "home");
    const timeoutMs = this.#config.timeoutMs ?? defaultBuildTimeoutMs;
    const buildctlBin = this.#config.buildctlBin ?? "buildctl";
    const railpackBin = this.#config.railpackBin ?? "railpack";
    const frontendImage = this.#config.railpackFrontendImage ?? defaultRailpackFrontendImage;
    const targetPlatform = this.#config.platform ?? defaultBuildPlatform;

    const registryBase = this.#config.registryPrefix.replace(/\/+$/u, "");
    const registryHost = registryBase.split("/")[0] ?? "";
    const tag = input.sourceSha256.slice(0, 12);
    const baseImageRef = `${registryBase}/os-app-${input.appKey}:base-${tag}`;
    const finalImageRef = `${registryBase}/os-app-${input.appKey}:${tag}`;

    const useFlyRegistryAuth = Boolean(
      this.#config.flyApiToken && registryHost === "registry.fly.io",
    );

    const logChunks: string[] = [];
    const runStep = async (
      cmd: string,
      args: readonly string[],
      envOverrides: Readonly<Record<string, string>> = {},
    ): Promise<void> => {
      try {
        input.signal?.throwIfAborted();
        const result = await execFileAsync(cmd, [...args], {
          cwd: workDir,
          timeout: timeoutMs,
          signal: input.signal,
          maxBuffer: 4 * 1_024 * 1_024,
          env: {
            ...process.env,
            HOME: homeDir,
            XDG_CACHE_HOME: join(homeDir, ".cache"),
            XDG_CONFIG_HOME: join(homeDir, ".config"),
            ...(this.#config.buildkitHost ? { BUILDKIT_HOST: this.#config.buildkitHost } : {}),
            ...(useFlyRegistryAuth ? { DOCKER_CONFIG: dockerConfigDir } : {}),
            ...envOverrides,
          },
        });
        if (result.stdout) logChunks.push(result.stdout);
        if (result.stderr) logChunks.push(result.stderr);
      } catch (error) {
        const execErr = error as { stdout?: string; stderr?: string; message?: string };
        const combined = [execErr.stdout, execErr.stderr, execErr.message]
          .filter(Boolean)
          .join("\n")
          .slice(-4_000);
        throw new Error(`Hosted app image build failed (${cmd}): ${combined}`);
      }
    };

    try {
      await mkdir(sourceDir, { recursive: true });
      await mkdir(wrapperDir, { recursive: true });
      await mkdir(homeDir, { recursive: true, mode: 0o700 });
      if (useFlyRegistryAuth && this.#config.flyApiToken) {
        await mkdir(dockerConfigDir, { recursive: true, mode: 0o700 });
        const encodedAuth = Buffer.from(`x:${this.#config.flyApiToken}`, "utf8").toString("base64");
        await writeFile(
          join(dockerConfigDir, "config.json"),
          JSON.stringify({ auths: { "registry.fly.io": { auth: encodedAuth } } }),
          { mode: 0o600 },
        );
      }

      const buildctlTlsArgs: string[] = [];
      if (this.#config.buildkitTls) {
        await mkdir(buildkitTlsDir, { recursive: true, mode: 0o700 });
        const caPath = join(buildkitTlsDir, "ca.pem");
        const certPath = join(buildkitTlsDir, "cert.pem");
        const keyPath = join(buildkitTlsDir, "key.pem");
        await writeFile(caPath, this.#config.buildkitTls.caPem, { mode: 0o600 });
        await writeFile(certPath, this.#config.buildkitTls.certPem, { mode: 0o600 });
        await writeFile(keyPath, this.#config.buildkitTls.keyPem, { mode: 0o600 });
        buildctlTlsArgs.push("--tlscacert", caPath, "--tlscert", certPath, "--tlskey", keyPath);
      }

      for (const entry of entries) {
        const destination = join(sourceDir, entry.path);
        await mkdir(dirname(destination), { recursive: true });
        await writeFile(destination, entry.content, { mode: entry.mode ?? 0o644 });
      }

      const hasDockerfile = await fileExists(join(sourceDir, "Dockerfile"));
      const buildctlAddrArgs = [
        ...(this.#config.buildkitHost ? ["--addr", this.#config.buildkitHost] : []),
        ...buildctlTlsArgs,
      ];
      const platformOptArgs = ["--opt", `platform=${targetPlatform}`];

      if (hasDockerfile) {
        await runStep(buildctlBin, [
          ...buildctlAddrArgs,
          "build",
          "--frontend",
          "dockerfile.v0",
          ...platformOptArgs,
          "--local",
          `context=${sourceDir}`,
          "--local",
          `dockerfile=${sourceDir}`,
          "--output",
          `type=image,name=${baseImageRef},push=true`,
        ]);
      } else {
        await ensureRailpackRuntimeHint(sourceDir, startCommand);
        const planPath = join(workDir, "railpack-plan.json");
        const infoPath = join(workDir, "railpack-info.json");
        await runStep(
          railpackBin,
          ["prepare", sourceDir, "--plan-out", planPath, "--info-out", infoPath],
          { RAILPACK_START_CMD: startCommand },
        );
        await runStep(buildctlBin, [
          ...buildctlAddrArgs,
          "build",
          "--frontend",
          "gateway.v0",
          "--opt",
          `source=${frontendImage}`,
          ...platformOptArgs,
          "--local",
          `context=${sourceDir}`,
          "--local",
          `dockerfile=${workDir}`,
          "--opt",
          "filename=railpack-plan.json",
          "--output",
          `type=image,name=${baseImageRef},push=true`,
        ]);
      }

      const wrapperDockerfile = [
        `FROM ${baseImageRef}`,
        `COPY --from=${this.#config.proxyImage} /opensteer-app-proxy /usr/local/bin/opensteer-app-proxy`,
        `ENTRYPOINT ["/usr/local/bin/opensteer-app-proxy", "--", "/bin/sh", "-c"]`,
        `CMD [${JSON.stringify(startCommand)}]`,
        "",
      ].join("\n");
      await writeFile(join(wrapperDir, "Dockerfile"), wrapperDockerfile, "utf8");

      await runStep(buildctlBin, [
        ...buildctlAddrArgs,
        "build",
        "--frontend",
        "dockerfile.v0",
        ...platformOptArgs,
        "--local",
        `context=${wrapperDir}`,
        "--local",
        `dockerfile=${wrapperDir}`,
        "--output",
        `type=image,name=${finalImageRef},push=true`,
      ]);

      return {
        imageRef: finalImageRef,
        startCommand,
        logs: logChunks.join("\n").slice(-maxBuildLogBytes),
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

/**
 * Ensures zero-dependency stdlib apps (such as a single `server.py` without
 * `requirements.txt`, or `server.js` without `package.json`) are detected by
 * Railpack without imposing extra manifest files on agents.
 */
async function ensureRailpackRuntimeHint(sourceDir: string, startCommand: string): Promise<void> {
  const lower = startCommand.toLowerCase();
  if (/(?:^|[;&|]\s*)python3?(?:\s|$)/u.test(lower)) {
    const pythonMarkers = [
      "requirements.txt",
      "pyproject.toml",
      "Pipfile",
      "poetry.lock",
      "setup.py",
    ];
    const hasMarker = (
      await Promise.all(pythonMarkers.map((name) => fileExists(join(sourceDir, name))))
    ).some(Boolean);
    if (!hasMarker) {
      await writeFile(join(sourceDir, "requirements.txt"), "", "utf8");
    }
    return;
  }

  if (/(?:^|[;&|]\s*)node(?:\s|$)/u.test(lower)) {
    if (!(await fileExists(join(sourceDir, "package.json")))) {
      await writeFile(join(sourceDir, "package.json"), '{"private":true}\n', "utf8");
    }
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    return info.isFile();
  } catch {
    return false;
  }
}

/**
 * Deterministic in-memory builder for unit and integration tests. Still runs
 * full archive extraction/security validation and start-command normalization.
 */
export class MemoryHostedAppBuilder implements HostedAppBuilder {
  readonly builds: Array<{
    readonly input: HostedAppBuildInput;
    readonly files: readonly string[];
    readonly startCommand: string;
  }> = [];

  async build(input: HostedAppBuildInput): Promise<HostedAppBuildResult> {
    const entries = extractAppArchive(input.archive);
    const startCommand = normalizePortableStartCommand(input.startCommand);
    this.builds.push({
      input,
      files: entries.map((entry) => entry.path),
      startCommand,
    });
    return {
      imageRef: `memory.local/os-app-${input.appKey}:${input.sourceSha256.slice(0, 12)}`,
      startCommand,
      logs: `Built ${entries.length} files for ${input.appKey}`,
    };
  }
}
