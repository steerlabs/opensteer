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

// The snapshot can beat even the bounded wait for a matching command reply.
// Remove that one notice locally as soon as the reply identifies it.
const listeners = new WeakMap<HostClient["rpc"], Set<(id: string) => void>>();

// Only live tabs on this origin for this person and Home hear the decision.
// The channel carries an opaque correlation id and the exact notice id, never a grant or code.
export function accessNoticeScope(snapshot: ReturnType<HostClient["getSnapshot"]>) {
  const person = snapshot.user?.id;
  return person && snapshot.deploymentId
    ? "opensteer-access:" + JSON.stringify([snapshot.deploymentId, person])
    : null;
}

function noticeChannel(scope: string | null) {
  if (!scope || typeof window === "undefined" || typeof BroadcastChannel === "undefined")
    return null;
  try {
    return new BroadcastChannel(scope);
  } catch {
    return null;
  }
}

function remember(client: HostClient, here: AccessHere, id: string) {
  here.ids.add(id);
  for (const listener of listeners.get(client.rpc) ?? []) listener(id);
}

export function onLocalAccessNotice(client: HostClient, listener: (id: string) => void) {
  const here = listeners.get(client.rpc) ?? new Set<(id: string) => void>();
  listeners.set(client.rpc, here);
  here.add(listener);
  const scope = accessNoticeScope(client.getSnapshot());
  const channel = noticeChannel(scope);
  const waiting = new Map<string, PendingAccess>();
  if (channel)
    channel.onmessage = ({ data }) => {
      if (
        !data ||
        typeof data.key !== "string" ||
        accessNoticeScope(client.getSnapshot()) !== scope
      )
        return;
      const local = accessHere(client);
      if (data.type === "begin") {
        const pending = begin(client, local);
        waiting.set(data.key, pending);
        void pending.wait().then(() => waiting.delete(data.key));
      } else if (data.type === "end") {
        if (typeof data.notice === "string") remember(client, local, data.notice);
        waiting.get(data.key)?.finish();
      }
    };
  return () => {
    channel?.close();
    for (const pending of waiting.values()) pending.finish();
    here.delete(listener);
  };
}

function accessHere(client: HostClient) {
  const here = clients.get(client.rpc) ?? {
    ids: new Set<string>(),
    pending: new Set<PendingAccess>(),
  };
  clients.set(client.rpc, here);
  return here;
}

function begin(client: HostClient, here: AccessHere, connectionId?: string) {
  const reply = Promise.withResolvers<void>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const earlier = new Set<string>(client.getSnapshot().agentAccessNotices?.map((row) => row.id));
  const pending: PendingAccess = {
    earlier,
    connectionId,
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
  return pending;
}

export async function sendWithAccessNotice(
  client: HostClient,
  command: HostApiCommandInput,
  send: () => Promise<HostApiCommandOutput>,
): Promise<HostApiCommandOutput> {
  if (!canGiveAgentAccess(command)) return send();
  const here = accessHere(client);
  const pending = begin(
    client,
    here,
    command.type === "connection.update" ? command.connectionId : undefined,
  );
  const channel =
    command.type === "connection.authorize"
      ? noticeChannel(accessNoticeScope(client.getSnapshot()))
      : null;
  const key = channel ? Math.random().toString(36) : "";
  let notice: string | undefined;
  const post = (type: "begin" | "end") => {
    try {
      channel?.postMessage({ type, key, notice });
    } catch {
      // Without a channel, other tabs keep their notice.
    }
  };
  post("begin");
  try {
    const result = await send();
    if (
      clients.get(client.rpc) === here &&
      result.type === command.type &&
      "accessNoticeId" in result &&
      result.accessNoticeId
    ) {
      notice = result.accessNoticeId;
      remember(client, here, notice);
    }
    return result;
  } finally {
    post("end");
    channel?.close();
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
