import { requiredEnvironmentValue } from "@opensteer/shared/envParsing";
import { spawn } from "node:child_process";
import { cp } from "node:fs/promises";
import { createRequire } from "node:module";
import { arch as hostArchitecture } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { writeDesktopUpdateFeed } from "./desktop-update-feed.js";
import { readProvenPersonalRuntime } from "./personal-runtime-provenance.js";

const require = createRequire(import.meta.url);
const { desktopReleaseMetadata } = require("./desktop-release-metadata.cjs") as {
  readonly desktopReleaseMetadata: (
    repositoryRoot: string,
    environment?: NodeJS.ProcessEnv,
  ) => {
    readonly builderArguments: readonly string[];
    readonly identity: { readonly sourceRevision: string; readonly version: string };
    readonly packageVersion: string;
  };
};

/**
 * Package a Windows or Linux release as `package-macos.ts` packages the Mac's: release resources,
 * the proven Personal runtime and the Web app it carries, then electron-builder, then the update
 * feed for what it built. `--unsigned` is the keyless contributor and CI proof: a development
 * package (no updates, no production services, no signature) unpacked into `release/`.
 */
export async function packageDesktopInstaller(operatingSystem: "linux" | "win32"): Promise<void> {
  const unsigned = process.argv.includes("--unsigned");
  const installer = process.argv.includes("--installer");
  if (installer && !unsigned) throw new Error("--installer requires --unsigned.");
  if (installer && operatingSystem !== "win32")
    throw new Error("--installer is only supported on Windows.");
  const packageManager = requiredEnvironmentValue(
    process.env,
    "npm_execpath",
    "pnpm did not provide npm_execpath to the Desktop release script.",
  );
  const architecture = releaseArchitecture(
    operatingSystem,
    process.env.OPENSTEER_DESKTOP_TARGET_ARCH ?? hostArchitecture(),
  );
  const desktopDirectory = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
  const releaseMetadata = desktopReleaseMetadata(
    path.resolve(desktopDirectory, "../.."),
    process.env,
  );
  const releaseEnvironment = {
    ...(operatingSystem === "win32" ? windowsPackagingEnvironment(process.env) : process.env),
    OPENSTEER_DESKTOP_RELEASE: unsigned ? "0" : "1",
    OPENSTEER_DESKTOP_TARGET_ARCH: architecture.manifest,
    OPENSTEER_DESKTOP_TARGET_OS: operatingSystem,
  };
  const run = (arguments_: readonly string[]) =>
    new Promise<void>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [packageManager, ...arguments_], {
        cwd: desktopDirectory,
        env: releaseEnvironment,
        shell: false,
        stdio: "inherit",
      });
      child.once("error", rejectPromise);
      child.once("exit", (code, signal) => {
        if (code === 0) resolvePromise();
        else rejectPromise(new Error(`pnpm failed (${signal ?? `exit ${code ?? "unknown"}`}).`));
      });
    });

  await run(["prepare:release-resources"]);
  const personal = await readProvenPersonalRuntime(
    requiredEnvironmentValue(
      process.env,
      "OPENSTEER_PERSONAL_RUNTIME_SOURCE",
      "Personal runtime source is required",
    ),
    {
      architecture: architecture.manifest,
      operatingSystem,
      ...releaseMetadata.identity,
      runnerSourceRevision:
        process.env.OPENSTEER_RUNNER_SOURCE_REVISION ?? releaseMetadata.identity.sourceRevision,
    },
  );
  await run(["exec", "tsup", "--config", "tsup.config.ts"]);
  // The window shows the Web app the proven runtime carries, never one built beside it.
  await cp(personal.assets.webDistribution.directory, path.join(desktopDirectory, "dist/web"), {
    recursive: true,
  });
  await run(["exec", "node", "scripts/verify-runtime-imports.mjs"]);
  await run([
    "exec",
    "electron-builder",
    operatingSystem === "win32" ? "--win" : "--linux",
    ...(unsigned && !installer ? ["--dir"] : []),
    "--config",
    "electron-builder.yml",
    // The package name names the NSIS install directory (`%LOCALAPPDATA%\Programs\opensteer`)
    // and its updater cache, which must match `app-update.yml`'s `opensteer-updater`; the
    // scoped `@opensteer/desktop` would sanitize to `@opensteerdesktop`.
    ...(operatingSystem === "win32"
      ? [
          unsigned ? "-c.win.signExecutable=false" : "-c.forceCodeSigning=true",
          "-c.extraMetadata.name=opensteer",
        ]
      : []),
    ...releaseMetadata.builderArguments,
    architecture.builderFlag,
  ]);
  if (unsigned && !installer) return;
  const feed = await writeDesktopUpdateFeed({
    directory: path.join(desktopDirectory, "release"),
    operatingSystem,
    track: process.env.OPENSTEER_RELEASE_TRACK === "beta" ? "beta" : "stable",
    version: releaseMetadata.packageVersion,
  });
  process.stdout.write(`${feed}\n`);
}

/**
 * The Windows signing settings electron-builder or `windows-signing.cjs` act on: the
 * certificate and its password, the external signing command and Azure Artifact Signing's.
 */
const windowsSigningVariable = /^(?:WIN_CSC_|OPENSTEER_WINDOWS_SIGN_|OPENSTEER_AZURE_SIGNING_)/u;

/**
 * The environment a Windows package is built in. electron-builder falls back to the Mac's
 * `CSC_LINK` certificate when `WIN_CSC_LINK` is unset, and a workflow's unset secret arrives as
 * an empty string that still reads as configured; neither reaches the Windows build, so the
 * signing provider is chosen from what is really configured. Windows names are case-insensitive.
 */
export function windowsPackagingEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(environment).filter(([name, value]) => {
      const key = name.toUpperCase();
      if (key === "CSC_LINK" || key === "CSC_KEY_PASSWORD") return false;
      return !windowsSigningVariable.test(key) || Boolean(value?.trim());
    }),
  );
}

function releaseArchitecture(
  operatingSystem: "linux" | "win32",
  value: string,
): { readonly builderFlag: "--arm64" | "--x64"; readonly manifest: "amd64" | "arm64" } {
  switch (value.trim().toLowerCase()) {
    case "amd64":
    case "x64":
    case "x86_64":
      return { builderFlag: "--x64", manifest: "amd64" };
    case "aarch64":
    case "arm64":
      return { builderFlag: "--arm64", manifest: "arm64" };
    default:
      throw new Error(
        `Unsupported ${operatingSystem === "win32" ? "Windows" : "Linux"} Desktop release architecture: ${value}`,
      );
  }
}
