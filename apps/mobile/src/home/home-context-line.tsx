import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { useInvitationCentered } from "../thread/first-message.js";
import { AppText } from "../ui/primitives.js";

/** Whether the computer Home starts tasks on can take one now. */
export type HomeComputerStatus = "live" | "held" | "offline" | "unavailable";

/**
 * Under Home's question, one quiet line, and only when it is worth reading before asking: the
 * computer a task would start on is out of reach, can't take a task, or this is what was saved
 * on this phone. While the computer is ready there is nothing to say, and nothing is drawn.
 *
 * Which computer a new task runs on is chosen in the composer's own `+` menu, and named beside
 * the model while the bar is open whenever it is not the main computer.
 */
export function HomeContextLine(props: {
  /** Why the computer cannot take a task while `unavailable`, said in place of the status words. */
  readonly detail?: string | undefined;
  /** The computer's name, as its row in the list of computers says it. */
  readonly name: string | null;
  readonly status: HomeComputerStatus;
}): ReactNode {
  const centered = useInvitationCentered();
  if (props.status === "live") return null;
  const name = props.name?.trim() || "This computer";
  const said =
    props.status === "unavailable" && props.detail ? props.detail : statusWords[props.status];
  return (
    <View
      accessibilityLabel={`${name}, ${said.toLocaleLowerCase()}`}
      accessible
      style={[styles.line, centered && styles.centered]}
    >
      <View style={[styles.dot, { backgroundColor: dotColor[props.status] }]} />
      <AppText role="caption" style={styles.words} tone="muted">
        <AppText inline style={styles.name}>
          {name}
        </AppText>
        {` · ${said}`}
      </AppText>
    </View>
  );
}

const statusWords: Record<Exclude<HomeComputerStatus, "live">, string> = {
  held: "Saved on this phone",
  offline: "Offline",
  unavailable: "Can't take a task right now",
};

const dotColor: Record<Exclude<HomeComputerStatus, "live">, string> = {
  held: color.amber,
  offline: color.mutedDim,
  unavailable: color.red,
};

const styles = StyleSheet.create({
  centered: { alignSelf: "center" },
  dot: { borderRadius: 4, height: 7, width: 7 },
  // One line at the usual sizes; at the largest the words wrap rather than lose the status.
  line: { alignItems: "center", flexDirection: "row", gap: space[8], maxWidth: "100%" },
  name: { color: color.textSoft, fontWeight: "600" },
  words: { flexShrink: 1 },
});
