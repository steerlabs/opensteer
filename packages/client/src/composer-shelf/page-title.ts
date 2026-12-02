import { getDomainWithoutSuffix } from "tldts";

/** An unread count a site puts ahead of its title: "(15) ", "(99+) ". */
const unreadCount = /^\(\s*\d+\+?\s*\)\s+/u;

/** How sites set their name after a page's: "Messaging | LinkedIn", "Docs — Notion". */
const siteSeparators = [" | ", " — ", " – ", " - ", " · ", " • "] as const;

/**
 * A page's title as a person reads it in a small piece: without the unread
 * count a site puts in front, and without the site's own name at the end when
 * the piece already names that site. "(15) Messaging | LinkedIn" on
 * linkedin.com reads "Messaging". The raw title stays what tooltips and
 * screen readers say; this is only what fits on the piece.
 *
 * A title that would come out empty stays as it was, and one with no words at
 * all falls back to the page's host.
 */
export function cleanPageTitle(title: string, url?: string | null): string {
  const raw = title.replace(/\s+/gu, " ").trim();
  const host = pageHost(url);
  let cleaned = raw.replace(unreadCount, "");
  if (host !== null) {
    let cut = -1;
    let width = 0;
    for (const separator of siteSeparators) {
      const at = cleaned.lastIndexOf(separator);
      if (at > cut) {
        cut = at;
        width = separator.length;
      }
    }
    if (cut > 0 && namesSite(cleaned.slice(cut + width), host)) cleaned = cleaned.slice(0, cut);
  }
  cleaned = cleaned.trim();
  return cleaned || raw || (host === null ? "" : displayHost(host));
}

/** The host a page's address names, or null for one that names none. */
export function pageHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const { hostname, protocol } = new URL(url);
    return (protocol === "http:" || protocol === "https:") && hostname
      ? hostname.toLowerCase()
      : null;
  } catch {
    return null;
  }
}

/** A host as a person says it: "www." tells them nothing. */
export function displayHost(host: string): string {
  return host.replace(/^www\./u, "");
}

/** Letters and digits only, lower case: "Stack Overflow" and "stackoverflow" alike. */
function letters(text: string): string {
  return text
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "");
}

/** Hosts whose product name differs from their registrable domain label. */
const hostBrands: Readonly<Record<string, string>> = {
  "aws.amazon.com": "aws",
  "mail.google.com": "gmail",
  "x.com": "x",
};

/** Whether the words after the last separator are the site's own name. */
function namesSite(suffix: string, host: string): boolean {
  const said = letters(suffix);
  const bare = displayHost(host);
  const brand = hostBrands[bare];
  if (brand !== undefined && said === brand) return true;
  if (said.length < 2) return false;
  const label = letters(getDomainWithoutSuffix(bare) ?? bare.split(".")[0] ?? "");
  return said === letters(bare) || (label.length >= 3 && said.includes(label));
}
