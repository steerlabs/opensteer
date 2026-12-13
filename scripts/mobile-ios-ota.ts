import { execFileSync } from "node:child_process";
import { X509Certificate, createPrivateKey, type KeyObject } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

export const PRODUCTION_ACCOUNT_ORIGIN = "https://accounts.opensteer.com";
export const PRODUCTION_PORTAL_ORIGIN = "https://app.opensteer.com";
export const DEFAULT_UPDATES_CHANNEL = "production";
export const CODE_SIGNING_EKU_OID = "1.3.6.1.5.5.7.3.3";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const CHANNEL_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const FINGERPRINT_PATTERN = /^[0-9a-f]{40,64}$/u;

export const MOBILE_OTA_ENV_KEYS = [
  "OPENSTEER_MOBILE_EAS_PROJECT_ID",
  "OPENSTEER_MOBILE_UPDATES_ENABLED",
  "OPENSTEER_MOBILE_UPDATES_CHANNEL",
  "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE",
  "OPENSTEER_MOBILE_STRICT_PRODUCTION",
  "OPENSTEER_MOBILE_EXPECTED_EAS_PROJECT_ID",
  "OPENSTEER_MOBILE_EXPECTED_UPDATES_CHANNEL",
  "OPENSTEER_MOBILE_EXPECTED_CERTIFICATE_FILE",
] as const;

export const EXPO_UPDATES_OVERRIDE_ENV_KEYS = [
  "__EXPO_ENV_LOADED",
  "EXPO_UPDATES_FINGERPRINT_OVERRIDE",
  "EXPO_UPDATES_WORKFLOW_OVERRIDE",
  "EX_UPDATES_CUSTOM_INIT",
] as const;

export type DisabledIosUpdatesSettings = {
  readonly enabled: false;
  readonly env: Readonly<Record<string, string>>;
};

export type EnabledIosUpdatesSettings = {
  readonly enabled: true;
  readonly projectId: string;
  readonly channel: string;
  readonly certificateFile: string | undefined;
  readonly certificatePem: string | undefined;
  readonly env: Readonly<Record<string, string>>;
};

export type IosUpdatesSettings = DisabledIosUpdatesSettings | EnabledIosUpdatesSettings;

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

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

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

export function parseUpdatesChannel(raw: string | undefined): string {
  if (raw === undefined) return DEFAULT_UPDATES_CHANNEL;
  const value = raw.trim();
  if (!CHANNEL_PATTERN.test(value)) {
    throw new Error("OPENSTEER_MOBILE_UPDATES_CHANNEL must be a lowercase EAS channel name");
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
  if (!existsSync(resolved)) {
    throw new Error(`OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE does not exist: ${resolved}`);
  }
  const pem = readFileSync(resolved, "utf8");
  validateCodeSigningCertificatePem(pem);
  const relative = path.relative(mobileRoot, resolved);
  if (path.isAbsolute(relative)) {
    throw new Error(
      "OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE must be expressible relative to apps/mobile",
    );
  }
  const posixRelative = relative.split(path.sep).join("/");
  return {
    path: posixRelative.startsWith(".") ? posixRelative : `./${posixRelative}`,
    pem: normalizePem(pem),
  };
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

export function resolveIosUpdatesSettings(
  env: Readonly<Record<string, string | undefined>>,
  mobileRoot: string,
  options: { readonly allowDisabled: false },
): EnabledIosUpdatesSettings;
export function resolveIosUpdatesSettings(
  env: Readonly<Record<string, string | undefined>>,
  mobileRoot: string,
  options: { readonly allowDisabled: true },
): IosUpdatesSettings;
export function resolveIosUpdatesSettings(
  env: Readonly<Record<string, string | undefined>>,
  mobileRoot: string,
  options: { readonly allowDisabled: boolean },
): IosUpdatesSettings {
  const rawEnabled = env.OPENSTEER_MOBILE_UPDATES_ENABLED;
  if (rawEnabled !== undefined && rawEnabled !== "0" && rawEnabled !== "1") {
    throw new Error('OPENSTEER_MOBILE_UPDATES_ENABLED must be "0" or "1"');
  }

  if (rawEnabled === "0") {
    if (!options.allowDisabled) {
      throw new Error(
        "OTA publishing requires updates to be enabled (unset OPENSTEER_MOBILE_UPDATES_ENABLED=0)",
      );
    }
    return {
      enabled: false,
      env: { OPENSTEER_MOBILE_UPDATES_ENABLED: "0" },
    };
  }

  if (env.OPENSTEER_MOBILE_EAS_PROJECT_ID === undefined) {
    throw new Error(
      options.allowDisabled
        ? "OPENSTEER_MOBILE_EAS_PROJECT_ID must be set to an EAS project UUID (or pass OPENSTEER_MOBILE_UPDATES_ENABLED=0 to prebuild without OTA updates)"
        : "OPENSTEER_MOBILE_EAS_PROJECT_ID must be set to an EAS project UUID",
    );
  }

  const projectId = parseEasProjectId(env.OPENSTEER_MOBILE_EAS_PROJECT_ID);
  const channel = parseUpdatesChannel(env.OPENSTEER_MOBILE_UPDATES_CHANNEL);
  const certificate =
    env.OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE === undefined
      ? undefined
      : normalizeCertificateFile(mobileRoot, env.OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE);

  return {
    enabled: true,
    projectId,
    channel,
    certificateFile: certificate?.path,
    certificatePem: certificate?.pem,
    env: {
      OPENSTEER_MOBILE_EAS_PROJECT_ID: projectId,
      OPENSTEER_MOBILE_UPDATES_CHANNEL: channel,
      OPENSTEER_MOBILE_UPDATES_ENABLED: "1",
      ...(certificate === undefined
        ? {}
        : { OPENSTEER_MOBILE_UPDATES_CERTIFICATE_FILE: certificate.path }),
    },
  };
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

export function readArchiveRuntimeVersion(
  archiveOrAppOrFilePath: string,
  baseDir = process.cwd(),
): string {
  const resolved = path.resolve(baseDir, archiveOrAppOrFilePath);
  if (!existsSync(resolved)) {
    throw new Error(`Archive or runtime file does not exist: ${resolved}`);
  }
  let target = resolved;
  if (statSync(resolved).isDirectory()) {
    const candidates = [
      path.join(resolved, "Products/Applications/Opensteer.app/EXUpdates.bundle/fingerprint"),
      path.join(resolved, "EXUpdates.bundle/fingerprint"),
    ];
    const found = candidates.find((candidate) => existsSync(candidate));
    if (!found) {
      throw new Error(
        `Could not find EXUpdates.bundle/fingerprint inside ${resolved}. Confirm the archive was built with expo-updates enabled.`,
      );
    }
    target = found;
  }
  return parseRuntimeVersion(readFileSync(target, "utf8"), `Archived runtime version (${target})`);
}

export function parseExpoPlist(
  plistPath: string,
  mobileRoot: string,
): Readonly<Record<string, unknown>> {
  const requireFromMobile = createRequire(path.resolve(mobileRoot, "package.json"));
  const plist = requireFromMobile("@expo/plist").default as {
    parse(xml: string): Record<string, unknown>;
  };
  return plist.parse(readFileSync(plistPath, "utf8"));
}

export function verifyPreparedIosUpdatesConfig(
  iosDir: string,
  mobileRoot: string,
  expected:
    | { readonly enabled: false }
    | {
        readonly enabled: true;
        readonly projectId: string;
        readonly channel: string;
        readonly certificatePem?: string | undefined;
      },
): void {
  const plistPath = path.join(iosDir, "Opensteer/Supporting/Expo.plist");
  if (!existsSync(plistPath)) {
    throw new Error(`Missing generated Expo.plist at ${plistPath}`);
  }
  const plist = parseExpoPlist(plistPath, mobileRoot);
  if (plist["EXUpdatesEnabled"] !== expected.enabled) {
    throw new Error(
      `Expo.plist EXUpdatesEnabled was ${String(plist["EXUpdatesEnabled"])}, expected ${String(expected.enabled)}`,
    );
  }
  if (!expected.enabled) return;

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
