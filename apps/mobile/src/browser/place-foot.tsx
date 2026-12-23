import type { VoiceSnapshot } from "@opensteer/client/voice";
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import { VoiceDock } from "../voice/controls.js";
import { useVoiceValue } from "../voice/use-voice-value.js";

const selectShowing = ({ notice, phase }: VoiceSnapshot) => phase !== "idle" || notice !== null;

/**
 * A call's bar, docked over the place's own bar rather than floating over the
 * page: a page cannot leave room for what it does not know is there.
 */
export function PlaceVoiceDock(): ReactNode {
  const showing = useVoiceValue(selectShowing);
  return (
    <View style={showing ? styles.voice : null}>
      <VoiceDock />
    </View>
  );
}

const styles = StyleSheet.create({
  voice: { paddingHorizontal: space[12], paddingTop: space[8] },
});
