import type { ConnectedAgentIdentity } from "@opensteer/client/host";
import { AgentLogo } from "../agent-logo.js";
import { ProviderLogo } from "../provider-brand.js";

/**
 * The sizes a connected agent's mark is drawn at: 16 and 20 where a task's mark stands at the same
 * size (a tab's occupants, a conversation's head), 26 on a row of the agents menu, 36 on one that stands alone, 44 as a page's
 * heading.
 */
export type AgentMarkSize = 16 | 20 | 26 | 36 | 44;

/**
 * A service logo identifies where the Home recorded access going. The name
 * an agent supplies cannot choose the logo or make that name verified.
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
      {identity.providerId === "anthropic" || identity.providerId === "openai" ? (
        <AgentLogo
          className="provider-logo"
          id={identity.providerId === "anthropic" ? "claude" : "chatgpt"}
        />
      ) : identity.providerId ? (
        <ProviderLogo providerId={identity.providerId} />
      ) : (
        identity.initial
      )}
    </span>
  );
}
