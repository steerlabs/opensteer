import type { AgentGrantDraft } from "@opensteer/client/host";
import { useState, type ReactNode } from "react";
import { NativeSettingsPage } from "./native-settings-page.js";
import {
  agentGrantAppsShownAtOnce,
  agentGrantSheetDevice,
  agentGrantSheetSearches,
  agentGrantSheetSections,
  agentGrantSheetTitle,
  agentGrantView,
  type AgentGrantContext,
  type AgentGrantSheet,
} from "./agent-grant-sections.js";
import { agentWords } from "@opensteer/client/host";

/** What is on one device, as a sheet over consent or the agent's page. */
export function AgentGrantSheetPage(props: {
  readonly context: AgentGrantContext;
  readonly draft: AgentGrantDraft;
  readonly onChange: (draft: AgentGrantDraft) => void;
  readonly onClose: () => void;
  /** Null where the sheet is over a flow, which no page is pushed from. */
  readonly onOpenDevices: (() => void) | null;
  readonly sheet: AgentGrantSheet;
}): ReactNode {
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const device = agentGrantSheetDevice(props.sheet, agentGrantView(props.context, props.draft));
  const title = agentGrantSheetTitle(device);
  const apps = device?.apps?.rows?.length ?? 0;
  return (
    <NativeSettingsPage
      sheet={{ title, onClose: props.onClose }}
      // A device with more apps than it lists at once searches them, as Devices does.
      {...(agentGrantSheetSearches(device) && apps > agentGrantAppsShownAtOnce
        ? {
            search: {
              value: query,
              onChange: setQuery,
              prompt: agentWords("grant.apps.search", { count: apps }),
              title,
              returnsTo: title,
            },
          }
        : {})}
      sections={agentGrantSheetSections(props.sheet, {
        ...props.context,
        draft: props.draft,
        onChange: props.onChange,
        onOpenDevices: props.onOpenDevices,
        query,
        showAll,
        onShowAll: () => setShowAll(true),
      })}
    />
  );
}
