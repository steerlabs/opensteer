import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);
const said = async (program: string, ...args: string[]) =>
  (await execute(program, args, { timeout: 5_000 })).stdout;

/**
 * Whether macOS marks a network interface as expensive, as on a phone's hotspot, or as constrained,
 * as in Low Data Mode, by what `ifconfig -v` says of it.
 */
export function interfaceToSpare(description: string): boolean {
  return /^\s*[ex]flags=\w+<(?:[^>]*,)?(?:EXPENSIVE|(?:ULTRA_)?CONSTRAINED)[,>]/mu.test(
    description,
  );
}

export type CopyPause = "battery" | "network";

/** Wait if the default route is unknown. An explicit move can still go ahead. */
export async function macCopyPause(read = said): Promise<CopyPause | null> {
  try {
    const power = await read("/usr/bin/pmset", "-g", "batt");
    if (power.includes("'Battery Power'")) return "battery";
    const route = await read("/sbin/route", "-n", "get", "default");
    const name = /^\s*interface: (\S+)$/mu.exec(route)?.[1];
    if (!name || interfaceToSpare(await read("/sbin/ifconfig", "-v", name))) return "network";
    return null;
  } catch {
    return "network";
  }
}

/** Check once for both receivers and the progress loop, not once per part. */
export function copyPauseMonitor(): () => Promise<CopyPause | null> {
  let last: { at: number; result: Promise<CopyPause | null> } | undefined;
  return () => {
    if (process.platform !== "darwin") return Promise.resolve(null);
    const now = Date.now();
    if (!last || now < last.at || now - last.at >= 5000) last = { at: now, result: macCopyPause() };
    return last.result;
  };
}
