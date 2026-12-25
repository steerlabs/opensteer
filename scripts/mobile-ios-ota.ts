import { execFileSync } from "node:child_process";
import { X509Certificate, createPrivateKey, type KeyObject } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * The checks a store build and its updates must pass before anything ships. Each is pure or reads
 * one input, so `scripts/mobile-ios-release.ts` decides the order and the tests cover the rules.
 */

export const CODE_SIGNING_EKU_OID = "1.3.6.1.5.5.7.3.3";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const FINGERPRINT_PATTERN = /^[0-9a-f]{40,64}$/u;

export function normalizePem(pem: string): string {
  return pem.replace(/\r\n/gu, "\n").trim();
}

export function parseEasProjectId(raw: string | undefined): string {
  const value = raw?.trim();
  if (!value || !UUID_PATTERN.test(value)) {
    throw new Error("OPENSTEER_MOBILE_EAS_PROJECT_ID must be an EAS project UUID");
  }
  return value;
}

export function parseRuntimeVersion(raw: string | undefined, label: string): string {
  const value = raw?.trim().toLowerCase();
  if (!value || !FINGERPRINT_PATTERN.test(value)) {
    throw new Error(`${label} must be a 40–64 character hex runtime fingerprint`);
  }
  return value;
}

export function validateCodeSigningCertificatePem(
  pem: string,
  nowMs = Date.now(),
): X509Certificate {
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/u.test(pem)) {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must not contain private-key material",
    );
  }
  let cert: X509Certificate;
  try {
    cert = new X509Certificate(pem);
  } catch {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must contain a valid PEM-encoded X.509 certificate",
    );
  }
  if (cert.publicKey.asymmetricKeyType !== "rsa") {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must use an RSA public key (rsa-v1_5-sha256)",
    );
  }
  if (nowMs < cert.validFromDate.getTime() || nowMs > cert.validToDate.getTime()) {
    throw new Error(
      `OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE is not valid at the current time (${cert.validFrom} to ${cert.validTo})`,
    );
  }
  if (!cert.keyUsage?.includes(CODE_SIGNING_EKU_OID)) {
    throw new Error(
      `OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must include the code-signing extended key usage OID (${CODE_SIGNING_EKU_OID})`,
    );
  }
  return cert;
}

/**
 * The update-signing certificate a store build embeds, as `app.config.ts` takes it: a path inside
 * apps/mobile (relative to it), naming a public certificate only.
 */
export function normalizeCertificateFile(
  mobileRoot: string,
  raw: string,
): { readonly path: string; readonly pem: string } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4_096) {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must name a PEM signing certificate",
    );
  }
  const resolved = path.resolve(mobileRoot, trimmed);
  const relative = path.relative(mobileRoot, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must be inside apps/mobile");
  }
  if (!existsSync(resolved)) {
    throw new Error(`OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE does not exist: ${resolved}`);
  }
  const pem = readFileSync(resolved, "utf8");
  validateCodeSigningCertificatePem(pem);
  return { path: `./${relative.split(path.sep).join("/")}`, pem: normalizePem(pem) };
}

export function validateUpdatesPrivateKeyFile(
  raw: string,
  cwd: string,
): { readonly path: string; readonly key: KeyObject } {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 4_096) {
    throw new Error("Private key path must name a PEM private key file");
  }
  const resolved = path.resolve(cwd, trimmed);
  if (!existsSync(resolved)) {
    throw new Error(`Code-signing private key does not exist: ${resolved}`);
  }
  const pem = readFileSync(resolved, "utf8");
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error("Code-signing private key file must contain a valid PEM-encoded private key");
  }
  if (key.asymmetricKeyType !== "rsa") {
    throw new Error("Code-signing private key must be an RSA key (rsa-v1_5-sha256)");
  }
  return { path: resolved, key };
}

export function assertCertificateMatchesPrivateKey(certificatePem: string, key: KeyObject): void {
  const cert = validateCodeSigningCertificatePem(certificatePem);
  if (!cert.checkPrivateKey(key)) {
    throw new Error(
      "Code-signing private key does not match OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE",
    );
  }
}

export interface FingerprintSource {
  readonly type?: string;
  readonly id?: string;
  readonly filePath?: string;
  readonly reasons?: readonly string[];
  readonly hash?: string | null;
}

export interface MobileIosFingerprint {
  readonly hash: string;
  readonly sources: readonly FingerprintSource[];
}

export function parseMobileIosFingerprint(stdout: string): MobileIosFingerprint {
  const start = stdout.indexOf("{");
  if (start === -1) {
    throw new Error("expo-updates fingerprint:generate returned no JSON payload");
  }
  const parsed = JSON.parse(stdout.slice(start)) as {
    readonly hash?: unknown;
    readonly sources?: unknown;
  };
  if (typeof parsed.hash !== "string" || !FINGERPRINT_PATTERN.test(parsed.hash)) {
    throw new Error("expo-updates fingerprint:generate returned an invalid hash");
  }
  if (!Array.isArray(parsed.sources)) {
    throw new Error("expo-updates fingerprint:generate returned no sources array");
  }
  return {
    hash: parsed.hash,
    sources: parsed.sources as readonly FingerprintSource[],
  };
}

const REQUIRED_EXPO_AUTOLINKED_DIRS = [
  "modules/bounded-commits/ios",
  "modules/dictation/ios",
  "modules/iphone-apps/ios",
  "modules/notification-preview/ios",
  "modules/phone-browser/ios",
  "modules/phone-display/ios",
] as const;

const REQUIRED_RNCORE_AUTOLINKED_DIRS = [
  "../../packages/apple-data",
  "../../packages/mobile-selectable-text",
] as const;

const REQUIRED_HELPER_FILES = [
  "src/phone-browser/agent-helper/build.mjs",
  "src/phone-browser/agent-helper/entry.ts",
  "src/phone-browser/agent-helper/helper.ts",
] as const;

/**
 * Mirrors T3 Code's autolinking guard and strengthens it: checks actual hashed directory
 * sources (not just config-blob reason labels) for both autolinkers plus Opensteer's
 * custom native extraSources.
 */
export function assertMobileIosFingerprintComplete(
  fingerprint: MobileIosFingerprint,
  options: { readonly expectSigned: boolean },
): void {
  const active = fingerprint.sources.filter(
    (source) => typeof source.hash === "string" && source.hash.length > 0,
  );
  const hasMatching = (predicate: (source: FingerprintSource) => boolean) => active.some(predicate);
  const hasDir = (reason: string, filePath: string) =>
    hasMatching(
      (source) =>
        source.type === "dir" &&
        source.filePath === filePath &&
        Array.isArray(source.reasons) &&
        source.reasons.includes(reason),
    );
  const hasFile = (reason: string, filePath: string) =>
    hasMatching(
      (source) =>
        source.type === "file" &&
        source.filePath === filePath &&
        Array.isArray(source.reasons) &&
        source.reasons.includes(reason),
    );
  const hasContents = (reason: string, id: string) =>
    hasMatching(
      (source) =>
        source.type === "contents" &&
        source.id === id &&
        Array.isArray(source.reasons) &&
        source.reasons.includes(reason),
    );

  const missing: string[] = [];

  for (const dir of REQUIRED_EXPO_AUTOLINKED_DIRS) {
    if (!hasDir("expoAutolinkingIos", dir)) missing.push(`expoAutolinkingIos:${dir}`);
  }
  if (
    !hasMatching(
      (source) =>
        source.type === "dir" &&
        typeof source.filePath === "string" &&
        source.filePath.includes("/expo-updates/ios") &&
        Array.isArray(source.reasons) &&
        source.reasons.includes("expoAutolinkingIos"),
    )
  ) {
    missing.push("expoAutolinkingIos:expo-updates/ios");
  }
  for (const dir of REQUIRED_RNCORE_AUTOLINKED_DIRS) {
    if (!hasDir("rncoreAutolinkingIos", dir)) missing.push(`rncoreAutolinkingIos:${dir}`);
  }
  if (!hasDir("OpensteerDictation", "../../packages/apple-dictation/Sources")) {
    missing.push("OpensteerDictation:Sources");
  }
  if (!hasFile("OpensteerDictation", "../../packages/apple-dictation/OpensteerDictation.podspec")) {
    missing.push("OpensteerDictation:podspec");
  }
  for (const file of REQUIRED_HELPER_FILES) {
    if (!hasFile("PhoneBrowserAgentHelper", file)) missing.push(`PhoneBrowserAgentHelper:${file}`);
  }
  if (!hasContents("nativeMarkdownConfiguration", "enriched-markdown")) {
    missing.push("nativeMarkdownConfiguration");
  }
  if (!hasContents("expoConfig", "expoConfig")) {
    missing.push("expoConfig");
  }
  if (
    options.expectSigned &&
    !hasContents("updateSigningCertificate", "updateSigningCertificate")
  ) {
    missing.push("updateSigningCertificate");
  }

  if (missing.length > 0) {
    throw new Error(
      `iOS native fingerprint is missing required sources (${missing.join(", ")}); refusing to continue`,
    );
  }

  const leakedBuild = active.find(
    (source) =>
      typeof source.filePath === "string" &&
      (source.filePath.includes("/.build/") ||
        source.filePath.endsWith("/.build") ||
        source.filePath.startsWith(".build/")),
  );
  if (leakedBuild) {
    throw new Error(
      `iOS native fingerprint unexpectedly hashed SwiftPM build output: ${leakedBuild.filePath}`,
    );
  }
}

export function generateMobileIosFingerprint(
  mobileRoot: string,
  env: NodeJS.ProcessEnv,
  options: { readonly expectSigned: boolean },
): MobileIosFingerprint {
  const stdout = execFileSync(
    "pnpm",
    ["exec", "expo-updates", "fingerprint:generate", "--platform", "ios"],
    {
      cwd: mobileRoot,
      env,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const fingerprint = parseMobileIosFingerprint(stdout);
  assertMobileIosFingerprintComplete(fingerprint, options);
  return fingerprint;
}

export interface ExpectedIosUpdatesConfig {
  readonly projectId: string;
  readonly channel: string;
  readonly certificatePem?: string | undefined;
}

/** What a built app's `Expo.plist` must say for the track and project it was built for. */
export function verifyExpoUpdatesPlist(
  plist: Readonly<Record<string, unknown>>,
  expected: ExpectedIosUpdatesConfig,
): void {
  if (plist["EXUpdatesEnabled"] !== true) {
    throw new Error(
      `Expo.plist EXUpdatesEnabled was ${String(plist["EXUpdatesEnabled"])}, expected true`,
    );
  }
  const expectedUrl = `https://u.expo.dev/${expected.projectId}`;
  if (plist["EXUpdatesURL"] !== expectedUrl) {
    throw new Error(
      `Expo.plist EXUpdatesURL was ${String(plist["EXUpdatesURL"])}, expected ${expectedUrl}`,
    );
  }
  const headers = plist["EXUpdatesRequestHeaders"] as Record<string, unknown> | undefined;
  if (headers?.["expo-channel-name"] !== expected.channel) {
    throw new Error(
      `Expo.plist expo-channel-name header was ${String(headers?.["expo-channel-name"])}, expected ${expected.channel}`,
    );
  }
  if (plist["EXUpdatesCheckOnLaunch"] !== "ALWAYS") {
    throw new Error(
      `Expo.plist EXUpdatesCheckOnLaunch was ${String(plist["EXUpdatesCheckOnLaunch"])}, expected ALWAYS`,
    );
  }
  if (plist["EXUpdatesLaunchWaitMs"] !== 0) {
    throw new Error(
      `Expo.plist EXUpdatesLaunchWaitMs was ${String(plist["EXUpdatesLaunchWaitMs"])}, expected 0`,
    );
  }
  if (plist["EXUpdatesRuntimeVersion"] !== "file:fingerprint") {
    throw new Error(
      `Expo.plist EXUpdatesRuntimeVersion was ${String(plist["EXUpdatesRuntimeVersion"])}, expected file:fingerprint`,
    );
  }
  const cert = plist["EXUpdatesCodeSigningCertificate"];
  if (expected.certificatePem !== undefined) {
    if (typeof cert !== "string") {
      throw new Error("Expo.plist is missing EXUpdatesCodeSigningCertificate for a signed build");
    }
    validateCodeSigningCertificatePem(cert);
    if (normalizePem(cert) !== normalizePem(expected.certificatePem)) {
      throw new Error(
        "Expo.plist EXUpdatesCodeSigningCertificate does not match OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE",
      );
    }
    const meta = plist["EXUpdatesCodeSigningMetadata"] as Record<string, unknown> | undefined;
    if (meta?.["keyid"] !== "main" || meta?.["alg"] !== "rsa-v1_5-sha256") {
      throw new Error("Expo.plist has unexpected EXUpdatesCodeSigningMetadata");
    }
  } else if (cert !== undefined) {
    throw new Error("Expo.plist unexpectedly contains EXUpdatesCodeSigningCertificate");
  }
}

/** One iOS update group EAS published, read from `eas update --json` or `update:republish --json`. */
export interface PublishedUpdateGroup {
  readonly group: string;
  readonly runtimeVersion: string;
}

const PUBLISHED_GROUP_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * The group EAS just published, checked to be exactly one iOS update for the runtime it was meant
 * for. `eas update` prints `runtimeVersion`; `update:republish` prints `runtime.version`.
 */
export function verifyPublishedUpdateGroup(
  stdout: string,
  expectedRuntime: string,
): PublishedUpdateGroup {
  const start = stdout.indexOf("[");
  if (start === -1) throw new Error("EAS printed no JSON update list");
  const parsed = JSON.parse(stdout.slice(start)) as unknown;
  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error("EAS printed an empty update list");
  }
  const updates = parsed as readonly {
    readonly group?: unknown;
    readonly platform?: unknown;
    readonly runtimeVersion?: unknown;
    readonly runtime?: { readonly version?: unknown };
  }[];
  const groups = new Set(updates.map((update) => update.group));
  const [group] = groups;
  if (groups.size !== 1 || typeof group !== "string" || !PUBLISHED_GROUP_PATTERN.test(group)) {
    throw new Error(`EAS published ${groups.size} update groups, expected one`);
  }
  for (const update of updates) {
    if (update.platform !== "ios") {
      throw new Error(`EAS published a ${String(update.platform)} update, expected only iOS`);
    }
    const runtime = update.runtimeVersion ?? update.runtime?.version;
    if (runtime !== expectedRuntime) {
      throw new Error(
        `EAS published runtime ${String(runtime)}, expected ${expectedRuntime}. Roll the channel back if this reached anyone.`,
      );
    }
  }
  return { group, runtimeVersion: expectedRuntime };
}
