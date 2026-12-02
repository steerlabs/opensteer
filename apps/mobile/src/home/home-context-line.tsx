import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, space } from "../theme.js";
import { useCopy } from "../ui/copy-mark.js";
import { AppText } from "../ui/primitives.js";

/** Whether the computer Home starts tasks on can take one now. */
export type HomeComputerStatus = "live" | "held" | "offline";

/**
 * Under Home's question, one line on where a task would run: whether that computer is here, its
 * name, and the folder its agent works in, by the folder's own name. The full path is what a
 * screen reader says and what a long press copies; it never wraps across the screen.
 */
export function HomeContextLine(props: {
  /** Agent home's path on that computer; null until the computer says. */
  readonly agentHome: string | null;
  /** The computer's name, as its row in the list of computers says it. */
  readonly name: string | null;
  readonly status: HomeComputerStatus;
}): ReactNode {
  const { copied, copy } = useCopy();
  const name = props.name?.trim() || "This computer";
  const folder = props.agentHome === null ? null : folderName(props.agentHome);
  const label = [
    `${name}, ${statusWords[props.status]}`,
    props.agentHome === null ? null : `working in ${props.agentHome}`,
  ]
    .filter(Boolean)
    .join(", ");
  const { agentHome } = props;
  return (
    <Pressable
      accessibilityHint={agentHome === null ? undefined : "Copies the folder's path"}
      accessibilityLabel={label}
      disabled={agentHome === null}
      onLongPress={agentHome === null ? undefined : () => void copy(agentHome)}
      style={styles.line}
    >
      <View style={[styles.dot, { backgroundColor: dotColor[props.status] }]} />
      <AppText
        ellipsizeMode="middle"
        numberOfLines={1}
        role="caption"
        style={styles.words}
        tone="muted"
      >
        <AppText inline style={styles.name}>
          {name}
        </AppText>
        {copied ? " · Path copied" : folder === null ? "" : ` · ${folder}`}
      </AppText>
    </Pressable>
  );
}

/** A path's last folder: `/Users/person/Opensteer/` and `C:\Users\person\Opensteer` are both "Opensteer". */
export function folderName(path: string): string {
  const parts = path.split(/[\\/]+/u).filter(Boolean);
  return parts.at(-1) ?? path;
}

const statusWords: Record<HomeComputerStatus, string> = {
  held: "showing what was saved on this phone",
  live: "ready",
  offline: "not reachable right now",
};

const dotColor: Record<HomeComputerStatus, string> = {
  held: color.amber,
  live: color.green,
  offline: color.mutedDim,
};

const styles = StyleSheet.create({
  dot: { borderRadius: 4, height: 7, width: 7 },
  line: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    maxWidth: "100%",
  },
  name: { color: color.textSoft, fontWeight: "600" },
  words: { flexShrink: 1 },
});
