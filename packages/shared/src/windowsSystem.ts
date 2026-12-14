import path from "node:path";

type Environment = Readonly<Record<string, string | undefined>>;

const defaultWindowsDirectory = "C:\\Windows";

/**
 * The Windows directory the environment names (`SystemRoot`, else `windir`), matched without
 * regard to case as Windows does; `C:\Windows` when it names no absolute one.
 */
export function windowsSystemRoot(env: Environment): string {
  for (const name of ["SYSTEMROOT", "WINDIR"]) {
    const value = Object.entries(env)
      .find(([key]) => key.toUpperCase() === name)?.[1]
      ?.trim();
    if (value && path.win32.isAbsolute(value)) return value;
  }
  return defaultWindowsDirectory;
}

/** A Windows system tool by absolute path, independent of PATH and the working directory. */
export function windowsSystem32Path(env: Environment, ...segments: readonly string[]): string {
  return path.win32.join(windowsSystemRoot(env), "System32", ...segments);
}

/** Windows PowerShell 5.1, which every supported Windows has, by absolute path. */
export function windowsPowerShellPath(env: Environment): string {
  return windowsSystem32Path(env, "WindowsPowerShell", "v1.0", "powershell.exe");
}
