import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { color, space, touchTarget, type } from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { useInvitationCentered } from "../thread/first-message.js";
import { useCopy } from "../ui/copy-mark.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { computerOptions, type HomeComputerChoice } from "./computer-options.js";

/** Whether the computer Home starts tasks on can take one now. */
export type HomeComputerStatus = "live" | "held" | "offline" | "unavailable";

/**
 * Under Home's question, one line on where a task would run: whether that computer is here, its
 * name, and the folder its agent works in, by the folder's own name. The full path is what a
 * screen reader says and what a long press copies; it never wraps across the screen.
 *
 * With more than one computer the line is also where another is chosen: tapping it opens the
 * system menu of computers, and copying the folder's path moves into that menu. It is the one
 * place that already names the computer, and the whole width of the stage is its own, so a long
 * name shortens here rather than crowding the composer's toolbar.
 */
export function HomeContextLine(props: {
  /** Agent home's path on that computer; null until the computer says. */
  readonly agentHome: string | null;
  /** The computers to choose among; absent while there is only one. */
  readonly choice?: HomeComputerChoice | undefined;
  /** Why the computer cannot take a task while `unavailable`, said in place of its folder. */
  readonly detail?: string | undefined;
  /** The computer's name, as its row in the list of computers says it. */
  readonly name: string | null;
  readonly status: HomeComputerStatus;
}): ReactNode {
  const { copied, copy } = useCopy();
  const centered = useInvitationCentered();
  const name = props.name?.trim() || "This computer";
  const unavailable = props.status === "unavailable";
  const folder = props.agentHome === null ? null : folderName(props.agentHome);
  const label = [
    `${name}, ${unavailable && props.detail ? props.detail : statusWords[props.status]}`,
    props.agentHome === null || unavailable ? null : `working in ${props.agentHome}`,
  ]
    .filter(Boolean)
    .join(", ");
  const { agentHome, choice } = props;
  const words = (
    <>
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
        {copied
          ? " · Path copied"
          : unavailable && props.detail
            ? ` · ${props.detail}`
            : folder === null
              ? ""
              : ` · ${folder}`}
      </AppText>
    </>
  );

  if (choice === undefined)
    return (
      <Pressable
        accessibilityHint={agentHome === null ? undefined : "Copies the folder's path"}
        accessibilityLabel={label}
        disabled={agentHome === null}
        onLongPress={agentHome === null ? undefined : () => void copy(agentHome)}
        style={styles.line}
      >
        {words}
      </Pressable>
    );

  const copyPath: NativeMenuOption[] =
    agentHome === null
      ? []
      : [
          {
            icon: "doc.on.doc",
            id: "copy-path",
            label: "Copy folder path",
            onPress: () => void copy(agentHome),
          },
        ];
  return (
    <NativeMenu
      accessibilityHint="Chooses which computer runs this task"
      accessibilityLabel={label}
      disabledReason={choice.disabledReason}
      fill
      options={[computerOptions(choice), copyPath]}
      style={styles.menu}
      title="Computer"
    >
      <View style={[styles.line, styles.target, centered && styles.centered]}>
        {words}
        <Symbol name="chevron.down" size={11} tint={color.muted} weight="semibold" />
      </View>
    </NativeMenu>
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
  unavailable: "can't take a task right now",
};

const dotColor: Record<HomeComputerStatus, string> = {
  held: color.amber,
  live: color.green,
  offline: color.mutedDim,
  unavailable: color.red,
};

/** One line of caption: `type.caption`'s line height. */
const captionLine = type.caption.lineHeight;

const styles = StyleSheet.create({
  centered: { alignSelf: "center" },
  dot: { borderRadius: 4, height: 7, width: 7 },
  line: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    maxWidth: "100%",
  },
  // The stage's whole width, so the words shorten inside it; a finger's height around one line
  // of caption, without moving the line from where the plain line stands.
  menu: { alignSelf: "stretch", marginVertical: -(touchTarget - captionLine) / 2 },
  name: { color: color.textSoft, fontWeight: "600" },
  target: { alignSelf: "flex-start", minHeight: touchTarget },
  words: { flexShrink: 1 },
});
