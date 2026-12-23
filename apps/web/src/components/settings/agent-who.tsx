import {
  agentWhoNameParts,
  agentWhoOriginParts,
  agentWithdrawnLine,
  workWords,
  type AgentWho,
  type SentencePart,
} from "@opensteer/client/host";
import { SentenceText } from "../../ui/address-text.js";
import { Icon } from "../icon.js";
import { Notice } from "../notice.js";

/**
 * Who a connected agent is, as far as the Home could prove: a verified name with its
 * origin, or a name it gave itself, marked as such, with where it returns to. A verified
 * identity the Home stopped vouching for shows only its name here; its notice says since when.
 */
export function AgentWhoLine({
  who,
  claim,
  claimParts,
  nameShown = true,
}: {
  readonly who: AgentWho;
  readonly claim?: string | undefined;
  readonly claimParts?: readonly SentencePart[] | undefined;
  /** False where the heading beside it is already this name: "Verified", or only the origins. */
  readonly nameShown?: boolean;
}) {
  // A withdrawn verification is said once, where Disconnect is offered; here only its origins.
  const nameParts = claimParts ?? (claim ? [claim] : whoNameParts(who, nameShown));
  return (
    <p className={`agent-who${who.verified ? " agent-who--verified" : ""}`}>
      {claim || claimParts ? null : (
        <Icon
          className="agent-who__icon"
          name={who.verified ? "check-circle" : who.local ? "laptop" : "globe"}
        />
      )}
      <span className="agent-who__text">
        {nameParts ? (
          <span
            className={claim || claimParts ? "agent-who__name agent-who__claim" : "agent-who__name"}
          >
            <SentenceText parts={nameParts} />
          </span>
        ) : null}
        {who.origins.length ? (
          who.origins.map((origin) => (
            <span className="agent-who__detail" key={origin.role}>
              <SentenceText parts={agentWhoOriginParts(origin)} />
            </span>
          ))
        ) : (
          <span className="agent-who__detail">
            <SentenceText parts={who.detailParts} />
          </span>
        )}
      </span>
    </p>
  );
}

/** "Verified" where the heading beside it is already the verified name; nothing to repeat otherwise. */
function whoNameParts(who: AgentWho, nameShown: boolean): readonly SentencePart[] | null {
  if (nameShown || who.selfAsserted) return agentWhoNameParts(who);
  return who.verified ? [workWords("who.verified")] : null;
}

/** On a connection whose verification was withdrawn: what that means, and Disconnect. */
export function AgentWithdrawnNotice({
  onDisconnect,
  who,
}: {
  readonly onDisconnect: (() => void) | null;
  readonly who: AgentWho;
}) {
  const line = agentWithdrawnLine(who);
  if (!line) return null;
  return (
    <Notice live tone="caution">
      <p className="agent-who__notice-title">{line}</p>
      <p>{workWords("who.withdrawnDetail")}</p>
      {onDisconnect ? (
        <button className="btn btn--small" onClick={onDisconnect} type="button">
          {workWords("who.disconnect")}
        </button>
      ) : null}
    </Notice>
  );
}
