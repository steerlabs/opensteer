import { createContext, lazy, useCallback, useContext, useState } from "react";
import { TabStore, type HostSnapshot } from "@opensteer/client/host";

/**
 * What a transcript's turns and the trace inside them both read: whether the
 * transcript is live, whose it is, the person's tabs, and the disclosures a
 * reader opened. The transcript provides them; the trace draws from them.
 */

// Fetched with this module, not when a reply is first drawn: until it lands a
// reply shows its raw Markdown, and on a weak link that wait is what people see.
const markdownChunk = import("./markdown.js");
export const Markdown = lazy(() => markdownChunk);

/** Whether what is drawn is live: through an outage the work is still said, but no longer moves. */
export const TranscriptLive = createContext(true);

/**
 * The person's tabs, as links in the transcript open them. Each view that draws a tab reads it from
 * here itself (`useTabRead`), so a tab changing redraws the chips that draw it and nothing else.
 */
export type TranscriptTabSource = Pick<HostSnapshot, "tabs" | "browserProfiles">;
export const noTabs: TranscriptTabSource = { tabs: new TabStore(), browserProfiles: [] };
export const TranscriptBrowsers = createContext<TranscriptTabSource>(noTabs);

/** Whose transcript this is, which says who speaks in it and where its text is read from. */
export const Speakers = createContext<{
  /** A chat's work log, where its automations are lines (`noteAuthor`). */
  readonly log: boolean;
  readonly threadId: string | null;
}>({ log: false, threadId: null });

/** Persists disclosure open/closed state across virtualized row unmounts, keyed by stable id. */
export const TranscriptDisclosures = createContext<Map<string, boolean> | null>(null);

export function usePersistentDisclosure(
  key: string,
  defaultOpen = false,
): [boolean, (next: boolean) => void] {
  const store = useContext(TranscriptDisclosures);
  const [open, setOpenState] = useState<boolean>(() => store?.get(key) ?? defaultOpen);
  const setOpen = useCallback(
    (next: boolean) => {
      store?.set(key, next);
      setOpenState(next);
    },
    [key, store],
  );
  return [open, setOpen];
}
