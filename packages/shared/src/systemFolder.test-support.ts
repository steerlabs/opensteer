import { rootOnly, type SystemFolderPlace } from "./systemFolderTrust.js";

/**
 * An installed System folder in a temporary directory. Only the owner is simulated: this user
 * plays root, and the mode still decides.
 */
export function systemFolderAt(directory: string): SystemFolderPlace {
  const rule: SystemFolderPlace["rule"] = (info) =>
    rootOnly({ uid: 0n, mode: info.mode, isSymbolicLink: () => info.isSymbolicLink() });
  return {
    directory: async () => directory,
    access: async (_parent, folder) => ({ controlled: rule(folder.info), strangers: false }),
    rule,
  };
}
