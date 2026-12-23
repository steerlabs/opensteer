import { taskListView, taskStepWords } from "@opensteer/client/host";
import type { TaskList, TaskListStep } from "@opensteer/protocol";
import { memo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import Animated from "react-native-reanimated";
import { color, controlFontScaleLimit, radius, space, touchTarget } from "../theme.js";
import { GlassSurface } from "../ui/glass.js";
import { useKeyboardVisible } from "../ui/keyboard.js";
import { enter, exit } from "../ui/motion.js";
import { AppText } from "../ui/primitives.js";
import { Symbol } from "../ui/symbol.js";

/** Below this height the keyboard leaves the conversation too little room for the card too. */
const shortWindow = 560;
const listHeight = 220;

/**
 * The agent's own to-do list, leading the composer dock: one card that changes in place as the
 * agent works. Folded it is the step under way and how many are done; it opens into every step.
 */
export const TaskListCard = memo(function TaskListCard({
  list,
}: {
  readonly list: TaskList;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const keyboard = useKeyboardVisible();
  const { height } = useWindowDimensions();
  const view = taskListView(list);
  if (keyboard && height < shortWindow) return null;
  return (
    <Animated.View entering={enter} exiting={exit}>
      <GlassSurface style={styles.card} tint={color.floatTint}>
        {open ? (
          <ScrollView
            keyboardShouldPersistTaps="handled"
            style={styles.list}
            contentContainerStyle={styles.steps}
          >
            {list.steps.map((step, index) => (
              <View
                accessibilityLabel={`${taskStepWords[step.status]}: ${step.text}`}
                accessible
                key={index}
                style={styles.step}
              >
                <StepMark status={step.status} />
                <AppText
                  role="secondary"
                  style={styles.text}
                  tone={step.status === "running" ? "default" : "muted"}
                >
                  {step.text}
                </AppText>
              </View>
            ))}
          </ScrollView>
        ) : null}
        <Pressable
          accessibilityLabel={`${view.name}. ${open ? "Hide" : "Show"} the steps`}
          accessibilityRole="button"
          accessibilityState={{ expanded: open }}
          onPress={() => setOpen(!open)}
          style={({ pressed }) => [styles.bar, pressed && styles.pressed]}
        >
          <StepMark status={view.current?.status ?? "completed"} />
          <AppText
            maxFontSizeMultiplier={controlFontScaleLimit}
            numberOfLines={1}
            role="caption"
            style={styles.text}
            tone="soft"
          >
            {open ? "To-do list" : view.line}
          </AppText>
          <AppText maxFontSizeMultiplier={controlFontScaleLimit} role="caption" tone="muted">
            {`${view.done}/${view.total}`}
          </AppText>
          <Symbol name={open ? "chevron.down" : "chevron.up"} size={11} tint={color.mutedDim} />
        </Pressable>
      </GlassSurface>
    </Animated.View>
  );
});

function StepMark({ status }: { readonly status: TaskListStep["status"] }): ReactNode {
  return (
    <View style={styles.mark}>
      <Symbol
        name={
          status === "completed" ? "checkmark" : status === "running" ? "circle.dotted" : "circle"
        }
        size={12}
        tint={
          status === "completed" ? color.green : status === "running" ? color.ember : color.mutedDim
        }
      />
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[8],
    minHeight: touchTarget,
    paddingHorizontal: space[14],
  },
  card: { borderRadius: radius.lg, overflow: "hidden" },
  list: { maxHeight: listHeight },
  mark: { alignItems: "center", width: 16 },
  pressed: { opacity: 0.7 },
  step: { flexDirection: "row", gap: space[8] },
  steps: { gap: space[8], paddingHorizontal: space[14], paddingTop: space[12] },
  text: { flex: 1, minWidth: 0 },
});
