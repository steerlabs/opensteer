#!/usr/bin/env node
import { accessSync, constants } from "node:fs";
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homeServicePackages, nodeTrustEnvironment } from "./opensteer-node-trust.mjs";

export const immutableReleaseRecordPath = "/usr/local/share/opensteer/release.json";
export const immutablePackageManifestPath = "/app/package.json";

export async function main() {
  const environment = { ...process.env };

  rejectRuntimeInjectionEnvironment(environment);
  const service = await verifyReleaseIdentity(environment);
  await expandSecretFiles(environment);
  await configureBrowserRuntime(environment);

  const [command, ...arguments_] = process.argv.slice(2);
  if (!command) fail("Opensteer container entrypoint requires a command.");
  const serviceArguments = nodeServiceArguments(service, command, arguments_, environment);
  handOver(command, serviceArguments, serviceEnvironment(service, environment));
}

/**
 * V8's limits for a Home service's Node process: a young generation of 4 MiB a half-space
 * (V8 otherwise sizes it from the machine, about 60 MB of it unused in a resting Host), and the
 * old space its Home sized for this container (OPENSTEER_NODE_OLD_SPACE_MB, from home_limits), so
 * V8 collects before the kernel kills. Only the flags are added; the variable goes no further.
 */
export function nodeServiceArguments(service, command, arguments_, environment) {
  const oldSpace = environment.OPENSTEER_NODE_OLD_SPACE_MB;
  delete environment.OPENSTEER_NODE_OLD_SPACE_MB;
  if (!homeServicePackages.includes(service) || basename(command) !== "node") return arguments_;
  const flags = ["--max-semi-space-size=4"];
  if (oldSpace !== undefined && oldSpace !== "") {
    if (!/^[1-9][0-9]{1,5}$/u.test(oldSpace))
      fail("OPENSTEER_NODE_OLD_SPACE_MB must be a number of MiB.");
    flags.push(`--max-old-space-size=${oldSpace}`);
  }
  return [...flags, ...arguments_];
}

/**
 * A Home service trusts Node's certificate authorities and its container's
 * (`opensteer-node-trust.mjs`); what its operator names, such as
 * `NODE_EXTRA_CA_CERTS` in a Compose layer, still adds to them. Every other
 * image starts with the trust it had.
 */
export function serviceEnvironment(service, environment) {
  return homeServicePackages.includes(service)
    ? nodeTrustEnvironment(environment, { environmentInputs: "keep", settings: environment })
    : environment;
}

export function rejectRuntimeInjectionEnvironment(target) {
  for (const name of ["LD_AUDIT", "LD_PRELOAD", "NODE_OPTIONS", "NODE_PATH"]) {
    if (target[name] !== undefined) {
      fail(`${name} cannot alter the immutable Opensteer runtime.`);
    }
  }
}

export async function verifyReleaseIdentity(
  target,
  readReleaseRecord = readRegularText,
  readPackageManifest = readRegularText,
) {
  if (
    target.OPENSTEER_RELEASE_RECORD !== undefined &&
    target.OPENSTEER_RELEASE_RECORD !== immutableReleaseRecordPath
  ) {
    fail(
      `OPENSTEER_RELEASE_RECORD cannot redirect the immutable image release record at ${immutableReleaseRecordPath}.`,
    );
  }
  let record;
  try {
    record = JSON.parse(await readReleaseRecord(immutableReleaseRecordPath));
  } catch (error) {
    fail(`Could not read the Opensteer release record: ${safeMessage(error)}`);
  }
  if (
    !record ||
    typeof record !== "object" ||
    Array.isArray(record) ||
    JSON.stringify(Object.keys(record).sort()) !==
      JSON.stringify(["schemaVersion", "sourceRevision", "version"]) ||
    record.schemaVersion !== 1 ||
    (record.version?.length ?? Number.POSITIVE_INFINITY) > 79 ||
    !/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u.test(record.version ?? "") ||
    record.version === "0.0.0" ||
    !/^[0-9a-f]{40}$/u.test(record.sourceRevision ?? "") ||
    record.sourceRevision === "0".repeat(40)
  ) {
    fail("The Opensteer release record is invalid.");
  }
  let packageManifest;
  try {
    packageManifest = JSON.parse(await readPackageManifest(immutablePackageManifestPath));
  } catch (error) {
    fail(`Could not read the fixed Opensteer package stamp: ${safeMessage(error)}`);
  }
  if (
    !packageManifest ||
    typeof packageManifest !== "object" ||
    Array.isArray(packageManifest) ||
    packageManifest.version !== record.version ||
    !packageManifest.opensteerBuild ||
    typeof packageManifest.opensteerBuild !== "object" ||
    Array.isArray(packageManifest.opensteerBuild) ||
    JSON.stringify(Object.keys(packageManifest.opensteerBuild).sort()) !==
      JSON.stringify(["sourceRevision", "version"]) ||
    packageManifest.opensteerBuild.version !== record.version ||
    packageManifest.opensteerBuild.sourceRevision !== record.sourceRevision
  ) {
    fail("The fixed Opensteer package stamp does not match the immutable release record.");
  }
  for (const [name, value] of [
    ["OPENSTEER_RELEASE_VERSION", record.version],
    ["OPENSTEER_SOURCE_REVISION", record.sourceRevision],
  ]) {
    if (target[name] !== undefined && target[name] !== value) {
      fail(`${name} does not match the immutable Opensteer release record.`);
    }
    target[name] = value;
  }
  target.OPENSTEER_RELEASE_RECORD = immutableReleaseRecordPath;
  return typeof packageManifest.name === "string" ? packageManifest.name : null;
}

async function readRegularText(filePath) {
  const metadata = await lstat(filePath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error(`${filePath} must be one real regular file.`);
  }
  return await readFile(filePath, "utf8");
}

/**
 * The service replaces this process (execve): one Node runs in the container, under the same
 * process ID, so tini (or the container runtime) signals it directly and its exit is the
 * container's. Nothing of this process stays behind to forward signals or report an exit.
 *
 * @param {string} command
 * @param {readonly string[]} arguments_
 * @param {NodeJS.ProcessEnv} environment
 * @param {(...call: [string, readonly string[], NodeJS.ProcessEnv]) => unknown} [execve]
 */
export function handOver(command, arguments_, environment, execve = process.execve) {
  // A service's Node is always this one, the image's own.
  const executable =
    command === "node" ? process.execPath : findExecutable(command, environment.PATH);
  if (!executable) fail(`Could not start Opensteer: ${command} was not found.`);
  execve(executable, [command, ...arguments_], environment);
}

/** `command` as execve needs it: a path, or the first executable of that name on PATH. */
export function findExecutable(command, path = "") {
  const candidates = command.includes("/")
    ? [command]
    : path
        .split(delimiter)
        .filter((directory) => isAbsolute(directory))
        .map((directory) => join(directory, command));
  return candidates.find((candidate) => {
    try {
      accessSync(candidate, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
}

const serviceReadSecretFiles = new Set([
  "OPENSTEER_BROWSER_EGRESS_UPSTREAM_PASSWORD_FILE",
  "OPENSTEER_BROWSER_EGRESS_UPSTREAM_CA_FILE",
  "OPENSTEER_INITIAL_MAIN_RUNNER_ENROLLMENT_TOKEN_FILE",
  "OPENSTEER_INITIAL_BROWSER_RUNNER_ENROLLMENT_TOKEN_FILE",
  "OPENSTEER_MANAGED_HOME_OIDC_CLIENT_SECRET_FILE",
]);

export async function expandSecretFiles(target) {
  const entries = Object.entries(target).filter(([name]) => name.endsWith("_FILE"));
  for (const [fileVariable, path] of entries) {
    if (!path) continue;
    if (serviceReadSecretFiles.has(fileVariable)) continue;
    const variable = fileVariable.slice(0, -"_FILE".length);
    if (target[variable] !== undefined) {
      fail(`${variable} and ${fileVariable} cannot both be set.`);
    }
    let value;
    try {
      value = (await readFile(path, "utf8")).replace(/[\r\n]+$/u, "");
    } catch (error) {
      fail(`Could not read the secret file configured by ${fileVariable}: ${safeMessage(error)}`);
    }
    if (!value) fail(`The secret file configured by ${fileVariable} is empty.`);
    target[variable] = value;
    delete target[fileVariable];
  }
}

async function configureBrowserRuntime(target) {
  const publicKeyPath = target.OPENSTEER_BROWSER_PUBLIC_KEY_PATH;
  if (publicKeyPath) {
    const keyId = target.OPENSTEER_BROWSER_ATTACH_KEY_ID || "host-v1";
    let publicKey;
    try {
      publicKey = await readFile(publicKeyPath, "utf8");
    } catch (error) {
      fail(`Could not read the Host browser ticket public key: ${safeMessage(error)}`);
    }
    target.OPENSTEER_BROWSER_ATTACH_PUBLIC_KEYS = JSON.stringify({ [keyId]: publicKey });
    delete target.OPENSTEER_BROWSER_PUBLIC_KEY_PATH;
    delete target.OPENSTEER_BROWSER_ATTACH_KEY_ID;
  }

  if (!target.OPENSTEER_CHROMIUM_EXECUTABLE && target.OPENSTEER_BROWSER_PROFILE_ROOT) {
    const roots = (target.PLAYWRIGHT_BROWSERS_PATH || "/ms-playwright").split(delimiter);
    for (const root of roots) {
      const executable = await findChromiumExecutable(root);
      if (executable) {
        target.OPENSTEER_CHROMIUM_EXECUTABLE = executable;
        break;
      }
    }
  }
}

async function findChromiumExecutable(root) {
  let revisions;
  try {
    revisions = await readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  const candidates = [];
  for (const revision of revisions) {
    if (!revision.isDirectory() || !revision.name.startsWith("chromium")) continue;
    candidates.push(
      join(root, revision.name, "chrome-linux", "chrome"),
      join(root, revision.name, "chrome-linux64", "chrome"),
      join(root, revision.name, "chrome-headless-shell-linux64", "chrome-headless-shell"),
    );
  }
  for (const candidate of candidates) {
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Try the next exact Playwright layout.
    }
  }
  return undefined;
}

function safeMessage(error) {
  return error instanceof Error ? error.message.slice(0, 1_000) : "unknown error";
}

function fail(message) {
  throw new Error(message);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    process.stderr.write(`${safeMessage(error)}\n`);
    process.exitCode = 1;
  });
}
