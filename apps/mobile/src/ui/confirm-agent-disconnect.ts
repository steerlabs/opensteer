import {
  agentSentence,
  agentWords,
  phoneSentence,
  type SentencePart,
} from "@opensteer/client/host";
import { Alert } from "react-native";

export function confirmAgentDisconnect(
  agent: SentencePart,
  onConfirm: () => void,
  onCancel?: () => void,
) {
  Alert.alert(
    phoneSentence(agentSentence("agent.disconnect.title", { agent })),
    agentWords("agent.disconnect.body"),
    [
      { text: agentWords("common.cancel"), style: "cancel", onPress: onCancel },
      {
        text: agentWords("agent.disconnect.confirm"),
        style: "destructive",
        onPress: onConfirm,
      },
    ],
  );
}
