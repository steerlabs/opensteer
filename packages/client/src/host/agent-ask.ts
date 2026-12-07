/**
 * The one way a person answers an agent's ask to use or do something: Allow, or Not now. Every
 * screen that asks "may the agent use/do this" (device capabilities, a Chrome sign-in for a site,
 * a saved password or card, a proposal, an approval in a task, the phone's sheets, the menu bar,
 * a notification) says these words; a different verb is kept only where the action is not a
 * permission.
 */
export const agentAskAnswers = {
  allow: "Allow",
  allowing: "Allowing…",
  notNow: "Not now",
  notNowBusy: "Sending…",
} as const;

/** The question for a site's Chrome sign-in: "Use your Chrome sign-in for amazon.com?" */
export function chromeSignInQuestion(site: string): string {
  return `Use your Chrome sign-in for ${site}?`;
}

/** The question for a capability on one device: "Let agents use Calendar on Tim's iPhone?" */
export function deviceUseQuestion(capability: string, device: string): string {
  return `Let agents use ${capability} on ${device}?`;
}
