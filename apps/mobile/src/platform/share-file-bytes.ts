import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import * as Sharing from "expo-sharing";

/** The most of a name the Home and the phone can both store, in bytes. */
const nameMaxBytes = 255;

/** Shorten between characters and keep the extension so the receiving app can open it. */
export function fitFileName(name: string): string {
  const bytes = (text: string) => new TextEncoder().encode(text).byteLength;
  if (bytes(name) > nameMaxBytes) {
    const extension = /\.[^.\s]{1,16}$/u.exec(name)?.[0] ?? "";
    let room = nameMaxBytes - bytes(extension);
    let stem = "";
    for (const character of name) {
      room -= bytes(character);
      if (room < 0) break;
      stem += character;
    }
    name = `${stem.trim()}${extension}`;
  }
  return /^\.{0,2}$/u.test(name) ? "" : name;
}

/** Bytes handed to the share sheet through a private copy that is erased once it returns. */
export async function shareFileBytes(
  bytes: Uint8Array,
  name: string,
  mediaType: string,
  signal?: AbortSignal,
): Promise<void> {
  await shareFileParts(
    name,
    mediaType,
    async (write) => {
      await write(bytes, 0);
      return { status: "ok" };
    },
    signal,
  );
}

/** Each attempt owns a new cache file. A failed read never opens the share sheet. */
export async function shareFileParts<Result extends { readonly status: string }>(
  name: string,
  mediaType: string,
  fill: (write: (bytes: Uint8Array, offset: number) => Promise<void>) => Promise<Result>,
  signal?: AbortSignal,
): Promise<Result> {
  const safeName = fitFileName(name.trim().replace(/[\\/\p{Cc}]/gu, "_")) || "attachment";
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
    const result = await fill(async (bytes, offset) => {
      signal?.throwIfAborted();
      await file.write(bytes, { append: offset > 0 });
      signal?.throwIfAborted();
      if (file.size !== offset + bytes.byteLength) throw new Error("The file copy is incomplete.");
    });
    signal?.throwIfAborted();
    if (result.status === "ok")
      await Sharing.shareAsync(file.uri, { mimeType: mediaType || "application/octet-stream" });
    return result;
  } finally {
    signal?.removeEventListener("abort", cleanup);
    cleanup();
  }
}
