import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertCertificateMatchesPrivateKey,
  generateMobileIosFingerprint,
  normalizeCertificateFile,
  parseEasProjectId,
  parseRuntimeVersion,
  validateUpdatesPrivateKeyFile,
  verifyExpoUpdatesPlist,
  verifyPublishedUpdateGroup,
} from "./mobile-ios-ota.ts";
import { deriveReleaseVersion } from "./release-version.cjs";

/**
 * How the iPhone app reaches people: two tracks of one App Store listing.
 *
 * - beta is TestFlight. Every main push whose CI succeeds and that changes what the app is built
 *   from is published to beta, after a new TestFlight build when no beta binary has its native
 *   fingerprint.
 * - stable is the App Store. A beta reaches it only when promoted: its exact update group is
 *   republished to stable, after a store build for App Review when no stable binary has its
 *   fingerprint.
 *
 * Two different things keep updates where they belong. The channel decides who is offered an
 * update: EAS Build writes the profile's channel (named after the track) into the built app. The
 * native fingerprint decides which binaries can run it, and the channel is kept out of it, so beta
 * and stable binaries of one commit share a fingerprint and a promotion ships to stable the very
 * bundle beta ran.
 *
 * Git tags record what shipped, because `eas build --local` builds are not listed by EAS:
 *   mobile-ios-upload/sdk<major>/beta/<version>/<fingerprint>/<number>   beta upload receipt
 *   mobile-ios-build/sdk<major>/<track>/<version>/<fingerprint>           beta available to testers, or store build uploaded
 *   mobile-ios-update/<track>/<version>/<fingerprint>/<group>  an update group published to <track>
 * Each points at the commit it came from; <version> is that commit's (`scripts/release-version.cjs`).
 */
export const IOS_TRACKS = ["beta", "stable"] as const;
export type IosTrack = (typeof IOS_TRACKS)[number];

/** The App Store listing's bundle ID; every build either track ships must carry it. */
export const IOS_BUNDLE_IDENTIFIER = "com.opensteer.opensteer";

export function parseTrack(raw: string | undefined): IosTrack {
  if (raw === "beta" || raw === "stable") return raw;
  throw new Error(`Unknown iOS release track: ${String(raw)} (expected beta or stable)`);
}

const VERSION_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;

export function parseReleaseVersion(raw: string | undefined, label: string): string {
  const value = raw?.trim();
  if (!value || !VERSION_PATTERN.test(value)) throw new Error(`${label} must be an X.Y.Z version`);
  return value;
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = left[index]! - right[index]!;
    if (difference !== 0) return difference;
  }
  return 0;
}

// ---- What shipped: release tags ----

// A new SDK floor requires fresh binaries on both tracks, even for identical JS runtimes.
// Unqualified legacy tags cannot attest to the SDK. Keep OTA fingerprints and update tags intact.
const IOS_SDK_MAJOR = 27;
const BUILD_PREFIX = `mobile-ios-build/sdk${IOS_SDK_MAJOR}`;

export function buildTag(track: IosTrack, version: string, fingerprint: string): string {
  return `${BUILD_PREFIX}/${track}/${version}/${fingerprint}`;
}

export function betaUploadTag(version: string, fingerprint: string, number: string): string {
  return `mobile-ios-upload/sdk${IOS_SDK_MAJOR}/beta/${version}/${fingerprint}/${number}`;
}

export function updateTag(
  track: IosTrack,
  version: string,
  fingerprint: string,
  group: string,
): string {
  return `mobile-ios-update/${track}/${version}/${fingerprint}/${group.toLowerCase()}`;
}

export type ReleaseRecord =
  | {
      readonly kind: "upload";
      readonly tag: string;
      readonly track: "beta";
      readonly version: string;
      readonly fingerprint: string;
      readonly number: string;
    }
  | {
      readonly kind: "build";
      readonly tag: string;
      readonly track: IosTrack;
      readonly version: string;
      readonly fingerprint: string;
    }
  | {
      readonly kind: "update";
      readonly tag: string;
      readonly track: IosTrack;
      readonly version: string;
      readonly fingerprint: string;
      readonly group: string;
    };

const VERSION_SEGMENT = "(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)\\.(?:0|[1-9][0-9]*)";
const FINGERPRINT_SEGMENT = "[0-9a-f]{40,64}";
const UPLOAD_TAG = new RegExp(
  `^mobile-ios-upload/sdk${IOS_SDK_MAJOR}/beta/(${VERSION_SEGMENT})/(${FINGERPRINT_SEGMENT})/([1-9][0-9]*)$`,
  "u",
);
const BUILD_TAG = new RegExp(
  `^${BUILD_PREFIX}/(beta|stable)/(${VERSION_SEGMENT})/(${FINGERPRINT_SEGMENT})$`,
  "u",
);
const UPDATE_TAG = new RegExp(
  `^mobile-ios-update/(beta|stable)/(${VERSION_SEGMENT})/(${FINGERPRINT_SEGMENT})/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$`,
  "u",
);

export function parseReleaseTag(tag: string): ReleaseRecord | null {
  const upload = UPLOAD_TAG.exec(tag);
  if (upload)
    return {
      kind: "upload",
      tag,
      track: "beta",
      version: upload[1]!,
      fingerprint: upload[2]!,
      number: upload[3]!,
    };
  const build = BUILD_TAG.exec(tag);
  if (build) {
    return {
      kind: "build",
      tag,
      track: build[1] as IosTrack,
      version: build[2]!,
      fingerprint: build[3]!,
    };
  }
  const update = UPDATE_TAG.exec(tag);
  if (update) {
    return {
      kind: "update",
      tag,
      track: update[1] as IosTrack,
      version: update[2]!,
      fingerprint: update[3]!,
      group: update[4]!,
    };
  }
  return null;
}

/** A track's records of one kind, newest version first. */
export function trackRecords<K extends ReleaseRecord["kind"]>(
  tags: readonly string[],
  track: IosTrack,
  kind: K,
): Extract<ReleaseRecord, { kind: K }>[] {
  return tags
    .map(parseReleaseTag)
    .filter(
      (record): record is Extract<ReleaseRecord, { kind: K }> =>
        record !== null && record.track === track && record.kind === kind,
    )
    .sort((a, b) => compareVersions(b.version, a.version));
}

/** Upload receipts alone never qualify a runtime for OTA distribution. */
export function hasBinary(tags: readonly string[], track: IosTrack, fingerprint: string): boolean {
  return trackRecords(tags, track, "build").some((record) => record.fingerprint === fingerprint);
}

/** Retry the exact binary even if later JS changes advanced the source version. */
export function betaAction(tags: readonly string[], fingerprint: string, force: boolean) {
  if (force) return "build";
  if (hasBinary(tags, "beta", fingerprint)) return "publish";
  return (
    trackRecords(tags, "beta", "upload")
      .filter((upload) => upload.fingerprint === fingerprint)
      .sort(
        (a, b) => compareVersions(b.version, a.version) || Number(b.number) - Number(a.number),
      )[0] ?? "build"
  );
}

// ---- What the app is built from ----

/** Files outside any workspace package that change what a store build or its bundle contains. */
const ROOT_BUILD_INPUTS = [
  ".npmrc",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "patches",
  "scripts/generate-apple-data-contracts.ts",
] as const;

/**
 * Folders the build reads that no workspace dependency reaches: the dictation pod
 * (`plugins/with-dictation.cjs`, `fingerprint.config.cjs`) and the catalogs the Apple data
 * contracts are generated from (`scripts/generate-apple-data-contracts.ts`). A test keeps this in
 * step with those files.
 */
export const BUILD_INPUT_PACKAGES = [
  "packages/apple-dictation",
  "packages/integration-catalog",
  "packages/integration-core",
  "packages/protocol",
] as const;

/** Reads the `packages:` globs of pnpm-workspace.yaml: `dir/*` or an exact directory. */
export function workspaceGlobs(yaml: string): string[] {
  const globs: string[] = [];
  let inPackages = false;
  for (const line of yaml.split("\n")) {
    if (/^packages:\s*$/u.test(line)) {
      inPackages = true;
      continue;
    }
    if (!inPackages) continue;
    const item = /^\s+-\s+["']?([^"'#\s]+)["']?\s*$/u.exec(line);
    if (item) globs.push(item[1]!);
    else if (/^\S/u.test(line)) break;
  }
  return globs;
}

interface WorkspacePackage {
  readonly dir: string;
  readonly dependencies: readonly string[];
}

/** Every workspace package by name, with the workspace packages it depends on. */
export function readWorkspace(root: string): Map<string, WorkspacePackage> {
  const dirs = workspaceGlobs(readFileSync(path.join(root, "pnpm-workspace.yaml"), "utf8")).flatMap(
    (glob) => {
      if (!glob.endsWith("/*")) return [glob];
      const parent = glob.slice(0, -2);
      if (!existsSync(path.join(root, parent))) return [];
      return readdirSync(path.join(root, parent), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => `${parent}/${entry.name}`);
    },
  );
  const packages = new Map<string, WorkspacePackage>();
  for (const dir of dirs) {
    const manifestPath = path.join(root, dir, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
      readonly name?: string;
      readonly [field: string]: unknown;
    };
    if (!manifest.name) continue;
    const dependencies = [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ].flatMap((field) =>
      Object.entries((manifest[field] ?? {}) as Record<string, string>)
        .filter(([, spec]) => String(spec).startsWith("workspace:"))
        .map(([name]) => name),
    );
    packages.set(manifest.name, { dir, dependencies });
  }
  return packages;
}

/**
 * Every path a store build or its bundle is made from: the mobile app's workspace dependency
 * closure, the build inputs no dependency reaches, and the root files that pin dependencies.
 */
export function releaseInputPaths(
  workspace: ReadonlyMap<string, WorkspacePackage>,
  mobilePackage = "@opensteer/mobile",
): string[] {
  const byDir = new Map([...workspace.values()].map((entry) => [entry.dir, entry]));
  const seen = new Set<string>();
  const visit = (entry: WorkspacePackage | undefined): void => {
    if (!entry || seen.has(entry.dir)) return;
    seen.add(entry.dir);
    for (const dependency of entry.dependencies) visit(workspace.get(dependency));
  };
  const mobile = workspace.get(mobilePackage);
  if (!mobile) throw new Error(`${mobilePackage} is not a workspace package`);
  visit(mobile);
  for (const dir of BUILD_INPUT_PACKAGES) {
    const entry = byDir.get(dir);
    if (entry) visit(entry);
    else seen.add(dir);
  }
  return [...ROOT_BUILD_INPUTS, ...[...seen].sort()];
}

// ---- Planning: which release, from which commit ----

export type ReleaseMode = "auto" | "build-beta" | "promote-stable";

export function parseMode(raw: string | undefined): ReleaseMode {
  if (raw === "auto" || raw === "build-beta" || raw === "promote-stable") return raw;
  throw new Error(`Unknown iOS release mode: ${String(raw)}`);
}

export type ReleasePlan =
  | { readonly kind: "skip"; readonly reason: string }
  | {
      readonly kind: "beta";
      readonly sha: string;
      readonly version: string;
      /** Build a TestFlight binary even when one with this fingerprint was uploaded. */
      readonly forceBuild: boolean;
      readonly reason: string;
    }
  | {
      readonly kind: "stable";
      readonly sha: string;
      readonly version: string;
      readonly fingerprint: string;
      /** The beta update group stable receives, unchanged. */
      readonly group: string;
      /**
       * A store build for App Review comes first: no stable binary has the fingerprint yet, or one
       * was asked for (say App Review rejected the last one).
       */
      readonly needsBinary: boolean;
      readonly reason: string;
    };

/** The git questions planning asks, so tests can answer them without a repository. */
export interface ReleaseGit {
  tags(): readonly string[];
  commit(ref: string): string;
  isAncestor(ancestor: string, descendant: string): boolean;
  changedPaths(from: string, to: string, paths: readonly string[]): readonly string[];
  version(sha: string): string;
  inputPaths(): readonly string[];
}

export function planRelease(
  input: {
    readonly mode: ReleaseMode;
    /** The commit CI passed on, for `auto`; dispatches release main's head. */
    readonly sourceSha?: string | undefined;
    /**
     * For `auto`: main's newest commit whose CI passed when this run started. GitHub keeps only the
     * newest waiting run of a group, and CI runs finish out of order, so the run that waited may
     * carry an older commit than one whose run it replaced: the newer one ships instead.
     */
    readonly latestPassedSha?: string | undefined;
    /** The beta version to promote; blank promotes the newest. */
    readonly betaVersion?: string | undefined;
    /** Promote with a new App Store build even when one has the beta's fingerprint. */
    readonly storeBuild?: boolean | undefined;
  },
  git: ReleaseGit,
): ReleasePlan {
  const tags = git.tags();
  const betas = trackRecords(tags, "beta", "update");

  if (input.mode === "promote-stable") {
    const wanted = input.betaVersion?.trim()
      ? parseReleaseVersion(input.betaVersion, "beta_version")
      : undefined;
    const chosen = wanted === undefined ? betas[0] : betas.find((b) => b.version === wanted);
    if (!chosen) {
      throw new Error(
        wanted === undefined
          ? "There is no beta to promote yet"
          : `Beta ${wanted} was never published (no mobile-ios-update/beta/${wanted}/* tag)`,
      );
    }
    // Every approved promotion republishes, even of a beta stable had before: that is how stable
    // rolls back to an older beta, and back again. Tags say what shipped, not what stable has now.
    const needsBinary = input.storeBuild === true || !hasBinary(tags, "stable", chosen.fingerprint);
    return {
      kind: "stable",
      sha: git.commit(`refs/tags/${chosen.tag}`),
      version: chosen.version,
      fingerprint: chosen.fingerprint,
      group: chosen.group,
      needsBinary,
      reason: needsBinary
        ? `Promote beta ${chosen.version}, which needs a new App Store build`
        : `Promote beta ${chosen.version}`,
    };
  }

  const sha = input.mode === "auto" ? newestPassed(input, git) : git.commit("HEAD");
  const version = git.version(sha);
  if (input.mode === "build-beta") {
    return {
      kind: "beta",
      sha,
      version,
      forceBuild: true,
      reason: `Build beta ${version} on request`,
    };
  }

  const last = betas[0];
  if (last) {
    const lastSha = git.commit(`refs/tags/${last.tag}`);
    if (git.isAncestor(sha, lastSha)) {
      return { kind: "skip", reason: `Beta ${last.version} already includes ${sha.slice(0, 9)}` };
    }
    if (
      // An SDK migration alone must reach the binary check, even with no app path changes.
      hasBinary(tags, "beta", last.fingerprint) &&
      git.isAncestor(lastSha, sha) &&
      // A release policy edit alone does not change the app.
      git
        .changedPaths(lastSha, sha, git.inputPaths())
        .every((file) => file === "packages/deployment-authority/src/released-api.ts")
    ) {
      return {
        kind: "skip",
        reason: `Nothing the iPhone app is built from changed since beta ${last.version}`,
      };
    }
  }
  return {
    kind: "beta",
    sha,
    version,
    forceBuild: false,
    reason: last ? `Changes since beta ${last.version}` : "The first beta",
  };
}

/** The commit an automatic beta ships: the one CI passed on, or a newer one CI passed on since. */
function newestPassed(
  input: { readonly sourceSha?: string | undefined; readonly latestPassedSha?: string | undefined },
  git: ReleaseGit,
): string {
  const source = requireSha(input.sourceSha);
  if (!input.latestPassedSha?.trim()) return source;
  const latest = requireSha(input.latestPassedSha);
  return latest !== source && git.isAncestor(source, latest) ? latest : source;
}

function requireSha(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value || !/^[0-9a-f]{40}$/u.test(value)) {
    throw new Error("The source commit must be a 40-hex SHA");
  }
  return value;
}

// ---- The one environment a release builds and publishes in ----

interface EasBuildProfile {
  readonly extends?: string;
  readonly channel?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface EasJson {
  readonly build?: Readonly<Record<string, EasBuildProfile>>;
  readonly submit?: Readonly<
    Record<string, { readonly ios?: { readonly ascAppId?: unknown; readonly groups?: unknown } }>
  >;
}

/** A build profile as EAS resolves it: `extends` chains, with `env` merged, the child winning. */
export function resolveBuildProfile(
  easJson: EasJson,
  name: string,
): { readonly channel?: string; readonly env: Readonly<Record<string, string>> } {
  const chain: EasBuildProfile[] = [];
  for (let current: string | undefined = name; current !== undefined;) {
    const profile: EasBuildProfile | undefined = easJson.build?.[current];
    if (!profile) throw new Error(`eas.json has no build profile "${current}"`);
    if (chain.length >= 5) throw new Error(`eas.json build profile "${name}" extends too deeply`);
    chain.unshift(profile);
    current = profile.extends;
  }
  let channel: string | undefined;
  let env: Record<string, string> = {};
  for (const profile of chain) {
    if (profile.channel !== undefined) channel = profile.channel;
    env = { ...env, ...profile.env };
  }
  return channel === undefined ? { env } : { channel, env };
}

/** The release inputs only the runner knows. */
export interface ReleaseSigning {
  /** The update-signing certificate, relative to apps/mobile, and its PEM. */
  readonly certificateFile?: string;
  readonly certificatePem?: string;
  /** The matching private key, needed to publish signed updates. */
  readonly privateKeyPath?: string;
}

/** Switches a release never inherits from the runner, whatever they say. */
const RUNNER_FORBIDDEN_KEYS = [
  "OPENSTEER_MOBILE_RELEASE_EXPECT",
  "EXPO_NO_CLIENT_ENV_VARS",
  "EXPO_PUBLIC_OPENSTEER_MOCK",
  "EXPO_PUBLIC_OPENSTEER_BUILD_PROFILE",
  "EXPO_UPDATES_FINGERPRINT_OVERRIDE",
  "EXPO_UPDATES_WORKFLOW_OVERRIDE",
  "EX_UPDATES_CUSTOM_INIT",
  "__EXPO_ENV_LOADED",
  "SKIP_BUNDLING",
] as const;

/**
 * The environment one track's fingerprint, build and update are all made in, derived from one
 * source: the track's eas.json build profile, plus the project, the commit's version and the
 * optional signing certificate. It also names every value it decided in
 * `OPENSTEER_MOBILE_RELEASE_EXPECT`, which `app.config.ts` holds the build to, so a variable from
 * the EAS environment cannot quietly change what was fingerprinted.
 */
export function releaseEnv(input: {
  readonly runner: Readonly<Record<string, string | undefined>>;
  readonly profileEnv: Readonly<Record<string, string>>;
  readonly projectId: string;
  readonly version: string;
  readonly certificateFile?: string | undefined;
}): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = { ...input.runner };
  for (const key of RUNNER_FORBIDDEN_KEYS) delete env[key];
  for (const key of Object.keys(env)) {
    if (key.startsWith("EXPO_PUBLIC_OPENSTEER_MOCK_")) delete env[key];
  }
  const decided: Record<string, string | null> = {
    ...input.profileEnv,
    OPENSTEER_MOBILE_EAS_PROJECT_ID: parseEasProjectId(input.projectId),
    OPENSTEER_MOBILE_VERSION: parseReleaseVersion(input.version, "Release version"),
    OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE: input.certificateFile ?? null,
    // Android's push configuration is part of the app config, so the iPhone release pins it too.
    OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE: null,
  };
  for (const [key, value] of Object.entries(decided)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }
  return {
    ...env,
    CI: "1",
    LANG: "en_US.UTF-8",
    OPENSTEER_MOBILE_RELEASE_EXPECT: JSON.stringify(decided),
  };
}

/** `eas submit` cannot ask which App Store Connect app to upload to on a runner. */
export function assertSubmitProfileReady(easJson: EasJson, profile: string): void {
  const { ascAppId, groups } = easJson.submit?.[profile]?.ios ?? {};
  if (typeof ascAppId !== "string" || !/^[0-9]+$/u.test(ascAppId)) {
    throw new Error(
      `apps/mobile/eas.json submit.${profile}.ios.ascAppId must be the App Store Connect app's numeric Apple ID (App Store Connect → App Information)`,
    );
  }
  if (profile === "beta" && (ascAppId !== "6790934479" || groups !== undefined)) {
    throw new Error(
      "Beta must upload only to Opensteer. The TestFlight job assigns Internal Testers.",
    );
  }
}

/** A track's profile must exist and carry the track's own channel. */
export function trackProfile(
  easJson: EasJson,
  track: IosTrack,
): { readonly channel: string; readonly env: Readonly<Record<string, string>> } {
  const profile = resolveBuildProfile(easJson, track);
  if (profile.channel !== track) {
    throw new Error(
      `eas.json build profile "${track}" must use channel "${track}", not ${String(profile.channel)}`,
    );
  }
  return { channel: track, env: profile.env };
}

// ---- A built app is shipped only if it is exactly what the release computed ----

export interface BuiltIosApp {
  readonly fingerprint: string;
  readonly expoPlist: Readonly<Record<string, unknown>>;
  readonly infoPlist: Readonly<Record<string, unknown>>;
}

function sdkMajor(version: unknown): number {
  const match = typeof version === "string" && /^([1-9][0-9]*)(?:\.[0-9]+){0,2}$/u.exec(version);
  return match ? Number(match[1]) : 0;
}

function checkToolchain(): void {
  const xcode = execFileSync("xcodebuild", ["-version"], { encoding: "utf8" }).trim();
  const sdk = execFileSync("xcrun", ["--sdk", "iphoneos", "--show-sdk-version"], {
    encoding: "utf8",
  }).trim();
  console.log(`${xcode}\niPhoneOS SDK ${sdk}`);
  verifyToolchain(xcode, sdk);
}

export function verifyToolchain(xcode: string, sdk: string): void {
  const version = /^Xcode (\S+)/u.exec(xcode)?.[1];
  if (sdkMajor(version) !== IOS_SDK_MAJOR || sdkMajor(sdk) !== IOS_SDK_MAJOR) {
    throw new Error(`Expected Xcode ${IOS_SDK_MAJOR} and iOS SDK ${IOS_SDK_MAJOR}`);
  }
}

export function verifyBuiltIosApp(
  app: BuiltIosApp,
  expected: {
    readonly fingerprint: string;
    readonly version: string;
    readonly projectId: string;
    readonly channel: string;
    readonly certificatePem?: string | undefined;
  },
): void {
  const runtime = parseRuntimeVersion(app.fingerprint, "Built app's EXUpdates.bundle/fingerprint");
  if (runtime !== expected.fingerprint) {
    throw new Error(
      `The built app's runtime fingerprint ${runtime} differs from this commit's ${expected.fingerprint}; refusing to ship a binary its updates would not reach`,
    );
  }
  verifyExpoUpdatesPlist(app.expoPlist, expected);
  const { DTPlatformVersion, DTSDKName, UIDeviceFamily } = app.infoPlist;
  if (
    sdkMajor(DTPlatformVersion) < IOS_SDK_MAJOR ||
    DTSDKName !== `iphoneos${String(DTPlatformVersion)}`
  ) {
    throw new Error(
      `Expected iPhoneOS SDK ${IOS_SDK_MAJOR} or newer, got DTPlatformVersion=${String(DTPlatformVersion)}, DTSDKName=${String(DTSDKName)}`,
    );
  }
  if (
    !Array.isArray(UIDeviceFamily) ||
    !UIDeviceFamily.includes(1) ||
    !UIDeviceFamily.includes(2)
  ) {
    throw new Error("UIDeviceFamily must include iPhone (1) and iPad (2) for unfolded iPhone Duo");
  }
  if (app.infoPlist["CFBundleIdentifier"] !== IOS_BUNDLE_IDENTIFIER) {
    throw new Error(
      `The built app's bundle ID was ${String(app.infoPlist["CFBundleIdentifier"])}, expected ${IOS_BUNDLE_IDENTIFIER}`,
    );
  }
  if (app.infoPlist["CFBundleShortVersionString"] !== expected.version) {
    throw new Error(
      `The built app's version was ${String(app.infoPlist["CFBundleShortVersionString"])}, expected ${expected.version}`,
    );
  }
}

export function easUpdateArgs(input: {
  readonly channel: string;
  readonly message: string;
  readonly privateKeyPath?: string | undefined;
}): string[] {
  return [
    "update",
    "--platform",
    "ios",
    "--channel",
    input.channel,
    "--environment",
    "production",
    "--message",
    input.message,
    ...(input.privateKeyPath ? ["--private-key-path", input.privateKeyPath] : []),
    "--json",
    "--non-interactive",
  ];
}

export function easRepublishArgs(input: {
  readonly group: string;
  readonly channel: string;
  readonly message: string;
  readonly privateKeyPath?: string | undefined;
}): string[] {
  return [
    "update:republish",
    "--group",
    input.group,
    "--destination-channel",
    input.channel,
    "--platform",
    "ios",
    "--message",
    input.message,
    ...(input.privateKeyPath ? ["--private-key-path", input.privateKeyPath] : []),
    "--json",
    "--non-interactive",
  ];
}

// ---- Runner side: everything below shells out and is exercised by the workflow ----

const root = path.resolve(import.meta.dirname, "..");
const mobileRoot = path.join(root, "apps/mobile");

function git(...args: string[]): string {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

const repositoryGit: ReleaseGit = {
  tags: () => git("tag", "-l", "mobile-ios-*").split("\n").filter(Boolean),
  commit: (ref) => git("rev-parse", "--verify", `${ref}^{commit}`),
  isAncestor: (ancestor, descendant) => {
    try {
      execFileSync("git", ["-C", root, "merge-base", "--is-ancestor", ancestor, descendant]);
      return true;
    } catch {
      return false;
    }
  },
  changedPaths: (from, to, paths) =>
    git("diff", "--name-only", from, to, "--", ...paths)
      .split("\n")
      .filter(Boolean),
  version: (sha) => deriveReleaseVersion({ repositoryRoot: root, revision: sha }),
  inputPaths: () => releaseInputPaths(readWorkspace(root)),
};

function readEasJson(): EasJson {
  return JSON.parse(readFileSync(path.join(mobileRoot, "eas.json"), "utf8")) as EasJson;
}

function output(values: Record<string, string>): void {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  const file = process.env.GITHUB_OUTPUT;
  if (file) appendFileSync(file, `${lines.join("\n")}\n`);
  else console.log(lines.join("\n"));
}

function summary(...lines: string[]): void {
  const file = process.env.GITHUB_STEP_SUMMARY;
  if (file) appendFileSync(file, `${lines.join("\n")}\n`);
  console.log(lines.join("\n"));
}

/** The signing inputs, checked before anything is built or published. */
function readSigning(runner: NodeJS.ProcessEnv): ReleaseSigning {
  const certificate = runner.OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE?.trim();
  const key = runner.OPENSTEER_MOBILE_UPDATES_PRIVATE_KEY_FILE?.trim();
  if (!certificate) {
    if (key) throw new Error("A private key was given without its certificate");
    return {};
  }
  if (!key) throw new Error("Signed updates need OPENSTEER_MOBILE_UPDATES_PRIVATE_KEY_FILE");
  const { path: certificateFile, pem } = normalizeCertificateFile(mobileRoot, certificate);
  // EAS builds from a clone of the commit, so a certificate git does not track never reaches it.
  try {
    git("ls-files", "--error-unmatch", path.join("apps/mobile", certificateFile));
  } catch {
    throw new Error(
      `${certificateFile} is not committed; commit the public certificate under apps/mobile/certs`,
    );
  }
  const validated = validateUpdatesPrivateKeyFile(key, root);
  assertCertificateMatchesPrivateKey(pem, validated.key);
  return { certificateFile, certificatePem: pem, privateKeyPath: validated.path };
}

interface TrackSetup {
  readonly track: IosTrack;
  readonly channel: string;
  readonly sha: string;
  readonly version: string;
  readonly projectId: string;
  readonly signing: ReleaseSigning;
  readonly env: NodeJS.ProcessEnv;
  readonly easJson: EasJson;
}

/** A track's release inputs, checked against the checkout: every step runs at the release commit. */
function setUpTrack(track: IosTrack): TrackSetup {
  const sha = requireSha(process.env.SHA);
  const version = parseReleaseVersion(process.env.VERSION, "VERSION");
  if (git("rev-parse", "HEAD") !== sha) throw new Error(`The checkout is not ${sha}`);
  if (git("status", "--porcelain", "--untracked-files=all") !== "") {
    throw new Error("The checkout has changes; a release builds the commit as it is");
  }
  const derived = repositoryGit.version(sha);
  if (derived !== version) throw new Error(`${sha} is version ${derived}, not ${version}`);
  const easJson = readEasJson();
  const profile = trackProfile(easJson, track);
  const projectId = parseEasProjectId(process.env.OPENSTEER_MOBILE_EAS_PROJECT_ID);
  const signing = readSigning(process.env);
  const env = releaseEnv({
    runner: process.env,
    profileEnv: profile.env,
    projectId,
    version,
    certificateFile: signing.certificateFile,
  });
  return { track, channel: profile.channel, sha, version, projectId, signing, env, easJson };
}

function fingerprintOf(setup: TrackSetup): string {
  return generateMobileIosFingerprint(mobileRoot, setup.env, {
    expectSigned: setup.signing.certificateFile !== undefined,
  }).hash;
}

function eas(args: readonly string[], env: NodeJS.ProcessEnv): void {
  execFileSync("eas", args, { cwd: mobileRoot, env, stdio: "inherit" });
}

function easJsonOutput(args: readonly string[], env: NodeJS.ProcessEnv): string {
  return execFileSync("eas", args, {
    cwd: mobileRoot,
    env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "inherit"],
  });
}

function readPlist(file: string): Record<string, unknown> {
  return JSON.parse(
    execFileSync("plutil", ["-convert", "json", "-o", "-", file], { encoding: "utf8" }),
  ) as Record<string, unknown>;
}

/** Reads what the checks need from a built `.ipa`: its runtime fingerprint and both plists. */
export function readBuiltIpa(ipa: string): BuiltIosApp {
  const dir = mkdtempSync(path.join(tmpdir(), "opensteer-ipa-"));
  try {
    execFileSync("unzip", ["-q", ipa, "-d", dir]);
    const payload = path.join(dir, "Payload");
    const apps = readdirSync(payload).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1) throw new Error(`Expected one .app in ${ipa}, found ${apps.length}`);
    const app = path.join(payload, apps[0]!);
    const fingerprint = path.join(app, "EXUpdates.bundle/fingerprint");
    if (!existsSync(fingerprint)) {
      throw new Error(`${ipa} has no EXUpdates.bundle/fingerprint; expo-updates was not enabled`);
    }
    return {
      fingerprint: readFileSync(fingerprint, "utf8"),
      expoPlist: readPlist(path.join(app, "Expo.plist")),
      infoPlist: readPlist(path.join(app, "Info.plist")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** An EAS CLI disconnect can leave the remote submission running. Only Apple can
 * confirm that upload. Never turn a build or IPA verification failure into a retry. */
export function submitVerifiedIpa(track: IosTrack, ipa: string, env: NodeJS.ProcessEnv, run = eas) {
  const started = new Date().toISOString();
  try {
    run(
      [
        "submit",
        "--platform",
        "ios",
        "--profile",
        track,
        "--path",
        ipa,
        "--wait",
        "--non-interactive",
      ],
      env,
    );
    return "";
  } catch (error) {
    if (
      track !== "beta" ||
      !(error instanceof Error) ||
      !("status" in error) ||
      typeof error.status !== "number" ||
      error.status <= 0
    )
      throw error;
    console.warn(
      "::warning::EAS Submit exited without confirmation. Checking Apple for this submission before recording it.",
    );
    return started;
  }
}

/** Builds the track's binary, checks it is the one computed, and uploads it to App Store Connect. */
function buildAndSubmit(setup: TrackSetup, fingerprint: string) {
  assertSubmitProfileReady(setup.easJson, setup.track);
  const out = mkdtempSync(path.join(tmpdir(), "opensteer-ios-build-"));
  try {
    const ipa = path.join(out, "Opensteer.ipa");
    eas(
      [
        "build",
        "--local",
        "--platform",
        "ios",
        "--profile",
        setup.track,
        "--non-interactive",
        "--output",
        ipa,
      ],
      setup.env,
    );
    const app = readBuiltIpa(ipa);
    verifyBuiltIosApp(app, {
      fingerprint,
      version: setup.version,
      projectId: setup.projectId,
      channel: setup.channel,
      certificatePem: setup.signing.certificatePem,
    });
    const number = app.infoPlist["CFBundleVersion"];
    if (typeof number !== "string" || !/^[1-9][0-9]*$/u.test(number))
      throw new Error("Expected a numeric iOS build number in the verified IPA");
    return { number, unconfirmedSince: submitVerifiedIpa(setup.track, ipa, setup.env) };
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

function plan(): void {
  const result = planRelease(
    {
      mode: parseMode(process.env.MODE),
      sourceSha: process.env.SOURCE_SHA,
      latestPassedSha: process.env.LATEST_PASSED_SHA,
      betaVersion: process.env.BETA_VERSION,
      storeBuild: process.env.STORE_BUILD === "true",
    },
    repositoryGit,
  );
  if (result.kind === "skip") {
    summary("### iPhone release skipped", "", result.reason);
    output({ track: "" });
    return;
  }
  summary(
    `### iPhone ${result.kind} release`,
    "",
    `- ${result.reason}`,
    `- Version \`${result.version}\` from \`${result.sha}\``,
  );
  output(
    result.kind === "beta"
      ? {
          track: "beta",
          sha: result.sha,
          version: result.version,
          force_build: String(result.forceBuild),
        }
      : {
          track: "stable",
          sha: result.sha,
          version: result.version,
          fingerprint: result.fingerprint,
          group: result.group,
          needs_binary: String(result.needsBinary),
        },
  );
}

/** A previously distributed runtime only needs an update. New uploads go through TestFlight first. */
function beta(): void {
  const setup = setUpTrack("beta");
  const fingerprint = fingerprintOf(setup);
  const action = betaAction(repositoryGit.tags(), fingerprint, process.env.FORCE_BUILD === "true");
  if (action === "publish") return publishBeta(setup, fingerprint);
  const version = action === "build" ? setup.version : action.version;
  const source = action === "build" ? setup.sha : repositoryGit.commit(`refs/tags/${action.tag}`);
  if (
    !repositoryGit.isAncestor(source, setup.sha) ||
    (action !== "build" && repositoryGit.version(source) !== version)
  )
    throw new Error("Cannot verify the pending TestFlight upload's source");
  const { number, unconfirmedSince } =
    action === "build"
      ? buildAndSubmit(setup, fingerprint)
      : { number: action.number, unconfirmedSince: "" };
  output({
    upload_tag: betaUploadTag(version, fingerprint, number),
    unconfirmed_since: unconfirmedSince,
    upload_sha: source,
    upload_version: version,
    build_number: number,
    fingerprint,
    build_tag: buildTag("beta", version, fingerprint),
  });
  summary(`Checking TestFlight distribution of ${version} (${number}) to Internal Testers.`);
}

function publishVerifiedBeta(): void {
  const setup = setUpTrack("beta");
  const fingerprint = fingerprintOf(setup);
  if (fingerprint !== parseRuntimeVersion(process.env.FINGERPRINT, "FINGERPRINT"))
    throw new Error("The runtime changed after TestFlight distribution");
  publishBeta(setup, fingerprint);
}

function publishBeta(setup: TrackSetup, fingerprint: string): void {
  const subject = git("log", "-1", "--pretty=%s", setup.sha).slice(0, 100);
  const published = verifyPublishedUpdateGroup(
    easJsonOutput(
      easUpdateArgs({
        channel: setup.channel,
        message: `beta ${setup.version}: ${subject} (${setup.sha.slice(0, 9)})`,
        privateKeyPath: setup.signing.privateKeyPath,
      }),
      setup.env,
    ),
    fingerprint,
  );
  output({ update_tag: updateTag("beta", setup.version, fingerprint, published.group) });
  summary(
    `Published beta ${setup.version} as update group ${published.group} (fingerprint ${fingerprint}).`,
  );
}

/** Stable, when no store binary has the beta's fingerprint: the build for App Review. */
function stableBuild(): void {
  const setup = setUpTrack("stable");
  const expected = parseRuntimeVersion(process.env.FINGERPRINT, "FINGERPRINT");
  const fingerprint = fingerprintOf(setup);
  if (fingerprint !== expected) {
    throw new Error(
      `Beta ${setup.version} was published for fingerprint ${expected}, but its commit now fingerprints as ${fingerprint}; promote a newer beta`,
    );
  }
  buildAndSubmit(setup, fingerprint);
  output({ build_tag: buildTag(setup.track, setup.version, fingerprint) });
  summary(
    `:package: Built ${setup.version} for the App Store and uploaded it to App Store Connect. Keep “Manually release this version” selected when submitting for App Review. After approval, run \`node .github/scripts/ci-released-api.mjs --candidate ios-app-store ${setup.sha}\` from current main before releasing in App Store Connect.`,
  );
}

/** Stable: the beta's update group, republished unchanged. */
function stablePublish(): void {
  const setup = setUpTrack("stable");
  const fingerprint = parseRuntimeVersion(process.env.FINGERPRINT, "FINGERPRINT");
  const group = process.env.GROUP?.trim() ?? "";
  if (!/^[0-9a-f-]{36}$/u.test(group)) throw new Error("GROUP must be the beta update group ID");
  const published = verifyPublishedUpdateGroup(
    easJsonOutput(
      easRepublishArgs({
        group,
        channel: setup.channel,
        message: `stable ${setup.version}: beta update group ${group}`,
        privateKeyPath: setup.signing.privateKeyPath,
      }),
      setup.env,
    ),
    fingerprint,
  );
  output({ update_tag: updateTag("stable", setup.version, fingerprint, published.group) });
  summary(
    `:white_check_mark: Promoted beta ${setup.version} to stable as update group \`${published.group}\` (fingerprint \`${fingerprint}\`).`,
  );
}

/** Prints this checkout's fingerprint, to see whether a change needs a new binary. */
function fingerprint(): void {
  const easJson = readEasJson();
  const projectId = parseEasProjectId(process.env.OPENSTEER_MOBILE_EAS_PROJECT_ID);
  const certificate = process.env.OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE?.trim();
  const certificateFile = certificate
    ? normalizeCertificateFile(mobileRoot, certificate).path
    : undefined;
  const env = releaseEnv({
    runner: process.env,
    profileEnv: trackProfile(easJson, "beta").env,
    projectId,
    version: "0.0.0",
    certificateFile,
  });
  const hash = generateMobileIosFingerprint(mobileRoot, env, {
    expectSigned: certificateFile !== undefined,
  }).hash;
  const tags = repositoryGit.tags();
  console.log(
    JSON.stringify(
      {
        runtimeVersion: hash,
        signed: certificateFile !== undefined,
        binaries: Object.fromEntries(
          IOS_TRACKS.map((track) => [track, hasBinary(tags, track, hash)]),
        ),
      },
      null,
      2,
    ),
  );
}

const commands: Record<string, () => void> = {
  plan,
  "check-toolchain": checkToolchain,
  beta,
  "beta-publish": publishVerifiedBeta,
  "stable-build": stableBuild,
  "stable-publish": stablePublish,
  fingerprint,
};

const usage = [
  "Usage: node scripts/mobile-ios-release.ts <command>",
  "",
  "  plan            MODE=auto|build-beta|promote-stable [SOURCE_SHA] [BETA_VERSION] [STORE_BUILD]",
  "  check-toolchain verify Xcode and the device SDK                (macOS)",
  "  beta            SHA VERSION [FORCE_BUILD=true]                  (macOS)",
  "  beta-publish    SHA VERSION FINGERPRINT                        (macOS)",
  "  stable-build    SHA VERSION FINGERPRINT                         (macOS)",
  "  stable-publish  SHA VERSION FINGERPRINT GROUP",
  "  fingerprint     prints this checkout's native fingerprint and whether a binary has it",
  "",
  "Every command but plan needs OPENSTEER_MOBILE_EAS_PROJECT_ID; signed updates also need",
  "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE and OPENSTEER_MOBILE_UPDATES_PRIVATE_KEY_FILE.",
  ".github/workflows/mobile-ios-release.yml runs them; see apps/mobile/README.md.",
].join("\n");

if (import.meta.main) {
  const command = process.argv[2];
  if (command === "--help" || command === "-h") {
    console.log(usage);
  } else if (
    command !== undefined &&
    Object.hasOwn(commands, command) &&
    process.argv.length === 3
  ) {
    commands[command]!();
  } else {
    console.error(usage);
    process.exitCode = 1;
  }
}
