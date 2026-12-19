import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { safeMessage } from "@opensteer/shared/safeMessage";

const executeFile = promisify(execFile);

const probeTimeoutMs = 10_000;
const probeOutputMaxBytes = 4 * 1_024;

/**
 * Whether macOS lets the process running this computer's Opensteer Runner open
 * protected data.
 *
 * The helper answers rather than this process, because macOS attributes the
 * permission to the responsible process or app and the only way to read it is
 * to attempt a gated open from that process tree. Exactly two answers are
 * admitted: anything else is a broken helper, and guessing from it would put a
 * fabricated fact on the machine's descriptor.
 */
export async function probeFullDiskAccess(helperBinary: string): Promise<boolean> {
  let stdout: string;
  try {
    const result = await executeFile(helperBinary, ["full-disk-access"], {
      encoding: "utf8",
      maxBuffer: probeOutputMaxBytes,
      timeout: probeTimeoutMs,
    });
    stdout = result.stdout;
  } catch (error) {
    throw new Error(
      `The native filesystem helper could not probe macOS Full Disk Access: ${failure(error)}`,
    );
  }
  const answer = stdout.trim();
  if (answer === "granted") return true;
  if (answer === "denied") return false;
  throw new Error(
    `The native filesystem helper gave an unrecognized macOS Full Disk Access answer: ${answer.slice(0, 200)}`,
  );
}

function failure(error: unknown): string {
  if (error && typeof error === "object" && "stderr" in error) {
    const stderr = (error as { readonly stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim()) return stderr.trim().slice(0, 500);
  }
  return safeMessage(error, {
    fallback: "the helper did not say why",
    maximumLength: 500,
    singleLine: true,
  });
}
