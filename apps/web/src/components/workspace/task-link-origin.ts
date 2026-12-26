import type { HostClient } from "@opensteer/client/host";

// A click in a reply is attributed to the person in saved tabs. Keep the conversation
// that opened this page locally for a later address typed into the very same tab.
const origins = new WeakMap<HostClient, Map<string, string>>();
export function rememberTaskLink(client: HostClient, tab: string, task: string | null) {
  const tabs = origins.get(client) ?? new Map<string, string>();
  tabs.delete(tab);
  if (task) {
    if (tabs.size >= 256) tabs.delete(tabs.keys().next().value!);
    tabs.set(tab, task);
    origins.set(client, tabs);
  }
}
export function taskLinkOrigin(client: HostClient, tab: string) {
  return origins.get(client)?.get(tab);
}
