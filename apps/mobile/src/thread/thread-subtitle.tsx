import type { ReactNode } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { managerWords, taskMark, type ThreadSummary } from "@opensteer/client/host";
import { color, headerFontScaleLimit, space, touchTarget } from "../theme.js";
import { ActionLine, type ActionLineValue } from "../ui/action-line.js";
import { BarControl } from "../ui/bar-control.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";
import { ContactAvatar, TaskMark } from "../ui/task-mark.js";
import { TaskStatus, type TaskHeading } from "./task-status.js";

/** A Thread's subject and name in both the native bar and the split pane. */
export function ThreadName(props: {
  readonly maxFontSizeMultiplier?: number;
  readonly numberOfLines: number;
  readonly title: string;
  readonly icon: ThreadSummary["icon"];
  readonly color: ThreadSummary["color"];
  readonly isVoice?: boolean;
  /** A chat, whose mark is whoever it is with. */
  readonly isChat?: boolean;
  /** What follows the name on its own line, such as the menu's chevron: a second line never moves it. */
  readonly trailing?: ReactNode;
}) {
  const mark =
    props.isVoice === true ? (
      <Symbol name="waveform" size={18} tint={color.ember} weight="semibold" />
    ) : props.isChat === true ? (
      <ContactAvatar mark={taskMark(props)} name={props.title} size={26} />
    ) : (
      <TaskMark mark={taskMark(props)} size={20} />
    );
  return (
    <View style={styles.row}>
      {mark}
      <AppText
        {...(props.maxFontSizeMultiplier === undefined
          ? {}
          : { maxFontSizeMultiplier: props.maxFontSizeMultiplier })}
        numberOfLines={props.numberOfLines}
        role="title"
        style={styles.nameText}
      >
        {props.title}
      </AppText>
      {props.trailing}
    </View>
  );
}

/** The task's state, apart from its mark. */
export function ThreadSubtitle(props: {
  readonly connectionLabel: string | null;
  /** The label ends in a host: it keeps that end when it does not fit (`ThreadHeaderState`). */
  readonly connectionKeepsEnd?: boolean;
  readonly onRetry?: (() => void) | undefined;
  readonly task: Pick<TaskHeading, "moving" | "tone" | "word"> | null;
  /** A chat shows its work log here instead of what is said in it. */
  readonly log?: boolean;
  /** How a menu action on it went, in this line's place while it is worth saying. */
  readonly line?: ActionLineValue | null;
}) {
  const { task } = props;
  if (props.line) return <ActionLine line={props.line} />;
  const words = props.connectionLabel ?? (props.log === true ? managerWords.log : null);
  if (words === null && task === null) return null;
  return (
    <View accessibilityLiveRegion="polite" style={styles.row}>
      {task !== null && words === null ? (
        <TaskStatus moving={task.moving} tone={task.tone} word={task.word} />
      ) : null}
      {words === null ? null : (
        <AppText
          {...(props.connectionKeepsEnd === true ? { ellipsizeMode: "head" as const } : {})}
          numberOfLines={1}
          style={styles.workspace}
          maxFontSizeMultiplier={headerFontScaleLimit}
          role="caption"
          tone="muted"
        >
          {words}
        </AppText>
      )}
      {props.onRetry ? (
        <BarControl>
          <Pressable accessibilityRole="button" onPress={props.onRetry} style={styles.retry}>
            <AppText role="caption" tone="soft">
              Try again
            </AppText>
          </Pressable>
        </BarControl>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  nameText: { flexShrink: 1, fontSize: 16, letterSpacing: -0.2, lineHeight: 21 },
  row: { alignItems: "center", flexDirection: "row", flexShrink: 1, gap: space[6] },
  workspace: { flexShrink: 1 },
  retry: { minHeight: touchTarget, minWidth: 48, alignItems: "center", justifyContent: "center" },
});
