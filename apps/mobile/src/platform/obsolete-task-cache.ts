import { DeploymentIdSchema } from "@opensteer/core";
import { Directory, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";

/** Retire the old sidebar cache after first paint. Its device keys can outlive the files. */
export async function dropObsoleteTaskCache(storeName: string): Promise<void> {
  for (const [root, name] of [
    [Paths.cache, "saved-views"],
    [Paths.document, "saved-view-denials"],
  ] as const) {
    try {
      const directory = new Directory(root, storeName, name);
      if (directory.exists) directory.delete();
    } catch {
      // A filesystem failure must not prevent key deletion.
    }
  }
  const prefix = `${storeName}.saved-view`;
  const options = {
    keychainService: `${storeName}.saved-views`,
    keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    requireAuthentication: false,
  };
  try {
    const index = await SecureStore.getItemAsync(`${prefix}.owners`, options);
    if (index === null) return;
    const owners = DeploymentIdSchema.array().parse(JSON.parse(index));
    await Promise.all(owners.map((id) => SecureStore.deleteItemAsync(`${prefix}.${id}`, options)));
    await SecureStore.deleteItemAsync(`${prefix}.owners`, options);
  } catch {
    // Keep the owner index for another attempt on the next launch.
  }
}
