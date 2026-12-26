import {
  managerWords,
  stopTaskLabel,
  type ChatShown,
  type HostClient,
  type TaskMenuRow,
} from "@opensteer/client/host";
import { useHostSelector, useTaskMenu } from "@opensteer/client/react";
import { isVoiceThread } from "@opensteer/client/voice";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useState, type ReactNode } from "react";
import { Alert, Platform, StyleSheet } from "react-native";
import { color, space } from "../theme.js";
import { doneIcon } from "../threads/done-icon.js";
import { setTaskDone } from "../threads/task-row.js";
import { Symbol } from "../ui/symbol.js";
import { NativeMenu, type NativeMenuOption } from "./composer-menu.js";
import { RenameTaskDialog } from "./rename-task-dialog.js";
import { useAssignmentStop, useLifecycleNews } from "./task-line.js";
import type { TaskHeading } from "./task-status.js";

interface ThreadMenuProps {
  /** What a chat shows on this screen, and the way to the other; absent for any other task. */
  readonly chat?: ChatShown | undefined;
  readonly children: ReactNode;
  /** The children already set `ThreadMenuChevron` beside the title's first line. */
  readonly chevronInChildren?: boolean;
  readonly computerName?: string | undefined;
  readonly connectionLabel?: string | null;
  readonly deploymentId: string;
  /** What the place drawing the title adds, after everything the conversation offers. */
  readonly extraActions?: readonly NativeMenuOption[];
  readonly hostClient: HostClient;
  /** The native menu sizes its trigger to its content; a width keeps long titles inside the bar. */
  readonly maxWidth: number;
  readonly onFind: () => void;
  /** Hears the task after this one once it is marked Done here. */
  readonly onMarkedDone?: (next: string | null) => void;
  readonly onOpenThread: (threadId: string) => void;
  /** The computer can't be reached: asks again now, where the pill's Retry was. */
  readonly onRetryConnection?: () => void;
  readonly task: TaskHeading | null;
  readonly threadId: string;
  readonly title: string;
}

/**
 * The menu behind a conversation's title. Every conversation has one, so a
 * title always answers a tap: what every app offers for a task (`taskMenuRows`),
 * its automations while it has any and who asked for it, then, apart, stopping
 * a task someone handed out.
 */
export function ThreadMenu(props: ThreadMenuProps): ReactNode {
  const { task, threadId } = props;
  useLifecycleNews(task?.announcement ?? "");
  return task === null ? (
    <Menu key={threadId} {...props} />
  ) : (
    <AssignedMenu key={threadId} {...props} task={task} />
  );
}

function AssignedMenu(props: ThreadMenuProps & { readonly task: TaskHeading }): ReactNode {
  const stop = useAssignmentStop(props.hostClient, {
    assignmentId: props.task.assignmentId,
    requester: props.task.requester,
    title: props.title,
  });
  return <Menu {...props} stop={stop} />;
}

function Menu(
  props: ThreadMenuProps & { readonly stop?: ReturnType<typeof useAssignmentStop> },
): ReactNode {
  const { chat, deploymentId, hostClient, task, title, threadId } = props;
  const navigation = useNavigation();
  const [renaming, setRenaming] = useState(false);
  const voice = useHostSelector(hostClient, (snapshot) => isVoiceThread(snapshot, threadId));
  const menu = useTaskMenu(hostClient, threadId, { chat });
  // Read while the conversation is shown, as its family is.
  const hasAutomations = useHostSelector(hostClient, (snapshot) =>
    (snapshot.threadAutomations[threadId] ?? []).some(({ ended }) => !ended),
  );
  const requesterThreadId = task?.requesterThreadId ?? null;
  const option = (row: TaskMenuRow): NativeMenuOption => {
    const { id, label } = row;
    switch (id) {
      case "log":
        return {
          icon: row.whole ? "clock.arrow.circlepath" : "bubble.left",
          id,
          label,
          onPress: () => chat?.show(row.whole),
        };
      case "done":
        return {
          icon: doneIcon(row),
          id,
          label,
          onPress: () => setTaskDone(hostClient, threadId, row.done, props.onMarkedDone),
        };
      case "rename":
        return { icon: "pencil", id, label, onPress: () => setRenaming(true) };
      case "find":
        return { icon: "magnifyingglass", id, label, onPress: props.onFind };
      case "compact":
        return {
          detail: row.detail,
          icon: compactIcon,
          id,
          label,
          onPress: () => void row.compact().catch(notCompacted),
        };
      case "fullness":
        return { disabled: true, icon: compactIcon, id, label, onPress: () => undefined };
    }
  };
  // What the bar says under the title, which this label stands in for.
  const state = props.connectionLabel ?? (chat?.whole ? managerWords.log : task?.word) ?? null;
  const computer = props.computerName ? `Runs on ${props.computerName}` : null;
  const label = [title, props.connectionLabel ? null : computer, state].filter(Boolean).join(", ");
  return (
    <>
      {props.stop?.sheet}
      {renaming ? (
        <RenameTaskDialog
          key={threadId}
          hostClient={hostClient}
          threadId={threadId}
          title={title}
          onClose={() => setRenaming(false)}
        />
      ) : null}
      <NativeMenu
        accessibilityHint="Shows what you can do with this conversation"
        accessibilityLabel={`${label}. Actions`}
        options={[
          props.onRetryConnection === undefined
            ? []
            : [
                {
                  icon: "arrow.clockwise",
                  id: "retry-connection",
                  label: "Try connecting now",
                  onPress: props.onRetryConnection,
                },
              ],
          [
            ...menu.filter((row) => !endsChat(row)).map(option),
            ...(hasAutomations && !voice
              ? [
                  {
                    icon: "clock" as const,
                    id: "automations",
                    label: "Automations",
                    onPress: () =>
                      navigation.dispatch(
                        StackActions.push("Schedules", { deploymentId, threadId }),
                      ),
                  },
                ]
              : []),
            ...(requesterThreadId === null
              ? []
              : [
                  {
                    icon: "bubble.left" as const,
                    id: "open",
                    label: `Open ${task?.requester}`,
                    onPress: () => props.onOpenThread(requesterThreadId),
                  },
                ]),
          ],
          task?.open && !voice
            ? [
                {
                  destructive: true,
                  disabled: task.stopBlocked !== null,
                  icon: "stop.circle",
                  id: "stop",
                  label: stopTaskLabel,
                  onPress: () => props.stop?.ask(),
                },
              ]
            : [],
          props.extraActions ?? [],
          menu.filter(endsChat).map(option),
        ]}
        title={menuHeading(props, computer)}
        triggerStyle={[styles.trigger, { maxWidth: props.maxWidth }]}
      >
        {props.children}
        {props.chevronInChildren === true ? null : <ThreadMenuChevron />}
      </NativeMenu>
    </>
  );
}

/** Turning a chat off stands apart, last of all. */
const endsChat = (row: TaskMenuRow) => row.id === "done" && row.ends;

const compactIcon = "arrow.down.right.and.arrow.up.left";
const notCompacted = () =>
  Alert.alert("Conversation not compacted", "This phone could not save that. Try again.");

/** The mark that says a title opens a menu. */
export function ThreadMenuChevron(): ReactNode {
  return <Symbol name="chevron.down" size={10} tint={color.muted} weight="semibold" />;
}

/** Where the bar shortens things: the whole name or who asked, and any blocker. */
function menuHeading(props: ThreadMenuProps, computer: string | null): string {
  const { task, title } = props;
  return [task === null ? title : `From ${task.requester} · ${task.word}`, task?.detail, computer]
    .filter(Boolean)
    .join("\n");
}

const styles = StyleSheet.create({
  trigger: {
    alignItems: "center",
    flexDirection: "row",
    gap: space[4],
    flexShrink: 1,
    minHeight: Platform.OS === "android" ? 48 : 32,
  },
});
