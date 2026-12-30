/**
 * Whose plan a sign-in is to, by the names setup offers plans under. `other` is every maker without
 * a name here, so an engine added later is never a way around the setting.
 */
export const aiPlanMakers = [
  "claude",
  "chatgpt",
  "cursor",
  "copilot",
  "grok",
  "gemini",
  "meta",
  "kimi",
  "other",
] as const;
export type AiPlanMaker = (typeof aiPlanMakers)[number];

/** By engine, or by engine and source where one engine signs in to several makers. */
const makers: Readonly<Record<string, AiPlanMaker>> = {
  antigravity: "gemini",
  claude: "claude",
  codex: "chatgpt",
  copilot: "copilot",
  cursor: "cursor",
  grok: "grok",
  muse: "meta",
  "pi/github-copilot": "copilot",
  "pi/kimi-coding": "kimi",
  "pi/openai-codex": "chatgpt",
  "pi/xai": "grok",
};

/** Opened in a browser as a plan's sign-in is, and billed by use as a key is. */
const billedByUse: ReadonlySet<string> = new Set(["claude-console"]);

/** What a person reads where their plan's sign-in is off. */
export const planSignInOff =
  "Signing in with your own plan isn’t available on this computer yet. You can use an API key.";

/**
 * Whether this is a sign-in with the person's own plan at one of `off`. A key they paste, or the
 * settings of a model server on the computer, never is.
 */
export function planSignInIsOff(
  off: readonly string[],
  account: { readonly driverKind: string; readonly sourceId: string | null },
  method: { readonly kind: string; readonly methodId: string },
): boolean {
  if (method.kind !== "browser-code" && method.kind !== "device-code") return false;
  if (billedByUse.has(method.methodId)) return false;
  const maker =
    makers[`${account.driverKind}/${account.sourceId}`] ?? makers[account.driverKind] ?? "other";
  return off.includes(maker);
}
