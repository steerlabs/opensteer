import { useVoiceValue } from "@opensteer/client/react";
import type { VoiceSnapshot } from "@opensteer/client/voice";
import { ShellScope } from "./app-shell.js";
import { later } from "./later.js";

const VoiceAskCards = later(async () => (await import("./voice-ask-cards.js")).VoiceAskCards);

const selectAsk = ({ ask }: VoiceSnapshot) => ask;

/**
 * What needs the person on this call: the same cards a conversation docks. The
 * call follows them onto pages with a stable shell, so the cards read it live.
 */
export function VoiceAsk() {
  const ask = useVoiceValue(selectAsk);
  return <ShellScope live={ask !== null}>{ask ? <VoiceAskCards ask={ask} /> : null}</ShellScope>;
}
