import { agentSentence, agentWords, type SentencePart } from "@opensteer/client/host";
import { SentenceText } from "../ui/address-text.js";
import { Dialog } from "./dialog.js";

export function AgentDisconnectDialog({
  agent,
  onClose,
  onConfirm,
}: {
  readonly agent: SentencePart;
  readonly onClose: () => void;
  readonly onConfirm: () => void;
}) {
  return (
    <Dialog
      title={<SentenceText parts={agentSentence("agent.disconnect.title", { agent })} />}
      onClose={onClose}
      footer={
        <>
          <button className="btn btn--ghost" onClick={onClose} type="button">
            {agentWords("common.cancel")}
          </button>
          <button className="btn btn--danger" onClick={onConfirm} type="button">
            {agentWords("agent.disconnect.confirm")}
          </button>
        </>
      }
    >
      <p>{agentWords("agent.disconnect.body")}</p>
    </Dialog>
  );
}
