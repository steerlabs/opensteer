import type { ConnectedAgentIdentity } from "@opensteer/client/host";
import { Icon } from "../icon.js";
import { ProviderLogo } from "../provider-brand.js";

/**
 * A connected agent's mark: its provider's logo when the Home proved the agent's
 * origin belongs to that provider, its initial otherwise. Never chosen by the name.
 * One that signs in with an access token shows a key.
 */
export function AgentMark({
  identity,
  large = false,
  token = false,
}: {
  readonly identity: Pick<ConnectedAgentIdentity, "initial" | "providerId">;
  readonly large?: boolean;
  readonly token?: boolean;
}) {
  return (
    <span aria-hidden className={`card__row-glyph agent-mark${large ? " agent-mark--large" : ""}`}>
      {token ? (
        <Icon name="key" />
      ) : identity.providerId ? (
        <ProviderLogo providerId={identity.providerId} />
      ) : (
        identity.initial
      )}
    </span>
  );
}
