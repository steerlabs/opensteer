import {
  normalizePortableStartCommand,
  type HostedAppDeployId,
  type HostedAppId,
  type HostedAppKey,
} from "@opensteer/control-plane-protocol";
import { extractAppArchive } from "@opensteer/shared/appArchive";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BuildkitTlsConfig } from "../config.js";
import { hostedAppFlyName } from "../runtime/fly-runtime.js";

const defaultBuildTimeoutMs = 5 * 60 * 1_000;
// Keep the frontend on the Railpack CLI release in deploy/container/Containerfile.
const defaultRailpackFrontendImage =
  "ghcr.io/railwayapp/railpack-frontend:v0.45.0@sha256:3620d603951c274718afae19c23b6fb86cfa1b2a48b0b5e107b8c8e8d6a2ef01";
const defaultBuildPlatform = "linux/amd64";
const maxBuildLogBytes = 32 * 1_024;
const killGraceMs = 3_000;

export interface HostedAppBuildInput {
  readonly hostedAppId: HostedAppId;
  readonly deployId: HostedAppDeployId;
  readonly appKey: HostedAppKey;
  readonly sourceSha256: string;
  readonly archive: Uint8Array;
  readonly previewCommand?: string;
  readonly registryToken?: string;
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
  /** OCI registry prefix (e.g. `registry.fly.io` -> `<prefix>/os-app-<appKey>:<sha12>`). */
  readonly registryPrefix: string;
  /** Linux executable shipped in the publisher image for the target platform. */
  readonly proxyPath?: string;
  /** Target OCI platform (defaults to `linux/amd64` for Fly.io Firecracker microVMs). */
  readonly platform?: string;
  readonly railpackBin?: string;
  readonly buildctlBin?: string;
  /** Private 6PN BuildKit daemon address (e.g. `tcp://opensteer-buildkit.internal:1234`). */
  readonly buildkitHost?: string;
  readonly buildkitTls?: BuildkitTlsConfig;
  readonly railpackFrontendImage?: string;
  readonly timeoutMs?: number;
}

/**
 * Build one image with its loopback proxy, push once, and serve by digest.
 * The proxy travels with the worker so app builds only need their own registry.
 */
export class RailpackHostedAppBuilder implements HostedAppBuilder {
  readonly #config: RailpackHostedAppBuilderConfig;

  constructor(config: RailpackHostedAppBuilderConfig) {
    this.#config = config;
  }

  async build(input: HostedAppBuildInput): Promise<HostedAppBuildResult> {
    input.signal?.throwIfAborted();

    const startCommand = normalizePortableStartCommand(input.startCommand);
    const entries = extractAppArchive(input.archive);
    const workDir = await mkdtemp(join(tmpdir(), `opensteer-hosted-build-${input.appKey}-`));
    const sourceDir = join(workDir, "src");
    const definitionDir = join(workDir, "definition");
    const dockerConfigDir = join(workDir, "docker-config");
    const homeDir = join(workDir, "home");
    const timeoutMs = this.#config.timeoutMs ?? defaultBuildTimeoutMs;
    const buildctlBin = this.#config.buildctlBin ?? "buildctl";
    const railpackBin = this.#config.railpackBin ?? "railpack";
    const frontendImage = this.#config.railpackFrontendImage ?? defaultRailpackFrontendImage;
    const targetPlatform = this.#config.platform ?? defaultBuildPlatform;

    const registryBase = this.#config.registryPrefix.replace(/\/+$/u, "");
    const registryHost = registryBase.split("/")[0] ?? "";
    const metadataPath = join(workDir, "image.json");
    const tag = input.deployId;
    const finalImageRef = `${registryBase}/${hostedAppFlyName(input.appKey)}:${tag}`;

    const useFlyRegistryAuth = Boolean(input.registryToken && registryHost === "registry.fly.io");

    const logChunks: string[] = [];
    const runStep = async (cmd: string, args: readonly string[]): Promise<void> => {
      const output = await runCommandWithGroupKill(cmd, args, {
        cwd: workDir,
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: homeDir,
          ...(useFlyRegistryAuth ? { DOCKER_CONFIG: dockerConfigDir } : {}),
          ...(this.#config.buildkitHost && !this.#config.buildkitTls
            ? { BUILDKIT_HOST: this.#config.buildkitHost }
            : {}),
        },
        timeoutMs,
        ...(input.signal ? { signal: input.signal } : {}),
      });
      if (output.text) {
        const token = input.registryToken;
        logChunks.push(
          token
            ? output.text
                .replaceAll(token, "[redacted]")
                .replaceAll(Buffer.from(`x:${token}`).toString("base64"), "[redacted]")
            : output.text,
        );
      }
      if (!output.ok) {
        const tail = logChunks.join("\n").slice(-4_000);
        throw new Error(`Build step failed (${cmd}): ${tail || output.error}`);
      }
    };

    try {
      await mkdir(sourceDir, { recursive: true, mode: 0o700 });
      await mkdir(definitionDir, { mode: 0o700 });
      await mkdir(homeDir, { recursive: true, mode: 0o700 });

      if (useFlyRegistryAuth && input.registryToken) {
        await mkdir(dockerConfigDir, { recursive: true, mode: 0o700 });
        const auth = Buffer.from(`x:${input.registryToken}`, "utf8").toString("base64");
        await writeFile(
          join(dockerConfigDir, "config.json"),
          JSON.stringify({ auths: { "registry.fly.io": { auth } } }),
          { mode: 0o600 },
        );
      }

      for (const entry of entries) {
        const target = join(sourceDir, entry.path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, entry.content, { mode: entry.mode ?? 0o644 });
      }

      // The only registry authority is a short-lived deploy token for this app.
      // Keep the trusted executable separate from the uploaded archive and secrets.
      const installProxy = async () => {
        const bytes = await readFile(
          this.#config.proxyPath ?? "/usr/local/lib/opensteer-app-proxy",
        );
        await writeFile(join(sourceDir, "opensteer-app-proxy"), bytes, { flag: "wx", mode: 0o755 });
      };
      const { buildkitHost, buildkitTls } = this.#config;
      const connectionArgs = buildkitHost ? ["--addr", buildkitHost] : [];
      if (buildkitTls) {
        // Only src and definition are sent to BuildKit. Keep client credentials outside both.
        for (const [flag, pem] of [
          ["--tlscacert", buildkitTls.caCert],
          ["--tlscert", buildkitTls.cert],
          ["--tlskey", buildkitTls.key],
        ] as const) {
          const path = join(workDir, `${flag.slice(2)}.pem`);
          await writeFile(path, pem, { flag: "wx", mode: 0o600 });
          connectionArgs.push(flag, path);
        }
        if (buildkitTls.serverName) connectionArgs.push("--tlsservername", buildkitTls.serverName);
      }
      const buildctl = (args: readonly string[]) =>
        runStep(buildctlBin, [...connectionArgs, "build", ...args]);
      const platformOptArgs = ["--opt", `platform=${targetPlatform}`];
      const dockerfilePath = join(sourceDir, "Dockerfile");
      const hasDockerfile = await fileExists(dockerfilePath);

      if (hasDockerfile) {
        const original = await readFile(dockerfilePath, "utf8");
        if (/^\s*#\s*syntax\s*=/imu.test(original)) {
          throw new Error(
            "Hosted Dockerfiles use the built-in Dockerfile frontend. Remove the syntax directive.",
          );
        }
        await installProxy();
        await writeFile(join(sourceDir, ".dockerignore"), "\n!opensteer-app-proxy\n", {
          flag: "a",
        });
        const wrapped = buildSinglePassWrappedDockerfile(original, startCommand);
        const wrappedPath = join(definitionDir, "Dockerfile.opensteer");
        await writeFile(wrappedPath, wrapped, "utf8");
        await buildctl([
          "--frontend",
          "dockerfile.v0",
          ...platformOptArgs,
          "--local",
          `context=${sourceDir}`,
          "--local",
          `dockerfile=${definitionDir}`,
          "--opt",
          "filename=Dockerfile.opensteer",
          "--metadata-file",
          metadataPath,
          "--output",
          `type=image,name=${finalImageRef},push=true`,
        ]);
      } else {
        await ensureRailpackRuntimeHint(sourceDir, startCommand);
        const planPath = join(definitionDir, "railpack-plan.json");
        const infoPath = join(definitionDir, "railpack-info.json");
        await runStep(railpackBin, [
          "prepare",
          "--start-cmd",
          startCommand,
          "--plan-out",
          planPath,
          "--info-out",
          infoPath,
          sourceDir,
        ]);
        await installProxy();
        const rawPlan = await readFile(planPath, "utf8");
        const patchedPlan = injectProxyIntoRailpackPlan(rawPlan, startCommand);
        await writeFile(planPath, patchedPlan, "utf8");
        await buildctl([
          "--frontend",
          "gateway.v0",
          "--opt",
          `source=${frontendImage}`,
          ...platformOptArgs,
          "--local",
          `context=${sourceDir}`,
          "--local",
          `dockerfile=${definitionDir}`,
          "--opt",
          "filename=railpack-plan.json",
          "--metadata-file",
          metadataPath,
          "--output",
          `type=image,name=${finalImageRef},push=true`,
        ]);
      }

      const metadata = JSON.parse(await readFile(metadataPath, "utf8")) as Record<string, unknown>;
      const digest = metadata["containerimage.digest"];
      if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(digest))
        throw new Error("BuildKit did not report the pushed image digest.");
      const imageRef = `${registryBase}/${hostedAppFlyName(input.appKey)}@${digest}`;
      if (input.previewCommand) {
        // A throwaway solve with neither network nor output. Always re-run the
        // check. The only artifact eligible for promotion is the original digest.
        const argv = [
          hasDockerfile ? "/usr/local/bin/opensteer-app-proxy" : "/app/opensteer-app-proxy",
          "--preview",
          startCommand,
          input.previewCommand,
        ];
        await writeFile(
          join(definitionDir, "Preview.Dockerfile"),
          `FROM ${imageRef}\nRUN --network=none ${JSON.stringify(argv)}\n`,
        );
        await buildctl([
          "--frontend",
          "dockerfile.v0",
          ...platformOptArgs,
          "--no-cache",
          "--local",
          `dockerfile=${definitionDir}`,
          "--local",
          `context=${definitionDir}`,
          "--opt",
          "filename=Preview.Dockerfile",
        ]);
      }
      return {
        imageRef,
        startCommand,
        logs: logChunks.join("\n").slice(-maxBuildLogBytes),
      };
    } finally {
      await rm(workDir, { recursive: true, force: true }).catch((error: unknown) => {
        console.warn("[hosted-apps] failed to remove BuildKit temporary directory", error);
      });
    }
  }
}

export function buildSinglePassWrappedDockerfile(
  originalDockerfile: string,
  startCommand: string,
): string {
  const trailing = originalDockerfile.endsWith("\n") ? "" : "\n";
  return [
    `${originalDockerfile}${trailing}`,
    "# --- Opensteer runtime wrapper (single-pass) ---",
    "COPY --chmod=0555 opensteer-app-proxy /usr/local/bin/opensteer-app-proxy",
    `ENTRYPOINT ["/usr/local/bin/opensteer-app-proxy", "--", "/bin/sh", "-c"]`,
    `CMD [${JSON.stringify(startCommand)}]`,
    "",
  ].join("\n");
}

/**
 * Includes the local proxy executable into a `railpack-plan.json` deploy stage
 * so Railpack builds the final wrapped image in a single BuildKit solve and single push.
 */
export function injectProxyIntoRailpackPlan(rawPlanJson: string, startCommand: string): string {
  const plan = JSON.parse(rawPlanJson) as {
    deploy?: {
      inputs?: Array<Record<string, unknown>>;
      startCommand?: string;
    };
  };
  const deploy = (plan.deploy ??= {});
  const inputs = Array.isArray(deploy.inputs) ? [...deploy.inputs] : [];
  inputs.push({
    local: true,
    include: ["opensteer-app-proxy"],
  });
  deploy.inputs = inputs;
  deploy.startCommand = `exec /app/opensteer-app-proxy -- /bin/sh -c ${shellQuote(startCommand)}`;
  return JSON.stringify(plan, null, 2);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

async function runCommandWithGroupKill(
  cmd: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMs: number;
    readonly signal?: AbortSignal;
  },
): Promise<{ readonly ok: boolean; readonly text: string; readonly error: string }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const chunks: string[] = [];
    let bufferedBytes = 0;
    const collect = (buf: Buffer) => {
      const piece = buf.toString("utf8");
      bufferedBytes += buf.byteLength;
      chunks.push(piece);
      if (bufferedBytes > 128 * 1_024 && chunks.length > 1) {
        chunks.shift();
      }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);

    let killed = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const killGroup = () => {
      if (killed || !child.pid) return;
      killed = true;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // Process already exited.
      }
      forceKillTimer = setTimeout(() => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          // Process already exited.
        }
      }, killGraceMs);
      forceKillTimer.unref();
    };

    const timeout = setTimeout(killGroup, options.timeoutMs);
    timeout.unref();
    const onAbort = () => killGroup();
    if (options.signal?.aborted) {
      killGroup();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const finish = (ok: boolean, error: string) => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({ ok, text: chunks.join(""), error });
    };

    child.once("error", (err) => finish(false, err.message));
    child.once("close", (code, sig) => {
      if (code === 0 && !options.signal?.aborted) {
        finish(true, "");
      } else if (options.signal?.aborted) {
        finish(false, "Build cancelled");
      } else {
        finish(false, sig ? `Killed by ${sig}` : `Exited with code ${code ?? "unknown"}`);
      }
    });
  });
}

async function ensureRailpackRuntimeHint(sourceDir: string, startCommand: string): Promise<void> {
  const lower = startCommand.toLowerCase();
  if (/(?:^|[;&|]\s*)python3?(?:\s|$)/u.test(lower)) {
    const markers = ["requirements.txt", "pyproject.toml", "Pipfile", "poetry.lock", "setup.py"];
    const hasMarker = (
      await Promise.all(markers.map((name) => fileExists(join(sourceDir, name))))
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
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/** Deterministic in-memory builder for unit and integration tests. */
export class MemoryHostedAppBuilder implements HostedAppBuilder {
  readonly builds: Array<{
    readonly input: HostedAppBuildInput;
    readonly files: readonly string[];
    readonly startCommand: string;
  }> = [];
  readonly #onBuild: ((input: HostedAppBuildInput) => Promise<void> | void) | undefined;

  constructor(options?: {
    readonly onBuild?: (input: HostedAppBuildInput) => Promise<void> | void;
  }) {
    this.#onBuild = options?.onBuild;
  }

  async build(input: HostedAppBuildInput): Promise<HostedAppBuildResult> {
    input.signal?.throwIfAborted();
    if (this.#onBuild) await this.#onBuild(input);
    input.signal?.throwIfAborted();
    const entries = extractAppArchive(input.archive);
    const startCommand = normalizePortableStartCommand(input.startCommand);
    this.builds.push({
      input,
      files: entries.map((entry) => entry.path),
      startCommand,
    });
    return {
      imageRef: `memory.local/${hostedAppFlyName(input.appKey)}:${input.deployId}`,
      startCommand,
      logs: `Built ${entries.length} files for ${input.appKey}`,
    };
  }
}
