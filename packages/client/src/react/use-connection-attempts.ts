import { useScreenVisible } from "./screen-visible.js";
import { useEffect, useState } from "react";
import type { AgentConnectionAttempt } from "@opensteer/protocol";
import type { HostClient } from "../host/client.js";
import { readConnectionAttempts } from "../host/connected-agents.js";

/** How often Connect asks the Home which apps reached it without signing in. */
export const connectionAttemptsPollMs = 5_000;

/**
 * The failed MCP attempts since `since`, read every `connectionAttemptsPollMs` while `enabled`
 * (Connect is open and waiting). `null` until read; a Home that keeps none, or a read that
 * fails, leaves it as it was: nothing is ever said from a guess.
 */
export function useConnectionAttempts(
  client: Pick<HostClient, "rpc"> | null,
  enabled: boolean,
  since: Date,
): readonly AgentConnectionAttempt[] | null {
  const [attempts, setAttempts] = useState<{
    readonly key: string;
    readonly list: readonly AgentConnectionAttempt[];
  } | null>(null);
  const key = since.toISOString();
  const visible = useScreenVisible(enabled && client !== null);
  useEffect(() => {
    if (!client || !enabled || !visible) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = () => {
      void readConnectionAttempts(client, since, controller.signal)
        .then((list) => {
          if (!controller.signal.aborted) setAttempts({ key, list });
        })
        .catch(() => undefined)
        .finally(() => {
          if (!controller.signal.aborted) timer = setTimeout(read, connectionAttemptsPollMs);
        });
    };
    read();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
    // `since` is read through `key`: one poll per moment Connect opened.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, enabled, key, visible]);
  return attempts?.key === key ? attempts.list : null;
}
