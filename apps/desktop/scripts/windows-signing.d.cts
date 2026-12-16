/** A file's Authenticode signature as `Get-AuthenticodeSignature` reports it. */
export interface AuthenticodeSignature {
  readonly path: string;
  /** `Valid`, `NotSigned`, `HashMismatch`, `NotTrusted`, `UnknownError`, ... */
  readonly status: string;
  readonly subject: string | null;
  readonly issuer: string | null;
  /** Whether the signature carries a timestamp countersignature. */
  readonly timestamped: boolean;
  /** The signer certificate's enhanced key usage OIDs. */
  readonly ekus: readonly string[];
}

export interface AuthenticodePolicy {
  /** A full distinguished name, every part of which must match, or a bare common name. */
  readonly expectedPublisher?: string;
  /** Defaults to true. */
  readonly requireCodeSigningEku?: boolean;
  /** Defaults to true. */
  readonly requireTimestamp?: boolean;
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

export type WindowsSigningProvider = "azure" | "command" | "pfx";

/** The canonical subject DN of a valid, timestamped code signing signature. */
export function authenticodeIdentity(file: string, env?: NodeJS.ProcessEnv): string;
/** The batches of at most 80 programs each Azure Artifact Signing call signs. */
export function azureSigningBatches<T>(files: readonly T[]): readonly (readonly T[])[];
export function authenticodeSignerIdentity(
  signature: AuthenticodeSignature | undefined,
  file: string,
  policy?: AuthenticodePolicy,
): string;
export function parseDistinguishedName(value: string): Map<string, string>;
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
/** Each file's signer identity, in order. */
export function verifyWindowsSignatures(
  files: readonly string[],
  options?: WindowsSignatureVerification,
): readonly string[];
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
