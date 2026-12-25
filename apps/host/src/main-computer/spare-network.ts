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

/** Whether this Mac's way to the internet is one to spare. Never where nobody can say. */
export async function onNetworkToSpare(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  try {
    const route = await said("/sbin/route", "-n", "get", "default");
    const name = /^\s*interface: (\S+)$/mu.exec(route)?.[1];
    return name !== undefined && interfaceToSpare(await said("/sbin/ifconfig", "-v", name));
  } catch {
    return false;
  }
}
