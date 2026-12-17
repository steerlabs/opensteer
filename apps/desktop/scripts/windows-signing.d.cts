/** A file's Authenticode signature as `Get-AuthenticodeSignature` reports it. */
export interface AuthenticodeSignature {
  readonly path: string;
  /** `Valid`, `NotSigned`, `HashMismatch`, `NotTrusted`, `UnknownError`, ... */
  readonly status: string;
  /** Raw WinVerifyTrust HRESULT formatted as `0xXXXXXXXX`, when read via Win32 WinVerifyTrust. */
  readonly hresult?: string | null;
  /** `Authenticode`, `Catalog`, `None` as reported by PowerShell 5.1. */
  readonly signatureType: string;
  readonly subject: string | null;
  readonly issuer: string | null;
  /** Whether the signature carries a valid timestamp countersignature. */
  readonly timestamped: boolean;
  /** Countersigner `CRYPT_PROVIDER_SGNR.dwError` formatted as `0xXXXXXXXX`, when present. */
  readonly timestampError?: string | null;
  /** The signer certificate's enhanced key usage OIDs. */
  readonly ekus: readonly string[];
}

export interface AuthenticodePolicy {
  /** A full distinguished name, bare common name, or non-empty list of accepted publishers. */
  readonly expectedPublisher?: string | readonly string[];
  /** Defaults to true. */
  readonly requireCodeSigningEku?: boolean;
  /** Defaults to true; rejects Windows OS catalog-only signatures that do not travel with the PE. */
  readonly requireEmbeddedSignature?: boolean;
  /** Defaults to true. */
  readonly requireTimestamp?: boolean;
}

export interface WindowsSignatureSpec {
  readonly file: string;
  readonly expectedPublisher?: string | readonly string[];
}

export interface WindowsRuntimeProgramPartition {
  readonly releaseSigned: readonly string[];
  readonly upstream: readonly {
    readonly path: string;
    readonly expectedPublishers: readonly string[];
  }[];
}

export interface WindowsPackageSignatureSummary {
  readonly identities: readonly string[];
  readonly releaseCount: number;
  readonly upstreamCount: number;
}

export interface WindowsSignatureVerification extends AuthenticodePolicy {
  /** Defaults to `process.env`; its `OPENSTEER_WINDOWS_PUBLISHER_NAME` is the default publisher. */
  readonly env?: NodeJS.ProcessEnv;
  /** Reads the signatures, one per file in order; PowerShell's `Get-AuthenticodeSignature` by default. */
  readonly read?: (
    files: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => readonly AuthenticodeSignature[];
}

export interface WindowsPackageSignatureVerification extends Omit<
  WindowsSignatureVerification,
  "expectedPublisher"
> {
  /** Release publisher DN or bare CN (`OPENSTEER_WINDOWS_PUBLISHER_NAME` by default). */
  readonly expectedPublisher?: string;
  /**
   * When true, allowlisted upstream paths also accept the Desktop release identity (used by
   * `launch-tooling` from `main` HEAD when promoting an older Insider build). Defaults to false.
   */
  readonly allowReleaseIdentityForUpstream?: boolean;
}

export type WindowsSigningProvider = "azure" | "command" | "pfx";
export type AzureSignerMode = "trusted-signing" | "pinned-jar";

/** The canonical subject DN of a valid, timestamped code signing signature. */
export function authenticodeIdentity(file: string, env?: NodeJS.ProcessEnv): string;
export function azureSignerMode(env?: NodeJS.ProcessEnv): AzureSignerMode;
/** The batches of at most 80 programs each Azure Artifact Signing call signs. */
export function azureSigningBatches<T>(files: readonly T[]): readonly (readonly T[])[];
export function ensurePinnedJsignJar(options?: {
  readonly url?: string;
  readonly expectedSha256?: string;
  readonly jarPath?: string;
  readonly fetch?: typeof fetch;
}): Promise<string>;
export function fetchAzureSigningAccessToken(
  env?: NodeJS.ProcessEnv,
  options?: { readonly fetch?: typeof fetch },
): Promise<string>;
export function pinnedJarChildEnvironment(
  env: NodeJS.ProcessEnv,
  accessToken: string,
): Record<string, string>;
export function signAzurePinnedJarBatch(
  files: readonly string[],
  env?: NodeJS.ProcessEnv,
  options?: {
    readonly url?: string;
    readonly expectedSha256?: string;
    readonly jarPath?: string;
    readonly javaPath?: string;
    readonly fetch?: typeof fetch;
    readonly fetchToken?: (env: NodeJS.ProcessEnv) => Promise<string>;
    readonly retryDelays?: readonly number[];
    readonly run?: (
      executable: string,
      args: readonly string[],
      env: Record<string, string>,
      options: { readonly timeout: number },
    ) => Promise<{
      readonly ok: boolean;
      readonly reason: string;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut: boolean;
    }>;
  },
): Promise<void>;
export function authenticodeSignerIdentity(
  signature: AuthenticodeSignature | undefined,
  file: string,
  policy?: AuthenticodePolicy,
): string;
export function parseDistinguishedName(value: string): Map<string, string>;
export function partitionWindowsRuntimePrograms(
  programs: readonly string[],
): WindowsRuntimeProgramPartition;
export function personalRuntimeUpstreamPublishers(
  runtimeRelativePath: string,
): readonly string[] | undefined;
export function readAuthenticodeSignatures(
  files: readonly string[],
  env?: NodeJS.ProcessEnv,
): readonly AuthenticodeSignature[];
export interface AzureOidcRefreshOptions {
  /** Bypass the in-process cooldown and always mint a fresh federated token. */
  readonly force?: boolean;
  readonly now?: () => number;
  readonly run?: (
    script: string,
    env: NodeJS.ProcessEnv,
    options: { readonly timeout: number },
  ) => Promise<{
    readonly ok: boolean;
    readonly reason: string;
    readonly stdout: string;
    readonly stderr: string;
    readonly timedOut: boolean;
  }>;
}

/** Signs the Azure CLI in with a fresh GitHub OIDC token; false outside GitHub Actions' OIDC or within the cooldown. */
export function refreshAzureOidcLogin(
  env?: NodeJS.ProcessEnv,
  options?: AzureOidcRefreshOptions,
): Promise<boolean>;
export function resetAzureOidcRefreshCache(): void;
export function signWindowsProgram(file: string, env?: NodeJS.ProcessEnv): Promise<void>;
export function signWindowsPrograms(
  files: readonly string[],
  env?: NodeJS.ProcessEnv,
): Promise<void>;
export function transientAzureFailure(message: string): boolean;
export function verifyCloudflaredSignature(
  file: string,
  env?: NodeJS.ProcessEnv,
  options?: Pick<WindowsSignatureVerification, "read">,
): string;
export function verifyWindowsPackageSignatures(
  rootDirectory: string,
  files: readonly string[],
  options?: WindowsPackageSignatureVerification,
): WindowsPackageSignatureSummary;
export function verifyWindowsSignatureSpecs(
  specs: readonly WindowsSignatureSpec[],
  options?: Omit<WindowsSignatureVerification, "expectedPublisher">,
): readonly string[];
/** Each file's signer identity, in order. */
export function verifyWindowsSignatures(
  files: readonly string[],
  options?: WindowsSignatureVerification,
): readonly string[];
export function verifyWindowsUpstreamSignatures(
  rootDirectory: string,
  files: readonly string[],
  options?: Omit<WindowsSignatureVerification, "expectedPublisher">,
): WindowsPackageSignatureSummary;
export function windowsPowerShellEnvironment(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export function windowsPowerShellPath(env?: NodeJS.ProcessEnv): string;
export function windowsSignedPrograms(
  manifest: {
    readonly entrypoints?: Readonly<Record<string, string>>;
    readonly files: readonly { readonly path: string; readonly mode?: string }[];
    readonly harnesses?: Readonly<Record<string, string>>;
    readonly legacyPostgres?: { readonly postgres: string };
  },
  harnessModes?: Readonly<Record<string, string>>,
): readonly string[];
export function windowsSigningProvider(env?: NodeJS.ProcessEnv): WindowsSigningProvider;
export function windowsUpstreamPublishers(appRelativePath: string): readonly string[] | undefined;
export const windowsVcRuntimeLibraries: readonly string[];
