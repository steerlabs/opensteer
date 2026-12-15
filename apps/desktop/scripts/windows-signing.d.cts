export function authenticodeIdentity(file: string, env?: NodeJS.ProcessEnv): string;
export function signWindowsProgram(file: string, env?: NodeJS.ProcessEnv): Promise<void>;
export function windowsSignedPrograms(manifest: {
  readonly files: readonly { readonly path: string; readonly mode: string }[];
}): readonly string[];
