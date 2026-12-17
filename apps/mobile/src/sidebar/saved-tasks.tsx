import { presentSavedView } from "@opensteer/client/feedback";
import { taskMark, type SavedTask } from "@opensteer/client/host";
import type { ReactNode } from "react";
import { View } from "react-native";
import { space } from "../theme.js";
import { AppText } from "../ui/primitives.js";
import { TaskMark } from "../ui/task-mark.js";

const savedNames = { pinned: "Pinned", open: "Recent", done: "Done" } as const;

/** What heading a task stood under: the list's own, or the person's group. */
const savedName = (task: SavedTask): string => task.groupName ?? savedNames[task.group];

/** Historical heading and subject only: no navigation, mutation, attention or status badge. */
export function SavedTasks(props: {
  readonly tasks: readonly SavedTask[];
  readonly capturedAt: string;
}): ReactNode {
  const label = presentSavedView(props.capturedAt);
  // Saved in the order the list drew them, so each heading's tasks stand together.
  const sections = new Map<string, SavedTask[]>();
  for (const task of props.tasks) {
    const key = `${task.group}:${task.groupName ?? ""}`;
    const tasks = sections.get(key);
    if (tasks) tasks.push(task);
    else sections.set(key, [task]);
  }
  return (
    <View accessibilityLabel={`${label}.`} style={{ gap: space[8] }}>
      <AppText role="caption" tone="muted">
        {label}
      </AppText>
      {[...sections].map(([key, tasks]) => (
        <View key={key} style={{ gap: space[8] }}>
          <AppText role="caption" tone="muted">
            {`Last seen in ${savedName(tasks[0]!)}`}
          </AppText>
          {tasks.map((task) => (
            <View
              key={task.id}
              accessibilityLabel={`${task.title}, last seen in ${savedName(task)}`}
              style={{
                alignItems: "center",
                flexDirection: "row",
                gap: space[12],
                paddingVertical: space[8],
              }}
            >
              <TaskMark mark={taskMark(task.glyph)} quiet={task.group === "done"} />
              <AppText role="secondary" numberOfLines={1} style={{ flex: 1 }}>
                {task.title}
              </AppText>
            </View>
          ))}
        </View>
      ))}
    </View>
  );
}
