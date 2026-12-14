/**
 * The Windows and Linux computer use driver (`native/computer-use-rs`): how
 * `build:computer-use-helper` compiles it into `generated-native/<os>-<arch>/`,
 * and how `prepare:release-resources` stages it beside a `release.json` that
 * pins its digest. A Mac builds and stages its Swift helper instead, untouched
 * by anything here.
 *
 * The driver is optional in a contributor build: without its Rust workspace or
 * its binary, the build says so and the app ships without computer use on that
 * computer. A Desktop release (`OPENSTEER_DESKTOP_RELEASE=1`) requires it.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setFileMode } from "@opensteer/shared/privateFiles";

export type PortableOperatingSystem = "linux" | "win32";
export type PortableArchitecture = "amd64" | "arm64";

export interface PortableComputerUseTarget {
  readonly operatingSystem: PortableOperatingSystem;
  readonly architecture: PortableArchitecture;
}

/** The Cargo package the desktop launches; its binary is the driver. */
export const portableComputerUsePackage = "opensteer-computer-use";

export function portableComputerUseBinaryName(operatingSystem: PortableOperatingSystem): string {
  return operatingSystem === "win32" ? "opensteer-computer-use.exe" : "opensteer-computer-use";
}

/** `generated-native/<windows|linux>-<amd64|arm64>`, the directory every native build writes. */
export function portableComputerUseGeneratedDirectory(
  desktopDirectory: string,
  target: PortableComputerUseTarget,
): string {
  return path.join(
    desktopDirectory,
    "generated-native",
    `${target.operatingSystem === "win32" ? "windows" : "linux"}-${target.architecture}`,
  );
}

/**
 * The Windows or Linux target a build is for, from `OPENSTEER_DESKTOP_TARGET_OS` /
 * `OPENSTEER_DESKTOP_TARGET_ARCH` or the computer it runs on; null for a Mac.
 */
export function portableComputerUseTarget(
  env: NodeJS.ProcessEnv,
  hostPlatform: string,
  hostArchitecture: string,
): PortableComputerUseTarget | null {
  const operatingSystem = (env.OPENSTEER_DESKTOP_TARGET_OS ?? hostPlatform).trim().toLowerCase();
  if (operatingSystem === "darwin") return null;
  if (operatingSystem !== "linux" && operatingSystem !== "win32" && operatingSystem !== "windows")
    throw new Error(`Unsupported computer use driver operating system: ${operatingSystem}`);
  return {
    operatingSystem: operatingSystem === "linux" ? "linux" : "win32",
    architecture: portableArchitecture(env.OPENSTEER_DESKTOP_TARGET_ARCH ?? hostArchitecture),
  };
}

export function portableArchitecture(value: string): PortableArchitecture {
  switch (value.trim().toLowerCase()) {
    case "x64":
    case "amd64":
    case "x86_64":
      return "amd64";
    case "arm64":
    case "aarch64":
      return "arm64";
    default:
      throw new Error(`Unsupported computer use driver architecture: ${value}`);
  }
}

/** The Rust target triple for a cross build; a native build names none. */
export function portableRustTarget(target: PortableComputerUseTarget): string {
  const cpu = target.architecture === "amd64" ? "x86_64" : "aarch64";
  return target.operatingSystem === "win32" ? `${cpu}-pc-windows-msvc` : `${cpu}-unknown-linux-gnu`;
}

export type RunCommand = (
  command: string,
  arguments_: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
) => Promise<void>;

export interface BuildPortableComputerUseOptions {
  readonly desktopDirectory: string;
  readonly target: PortableComputerUseTarget;
  /** The CPU this build runs on: another target is cross-compiled with `--target`. */
  readonly hostArchitecture: PortableArchitecture;
  readonly release: boolean;
  readonly env?: NodeJS.ProcessEnv;
  readonly run?: RunCommand;
  readonly log?: (line: string) => void;
}

export type PortableComputerUseBuild =
  | { readonly kind: "built"; readonly binary: string }
  | { readonly kind: "skipped"; readonly reason: string };

/**
 * `cargo build --release -p opensteer-computer-use` in `native/computer-use-rs`,
 * then the binary into `generated-native/<os>-<arch>/`, replaced in one rename.
 */
export async function buildPortableComputerUse(
  options: BuildPortableComputerUseOptions,
): Promise<PortableComputerUseBuild> {
  const env = options.env ?? process.env;
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const workspace = path.join(options.desktopDirectory, "native", "computer-use-rs");
  if (!(await isRegularFile(path.join(workspace, "Cargo.toml")))) {
    const reason = `The computer use driver workspace is missing (${path.relative(options.desktopDirectory, workspace)}).`;
    if (options.release)
      throw new Error(`${reason} A Desktop release must ship the Windows and Linux driver.`);
    log(`${reason} Skipping it: this build has no computer use on Windows or Linux.`);
    return { kind: "skipped", reason };
  }
  if (options.release && !(await isRegularFile(path.join(workspace, "Cargo.lock")))) {
    throw new Error(
      `The computer use driver lockfile is missing (${path.relative(options.desktopDirectory, path.join(workspace, "Cargo.lock"))}). A Desktop release requires a locked Cargo build.`,
    );
  }
  const cross = options.target.architecture !== options.hostArchitecture;
  const triple = portableRustTarget(options.target);
  await (options.run ?? runCommand)(
    "cargo",
    [
      "build",
      "--release",
      ...(options.release ? ["--locked"] : []),
      "-p",
      portableComputerUsePackage,
      ...(cross ? ["--target", triple] : []),
    ],
    { cwd: workspace, env },
  );
  const targetDirectory = env.CARGO_TARGET_DIR
    ? path.resolve(workspace, env.CARGO_TARGET_DIR)
    : path.join(workspace, "target");
  const name = portableComputerUseBinaryName(options.target.operatingSystem);
  const built = path.join(targetDirectory, ...(cross ? [triple] : []), "release", name);
  if (!(await isRegularFile(built)))
    throw new Error(`Cargo did not write the computer use driver at ${built}.`);
  const outputDirectory = portableComputerUseGeneratedDirectory(
    options.desktopDirectory,
    options.target,
  );
  await mkdir(outputDirectory, { mode: 0o700, recursive: true });
  const output = path.join(outputDirectory, name);
  const staging = `${output}.tmp-${process.pid}`;
  try {
    await copyFile(built, staging);
    if (options.target.operatingSystem !== "win32") await setFileMode(staging, 0o555);
    await rename(staging, output);
  } catch (error) {
    await rm(staging, { force: true }).catch(() => undefined);
    throw error;
  }
  log(output);
  return { kind: "built", binary: output };
}

export interface StagePortableComputerUseOptions {
  readonly desktopDirectory: string;
  /** The release's `computer-use` resource directory, which already exists. */
  readonly directory: string;
  readonly target: PortableComputerUseTarget;
  readonly release: boolean;
  /** Signs a Windows program in place (a no-op outside a release). */
  readonly signWindowsProgram?: (file: string) => Promise<void>;
  /** A signed release's check that a Windows program carries a valid Authenticode signature. */
  readonly authenticodeIdentity?: (file: string) => unknown;
  readonly log?: (line: string) => void;
}

export type PortableComputerUseStage =
  | { readonly kind: "staged"; readonly binary: string; readonly binarySha256: string }
  | { readonly kind: "skipped" };

/**
 * Copies the driver `build:computer-use-helper` wrote, signs it on Windows, and
 * pins the signed bytes in `release.json` (`architecture`, `binarySha256`,
 * `operatingSystem`, `schemaVersion: 1`), which the packaged app checks before
 * every launch and `after-pack` checks before shipping. The pinned bytes are
 * never signed again (`sign-windows.cjs` leaves `computer-use` alone).
 */
export async function stagePortableComputerUse(
  options: StagePortableComputerUseOptions,
): Promise<PortableComputerUseStage> {
  const log = options.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const { operatingSystem, architecture } = options.target;
  const name = portableComputerUseBinaryName(operatingSystem);
  const source = path.join(
    portableComputerUseGeneratedDirectory(options.desktopDirectory, options.target),
    name,
  );
  if (!(await isRegularFile(source))) {
    if (options.release)
      throw new Error(
        `The computer use driver ${name} is missing. Run pnpm --filter @opensteer/desktop build:computer-use-helper before preparing release resources.`,
      );
    log(`The computer use driver is not built; this build ships without computer use.`);
    return { kind: "skipped" };
  }
  const binary = path.join(options.directory, name);
  await copyFile(source, binary);
  if (operatingSystem === "win32") {
    await options.signWindowsProgram?.(binary);
    if (options.release) options.authenticodeIdentity?.(binary);
  } else {
    await setFileMode(binary, 0o555);
  }
  const binarySha256 = createHash("sha256")
    .update(await readFile(binary))
    .digest("hex");
  await writeFile(
    path.join(options.directory, "release.json"),
    `${JSON.stringify({ architecture, binarySha256, operatingSystem, schemaVersion: 1 })}\n`,
    { encoding: "utf8", mode: 0o444 },
  );
  return { kind: "staged", binary, binarySha256 };
}

async function isRegularFile(file: string): Promise<boolean> {
  try {
    const metadata = await lstat(file);
    return metadata.isFile() && !metadata.isSymbolicLink();
  } catch {
    return false;
  }
}

async function runCommand(
  command: string,
  arguments_: readonly string[],
  options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, [...arguments_], {
      cwd: options.cwd,
      env: options.env,
      shell: false,
      stdio: "inherit",
      windowsHide: true,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `${command} ${arguments_.join(" ")} failed (${signal ?? `exit ${code ?? "unknown"}`}).`,
          ),
        );
    });
  });
}
