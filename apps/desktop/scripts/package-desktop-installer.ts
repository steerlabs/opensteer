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
    ...process.env,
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
    ...(unsigned ? ["--dir"] : []),
    "--config",
    "electron-builder.yml",
    ...(operatingSystem === "win32" && !unsigned
      ? ["-c.forceCodeSigning=true", ...azureTrustedSigningArguments(process.env)]
      : []),
    ...releaseMetadata.builderArguments,
    architecture.builderFlag,
  ]);
  if (unsigned) return;
  const feed = await writeDesktopUpdateFeed({
    directory: path.join(desktopDirectory, "release"),
    operatingSystem,
    track: process.env.OPENSTEER_RELEASE_TRACK === "beta" ? "beta" : "stable",
    version: releaseMetadata.packageVersion,
  });
  process.stdout.write(`${feed}\n`);
}

/**
 * Azure Trusted Signing, when the release names its account. Otherwise electron-builder signs
 * with the certificate in CSC_LINK, and `forceCodeSigning` refuses a build that has neither.
 * The publisher is the certificate's subject name, the one `app-update.yml` pins for updates.
 */
export function azureTrustedSigningArguments(environment: NodeJS.ProcessEnv): readonly string[] {
  const values = {
    endpoint: environment.OPENSTEER_AZURE_SIGNING_ENDPOINT?.trim(),
    codeSigningAccountName: environment.OPENSTEER_AZURE_SIGNING_ACCOUNT?.trim(),
    certificateProfileName: environment.OPENSTEER_AZURE_SIGNING_PROFILE?.trim(),
  };
  const configured = Object.values(values).filter(Boolean).length;
  if (configured === 0) return [];
  const publisherName = environment.OPENSTEER_WINDOWS_PUBLISHER_NAME?.trim();
  if (configured !== 3 || !publisherName)
    throw new Error(
      "Azure Trusted Signing needs OPENSTEER_AZURE_SIGNING_ENDPOINT, OPENSTEER_AZURE_SIGNING_ACCOUNT, OPENSTEER_AZURE_SIGNING_PROFILE and OPENSTEER_WINDOWS_PUBLISHER_NAME.",
    );
  return [
    `-c.win.azureSignOptions.publisherName=${publisherName}`,
    `-c.win.azureSignOptions.endpoint=${values.endpoint}`,
    `-c.win.azureSignOptions.codeSigningAccountName=${values.codeSigningAccountName}`,
    `-c.win.azureSignOptions.certificateProfileName=${values.certificateProfileName}`,
    "-c.win.azureSignOptions.fileDigest=SHA256",
    "-c.win.azureSignOptions.timestampDigest=SHA256",
    "-c.win.azureSignOptions.timestampRfc3161=http://timestamp.acs.microsoft.com",
  ];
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
