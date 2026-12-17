/**
 * The one table of words for what kind of Home a row is, read by the Opensteer website's
 * portal, the desktop and the phone, so a Home is called the same thing everywhere. A Home is
 * described by where it lives and who owns it; the row's title is always the Home's own name.
 *
 * - `this-mac`: the computer this app runs on hosts it (desktop only).
 * - `mac`: a person's own computer elsewhere. It may not be a Mac, so it is not called one.
 * - `cloud`: an Opensteer Cloud Computer.
 * - `server`: a Linux server of the person's own.
 * - `unknown`: not known yet. It says no kind rather than a wrong one.
 */
export type HomeKindWord = "this-mac" | "mac" | "cloud" | "server" | "unknown";

export const homeKindCopy = {
  "this-mac": "This computer",
  mac: "Computer",
  cloud: "Cloud Computer",
  server: "Server",
  unknown: "",
} as const satisfies Record<HomeKindWord, string>;

export function homeKindWords(kind: HomeKindWord): { readonly label: string } {
  return { label: homeKindCopy[kind] };
}
