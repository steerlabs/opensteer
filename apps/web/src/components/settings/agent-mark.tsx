import type { ConnectedAgentIdentity } from "@opensteer/client/host";
import { ProviderLogo } from "../provider-brand.js";

/**
 * The sizes a connected agent's mark is drawn at: 16 and 20 where a task's mark stands at the same
 * size (a tab's occupants, a conversation's head), 36 on an agent's row, 44 as a page's heading.
 */
export type AgentMarkSize = 16 | 20 | 36 | 44;

/**
 * A connected agent's mark: its provider's logo when the Home proved the agent's origin belongs
 * to that provider, its initial otherwise. Never chosen by the name, and always who the agent is:
 * how it signs in (a token, say) is a detail its page states in words, not a different face.
 * The mark draws itself whole at the size its caller names; where it stands never resizes it.
 */
export function AgentMark({
  identity,
  size,
}: {
  readonly identity: Pick<ConnectedAgentIdentity, "initial" | "providerId">;
  readonly size: AgentMarkSize;
}) {
  return (
    <span aria-hidden className={`agent-mark agent-mark--${size}`}>
      {identity.providerId ? <ProviderLogo providerId={identity.providerId} /> : identity.initial}
    </span>
  );
}
