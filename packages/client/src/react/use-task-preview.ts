import { taskPreviewWaiting } from "@opensteer/shared/appFrame";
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
    url?: string;
    heading?: string;
    status?: string;
  } | null>(null);
  useEffect(() => {
    let disposed = false;
    let close: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const open = () => {
      void openTaskPreview(client.rpc, target).then(
        (view) => {
          if (disposed) return view?.close();
          if (!view) {
            setResult({ target, session, attempt, ...taskPreviewWaiting });
            timer = setTimeout(open, 3000);
            return;
          }
          close = view.close;
          setResult({ target, session, attempt, url: view.url });
        },
        () => {
          if (!disposed)
            setResult({
              target,
              session,
              attempt,
              status:
                "Can’t open this task’s dev server. Check the task and its computer, then reload.",
            });
        },
      );
    };
    open();
    return () => {
      disposed = true;
      clearTimeout(timer);
      close?.();
    };
  }, [client, target, session, attempt]);
  const current =
    result?.target === target && result.session === session && result.attempt === attempt
      ? result
      : null;
  return {
    url: current?.url,
    heading: current?.heading,
    status: current?.status ?? "Opening dev server…",
    retry: () => setAttempt((v) => v + 1),
  };
}
