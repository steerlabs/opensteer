import { VoiceContext, useVoiceValue } from "@opensteer/client/react";
import { useContext, useMemo } from "react";

/** Start in the foreground workspace. The existing call bar takes over for mute and hang-up. */
export function useVoiceAction() {
  const voice = useContext(VoiceContext);
  const ready = useVoiceValue(({ available, phase }) => available && phase === "idle");
  return useMemo(
    () =>
      voice && ready
        ? {
            icon: "waveform" as const,
            label: "Talk to Opensteer",
            onPress: () => void voice.start(),
          }
        : null,
    [ready, voice],
  );
}
