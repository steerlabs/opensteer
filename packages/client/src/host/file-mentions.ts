import type { FileSearchAnswer, FoundFile } from "@opensteer/protocol";
import { fileHref } from "@opensteer/shared/fileHref";
import { markdownLink } from "@opensteer/shared/markdownLinks";

/** A found file or folder as the message names it: its own name, linked to its path. */
export function fileMention({ kind, path }: FoundFile): string {
  const end = kind === "directory" ? "/" : "";
  // `./` keeps a name such as `Makefile` or `a:b.ts` readable as a path.
  return markdownLink(foundFileName(path) + end, fileHref({ path: `./${path}${end}` }));
}

export function foundFileName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The folder a found file is in, "" at the top. */
export function foundFileFolder(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

/** Why the files of a task's folder cannot be listed, for the line that stands in their place. */
export function fileSearchTrouble(
  status: Exclude<FileSearchAnswer["status"], "ok"> | "failed",
  computer: string | null,
): string {
  const name = computer ?? "That computer";
  switch (status) {
    case "asleep":
      return `${name} is asleep, so its files can’t be searched.`;
    case "offline":
      return `${name} is offline, so its files can’t be searched.`;
    case "update-required":
      return `Update Opensteer on ${computer ?? "that computer"} to mention its files.`;
    case "unavailable":
      return "This folder isn’t there yet.";
    case "failed":
      return "Its files couldn’t be searched.";
  }
}
