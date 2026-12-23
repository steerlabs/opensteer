import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  normalizePem,
  parseMobileIosFingerprint as parseExpoFingerprint,
  parseRuntimeVersion,
  validateCodeSigningCertificatePem,
  type FingerprintSource,
} from "./mobile-ios-ota.ts";

export const ANDROID_PACKAGE_NAME = "com.opensteer.mobile";
export const GROUP_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const modules = [
  "composer-editor",
  "notification-preview",
  "phone-browser",
  "phone-connection",
  "phone-display",
  "reader-focus",
  "remote-text-input",
];

export function assertMobileAndroidFingerprintComplete(
  sources: readonly FingerprintSource[],
  expectSigned: boolean,
): void {
  const active = sources.filter((s) => s.hash);
  for (const name of [...modules.map((m) => `modules/${m}/android`), "expo-updates/android"]) {
    if (
      !active.some(
        (s) =>
          s.type === "dir" &&
          s.reasons?.includes("expoAutolinkingAndroid") &&
          (s.filePath === name || s.filePath?.endsWith(`/${name}`)),
      )
    ) {
      throw new Error(`Android fingerprint missing native source: ${name}`);
    }
  }
  if (!active.some((s) => s.type === "dir" && s.reasons?.includes("rncoreAutolinkingAndroid"))) {
    throw new Error("Android fingerprint missing React Native autolinking");
  }
  for (const id of ["expoConfig", ...(expectSigned ? ["updateSigningCertificate"] : [])]) {
    if (!active.some((s) => s.type === "contents" && s.id === id && s.reasons?.includes(id))) {
      throw new Error(`Android fingerprint missing ${id}`);
    }
  }
}

export function generateMobileAndroidFingerprint(
  mobileRoot: string,
  env: NodeJS.ProcessEnv,
  { expectSigned }: { expectSigned: boolean },
) {
  // expo-updates invokes @expo/fingerprint with platforms: ["android"] and the same
  // native-directory exclusions as EAS's managed build, even after a local prebuild.
  const fingerprint = parseExpoFingerprint(
    execFileSync(
      "pnpm",
      [
        "exec",
        "expo-updates",
        "fingerprint:generate",
        "--platform",
        "android",
        "--workflow",
        "managed",
      ],
      {
        cwd: mobileRoot,
        env,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "inherit"],
      },
    ),
  );
  assertMobileAndroidFingerprintComplete(fingerprint.sources, expectSigned);
  return fingerprint;
}

export function verifyPublishedUpdateGroup(
  stdout: string,
  expectedRuntime: string,
  expected?: {
    readonly group?: string;
    readonly branch: string;
    readonly branchId?: string;
  },
) {
  const start = stdout.indexOf("[");
  if (start < 0) throw new Error("EAS printed no JSON update list");
  const list: unknown = JSON.parse(stdout.slice(start));
  if (!Array.isArray(list) || list.length !== 1)
    throw new Error("Expected exactly one Android update");
  const update = list[0] as {
    platform?: string;
    group?: string;
    runtimeVersion?: string;
    runtime?: { version?: string };
    branch?: string | { id?: string; name?: string };
    isRollBackToEmbedded?: boolean;
  };
  if (
    update?.platform !== "android" ||
    typeof update.group !== "string" ||
    !GROUP_PATTERN.test(update.group)
  ) {
    throw new Error("Expected an Android update group UUID");
  }
  const branchName = typeof update.branch === "string" ? update.branch : update.branch?.name;
  const branchId = typeof update.branch === "object" ? update.branch?.id : undefined;
  if (expected) {
    const groupMismatch =
      expected.group !== undefined && update.group.toLowerCase() !== expected.group.toLowerCase();
    const branchMismatch =
      branchName !== expected.branch ||
      (expected.branchId !== undefined && branchId !== undefined && branchId !== expected.branchId);
    if (groupMismatch || branchMismatch || update.isRollBackToEmbedded) {
      throw new Error(
        expected.group !== undefined
          ? "Expected the tested Android beta group on the beta branch"
          : `EAS published an update to an unexpected branch. Expected ${expected.branch}.`,
      );
    }
  }
  if ((update.runtimeVersion ?? update.runtime?.version) !== expectedRuntime) {
    if (expected?.group !== undefined)
      throw new Error("Android beta group runtime does not match the fingerprint");
    throw new Error(
      `EAS published an unexpected runtime. Expected ${expectedRuntime}. Check the branch and roll back if needed.`,
    );
  }
  return { group: update.group.toLowerCase(), runtimeVersion: expectedRuntime };
}

/** ELF64 little-endian, as used by both Android 64-bit ABIs. Check every loadable segment. */
export function verifyElfAlignment(bytes: Buffer, name = "library"): void {
  if (
    bytes.length < 64 ||
    bytes.readUInt32LE(0) !== 0x464c457f ||
    bytes[4] !== 2 ||
    bytes[5] !== 1
  ) {
    throw new Error(`${name}: expected a little-endian ELF64 library`);
  }
  const offset = Number(bytes.readBigUInt64LE(32));
  const size = bytes.readUInt16LE(54);
  const count = bytes.readUInt16LE(56);
  if (offset < 64 || size !== 56 || offset + count * size > bytes.length) {
    throw new Error(`${name}: invalid ELF program header table`);
  }
  let loads = 0;
  for (let i = 0; i < count; i++) {
    const header = offset + i * size;
    if (bytes.readUInt32LE(header) !== 1) continue;
    loads++;
    const alignment = bytes.readBigUInt64LE(header + 48);
    if (alignment < 16384n || (alignment & (alignment - 1n)) !== 0n) {
      throw new Error(
        `${name}: PT_LOAD ${i} alignment ${alignment} is incompatible with 16 KB pages`,
      );
    }
    const fileOffset = bytes.readBigUInt64LE(header + 8);
    const virtualAddress = bytes.readBigUInt64LE(header + 16);
    if (fileOffset % 16384n !== virtualAddress % 16384n)
      throw new Error(`${name}: PT_LOAD ${i} offset and virtual address differ modulo 16 KB`);
  }
  if (!loads) throw new Error(`${name}: no ELF PT_LOAD segments`);
}

export interface ExpectedAndroidBundle {
  projectId: string;
  channel: "beta" | "stable";
  version: string;
  fingerprint: string;
  certificatePem?: string | undefined;
  expectedAbis?: readonly string[];
  expectedUploadCertSha256?: string | undefined;
}

const blocked = new Set([
  "BLUETOOTH",
  "BLUETOOTH_ADMIN",
  "BLUETOOTH_CONNECT",
  "SYSTEM_ALERT_WINDOW",
]);
type Attributes = Record<string, string>;
interface Application {
  $?: Attributes;
  "meta-data"?: { $: Attributes }[];
  activity?: Activity[];
  "activity-alias"?: Activity[];
}
interface Activity {
  $?: Attributes;
  "intent-filter"?: {
    action?: { $: Attributes }[];
    category?: { $: Attributes }[];
    data?: { $: Attributes }[];
  }[];
}
interface Manifest {
  $: Attributes;
  application?: Application[];
  "uses-permission"?: { $: Attributes }[];
  "uses-permission-sdk-23"?: { $: Attributes }[];
  "uses-permission-sdk-m"?: { $: Attributes }[];
}

function check(label: string, actual: unknown, expected: string): void {
  if (actual !== expected) throw new Error(`Android ${label} must be ${expected}`);
}

export function parseVersionCode(code: string): number | null {
  return /^[1-9]\d*$/u.test(code) && Number(code) <= 2100000000 ? Number(code) : null;
}

const restrictingOAuthDataAttributes = [
  "android:mimeType",
  "android:host",
  "android:port",
  "android:path",
  "android:pathPrefix",
  "android:pathPattern",
  "android:pathSuffix",
  "android:pathAdvancedPattern",
  "android:ssp",
  "android:sspPrefix",
  "android:sspPattern",
  "android:sspSuffix",
  "android:sspAdvancedPattern",
] as const;

/** Shared by CI's merged release manifest and the signed AAB's bundletool dump. */
export async function verifyReleaseManifest(xml: string) {
  const require = createRequire(new URL("../apps/mobile/package.json", import.meta.url));
  const { XML } = require("expo/config-plugins") as {
    XML: { parseXMLAsync(xml: string): Promise<{ manifest: Manifest }> };
  };
  const { manifest } = await XML.parseXMLAsync(xml);
  check("application ID", manifest.$.package, ANDROID_PACKAGE_NAME);
  const app = manifest.application?.[0];
  if (!app || manifest.application?.length !== 1)
    throw new Error("Expected one Android application");
  check("application enabled", app.$?.["android:enabled"] ?? "true", "true");
  check("debuggable", app.$?.["android:debuggable"] ?? "false", "false");
  check("extractNativeLibs", app.$?.["android:extractNativeLibs"] ?? "false", "false");
  for (const key of [
    "uses-permission",
    "uses-permission-sdk-23",
    "uses-permission-sdk-m",
  ] as const) {
    for (const item of manifest[key] ?? []) {
      const permission = item.$["android:name"] ?? "";
      if (blocked.has(permission.replace(/^android\.permission\./u, "")))
        throw new Error(`Blocked permission ${permission}`);
    }
  }
  let callback = false;
  for (const activity of [...(app.activity ?? []), ...(app["activity-alias"] ?? [])]) {
    for (const filter of activity["intent-filter"] ?? []) {
      if (filter.data?.some((d) => d.$?.["android:scheme"] === "exp+opensteer")) {
        throw new Error("Release contains the exp+opensteer development scheme");
      }
      const data = filter.data ?? [];
      if (
        app.activity?.includes(activity) &&
        activity.$?.["android:exported"] === "true" &&
        (activity.$?.["android:enabled"] ?? "true") === "true" &&
        filter.action?.some((a) => a.$?.["android:name"] === "android.intent.action.VIEW") &&
        ["DEFAULT", "BROWSABLE"].every((category) =>
          filter.category?.some(
            (c) => c.$?.["android:name"] === `android.intent.category.${category}`,
          ),
        ) &&
        data.some((d) => d.$?.["android:scheme"] === ANDROID_PACKAGE_NAME) &&
        !data.some((d) => restrictingOAuthDataAttributes.some((attr) => d.$?.[attr] !== undefined))
      )
        callback = true;
    }
  }
  if (!callback) throw new Error(`Missing exported OAuth callback for ${ANDROID_PACKAGE_NAME}`);
  return { manifest, app };
}

export async function verifyAndroidManifest(
  xml: string,
  expected: ExpectedAndroidBundle,
  resources: { runtimeVersion?: string; fingerprint?: string } = {},
) {
  const { manifest, app } = await verifyReleaseManifest(xml);
  check("versionName", manifest.$["android:versionName"], expected.version);
  const versionCode = parseVersionCode(manifest.$["android:versionCode"] ?? "");
  if (versionCode === null) throw new Error("Invalid Play versionCode");
  const values = new Map<string, string>();
  for (const { $ } of app["meta-data"] ?? []) {
    const name = $["android:name"];
    if (!name?.startsWith("expo.modules.updates.")) continue;
    const key = name.slice("expo.modules.updates.".length);
    if (
      values.has(key) ||
      $["android:value"] === undefined ||
      $["android:resource"] !== undefined
    ) {
      throw new Error(`Invalid or duplicate metadata ${name}`);
    }
    values.set(key, $["android:value"]);
  }
  check("ENABLED", values.get("ENABLED"), "true");
  check(
    "EXPO_UPDATE_URL",
    values.get("EXPO_UPDATE_URL"),
    `https://u.expo.dev/${expected.projectId}`,
  );
  check("EXPO_UPDATES_CHECK_ON_LAUNCH", values.get("EXPO_UPDATES_CHECK_ON_LAUNCH"), "ALWAYS");
  check("EXPO_UPDATES_LAUNCH_WAIT_MS", values.get("EXPO_UPDATES_LAUNCH_WAIT_MS"), "0");
  // SDK 58 reads the channel from the request headers and the fingerprint from assets.
  const headers = JSON.parse(
    values.get("UPDATES_CONFIGURATION_REQUEST_HEADERS_KEY") ?? "{}",
  ) as Attributes;
  check("expo-channel-name", headers["expo-channel-name"], expected.channel);
  if (values.has("EXPO_UPDATES_CHANNEL"))
    check("EXPO_UPDATES_CHANNEL", values.get("EXPO_UPDATES_CHANNEL"), expected.channel);
  let runtime = values.get("EXPO_RUNTIME_VERSION");
  if (runtime === "@string/expo_runtime_version") runtime = resources.runtimeVersion;
  runtime = runtime?.replace(/^string:/u, "");
  if (runtime === "file:fingerprint") runtime = resources.fingerprint;
  check(
    "EXPO_RUNTIME_VERSION",
    runtime,
    parseRuntimeVersion(expected.fingerprint, "Android fingerprint"),
  );
  const cert = values.get("CODE_SIGNING_CERTIFICATE");
  if (expected.certificatePem !== undefined) {
    if (!cert || normalizePem(cert) !== normalizePem(expected.certificatePem))
      throw new Error("Android signing certificate mismatch");
    validateCodeSigningCertificatePem(cert);
    const meta = JSON.parse(values.get("CODE_SIGNING_METADATA") ?? "{}") as Attributes;
    check("signing keyid", meta.keyid, "main");
    check("signing algorithm", meta.alg, "rsa-v1_5-sha256");
  } else if (cert !== undefined || values.has("CODE_SIGNING_METADATA")) {
    throw new Error("Unexpected Android update signing configuration");
  }
  check(
    "allow unsigned manifests",
    values.get("CODE_SIGNING_ALLOW_UNSIGNED_MANIFESTS") ?? "false",
    "false",
  );
  return { versionCode };
}

export function verifyUploadCertificate(
  cert: X509Certificate,
  now = Date.now(),
  expectedUploadCertSha256?: string,
): void {
  if (/(?:^|\n)CN=Android Debug(?:$|\n)/iu.test(cert.subject))
    throw new Error("Android Debug certificate in release");
  if (now < cert.validFromDate.getTime() || now > cert.validToDate.getTime())
    throw new Error("Expired or not yet valid Android upload certificate");
  if (expectedUploadCertSha256 !== undefined) {
    const normalize = (value: string) => value.trim().replaceAll(":", "").toLowerCase();
    const pin = normalize(expectedUploadCertSha256);
    if (!/^[0-9a-f]{64}$/u.test(pin) || pin !== normalize(cert.fingerprint256))
      throw new Error("Android upload certificate SHA-256 mismatch");
  }
}

function verifySignature(aab: string, expectedUploadCertSha256?: string): void {
  const printed = execFileSync("keytool", ["-printcert", "-rfc", "-jarfile", aab], {
    encoding: "utf8",
  });
  const pem = printed.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/u)?.[0];
  if (!pem) throw new Error("Missing Android AAB signing certificate");
  verifyUploadCertificate(new X509Certificate(pem), Date.now(), expectedUploadCertSha256);
  // Play upload keys can be self-signed. Trust only this leaf for this verification
  // so strict jarsigner still rejects unsigned entries and invalid signatures.
  const dir = mkdtempSync(path.join(tmpdir(), "android-trust-"));
  try {
    const store = ["-keystore", path.join(dir, "public.p12"), "-storepass", "changeit"];
    execFileSync("keytool", ["-importcert", "-noprompt", ...store, "-alias", "upload"], {
      input: pem,
    });
    execFileSync("jarsigner", ["-verify", "-strict", ...store, aab, "upload"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Validate Play APK delivery settings from `bundletool dump config`: Play
 * generates split APKs from the AAB, so 16 KB APK alignment is governed by
 * `BundleConfig.pb` (`uncompressNativeLibraries.alignment`), not AAB ZIP offsets. */
export function verifyBundleConfig(configJson: string): void {
  const config = JSON.parse(configJson) as {
    optimizations?: {
      uncompressNativeLibraries?: {
        enabled?: boolean;
        alignment?: string;
      };
    };
  };
  const nativeLibs = config.optimizations?.uncompressNativeLibraries;
  if (nativeLibs?.enabled !== true) {
    throw new Error("Android bundle must enable uncompressed native libraries for 16 KB alignment");
  }
  if (nativeLibs.alignment !== "PAGE_ALIGNMENT_16K") {
    throw new Error(
      `Android bundle must configure PAGE_ALIGNMENT_16K (found ${nativeLibs.alignment ?? "unspecified"})`,
    );
  }
}

/** Verify ZIP directory integrity (including ZIP64) and reject duplicate entries
 * or local/central header mismatches. */
export function verifyBundleZip(aab: string): string[] {
  const listing = execFileSync(
    "python3",
    [
      "-c",
      `
import json, struct, sys, zipfile
entries = []
with open(sys.argv[1], "rb") as archive, zipfile.ZipFile(archive) as bundle:
    for entry in bundle.infolist():
        name = entry.filename
        archive.seek(entry.header_offset)
        magic, method, length = struct.unpack("<4s4xH16xH", archive.read(28))
        if (magic != b"PK\\x03\\x04" or method != entry.compress_type):
            raise ValueError("Inconsistent ZIP local header: " + name)
        archive.seek(2, 1)
        if archive.read(length) != name.encode("utf-8"):
            raise ValueError("Inconsistent ZIP local header: " + name)
        entries.append(name)
print(json.dumps(entries))
`,
      aab,
    ],
    {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const entries = JSON.parse(listing) as string[];
  const files = new Set<string>();
  for (const name of entries) {
    if (files.has(name)) throw new Error(`Duplicate AAB entry: ${name}`);
    files.add(name);
  }
  return [...files];
}

export function verifyNativeLibraries(
  files: readonly string[],
  expectedAbis: readonly string[] = ["arm64-v8a", "armeabi-v7a"],
) {
  if (!expectedAbis.length) throw new Error("Expected at least one Android ABI");
  const libraries = new Map<string, Set<string>>();
  const elf64: string[] = [];
  for (const file of files) {
    const match = /^base\/lib\/([^/]+)\/([^/]+\.so)$/u.exec(file);
    if (!match) continue;
    const abi = match[1]!;
    if (!expectedAbis.includes(abi)) throw new Error(`Unexpected Android ABI: ${abi}`);
    const names = libraries.get(abi) ?? new Set<string>();
    names.add(match[2]!);
    libraries.set(abi, names);
    if (abi === "arm64-v8a" || abi === "x86_64") elf64.push(file);
  }
  const allNames = new Set([...libraries.values()].flatMap((names) => [...names]));
  for (const abi of expectedAbis) {
    const names = libraries.get(abi);
    if (!names) throw new Error(`AAB missing ${abi} libraries`);
    for (const name of allNames)
      if (!names.has(name)) throw new Error(`AAB missing ${abi}/${name}`);
  }
  return elf64;
}

export async function verifyBuiltAndroidBundle(
  aab: string,
  expected: ExpectedAndroidBundle,
  bundletool: string,
) {
  const files = verifyBundleZip(aab);
  if (
    !files.includes("base/manifest/AndroidManifest.xml") ||
    !files.some((f) => /^META-INF\/[^/]+\.(RSA|EC|DSA)$/iu.test(f))
  ) {
    throw new Error("Expected a signed Android app bundle");
  }
  verifySignature(aab, expected.expectedUploadCertSha256);
  const dump = (target: string, ...args: string[]) =>
    execFileSync("java", ["-jar", bundletool, "dump", target, `--bundle=${aab}`, ...args], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  const xml = dump("manifest");
  verifyBundleConfig(dump("config"));
  const resources: { runtimeVersion?: string; fingerprint?: string } = {};
  if (xml.includes("@string/expo_runtime_version")) {
    const output = dump("resources", "--resource=string/expo_runtime_version", "--values");
    const values = output.split("\n").filter((line) => /^\s+\(/u.test(line));
    const runtime = values[0]?.match(/^\s*\(default\) - \[STR\] "([^"]+)"\s*$/u)?.[1];
    if (values.length !== 1 || !runtime)
      throw new Error("Ambiguous or missing expo_runtime_version resource");
    resources.runtimeVersion = runtime;
  }
  const read = (file: string) =>
    execFileSync("unzip", ["-p", aab, file], { maxBuffer: 256 * 1024 * 1024 });
  if (files.includes("base/assets/fingerprint"))
    resources.fingerprint = read("base/assets/fingerprint").toString();
  const verified = await verifyAndroidManifest(xml, expected, resources);
  const libs = verifyNativeLibraries(files, expected.expectedAbis);
  for (const file of libs) verifyElfAlignment(read(file), file);
  return verified;
}
