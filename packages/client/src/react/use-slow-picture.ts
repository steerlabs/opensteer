import { useEffect, useState } from "react";

const slowPictureMs = 25_000;

/**
 * Whether a tab's picture has been waited for long enough to say so. It changes only words: the
 * viewer keeps its subscription and input, and shows a frame whenever one arrives.
 */
export function useSlowPicture(waiting: boolean, tabId: string): boolean {
  const [slowTab, setSlowTab] = useState<string | null>(null);
  useEffect(() => {
    if (!waiting) return;
    const timer = setTimeout(() => setSlowTab(tabId), slowPictureMs);
    return () => {
      clearTimeout(timer);
      setSlowTab(null);
    };
  }, [tabId, waiting]);
  return waiting && slowTab === tabId;
}
