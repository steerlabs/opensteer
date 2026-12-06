import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Readable } from "node:stream";
import {
  AuthSessionIdSchema,
  UserIdSchema,
  type AuthSessionId,
  type UserId,
} from "@opensteer/core";
import { z } from "zod";

/**
 * The Home as the update server for its own mobile UI: the Expo Updates protocol, version 1
 * (https://docs.expo.dev/technical-specs/expo-updates-1/), for the active mobile build.
 *
 * The phone's expo-updates presents only the headers the app gave it with
 * `setUpdateURLAndRequestHeadersOverride`. Those are kept in the clear (UserDefaults,
 * SharedPreferences) and a downloaded update launches only while they stay byte-for-byte the
 * same, so they cannot be the person's session credential, which is a secret and which an OAuth
 * Home rotates. The phone presents instead an update key: bound to its owner session, good for
 * nothing but reading the active mobile UI, and dead when that session ends.
 */
export const mobileUiUpdatesPath = "/v1/ui/mobile/expo";
export const mobileUiUpdatesCredentialPath = `${mobileUiUpdatesPath}/credential`;
export const mobileUiUpdatesFilesPath = `${mobileUiUpdatesPath}/files`;
export const mobileUiUpdatesKeyHeader = "opensteer-ui-updates";
/** The manifest filter that keeps every other build out of the phone's launch selection. */
export const mobileUiBuildFilterKey = "opensteer-ui-build";
/**
 * The filter for the standard interface: a value no build carries. expo-updates stores the
 * filters of every response it loads, natively and before any JavaScript, so once a phone has
 * heard it no downloaded build is launchable there again until the Home names one.
 */
export const mobileUiStandardFilter = `${mobileUiBuildFilterKey}="standard"`;

export type MobileUiPlatform = "ios" | "android";

export interface MobileUiBuildFile {
  readonly path: string;
  /** Lowercase hex, as the build store records it. */
  readonly sha256: string;
  readonly contentType: string;
}

/** What the build store says about the one mobile build the Home serves. */
export interface ActiveMobileUiBuild {
  readonly buildId: string;
  readonly createdAt: string;
  readonly runtimeVersions: { readonly ios?: string; readonly android?: string };
  /** The build's files by path: every asset request looks one up. */
  readonly files: ReadonlyMap<string, MobileUiBuildFile>;
}

export interface MobileUiBuildSource {
  /** The active mobile build when it is compatible with this Home; null serves the stock UI. */
  active(owner: UserId): Promise<ActiveMobileUiBuild | null>;
  open(file: MobileUiBuildFile): Readable;
  /** The runtime version an owner's phone reported running: what a build must be made for. */
  sawRuntime(platform: MobileUiPlatform, runtimeVersion: string): void;
}

/** The stock UI: what a Home without a build store serves. */
export const stockMobileUi: MobileUiBuildSource = {
  active: async () => null,
  open: () => {
    throw new Error("The stock mobile UI has no stored files.");
  },
  sawRuntime: () => undefined,
};

// ---------------------------------------------------------------------------------------------
// The update key

const keyDomain = "opensteer.mobile-ui-updates.v1\0";
const KeyPayloadSchema = z.strictObject({ s: AuthSessionIdSchema, u: UserIdSchema });

export function issueMobileUiUpdatesKey(
  signingKey: Buffer,
  session: { readonly id: AuthSessionId; readonly userId: UserId },
): string {
  const payload = Buffer.from(JSON.stringify({ s: session.id, u: session.userId })).toString(
    "base64url",
  );
  return `${payload}.${keyMac(signingKey, payload).toString("base64url")}`;
}

/** The session a key names when its signature holds; whether that session lives is the caller's. */
export function readMobileUiUpdatesKey(
  signingKey: Buffer,
  key: string | undefined,
): { readonly sessionId: AuthSessionId; readonly userId: UserId } | null {
  if (!key || key.length > 1_024) return null;
  const [payload, signature, extra] = key.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = keyMac(signingKey, payload);
  const provided = Buffer.from(signature, "base64url");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
  try {
    const parsed = KeyPayloadSchema.safeParse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    );
    return parsed.success ? { sessionId: parsed.data.s, userId: parsed.data.u } : null;
  } catch {
    return null;
  }
}

function keyMac(signingKey: Buffer, payload: string): Buffer {
  return createHmac("sha256", signingKey).update(keyDomain).update(payload).digest();
}

// ---------------------------------------------------------------------------------------------
// Requests

/** What a phone states about its binary, as `expo-platform` and `expo-runtime-version`. */
export interface MobileUiPhone {
  readonly platform: MobileUiPlatform;
  readonly runtimeVersion: string;
}

export interface ExpoUpdatesRequest extends MobileUiPhone {
  readonly currentUpdateId: string | null;
  readonly embeddedUpdateId: string | null;
}

export type RequestHeaders = Readonly<Record<string, string | readonly string[] | undefined>>;

function header(headers: RequestHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : (value as string | undefined);
}

/** The request as the protocol states it, or the status the protocol answers instead. */
export function readExpoUpdatesRequest(
  headers: RequestHeaders,
): ExpoUpdatesRequest | { readonly status: 400 | 406; readonly message: string } {
  if (header(headers, "expo-protocol-version") !== "1")
    return { status: 406, message: "Only version 1 of the Expo Updates protocol is served." };
  const accept = header(headers, "accept");
  if (
    accept !== undefined &&
    !/(^|,)\s*(multipart\/mixed|multipart\/\*|\*\/\*)\s*(;|,|$)/iu.test(accept)
  )
    return { status: 406, message: "Only multipart/mixed responses are served." };
  const phone = readMobileUiPhone(headers);
  if ("status" in phone) return phone;
  return {
    ...phone,
    currentUpdateId: header(headers, "expo-current-update-id")?.toLowerCase() ?? null,
    embeddedUpdateId: header(headers, "expo-embedded-update-id")?.toLowerCase() ?? null,
  };
}

/** The phone's platform and runtime version, from the headers expo-updates sends. */
export function readMobileUiPhone(
  headers: RequestHeaders,
): MobileUiPhone | { readonly status: 400; readonly message: string } {
  const platform = header(headers, "expo-platform");
  if (platform !== "ios" && platform !== "android")
    return { status: 400, message: "expo-platform must be ios or android." };
  const runtimeVersion = header(headers, "expo-runtime-version");
  if (!runtimeVersion || !/^[\x21-\x7e]{1,128}$/u.test(runtimeVersion))
    return { status: 400, message: "expo-runtime-version must be a runtime version." };
  return { platform, runtimeVersion };
}

// ---------------------------------------------------------------------------------------------
// Builds as expo-updates reads them

/** `metadata.json` as `expo export` writes it. */
const ExportPlatformSchema = z.object({
  bundle: z.string().min(1),
  assets: z.array(z.object({ path: z.string().min(1), ext: z.string() })),
});
const ExportMetadataSchema = z.object({
  version: z.literal(0),
  bundler: z.literal("metro"),
  fileMetadata: z.object({
    ios: ExportPlatformSchema.optional(),
    android: ExportPlatformSchema.optional(),
  }),
});

/**
 * Why an Expo export cannot be served for these runtime versions, or null when it can. Publishing
 * refuses what serving would skip, so a published mobile build always reaches the phone.
 */
export function mobileExportProblem(
  export_: { readonly metadata: unknown; readonly expoConfig: unknown },
  paths: ReadonlySet<string>,
  runtimeVersions: { readonly ios?: string | undefined; readonly android?: string | undefined },
): string | null {
  const metadata = ExportMetadataSchema.safeParse(export_.metadata);
  if (!metadata.success) return "metadata.json must be the metadata `expo export` writes";
  const config = export_.expoConfig;
  if (config === null || typeof config !== "object" || Array.isArray(config))
    return "expoConfig.json must hold the public app config (`expo config --type public --json`)";
  for (const os of ["ios", "android"] as const) {
    if (!runtimeVersions[os]) continue;
    const exported = metadata.data.fileMetadata[os];
    if (!exported || !paths.has(exported.bundle))
      return `metadata.json must name an existing ${os} bundle`;
    const missing = exported.assets.find(({ path }) => !paths.has(path));
    if (missing) return `metadata.json names an ${os} asset the build lacks: ${missing.path}`;
  }
  return null;
}

interface ManifestAsset {
  readonly hash: string;
  readonly key: string;
  readonly contentType: string;
  readonly fileExtension?: string;
  readonly url: string;
}

export interface ExpoManifest {
  readonly id: string;
  readonly createdAt: string;
  readonly runtimeVersion: string;
  readonly launchAsset: ManifestAsset;
  readonly assets: readonly ManifestAsset[];
  readonly metadata: Readonly<Record<string, string>>;
  readonly extra: { readonly expoClient: unknown };
}

/** One build's manifests, prepared once: a build never changes after it is stored. */
export interface PreparedMobileUiBuild {
  readonly buildId: string;
  readonly manifests: Partial<Record<MobileUiPlatform, ExpoManifest>>;
}

/** The update id expo-updates keys a build by: the build's own UUID. */
export function expoUpdateIdOf(buildId: string): string {
  return buildId.replace(/^uib_/u, "").toLowerCase();
}

/**
 * The manifests a build answers with, one per platform its export and runtime versions name.
 * A build missing `metadata.json`, its `expoConfig.json` (the app config `Constants.expoConfig`
 * reads under an update) or any file its metadata names serves no platform at all.
 */
export async function prepareMobileUiBuild(
  build: ActiveMobileUiBuild,
  read: (file: MobileUiBuildFile) => Promise<Buffer>,
): Promise<PreparedMobileUiBuild> {
  const byPath = build.files;
  const json = async (path: string): Promise<unknown> => {
    const file = byPath.get(path);
    if (!file) return undefined;
    try {
      return JSON.parse((await read(file)).toString("utf8")) as unknown;
    } catch {
      return undefined;
    }
  };
  const [metadataJson, expoClient] = await Promise.all([
    json("metadata.json"),
    json("expoConfig.json"),
  ]);
  const metadata = ExportMetadataSchema.safeParse(metadataJson);
  const manifests: Partial<Record<MobileUiPlatform, ExpoManifest>> = {};
  if (!metadata.success || expoClient === null || typeof expoClient !== "object")
    return { buildId: build.buildId, manifests };
  for (const platform of ["ios", "android"] as const) {
    const exported = metadata.data.fileMetadata[platform];
    const runtimeVersion = build.runtimeVersions[platform];
    if (!exported || !runtimeVersion) continue;
    const bundle = byPath.get(exported.bundle);
    const assets = exported.assets.map(({ path, ext }) => ({ file: byPath.get(path), ext }));
    if (!bundle || assets.some(({ file }) => !file)) continue;
    const url = (file: MobileUiBuildFile) =>
      `${mobileUiUpdatesFilesPath}/${encodeURIComponent(build.buildId)}/${file.path
        .split("/")
        .map(encodeURIComponent)
        .join("/")}`;
    manifests[platform] = {
      id: expoUpdateIdOf(build.buildId),
      createdAt: new Date(build.createdAt).toISOString(),
      runtimeVersion,
      launchAsset: {
        hash: base64UrlSha256(bundle.sha256),
        key: bundle.sha256,
        contentType: "application/javascript",
        url: url(bundle),
      },
      assets: assets.map(({ file, ext }) => {
        const stored = file as MobileUiBuildFile;
        return {
          hash: base64UrlSha256(stored.sha256),
          // Metro names an exported asset by its own hash, and expo-asset finds the asset the
          // bundle asks for by that name.
          key: stored.path.slice(stored.path.lastIndexOf("/") + 1),
          contentType: assetContentType(ext),
          fileExtension: ext ? `.${ext}` : "",
          url: url(stored),
        };
      }),
      metadata: { [mobileUiBuildFilterKey]: expoUpdateIdOf(build.buildId) },
      extra: { expoClient },
    };
  }
  return { buildId: build.buildId, manifests };
}

function base64UrlSha256(hex: string): string {
  return Buffer.from(hex, "hex").toString("base64url");
}

const assetTypes: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  ttf: "font/ttf",
  otf: "font/otf",
  json: "application/json",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  mp4: "video/mp4",
};

function assetContentType(ext: string): string {
  return assetTypes[ext.toLowerCase()] ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------------------------
// Responses

export interface ExpoUpdatesResponse {
  readonly status: 200 | 400 | 406;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

/**
 * What the Home answers, as the protocol defines it:
 * - the active build's manifest when it was made for this platform and runtime version;
 * - `noUpdateAvailable` when the phone already runs what it should (that build, or the
 *   embedded stock UI when stock is what applies);
 * - `rollBackToEmbedded` otherwise: the stock UI is active, or the active build cannot run on
 *   this binary, and the phone must not keep running an earlier build.
 *
 * Every answer names in `expo-manifest-filters` the one build the phone may launch, or none
 * (`mobileUiStandardFilter`). The phone keeps those filters natively and applies them to its next
 * launch, so it launches no other build it still holds, whatever its creation time, and a phone
 * told "standard" runs no custom build again whatever that build's JavaScript does.
 * `rollBackToEmbedded` alone could not do this: with the Home's URL set, expo-updates has no
 * embedded update to roll back to.
 */
export function answerExpoUpdatesRequest(
  request: ExpoUpdatesRequest,
  build: PreparedMobileUiBuild | null,
  now: () => Date = () => new Date(),
): ExpoUpdatesResponse {
  const manifest = applicableManifest(request, build);
  if (manifest) {
    const filters = `${mobileUiBuildFilterKey}="${manifest.id}"`;
    return request.currentUpdateId === manifest.id
      ? multipart({ name: "directive", body: { type: "noUpdateAvailable" } }, filters)
      : multipart({ name: "manifest", body: manifest }, filters);
  }
  if (request.currentUpdateId !== null && request.currentUpdateId === request.embeddedUpdateId)
    return multipart(
      { name: "directive", body: { type: "noUpdateAvailable" } },
      mobileUiStandardFilter,
    );
  return multipart(
    {
      name: "directive",
      body: { type: "rollBackToEmbedded", parameters: { commitTime: now().toISOString() } },
    },
    mobileUiStandardFilter,
  );
}

/** The manifest a phone should run, or undefined when the standard interface applies to it. */
export function applicableManifest(
  phone: MobileUiPhone,
  build: PreparedMobileUiBuild | null,
): ExpoManifest | undefined {
  const manifest = build?.manifests[phone.platform];
  return manifest?.runtimeVersion === phone.runtimeVersion ? manifest : undefined;
}

export function refuseExpoUpdatesRequest(status: 400 | 406, message: string): ExpoUpdatesResponse {
  return {
    status,
    headers: {
      ...protocolHeaders(),
      "content-type": "application/json; charset=utf-8",
    },
    body: Buffer.from(JSON.stringify({ error: { message } })),
  };
}

function protocolHeaders(): Record<string, string> {
  return {
    "expo-protocol-version": "1",
    "expo-sfv-version": "0",
    "cache-control": "private, max-age=0",
  };
}

function multipart(
  part: { readonly name: "manifest" | "directive"; readonly body: unknown },
  filters: string,
): ExpoUpdatesResponse {
  const boundary = `opensteer-${randomBytes(12).toString("hex")}`;
  const body = Buffer.from(
    [
      `--${boundary}`,
      `content-disposition: form-data; name="${part.name}"`,
      "content-type: application/json; charset=utf-8",
      "",
      JSON.stringify(part.body),
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  );
  return {
    status: 200,
    headers: {
      ...protocolHeaders(),
      "expo-manifest-filters": filters,
      "content-type": `multipart/mixed; boundary=${boundary}`,
    },
    body,
  };
}

/** sha256 of a buffer as the store records it, for tests and adapters. */
export function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
