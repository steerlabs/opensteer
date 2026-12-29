import { personalNoticeLifetimeMs } from "@opensteer/core";
import { useEffect, useState } from "react";
import type { PopUps } from "../feedback/index.js";
import {
  accessNoticeScope,
  onLocalAccessNotice,
  shouldShowAccessNotice,
} from "../host/agent-access-notices.js";
import { agentNamePart, namedAgent } from "../host/agent-work.js";
import type { SentencePart } from "../host/sentence-parts.js";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { mutationIdempotencyKey } from "../host/rpc-result.js";
import { connectedAgentDistinctions } from "../host/connected-agent-roster.js";
import { useConnectedAgents } from "./use-connected-agents.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { useStandingPopUpIn } from "./use-standing-pop-up.js";

const selectNotices = (snapshot: HostSnapshot) => snapshot.agentAccessNotices;

/** Acknowledge a local change by its exact notice ID, including Allow in another live tab. */
export function useAgentAccessNoticeIn<Icon extends string>(
  popUps: PopUps<Icon>,
  client: HostClient,
  open: (connectionId: string) => void,
  reportFailure: (action: string) => (error: unknown) => void,
  askDisconnect: (agent: SentencePart, confirm: () => void, cancel: () => void) => void,
) {
  const scope = useHostSelector(client, accessNoticeScope);
  const notices = useHostSelector(client, selectNotices);
  const [visible, setVisible] = useState<{ client: HostClient; ids: Set<string> }>();
  useEffect(
    () =>
      onLocalAccessNotice(client, (id) => {
        setVisible((previous) => {
          if (previous?.client !== client || !previous.ids.has(id)) return previous;
          const ids = new Set(previous.ids);
          ids.delete(id);
          return { client, ids };
        });
      }),
    [client, scope],
  );
  useEffect(() => {
    if (!notices?.length) {
      setVisible(undefined);
      return;
    }
    let current = true;
    const ids = new Set<string>();
    for (const row of notices) {
      const show = shouldShowAccessNotice(client, row);
      if (typeof show === "boolean") {
        if (show) ids.add(row.id);
      } else {
        void show.then((allowed) => {
          if (current && allowed)
            setVisible((previous) => ({ client, ids: new Set(previous?.ids).add(row.id) }));
        });
      }
    }
    setVisible({ client, ids });
    return () => {
      current = false;
    };
  }, [client, notices]);
  const [, expire] = useState(0);
  const notice = notices?.find(
    (row) =>
      visible?.client === client &&
      visible.ids.has(row.id) &&
      Date.parse(row.occurredAt) + personalNoticeLifetimeMs > Date.now(),
  );
  useEffect(() => {
    if (!notice) return;
    const until = Date.parse(notice.occurredAt) + personalNoticeLifetimeMs;
    let timer: ReturnType<typeof setTimeout>;
    function wake() {
      const remaining = until - Date.now();
      if (remaining <= 0) expire((value) => value + 1);
      else timer = setTimeout(wake, Math.min(remaining, 2_147_483_647));
    }
    wake();
    return () => clearTimeout(timer);
  }, [notice]);

  const { connections } = useConnectedAgents(notice ? client : null);
  const connection = connections?.find((row) => row.id === notice?.agentConnectionId);
  const distinction =
    notice && connectedAgentDistinctions(connections ?? []).get(notice.agentConnectionId);
  function close() {
    if (!notice) return;
    void client
      .dispatch({
        type: "connection.notice.dismiss",
        noticeId: notice.id,
        idempotencyKey: mutationIdempotencyKey("access-notice-dismiss"),
      })
      .then(() => client.refresh())
      .catch(reportFailure("close this notice"));
  }
  function remove() {
    if (!notice) return;
    void client
      .dispatch({
        type: "connection.revoke",
        connectionId: notice.agentConnectionId,
        idempotencyKey: mutationIdempotencyKey("connection-revoke"),
      })
      .then(
        () => {
          popUps.done("Agent disconnected");
          void client.refresh().catch(reportFailure("refresh connected agents"));
        },
        () =>
          popUps.failed({
            title: "Couldn’t disconnect this agent",
            detail: null,
            action: { label: "Try again", run: remove },
          }),
      );
  }
  // Acting on a pop-up takes it away. Cancel brings the same notice back if it still stands.
  const [attempt, showAgain] = useState(0);
  useStandingPopUpIn(
    popUps,
    `agent-access:${notice?.id ?? ""}:${attempt}`,
    notice
      ? {
          layout: "agent-access",
          title: distinction ? `${notice.body} · ${distinction}` : notice.body,
          action: connection
            ? {
                label: "Disconnect",
                run: () =>
                  askDisconnect(agentNamePart(namedAgent(connection)), remove, () =>
                    showAgain((value) => value + 1),
                  ),
              }
            : null,
          onOpen: () => {
            open(notice.agentConnectionId);
            close();
          },
          onClose: close,
        }
      : null,
  );
}
