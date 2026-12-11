import type { ThreadId } from "@opensteer/core";
import type { BrowserUsageCredit } from "./browser-service.js";

/**
 * Tasks whose browser usage changed have their summaries published again. A connected agent's
 * usage is in no task: what it is doing reaches the person through its live notice.
 */
export function announceBrowserUsage(
  realtime: { publishBrowserUsageChanged(threadIds: readonly ThreadId[]): void },
  credits: readonly BrowserUsageCredit[],
): void {
  const threadIds = new Set(
    credits.flatMap(({ owner }) => (owner.kind === "task" ? [owner.threadId] : [])),
  );
  if (threadIds.size) realtime.publishBrowserUsageChanged([...threadIds]);
}
