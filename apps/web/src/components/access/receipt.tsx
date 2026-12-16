import type { AccessRequestView } from "@opensteer/client/access";
import { useAccessFailure, useAccessReceipt } from "@opensteer/client/react";
import type { HostClient, ToolEntry } from "@opensteer/client/host";
import { RuleLink } from "./editor.js";

export function AccessReceipt({ card }: { card: AccessRequestView }) {
  return (
    <p className="access-receipt" role="status">
      {card.result}
      {card.link && (
        <>
          {" "}
          <RuleLink to={card.destination}>{card.link}</RuleLink>
        </>
      )}
    </p>
  );
}

export function AccessFailure({
  client,
  threadId,
  tool,
}: {
  client: HostClient | null;
  threadId: string | null;
  tool: ToolEntry;
}) {
  const failure = useAccessFailure(client, threadId, tool);
  return (
    failure && (
      <p className="access-receipt">
        {failure.line} <RuleLink to={failure.destination}>{failure.label}</RuleLink>
      </p>
    )
  );
}

export function SettledAccess({
  client,
  threadId,
  requestId,
}: {
  client: HostClient | null;
  threadId: string | null;
  requestId: string;
}) {
  const card = useAccessReceipt(client, threadId, threadId ? requestId : null);
  return card?.result ? <AccessReceipt card={card} /> : null;
}
