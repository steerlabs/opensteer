import type { HostClient } from "@opensteer/client/host";
import { useActingTabCount, useTabStrip, useTabsSyncing } from "@opensteer/client/react";

/** What a glance at Tabs says: how many are open, and in how many an agent is acting. */
export interface TabsGlance {
  /** Null before the first list arrives, when no count is a claim worth making. */
  readonly open: number | null;
  readonly working: number;
}

/** Tabs at a glance, for any control that opens Tabs and says what is there. */
export function useTabsGlance(hostClient: HostClient): TabsGlance {
  const open = useTabStrip(hostClient).ordered.length;
  const syncing = useTabsSyncing(hostClient) && open === 0;
  return { open: syncing ? null : open, working: useActingTabCount(hostClient) };
}

/** "Tabs, 3 open, 1 with agents working": the name of a control that opens Tabs. */
export function tabsGlanceLabel(glance: TabsGlance | null): string {
  if (glance === null) return "Tabs";
  return [
    glance.open === null ? "Tabs" : `Tabs, ${glance.open} open`,
    ...(glance.working === 0 ? [] : [`${glance.working} with agents working`]),
  ].join(", ");
}
