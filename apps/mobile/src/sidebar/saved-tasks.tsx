import { presentSavedView } from "@opensteer/client/feedback";
import { taskMark, type SavedTask } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { View } from "react-native";
import { space } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { TaskMark } from "../ui/task-mark.js";

const savedGroupNames = { pinned: "Pinned", open: "Recent", done: "Done" } as const;

/** Historical group and subject only: no navigation, mutation, attention or status badge. */
export function SavedTasks(props: {
  readonly tasks: readonly SavedTask[];
  readonly capturedAt: string;
}): ReactNode {
  const label = presentSavedView(props.capturedAt);
  return (
    <View accessibilityLabel={`${label}.`} style={{ gap: space[8] }}>
      <AppText role="caption" tone="muted">
        {label}
      </AppText>
      {(["pinned", "open", "done"] as const).map((group) => {
        const tasks = props.tasks.filter((task) => task.group === group);
        return tasks.length ? (
          <View key={group} style={{ gap: space[8] }}>
            <AppText role="caption" tone="muted">
              {`Last seen in ${savedGroupNames[group]}`}
            </AppText>
            {tasks.map((task) => (
              <View
                key={task.id}
                accessibilityLabel={`${task.title}, last seen in ${savedGroupNames[group]}`}
                style={{
                  alignItems: "center",
                  flexDirection: "row",
                  gap: space[12],
                  paddingVertical: space[8],
                }}
              >
                <TaskMark mark={taskMark(task.glyph)} quiet={group === "done"} />
                <AppText role="secondary" numberOfLines={1} style={{ flex: 1 }}>
                  {task.title}
                </AppText>
              </View>
            ))}
          </View>
        ) : null;
      })}
    </View>
  );
}
