import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ANDROID_PACKAGE_NAME,
  GROUP_PATTERN,
  generateMobileAndroidFingerprint,
  parseVersionCode,
  verifyBuiltAndroidBundle,
  verifyPublishedUpdateGroup,
} from "./mobile-android-ota.ts";
import {
  assertCertificateMatchesPrivateKey,
  normalizeCertificateFile,
  parseEasProjectId,
  parseRuntimeVersion,
  validateUpdatesPrivateKeyFile,
} from "./mobile-ios-ota.ts";
import {
  compareVersions,
  parseReleaseVersion,
  readWorkspace,
  releaseEnv as sharedReleaseEnv,
  releaseInputPaths,
  resolveBuildProfile,
  type ReleaseGit,
  type ReleaseSigning,
} from "./mobile-ios-release.ts";
import { deriveReleaseVersion } from "./release-version.cjs";

export { ANDROID_PACKAGE_NAME, verifyBuiltAndroidBundle };
export const ANDROID_TRACKS = ["beta", "stable"] as const;
type Track = (typeof ANDROID_TRACKS)[number];
const root = path.resolve(import.meta.dirname, "..");
const mobileRoot = path.join(root, "apps/mobile");

export function buildTag(track: Track, version: string, versionCode: number, fingerprint: string) {
  return `mobile-android-build/${track}/${version}/${versionCode}/${fingerprint}`;
}
export function updateTag(track: Track, version: string, fingerprint: string, group: string) {
  return `mobile-android-update/${track}/${version}/${fingerprint}/${group.toLowerCase()}`;
}

export function parseReleaseTag(tag: string) {
  const [prefix, track, version, fourth, fifth, ...rest] = tag.split("/");
  const build = prefix === "mobile-android-build";
  const fingerprint = build && fifth !== undefined ? fifth : fourth;
  if (
    rest.length ||
    (track !== "beta" && track !== "stable") ||
    !version ||
    !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(version) ||
    !fingerprint ||
    !/^[0-9a-f]{40,64}$/u.test(fingerprint)
  )
    return null;
  const base = { tag, track: track as Track, version, fingerprint };
  if (build) {
    const versionCode = fifth === undefined ? null : parseVersionCode(fourth ?? "");
    if (fifth !== undefined && versionCode === null) return null;
    return { ...base, kind: "build" as const, versionCode };
  }
  const group = fifth;
  if (
    prefix === "mobile-android-update" &&
    group &&
    group === group.toLowerCase() &&
    GROUP_PATTERN.test(group)
  ) {
    return { ...base, kind: "update" as const, group };
  }
  return null;
}

// A promotion can submit an older commit with a higher Play versionCode. Legacy
// tags have no ordering evidence, so bootstrap each track with a verified build.
export function latestTrackBinary(tags: readonly string[], track: Track) {
  const builds = tags
    .map(parseReleaseTag)
    .flatMap((record) =>
      record?.kind === "build" && record.track === track && record.versionCode !== null
        ? [{ ...record, versionCode: record.versionCode }]
        : [],
    );
  return builds.sort(
    (a, b) => b.versionCode - a.versionCode || compareVersions(b.version, a.version),
  )[0];
}

// Play serves internal testers the highest versionCode across internal (beta)
// and production (stable), while production users only receive stable builds.
function servingBinary(tags: readonly string[], track: Track) {
  const eligible: readonly Track[] = track === "beta" ? ANDROID_TRACKS : [track];
  const candidates = eligible.flatMap((candidate) => {
    const build = latestTrackBinary(tags, candidate);
    return build ? [build] : [];
  });
  return candidates.sort(
    (a, b) =>
      b.versionCode - a.versionCode ||
      // Play rejects duplicate versionCodes across tracks; if tags ever collide, prefer stable conservatively.
      (a.track === b.track ? 0 : a.track === "stable" ? -1 : 1) ||
      compareVersions(b.version, a.version),
  )[0];
}

export function hasBinary(tags: readonly string[], track: Track, fingerprint: string) {
  const serving = servingBinary(tags, track);
  return serving?.track === track && serving.fingerprint === fingerprint;
}

export function assertNewVersionCode(tags: readonly string[], versionCode: number) {
  for (const track of ANDROID_TRACKS) {
    const current = latestTrackBinary(tags, track);
    if (current && versionCode <= current.versionCode)
      throw new Error(
        `Play versionCode ${versionCode} must exceed ${track} ${current.versionCode}`,
      );
  }
}

function requireSha(sha?: string): string {
  if (!sha || !/^[0-9a-f]{40}$/u.test(sha)) throw new Error("Expected an exact 40-hex commit SHA");
  return sha;
}

type Plan =
  | { kind: "skip"; reason: string }
  | { kind: "build-aab" | "build-stable-aab"; sha: string; version: string }
  | { kind: "beta"; sha: string; version: string; forceBuild: boolean }
  | {
      kind: "stable";
      sha: string;
      version: string;
      fingerprint: string;
      group: string;
      needsBinary: boolean;
    };

export function planRelease(
  input: {
    mode: string | undefined;
    sourceSha?: string | undefined;
    latestPassedSha?: string | undefined;
    betaVersion?: string | undefined;
    betaGroup?: string | undefined;
    storeBuild?: boolean;
  },
  git: ReleaseGit,
): Plan {
  const tags = git.tags();
  const betas = tags
    .map(parseReleaseTag)
    .flatMap((r) => (r?.kind === "update" && r.track === "beta" ? [r] : []))
    .sort((a, b) => compareVersions(b.version, a.version));
  const head = git.commit("HEAD");
  if (input.mode === "promote-stable") {
    const version = input.betaVersion?.trim()
      ? parseReleaseVersion(input.betaVersion, "beta_version")
      : betas[0]?.version;
    const group = input.betaGroup?.trim().toLowerCase();
    const matches = betas.filter((r) => r.version === version && (!group || r.group === group));
    const chosen = matches[0];
    if (!chosen) throw new Error("No matching published Android beta to promote");
    if (matches.length > 1)
      throw new Error("Multiple beta groups for this version. Specify the tested beta_group.");
    const sha = git.commit(`refs/tags/${chosen.tag}`);
    if (!git.isAncestor(sha, head) || git.version(sha) !== chosen.version)
      throw new Error("Beta tag does not match main history");
    return {
      kind: "stable",
      sha,
      version: chosen.version,
      fingerprint: chosen.fingerprint,
      group: chosen.group,
      needsBinary: !!input.storeBuild || !hasBinary(tags, "stable", chosen.fingerprint),
    };
  }
  if (input.mode === "build-aab" || input.mode === "build-stable-aab")
    return { kind: input.mode, sha: head, version: git.version(head) };
  if (input.mode === "build-beta")
    return { kind: "beta", sha: head, version: git.version(head), forceBuild: true };
  if (input.mode !== "auto") throw new Error("Unknown Android release mode");
  const source = requireSha(input.sourceSha);
  const latest = input.latestPassedSha ? requireSha(input.latestPassedSha) : source;
  const sha = git.isAncestor(source, latest) && git.isAncestor(latest, head) ? latest : source;
  if (!git.isAncestor(sha, head)) throw new Error("CI commit is outside main history");
  const last = betas[0];
  if (last) {
    const previous = git.commit(`refs/tags/${last.tag}`);
    // A newer beta AAB whose OTA failed leaves a different binary serving on Play;
    // never skip back to `last` until the serving beta binary matches `last` again.
    const currentMatchesLast = hasBinary(tags, "beta", last.fingerprint);
    if (git.isAncestor(sha, previous) && (sha !== previous || currentMatchesLast))
      return { kind: "skip", reason: `Already released in beta ${last.version}` };
    if (
      currentMatchesLast &&
      git.isAncestor(previous, sha) &&
      !git.changedPaths(previous, sha, git.inputPaths()).length
    ) {
      return { kind: "skip", reason: `No mobile inputs changed since beta ${last.version}` };
    }
  }
  return { kind: "beta", sha, version: git.version(sha), forceBuild: false };
}

interface EasJson {
  build: Record<
    string,
    {
      extends?: string;
      channel?: string;
      environment?: string;
      env?: Record<string, string>;
      android?: { buildType?: string; gradleCommand?: string; env?: Record<string, string> };
    }
  >;
  submit: Record<
    string,
    { android?: { track?: string; releaseStatus?: string; applicationId?: string } }
  >;
}

export function trackProfile(json: EasJson, track: Track) {
  const store = json.build.store;
  const child = json.build[track];
  const profile = resolveBuildProfile({ build: json.build }, track);
  if (
    profile.channel !== track ||
    child?.extends !== "store" ||
    child.android ||
    child.env ||
    child.environment ||
    store?.environment !== "production" ||
    store.android?.buildType !== "app-bundle" ||
    store.android.gradleCommand !== ":app:bundleRelease" ||
    store.android.env?.ORG_GRADLE_PROJECT_reactNativeArchitectures !== "armeabi-v7a,arm64-v8a"
  ) {
    throw new Error(
      `Expected ${track} to use its own channel and the store Android bundle profile`,
    );
  }
  return { channel: track, env: { ...profile.env, ...store.android.env } };
}

export function assertSubmitProfileReady(json: EasJson, track: Track) {
  const profile = json.submit[track]?.android;
  const play = track === "beta" ? "internal" : "production";
  if (
    profile?.track !== play ||
    profile.releaseStatus !== "completed" ||
    (profile.applicationId && profile.applicationId !== ANDROID_PACKAGE_NAME)
  ) {
    throw new Error(
      `Expected submit.${track}.android to target Play ${play} with status completed`,
    );
  }
}

export function googleServicesFile(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const file = path.resolve(mobileRoot, raw.trim());
  try {
    const json = JSON.parse(readFileSync(file, "utf8")) as {
      project_info?: { project_number?: string; project_id?: string };
      client?: {
        client_info?: {
          android_client_info?: { package_name?: string };
          mobilesdk_app_id?: string;
        };
        api_key?: { current_key?: string }[];
      }[];
    };
    if (
      json.project_info?.project_id &&
      json.project_info.project_number &&
      json.client?.some(
        (c) =>
          c.client_info?.android_client_info?.package_name === ANDROID_PACKAGE_NAME &&
          c.client_info.mobilesdk_app_id &&
          c.api_key?.some((key) => key.current_key),
      )
    )
      return file;
  } catch {
    // Never include Firebase contents in runner errors.
  }
  throw new Error(
    `OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE must contain a valid google-services.json for ${ANDROID_PACKAGE_NAME}`,
  );
}

export function releaseEnv(input: Parameters<typeof sharedReleaseEnv>[0]) {
  // Reuse the release allowlist, mock removal, and override handling. Android also
  // pins the Firebase input (including an explicit absence) across every Expo call.
  const env = sharedReleaseEnv(input);
  env.OPENSTEER_MOBILE_PLATFORM = "android";
  const google = googleServicesFile(input.runner.OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE);
  if (google) env.OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE = google;
  env.OPENSTEER_MOBILE_RELEASE_EXPECT = JSON.stringify({
    ...JSON.parse(env.OPENSTEER_MOBILE_RELEASE_EXPECT!),
    OPENSTEER_MOBILE_PLATFORM: "android",
    OPENSTEER_MOBILE_GOOGLE_SERVICES_FILE: google ?? null,
  });
  delete env.OPENSTEER_MOBILE_UPDATES_PRIVATE_KEY_FILE;
  delete env.ANDROID_UPLOAD_CERT_SHA256;
  delete env.AAB_OUTPUT_PATH;
  return env;
}

export function updateArgs(input: {
  track: Track;
  branch: string;
  group?: string;
  message: string;
  privateKeyPath?: string | undefined;
}) {
  const { track, group, privateKeyPath } = input;
  const branch = input.branch.trim();
  if (!branch) throw new Error("Expected a verified EAS branch");
  if (track === "stable" && (!group || !GROUP_PATTERN.test(group)))
    throw new Error("Stable needs a tested beta group");
  return [
    ...(track === "stable"
      ? ["update:republish", "--group", group!, "--destination-branch", branch]
      : ["update", "--environment", "production", "--branch", branch]),
    "--platform",
    "android",
    "--message",
    input.message,
    ...(privateKeyPath ? ["--private-key-path", privateKeyPath] : []),
    "--json",
    "--non-interactive",
  ];
}

// eas-cli 28 channel:view returns both the mapping expression and a page of
// branches. Check both so a rollout or a truncated page can't look isolated.
function channelBranch(stdout: string, track: Track) {
  const { currentPage } = JSON.parse(stdout) as {
    currentPage?: {
      name?: string;
      isPaused?: boolean;
      branchMapping?: string;
      updateBranches?: { id?: string; name?: string }[];
    };
  };
  const branches = currentPage?.updateBranches;
  const branch = branches?.[0];
  const mapping = JSON.parse(currentPage?.branchMapping ?? "{}") as {
    version?: number;
    data?: { branchId?: string; branchMappingLogic?: string }[];
  };
  if (
    currentPage?.name !== track ||
    currentPage.isPaused !== false ||
    !Array.isArray(branches) ||
    branches.length !== 1 ||
    typeof branch?.id !== "string" ||
    !branch.id.trim() ||
    typeof branch.name !== "string" ||
    !branch.name.trim() ||
    mapping?.version !== 0 ||
    !Array.isArray(mapping.data) ||
    mapping.data.length !== 1 ||
    mapping.data[0]?.branchMappingLogic !== "true" ||
    mapping.data[0].branchId !== branch.id
  )
    throw new Error(`Expected one unambiguous active branch for EAS channel ${track}`);
  return { id: branch.id, name: branch.name };
}

export function verifyReleaseTargets(
  eas: (args: string[]) => string,
  track: Track,
  fingerprint: string,
  group?: string,
) {
  const view = (name: Track) =>
    channelBranch(eas(["channel:view", name, "--json", "--non-interactive"]), name);
  const beta = view("beta");
  const stable = view("stable");
  if (beta.id === stable.id || beta.name === stable.name)
    throw new Error("Beta and stable EAS channels must point to distinct branches");
  if (track === "stable") {
    if (!group || !GROUP_PATTERN.test(group)) throw new Error("Stable needs a tested beta group");
    verifyPublishedUpdateGroup(eas(["update:view", group, "--json"]), fingerprint, {
      group,
      branch: beta.name,
      branchId: beta.id,
    });
  }
  return { beta, stable, target: track === "beta" ? beta : stable };
}

function git(...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
}

const repository: ReleaseGit = {
  tags: () => git("tag", "-l", "mobile-android-*").split("\n").filter(Boolean),
  commit: (ref) => git("rev-parse", "--verify", `${ref}^{commit}`),
  isAncestor: (a, b) => git("merge-base", a, b) === a,
  changedPaths: (a, b, paths) =>
    git("diff", "--name-only", a, b, "--", ...paths)
      .split("\n")
      .filter(Boolean),
  version: (sha) => deriveReleaseVersion({ repositoryRoot: root, revision: sha }),
  inputPaths: () => releaseInputPaths(readWorkspace(root)),
};

function output(values: Record<string, string>) {
  const lines = Object.entries(values)
    .map(([k, v]) => `${k}=${v}\n`)
    .join("");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, lines);
  else process.stdout.write(lines);
}
function summary(message: string) {
  console.log(message);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, message + "\n");
}

function plan() {
  const p = planRelease(
    {
      mode: process.env.MODE,
      sourceSha: process.env.SOURCE_SHA,
      latestPassedSha: process.env.LATEST_PASSED_SHA,
      betaVersion: process.env.BETA_VERSION,
      betaGroup: process.env.BETA_GROUP,
      storeBuild: process.env.STORE_BUILD === "true",
    },
    repository,
  );
  if (p.kind === "skip") {
    summary(p.reason);
    output({ track: "" });
    return;
  }
  summary(
    `Android ${p.kind} ${p.version} from ${p.sha}` +
      (p.kind === "stable" ? ` · beta group ${p.group} · new Play build ${p.needsBinary}` : ""),
  );
  output({
    track: p.kind,
    sha: p.sha,
    version: p.version,
    ...(p.kind === "beta"
      ? { force_build: String(p.forceBuild) }
      : p.kind === "stable"
        ? { fingerprint: p.fingerprint, group: p.group, needs_binary: String(p.needsBinary) }
        : {}),
  });
}

function signingInputs(inspect: boolean): ReleaseSigning {
  const certificate = process.env.OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE;
  const key = process.env.OPENSTEER_MOBILE_UPDATES_PRIVATE_KEY_FILE;
  if (!certificate) {
    if (key) throw new Error("Private key supplied without a certificate");
    return {};
  }
  const { path: certificateFile, pem: certificatePem } = normalizeCertificateFile(
    mobileRoot,
    certificate,
  );
  if (inspect) return { certificateFile, certificatePem };
  git("ls-files", "--error-unmatch", "--", path.join("apps/mobile", certificateFile));
  if (!key)
    throw new Error("Signed Android updates require OPENSTEER_MOBILE_UPDATES_PRIVATE_KEY_FILE");
  const validated = validateUpdatesPrivateKeyFile(key, root);
  assertCertificateMatchesPrivateKey(certificatePem, validated.key);
  return { certificateFile, certificatePem, privateKeyPath: validated.path };
}

async function release(track: Track, options: { inspect?: boolean; submit?: boolean } = {}) {
  const inspect = options.inspect === true;
  const submit = options.submit !== false;
  const sha = inspect ? repository.commit("HEAD") : requireSha(process.env.SHA);
  const version = inspect ? "0.0.0" : parseReleaseVersion(process.env.VERSION, "VERSION");
  if (
    !inspect &&
    (repository.commit("HEAD") !== sha ||
      git("status", "--porcelain", "--untracked-files=all") ||
      repository.version(sha) !== version)
  ) {
    throw new Error("Release requires the clean planned checkout and its exact derived version");
  }
  const json = JSON.parse(readFileSync(path.join(mobileRoot, "eas.json"), "utf8")) as EasJson;
  const profile = trackProfile(json, track);
  const projectId = parseEasProjectId(process.env.OPENSTEER_MOBILE_EAS_PROJECT_ID);
  const signing = signingInputs(inspect);
  const env = releaseEnv({
    runner: process.env,
    profileEnv: profile.env,
    projectId,
    version,
    certificateFile: signing.certificateFile,
  });
  const expectSigned = !!signing.certificateFile;
  const fingerprint = generateMobileAndroidFingerprint(mobileRoot, env, { expectSigned }).hash;
  const tags = repository.tags();
  if (inspect) {
    console.log(
      JSON.stringify(
        {
          runtimeVersion: fingerprint,
          signed: expectSigned,
          binaries: Object.fromEntries(
            ANDROID_TRACKS.map((t) => [t, hasBinary(tags, t, fingerprint)]),
          ),
        },
        null,
        2,
      ),
    );
    return;
  }
  const group = process.env.GROUP?.trim();
  // An AAB built without submitting promotes nothing, so it has no beta group to match.
  if (track === "stable" && submit) {
    if (fingerprint !== parseRuntimeVersion(process.env.FINGERPRINT, "FINGERPRINT"))
      throw new Error("Android fingerprint drift since beta. Publish a fresh beta.");
    if (
      !group ||
      !GROUP_PATTERN.test(group) ||
      repository.commit(`refs/tags/${updateTag("beta", version, fingerprint, group)}`) !== sha
    ) {
      throw new Error("Stable promotion requires this commit's exact Android beta group");
    }
  }
  const force =
    !submit ||
    (track === "beta" ? process.env.FORCE_BUILD === "true" : process.env.NEEDS_BINARY === "true");
  const easJson = (args: string[]) =>
    execFileSync("eas", args, {
      cwd: mobileRoot,
      env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    });
  let targets = submit ? verifyReleaseTargets(easJson, track, fingerprint, group) : null;
  if (force || !hasBinary(tags, track, fingerprint)) {
    if (submit) assertSubmitProfileReady(json, track);
    const bundletool = process.env.BUNDLETOOL_JAR;
    if (!bundletool) throw new Error("Set BUNDLETOOL_JAR before building an AAB");
    const aabOutputPath = process.env.AAB_OUTPUT_PATH?.trim() || undefined;
    if (!submit && !aabOutputPath)
      throw new Error("Set AAB_OUTPUT_PATH when building an AAB without submitting");
    const dir = mkdtempSync(path.join(tmpdir(), "opensteer-aab-"));
    try {
      const aab = path.join(dir, "Opensteer.aab");
      const run = (args: string[]) =>
        execFileSync("eas", args, { cwd: mobileRoot, env, stdio: "inherit" });
      run([
        "build",
        "--local",
        "--platform",
        "android",
        "--profile",
        track,
        "--output",
        aab,
        "--non-interactive",
      ]);
      const { versionCode } = await verifyBuiltAndroidBundle(
        aab,
        {
          projectId,
          channel: track,
          version,
          fingerprint,
          certificatePem: signing.certificatePem,
          expectedUploadCertSha256: process.env.ANDROID_UPLOAD_CERT_SHA256 || undefined,
        },
        bundletool,
      );
      assertNewVersionCode(tags, versionCode);
      // Preserve the verified signed AAB before submission so CI can archive it (and for the
      // mandatory one-time manual upload to Google Play Console).
      if (aabOutputPath) {
        copyFileSync(aab, aabOutputPath);
        output({ aab_path: aabOutputPath });
      }
      if (!submit) {
        summary(
          `Built and verified Android ${track} ${version} versionCode ${versionCode} (${fingerprint}) without submitting to Google Play.`,
        );
        return;
      }
      run([
        "submit",
        "--platform",
        "android",
        "--profile",
        track,
        "--path",
        aab,
        "--non-interactive",
        "--wait",
      ]);
      output({ build_tag: buildTag(track, version, versionCode, fingerprint) });
      summary(
        `Submitted Android ${track} ${version} versionCode ${versionCode} (${fingerprint}) to Google Play.`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // Building and submitting can take an hour. Recheck live mappings before the OTA.
    targets = verifyReleaseTargets(easJson, track, fingerprint, group);
  }
  const verifiedTargets = targets!;
  const args = updateArgs({
    track,
    branch: verifiedTargets.target.name,
    ...(group ? { group } : {}),
    message: `${track} ${version} (${sha.slice(0, 9)})`,
    privateKeyPath: signing.privateKeyPath,
  });
  const result = easJson(args);
  const published = verifyPublishedUpdateGroup(result, fingerprint, {
    branch: verifiedTargets.target.name,
    branchId: verifiedTargets.target.id,
  });
  output({ update_tag: updateTag(track, version, fingerprint, published.group) });
  summary(`Published Android ${track} ${version} as group ${published.group} (${fingerprint}).`);
}

if (import.meta.main) {
  const command = process.argv[2];
  if (command === "plan") plan();
  else if (command === "beta" || command === "stable") await release(command);
  else if (command === "build-aab") await release("beta", { submit: false });
  else if (command === "build-stable-aab") await release("stable", { submit: false });
  else if (command === "fingerprint") await release("beta", { inspect: true });
  else {
    console.log(
      "Usage: node scripts/mobile-android-release.ts <plan|beta|stable|build-aab|build-stable-aab|fingerprint>",
    );
    if (command !== "--help" && command !== "-h") process.exitCode = 1;
  }
}
