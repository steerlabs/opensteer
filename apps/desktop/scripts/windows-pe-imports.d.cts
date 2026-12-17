export const PE_MACHINE_AMD64: 0x8664;
export const PE_MACHINE_ARM64: 0xaa64;

export interface PeImports {
  readonly machine: number;
  /** Lowercased, deduplicated static DLL imports from PE directory 1, in table order. */
  readonly imports: readonly string[];
  /** Lowercased, deduplicated delay-load DLL imports from PE directory 13, in table order. */
  readonly delayImports: readonly string[];
}

export interface ParsePeImportsOptions {
  readonly expectedMachine?: number;
  readonly file?: string;
}

export function parsePeImports(
  bytes: Buffer | Uint8Array,
  options?: ParsePeImportsOptions,
): PeImports;

export function readPeImports(filePath: string, options?: ParsePeImportsOptions): PeImports;
