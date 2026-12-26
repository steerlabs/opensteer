import { useEffect, useState } from "react";
import type { HostClient } from "../host/client.js";
import { openTaskPreview, type TaskPreviewLink } from "../host/task-preview.js";
import { useHostSelector } from "./use-host-snapshot.js";

/** Only a mounted view holds a one-use entry. A late answer closes its own view too. */
export function useTaskPreview(client: HostClient, target: TaskPreviewLink) {
  const session = useHostSelector(client, (snapshot) => snapshot.sessionId);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{
    target: TaskPreviewLink;
    session: typeof session;
    attempt: number;
    url: string | null;
  } | null>(null);
  useEffect(() => {
    let disposed = false;
    let close: (() => void) | undefined;
    void openTaskPreview(client.rpc, target).then(
      (view) => {
        if (disposed) return view.close();
        close = view.close;
        setResult({ target, session, attempt, url: view.url });
      },
      () => {
        if (!disposed) setResult({ target, session, attempt, url: null });
      },
    );
    return () => {
      disposed = true;
      close?.();
    };
  }, [client, target, session, attempt]);
  return {
    url:
      result?.target === target && result.session === session && result.attempt === attempt
        ? result.url
        : undefined,
    retry: () => setAttempt((v) => v + 1),
  };
}
