import { personalNoticeLifetimeMs } from "@opensteer/core";
import { useEffect, useState } from "react";
import type { PopUps } from "../feedback/index.js";
import { shouldShowAccessNotice } from "../host/agent-access-notices.js";
import type { HostClient, HostSnapshot } from "../host/client.js";
import { mutationIdempotencyKey } from "../host/rpc-result.js";
import { useHostSelector } from "./use-host-snapshot.js";
import { useStandingPopUpIn } from "./use-standing-pop-up.js";

const selectNotices = (snapshot: HostSnapshot) => snapshot.agentAccessNotices;

/** Leave out only the changes this window made. The Home still holds them for every other window. */
export function useAgentAccessNoticeIn<Icon extends string>(
  popUps: PopUps<Icon>,
  client: HostClient,
  open: (connectionId: string) => void,
  reportFailure: (action: string) => (error: unknown) => void,
) {
  const notices = useHostSelector(client, selectNotices);
  const [visible, setVisible] = useState<{ client: HostClient; ids: Set<string> }>();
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
  useStandingPopUpIn(
    popUps,
    `agent-access:${notice?.id ?? ""}`,
    notice
      ? {
          title: notice.body,
          action: { label: "Disconnect", run: remove },
          onOpen: () => {
            open(notice.agentConnectionId);
            close();
          },
          onClose: close,
        }
      : null,
  );
}
