/**
 * What kind of device a browser runs on, from its client hint where it sends one and its user
 * agent otherwise. Pages use it only for words and for which download or store to put first;
 * nothing a browser says about itself decides what it may do.
 */
export type BrowserPlatform = "android" | "ipad" | "iphone" | "linux" | "mac" | "other" | "windows";

export function browserPlatform(headers: {
  readonly "sec-ch-ua-platform"?: string | readonly string[] | undefined;
  readonly "user-agent"?: string | readonly string[] | undefined;
}): BrowserPlatform {
  const agent = first(headers["user-agent"]) ?? "";
  // iPadOS asks for desktop pages with a Mac's user agent; only the iPhone and an iPad in
  // mobile mode say so.
  if (/\biPhone\b|\biPod\b/u.test(agent)) return "iphone";
  if (/\biPad\b/u.test(agent)) return "ipad";
  const hint = first(headers["sec-ch-ua-platform"])?.replaceAll('"', "").trim().toLowerCase();
  if (hint === "android" || /\bAndroid\b/u.test(agent)) return "android";
  if (hint === "macos" || (!hint && /\bMacintosh\b/u.test(agent))) return "mac";
  if (hint === "windows" || (!hint && /\bWindows\b/u.test(agent))) return "windows";
  if (hint === "linux" || hint === "chrome os" || (!hint && /\bLinux\b|\bCrOS\b/u.test(agent)))
    return "linux";
  return "other";
}

/** A phone or tablet: it can't run agents, so it's sent to a computer or the app. */
export function isHandheld(platform: BrowserPlatform): boolean {
  return platform === "android" || platform === "ipad" || platform === "iphone";
}

/** The device in a sentence ("Opensteer on this Mac"), never a Mac when it isn't one. */
export function deviceWord(platform: BrowserPlatform): string {
  return {
    android: "phone",
    ipad: "iPad",
    iphone: "iPhone",
    linux: "computer",
    mac: "Mac",
    other: "computer",
    windows: "PC",
  }[platform];
}

function first(value: string | readonly string[] | undefined): string | undefined {
  return typeof value === "string" ? value : value?.[0];
}
