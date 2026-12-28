import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";

/** Bytes handed to the share sheet through a private copy that is erased once it returns. */
export async function shareFileBytes(
  bytes: Uint8Array,
  name: string,
  mediaType: string,
  signal?: AbortSignal,
): Promise<void> {
  const safeName =
    name
      .trim()
      .replace(/[\\/\p{Cc}]/gu, "_")
      .slice(0, 160)
      .trim()
      .replace(/^\.{1,2}$/u, "") || "attachment";
  const directory = new Directory(Paths.cache, randomUUID());
  const file = new File(directory, safeName);
  const cleanup = () => {
    try {
      if (file.exists) file.delete();
    } catch {
      // The OS may already have evicted this cache entry.
    }
    try {
      if (directory.exists) directory.delete();
    } catch {
      // The OS may already have evicted this cache entry.
    }
  };
  signal?.throwIfAborted();
  signal?.addEventListener("abort", cleanup, { once: true });
  try {
    directory.create({ intermediates: true });
    await file.write(bytes);
    signal?.throwIfAborted();
    await Sharing.shareAsync(file.uri, { mimeType: mediaType || "application/octet-stream" });
  } finally {
    signal?.removeEventListener("abort", cleanup);
    cleanup();
  }
}
