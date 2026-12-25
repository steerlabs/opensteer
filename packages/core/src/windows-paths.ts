/** What Windows takes for a device, whatever follows the first dot. */
const device = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(?:COM|LPT)[1-9¹²³])$/iu;

/**
 * The first of these relative paths that Windows cannot have on its disk beside the ones before:
 * because of a name in it, or because it is the one in `like` but for upper and lower case. Keep it
 * in sync with the native filesystem's validWindowsComponent.
 */
export function impossibleOnWindows(
  paths: readonly string[],
): { readonly path: string; readonly like?: string } | undefined {
  const names = new Map<string, string>();
  const leaves = new Set<string>();
  for (const path of paths) {
    leaves.add(path);
    let prefix = "";
    for (const part of path.split("/")) {
      if (
        part.length > 255 ||
        !part.isWellFormed() ||
        /[<>:"|?*]|[. ]$/u.test(part) ||
        [...part].some((c) => c.charCodeAt(0) < 32) ||
        device.test(part.split(".", 1)[0]!.replace(/ +$/u, ""))
      )
        return { path };
      prefix = prefix ? prefix + "/" + part : part;
      const key = prefix.toLowerCase();
      const like = names.get(key);
      if (like !== undefined && (like !== prefix || prefix === path || leaves.has(prefix)))
        return { path, like };
      names.set(key, prefix);
    }
  }
  return undefined;
}
