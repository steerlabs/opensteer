import type { TriggerListCursor, TriggerSummary } from "@opensteer/triggers/models";
import type { HostClient } from "./client.js";
import { unwrapRpcResult } from "./rpc-result.js";

/** The Home bounds each reply. Group and count only after reading the entire list. */
export async function listAutomations(
  client: Pick<HostClient, "rpc">,
  anchorThreadId?: string,
  signal?: AbortSignal,
): Promise<readonly TriggerSummary[]> {
  const all = new Map<string, TriggerSummary>();
  let after: TriggerListCursor | undefined;
  do {
    const page = unwrapRpcResult(
      await client.rpc["triggers.list"](
        {
          ...(anchorThreadId ? { anchorThreadId } : {}),
          ...(after ? { after } : {}),
        },
        signal ? { signal } : undefined,
      ),
    );
    for (const trigger of page.triggers) all.set(trigger.id, trigger);
    after = page.next;
  } while (after);
  return [...all.values()];
}
