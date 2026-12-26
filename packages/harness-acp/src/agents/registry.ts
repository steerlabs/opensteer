// Registry contract and distribution selection adapted from T3 Code's AcpRegistrySupport.
import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { acpAgentId as agentId } from "@opensteer/core";
import { collectStreamText, spawnSupervised } from "@opensteer/harness";
import { setPrivateFileMode } from "@opensteer/shared/privateFiles";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { z } from "zod";

const registryUrl = "https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json";
const argument = z
  .string()
  .max(2048)
  .refine((s) => !s.includes("\0"));
const launchFields = {
  args: z.array(argument).max(64).default([]),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z_0-9]*$/u), argument).default({}),
};
const packageVersion = String.raw`v?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?`;
const npmPackage = new RegExp(`^(?:@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*@${packageVersion}$`, "iu");
const uvPackage = new RegExp(`^[a-z0-9][a-z0-9._-]*(?:@|==)${packageVersion}$`, "iu");
const binary = z.object({
  archive: z
    .url({ abort: true, protocol: /^https$/u })
    .refine((url) => !new URL(url).username && !new URL(url).password),
  cmd: argument.min(1),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/iu)
    .optional(),
  ...launchFields,
});
const agentSchema = z.object({
  id: agentId,
  name: z.string().trim().min(1).max(160),
  version: z
    .string()
    .max(128)
    .regex(/^[a-z0-9][a-z0-9._+-]*$/iu),
  distribution: z.object({
    binary: z.record(z.string(), binary).optional(),
    npx: z.object({ package: z.string().max(256).regex(npmPackage), ...launchFields }).optional(),
    uvx: z.object({ package: z.string().max(256).regex(uvPackage), ...launchFields }).optional(),
  }),
});
export type RegistryAgent = z.infer<typeof agentSchema>;
export interface AgentCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}
export const localCommandSchema = z
  .object({
    executable: argument.refine(isAbsolute, "Use the absolute path of the local ACP executable"),
    ...launchFields,
  })
  .strict();

export function platformTarget(platform: NodeJS.Platform, arch: string, musl = false) {
  const os = platform === "win32" ? "windows" : platform;
  const cpu = arch === "arm64" ? "aarch64" : arch === "x64" ? "x86_64" : arch;
  return `${os}-${cpu}${platform === "linux" && musl ? "-musl" : ""}`;
}
export function selectDistribution(agent: RegistryAgent, platform: string) {
  const { binary, npx, uvx } = agent.distribution;
  const target =
    binary?.[platform] ?? (platform === "windows-aarch64" ? binary?.["windows-x86_64"] : undefined);
  if (target) return { kind: "binary" as const, ...target };
  if (npx) return { kind: "npx" as const, ...npx };
  if (uvx) return { kind: "uvx" as const, ...uvx };
  throw new Error(`${agent.name} has no compatible ACP distribution for ${platform}.`);
}

export function registryEntry(data: unknown, id: string): RegistryAgent {
  const entries = z
    .object({ agents: z.array(z.looseObject({ id: z.string() })).max(4096) })
    .parse(data);
  const matches = entries.agents.filter((agent) => agent.id === id);
  if (matches.length !== 1)
    throw new Error(`The ACP Registry has no unique entry for “${id}”. Check the agent ID.`);
  const result = agentSchema.safeParse(matches[0]);
  if (!result.success) throw new Error(`Invalid distribution for ACP agent ${id}.`);
  return result.data;
}

type InstallContext = {
  readonly signal: AbortSignal;
  readonly environment: Readonly<Record<string, string>>;
};
async function run(executable: string, args: string[], cwd: string, context: InstallContext) {
  const child = spawnSupervised({
    executable,
    args,
    cwd,
    ...context,
    stdin: "closed",
    abortGraceMs: 500,
  });
  child.child.stdout.resume();
  const [stderr, result] = await Promise.all([collectStreamText(child.stderr), child.exited]);
  context.signal.throwIfAborted();
  if (result.code !== 0) {
    // Installers can echo environment variables and registry URLs. Surface
    // actionable diagnostics without forwarding third-party output to the Host.
    const reason = /allow[-_ ]scripts|install scripts?|build scripts?/iu.test(stderr)
      ? " Package installation scripts were blocked. Check npm’s allowed scripts."
      : /EACCES|EPERM|permission denied/iu.test(stderr)
        ? " Check write permissions for the installation directory."
        : /not found|E404|no solution found|no matching distribution/iu.test(stderr)
          ? " The requested package or version was not found."
          : /network|ENOTFOUND|ETIMEDOUT|ECONN|certificate/iu.test(stderr)
            ? " Check the network and package registry connection."
            : /ENOSPC|no space left/iu.test(stderr)
              ? " Free up disk space on the work computer."
              : "";
    throw new Error(
      `ACP installation failed during ${executable} (exit ${result.code ?? result.signal}).${reason}`,
    );
  }
}

export function inside(root: string, path: string) {
  const resolved = resolve(root, path);
  const rel = relative(root, resolved);
  if (!rel || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel) || path.includes("\0"))
    throw new Error("Invalid ACP executable path");
  return resolved;
}

async function checkedExecutable(root: string, cmd: string) {
  const executable = inside(root, cmd);
  inside(await realpath(root), await realpath(executable));
  if (!(await stat(executable)).isFile()) throw new Error("Missing ACP executable");
  return executable;
}

async function download(
  target: z.infer<typeof binary>,
  directory: string,
  context: InstallContext,
  request: typeof fetch,
) {
  const response = await request(target.archive, { signal: context.signal });
  if (!response.ok || !response.body || (response.url && !response.url.startsWith("https:")))
    throw new Error(`ACP download failed (HTTP ${response.status}).`);
  const cmd = inside(directory, target.cmd);
  const pathname = new URL(target.archive).pathname;
  const zip = /\.zip$/iu.test(pathname);
  const archive = zip || /\.(tar(\.(gz|xz|bz2|zst))?|tgz|tbz2)$/iu.test(pathname);
  if (!archive) await mkdir(dirname(cmd), { recursive: true, mode: 0o700 });
  const file = archive ? join(directory, ".download") : cmd;
  const hash = createHash("sha256");
  let size = 0;
  await pipeline(
    Readable.from(response.body),
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        if (size > 1024 ** 3) return done(new Error("ACP download exceeds 1 GiB"));
        hash.update(chunk);
        done(null, chunk);
      },
    }),
    createWriteStream(file, { flags: "wx", mode: 0o600 }),
    { signal: context.signal },
  );
  if (target.sha256 && hash.digest("hex") !== target.sha256.toLowerCase())
    throw new Error("ACP download failed SHA-256 verification.");
  if (archive) {
    if (zip && process.platform === "linux") await run("unzip", ["-q", file], directory, context);
    else await run("tar", ["-xf", file], directory, context);
    await rm(file);
  }
  const executable = await checkedExecutable(directory, target.cmd);
  await setPrivateFileMode(executable, 0o700);
  return target.cmd;
}

export function npmCommand(
  manifest: unknown,
  packageName: string,
  agentId: string,
  windows: boolean,
) {
  const { bin } = z
    .object({
      bin: z.union([argument, z.record(z.string().regex(/^[a-z0-9][a-z0-9._+-]*$/iu), argument)]),
    })
    .parse(manifest);
  const name = basename(packageName);
  const commands = typeof bin === "string" ? [name] : Object.keys(bin).sort();
  const command =
    [name, agentId].find((id) => commands.includes(id)) ??
    (typeof bin === "string" || new Set(Object.values(bin)).size === 1 ? commands[0] : undefined);
  if (!command)
    throw new Error(
      `Could not identify an unambiguous ACP command in ${packageName}'s package.json.`,
    );
  return windows ? command + ".cmd" : join("bin", command);
}

async function install(
  agent: RegistryAgent,
  platform: string,
  directory: string,
  context: InstallContext,
  request: typeof fetch,
) {
  const dist = selectDistribution(agent, platform);
  if (dist.kind === "binary") return download(dist, directory, context, request);
  const windows = process.platform === "win32";
  const bin = join(directory, dist.kind === "npx" && windows ? "." : "bin");
  if (dist.kind === "npx") {
    const name = dist.package.slice(0, dist.package.lastIndexOf("@"));
    await run(
      "npm",
      [
        "install",
        "--global",
        "--prefix",
        directory,
        "--no-audit",
        "--no-fund",
        "--no-update-notifier",
        dist.package,
      ],
      directory,
      { ...context, environment: { ...context.environment, npm_config_allow_scripts: name } },
    );
    const manifest = join(directory, windows ? "" : "lib", "node_modules", name, "package.json");
    return npmCommand(JSON.parse(await readFile(manifest, "utf8")), name, agent.id, windows);
  } else {
    await run("uv", ["tool", "install", dist.package.replace("@", "==")], directory, {
      ...context,
      environment: {
        ...context.environment,
        UV_TOOL_DIR: join(directory, "tools"),
        UV_TOOL_BIN_DIR: bin,
      },
    });
  }
  const files = (await readdir(bin, { withFileTypes: true }))
    .filter((entry) => !entry.isDirectory() && (!windows || /\.(cmd|exe)$/iu.test(entry.name)))
    .map((entry) => entry.name);
  const name = basename(dist.package).split(/@|==/u)[0]!;
  const candidates = [agent.id, name, name.replace(/-acp$/u, "")];
  const match =
    candidates
      .map((candidate) => files.find((file) => file.replace(/\.(cmd|exe)$/iu, "") === candidate))
      .find(Boolean) ?? (files.length === 1 ? files[0] : undefined);
  if (!match) throw new Error(`Could not identify the installed command for ${agent.name}.`);
  return relative(directory, join(bin, match));
}

const receiptSchema = z.object({
  agent: agentSchema,
  command: argument,
  directory: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._+-]*$/iu)
    .optional(),
  checkedAt: z.number(),
  executableSize: z.number().optional(),
  retired: z
    .array(
      z.object({
        directory: z.string().regex(/^[a-z0-9][a-z0-9._+-]*-[a-z0-9]{6}$/iu),
        at: z.number(),
      }),
    )
    .optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
export const updateInterval = 24 * 60 * 60 * 1000;
export class RegistryInstaller {
  readonly platform = platformTarget(
    process.platform,
    process.arch,
    process.platform === "linux" &&
      !z
        .object({ header: z.object({ glibcVersionRuntime: z.string() }) })
        .safeParse(process.report.getReport()).success,
  );
  readonly #inUse = new Set<string>();
  readonly cache: string;
  readonly request: typeof fetch;
  constructor(cache: string, request: typeof fetch = fetch) {
    this.cache = cache;
    this.request = request;
  }
  private directory(id: string) {
    return join(this.cache, "acp", this.platform, agentId.parse(id));
  }
  private async read(id: string): Promise<Receipt | undefined> {
    try {
      const receipt = receiptSchema.parse(
        JSON.parse(await readFile(join(this.directory(id), "current.json"), "utf8")),
      );
      return receipt.agent.id === id ? receipt : undefined;
    } catch (error) {
      if (
        nodeErrorCode(error) === "ENOENT" ||
        error instanceof SyntaxError ||
        error instanceof z.ZodError
      )
        return undefined;
      throw error;
    }
  }
  private async resolve(receipt: Receipt): Promise<AgentCommand> {
    const { agent, command } = receipt;
    const { env, args } = selectDistribution(agent, this.platform);
    const root = join(this.directory(agent.id), receipt.directory ?? agent.version);
    const executable = await checkedExecutable(root, command);
    await access(executable, constants.X_OK);
    const size = (await stat(executable)).size;
    if (!size || (receipt.executableSize !== undefined && receipt.executableSize !== size))
      throw new Error("The installed ACP command has changed. Refresh the account to reinstall.");
    return { executable, args, env };
  }
  async readiness(id: string) {
    const receipt = await this.read(id);
    if (!receipt || !(await this.resolve(receipt).catch(() => undefined))) return false as const;
    return Date.now() - receipt.checkedAt >= updateInterval
      ? ("refresh" as const)
      : (true as const);
  }
  async command(id: string) {
    const receipt = await this.read(id);
    if (!receipt) throw new Error(`ACP agent ${id} has not been installed.`);
    if (receipt.directory) this.#inUse.add(join(this.directory(id), receipt.directory));
    return this.resolve(receipt);
  }
  // Only remove trees we previously published and explicitly retired. A Runner
  // can keep a warm agent across updates, so retain anything it has launched
  // for the rest of its lifetime and give other processes a week to finish.
  private async collect(root: string, current: Receipt | undefined, receipt: Receipt) {
    const retired = [...(current?.retired ?? [])];
    if (
      current?.directory &&
      current.directory !== receipt.directory &&
      /^[a-z0-9][a-z0-9._+-]*-[a-z0-9]{6}$/iu.test(current.directory)
    )
      retired.push({ directory: current.directory, at: Date.now() });
    const keep = [];
    for (const release of retired) {
      if (release.directory === receipt.directory) continue;
      const path = inside(root, release.directory);
      if (
        Date.now() - release.at < 7 * updateInterval ||
        this.#inUse.has(path) ||
        !(await rm(path, { recursive: true, force: true }).then(
          () => true,
          () => false,
        ))
      )
        keep.push(release);
    }
    receipt.retired = keep;
  }
  async prepare(
    id: string,
    input: InstallContext & { readonly repair?: true },
    verify?: (command: AgentCommand, signal: AbortSignal) => Promise<void>,
  ) {
    const root = this.directory(id);
    const current = await this.read(id);
    // A failed handshake invalidates the whole release, including as an offline fallback.
    let usable =
      !input.repair && current ? await this.resolve(current).catch(() => undefined) : undefined;
    if (current && usable && Date.now() - current.checkedAt < updateInterval) return;
    await mkdir(root, { recursive: true, mode: 0o700 });
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(20 * 60_000)]);
    const staging = await mkdtemp(join(root, ".prepare-"));
    let unpublished: string | undefined;
    try {
      const response = await this.request(registryUrl, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      if (!response.ok) throw new Error(`ACP Registry returned HTTP ${response.status}.`);
      const agent = registryEntry(await response.json(), id);
      if (usable && verify && current?.agent.version === agent.version) {
        // A package can have an intact launcher but missing runtime files.
        try {
          await verify(usable, signal);
        } catch {
          signal.throwIfAborted();
          usable = undefined;
        }
      }
      // Python scripts generated by uv and some npm launchers embed absolute
      // paths. Publish the receipt atomically and never move an installed tree.
      let receipt: Receipt;
      if (
        current &&
        usable &&
        current.agent.version === agent.version &&
        JSON.stringify(current.agent.distribution) === JSON.stringify(agent.distribution)
      ) {
        receipt = { ...current, checkedAt: Date.now() };
      } else {
        unpublished = await mkdtemp(join(root, agent.version + "-"));
        const command = await install(
          agent,
          this.platform,
          unpublished,
          { ...input, signal },
          this.request,
        );
        receipt = { agent, command, directory: basename(unpublished), checkedAt: Date.now() };
      }
      signal.throwIfAborted();
      const candidate = await this.resolve(receipt);
      if (unpublished) {
        await verify?.(candidate, signal);
        signal.throwIfAborted();
        receipt.executableSize = (await stat(candidate.executable)).size;
      }
      await this.collect(root, current, receipt);
      signal.throwIfAborted();
      await writeFile(join(staging, "current.json"), JSON.stringify(receipt), { mode: 0o600 });
      await rename(join(staging, "current.json"), join(root, "current.json"));
      unpublished = undefined;
    } catch (error) {
      input.signal.throwIfAborted();
      if (!usable) throw error; // Offline updates keep the last working release.
    } finally {
      await rm(staging, { recursive: true, force: true });
      if (unpublished) await rm(unpublished, { recursive: true, force: true });
    }
  }
}
