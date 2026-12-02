import type { BrowserPagePolicyConfig } from "@opensteer/browser-runtime-core/page-policy";

const bindingNamePattern = /^b_[a-f0-9]{64}$/u;
const replyNamePattern = /^r_[a-f0-9]{64}$/u;

/** Validates wake-seed sessionStorage tuples without pulling zod into every frame preload. */
export function parseWakeSeedItems(value: unknown): [string, string][] | null {
  if (!Array.isArray(value)) return null;
  const items: [string, string][] = [];
  for (const entry of value) {
    if (
      !Array.isArray(entry) ||
      entry.length !== 2 ||
      typeof entry[0] !== "string" ||
      typeof entry[1] !== "string"
    ) {
      return null;
    }
    items.push([entry[0], entry[1]]);
  }
  return items;
}

/** Validates `--opensteer-passkey-provider` JSON config without pulling zod into frame preloads. */
export function parsePasskeyProviderConfig(raw: string): BrowserPagePolicyConfig | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (
    typeof record.bindingName !== "string" ||
    !bindingNamePattern.test(record.bindingName) ||
    typeof record.replyName !== "string" ||
    !replyNamePattern.test(record.replyName)
  ) {
    return null;
  }
  return {
    bindingName: record.bindingName,
    replyName: record.replyName,
  };
}

export function seedSessionStorage(items: readonly (readonly [string, string])[]): void {
  for (const [key, value] of items) {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      /* Storage can be denied. */
    }
  }
}
