import type { NotificationView } from "@opensteer/core";
import {
  canGiveAgentAccess,
  type HostApiCommandInput,
  type HostApiCommandOutput,
} from "@opensteer/protocol";
import type { HostClient } from "./client.js";

interface PendingAccess {
  readonly connectionId: string | undefined;
  readonly earlier: ReadonlySet<string>;
  wait(): Promise<void>;
  finish(): void;
}

interface AccessHere {
  readonly ids: Set<string>;
  readonly pending: Set<PendingAccess>;
}

// Each window has its own client. Reloading it reads all the Home's outstanding notices again.
const clients = new WeakMap<HostClient["rpc"], AccessHere>();

export async function sendWithAccessNotice(
  client: HostClient,
  command: HostApiCommandInput,
  send: () => Promise<HostApiCommandOutput>,
): Promise<HostApiCommandOutput> {
  if (!canGiveAgentAccess(command)) return send();
  const here = clients.get(client.rpc) ?? {
    ids: new Set<string>(),
    pending: new Set<PendingAccess>(),
  };
  clients.set(client.rpc, here);
  const reply = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const earlier = new Set<string>(client.getSnapshot().agentAccessNotices?.map((row) => row.id));
  const pending: PendingAccess = {
    earlier,
    connectionId: command.type === "connection.update" ? command.connectionId : undefined,
    wait() {
      // Start once, at the first possible match. Refreshing the list cannot extend this wait.
      timer ??= setTimeout(pending.finish, 2_000);
      return reply.promise;
    },
    finish() {
      if (!here.pending.delete(pending)) return;
      if (timer !== undefined) clearTimeout(timer);
      earlier.clear();
      reply.resolve();
    },
  };
  here.pending.add(pending);
  try {
    const result = await send();
    if (
      clients.get(client.rpc) === here &&
      result.type === command.type &&
      "accessNoticeId" in result &&
      result.accessNoticeId
    )
      here.ids.add(result.accessNoticeId);
    return result;
  } finally {
    pending.finish();
  }
}

export function forgetAccessNotices(client: HostClient) {
  const here = clients.get(client.rpc);
  if (!here) return;
  clients.delete(client.rpc);
  here.ids.clear();
  for (const pending of here.pending) pending.finish();
}

/** A snapshot or alert can beat its reply. Only a new connection has no id to compare yet. */
export function shouldShowAccessNotice(
  client: HostClient,
  notice: Pick<NotificationView, "id" | "agentConnectionId">,
): boolean | Promise<boolean> {
  const here = clients.get(client.rpc);
  if (!here) return true;
  if (here.ids.has(notice.id)) return false;
  const replies = [...here.pending]
    .filter(
      ({ connectionId, earlier }) =>
        !earlier.has(notice.id) && (!connectionId || connectionId === notice.agentConnectionId),
    )
    .map((pending) => pending.wait());
  if (!replies.length) return true;
  return Promise.all(replies).then(
    () => clients.get(client.rpc) === here && !here.ids.has(notice.id),
  );
}
