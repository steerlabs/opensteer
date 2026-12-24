import { heldThread, taskCanBeDone, type HostClient } from "@opensteer/client/host";
import { useHostSelector } from "@opensteer/client/react";
import { isVoiceThread } from "@opensteer/client/voice";
import { StackActions, useNavigation } from "@react-navigation/native";
import { useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  findNodeHandle,
  Platform,
  StyleSheet,
  type HostInstance,
} from "react-native";
import { color, space } from "../theme.js";
import { setTaskDone } from "../threads/task-row.js";
import { TaskIconPicker } from "../ui/mark-picker.js";
import { Symbol } from "../ui/symbol.js";
import { NativeMenu, type NativeMenuOption } from "./composer-menu.js";
import { conversationActions } from "./conversation-actions.js";
import { useConversationRoom } from "./conversation-room.js";
import { RenameTaskDialog } from "./rename-task-dialog.js";
import { useAssignmentStop, useLifecycleNews } from "./task-line.js";
import type { TaskHeading } from "./task-status.js";

interface ThreadMenuProps {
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
 * title always answers a tap: what can be done with the task it is, then
 * with the conversation — its automations among them while it has any —
 * then stopping it, each group apart from the next.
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
  const { deploymentId, hostClient, task, title, threadId } = props;
  const navigation = useNavigation();
  const [renaming, setRenaming] = useState(false);
  const [changingIcon, setChangingIcon] = useState(false);
  const trigger = useRef<HostInstance>(null);
  const restoreFocus = () => {
    const handle = findNodeHandle(trigger.current);
    if (typeof handle === "number") AccessibilityInfo.setAccessibilityFocus(handle);
  };
  const voice = useHostSelector(hostClient, (snapshot) => isVoiceThread(snapshot, threadId));
  const canRename =
    useHostSelector(hostClient, (snapshot) => snapshot.threadRenameAvailable) && !voice;
  const canChangeIcon =
    useHostSelector(hostClient, (snapshot) => snapshot.taskMarksAvailable) && !voice;
  const doneThread = useHostSelector(hostClient, (snapshot) => {
    const thread = heldThread(snapshot, threadId);
    return thread !== null && taskCanBeDone(snapshot, thread) ? thread : null;
  });
  // Read while the conversation is shown, as its family is.
  const hasAutomations = useHostSelector(hostClient, (snapshot) =>
    (snapshot.threadAutomations[threadId] ?? []).some(({ ended }) => !ended),
  );
  const room = useConversationRoom(hostClient, threadId);
  const requesterThreadId = task?.requesterThreadId ?? null;
  const taskActions: readonly NativeMenuOption[] = [
    ...(doneThread === null
      ? []
      : [
          {
            icon:
              doneThread.doneAt === null
                ? ("checkmark" as const)
                : ("arrow.uturn.backward" as const),
            id: "done",
            label: doneThread.doneAt === null ? "Mark Done" : "Reopen",
            onPress: () =>
              setTaskDone(
                hostClient,
                doneThread.id,
                doneThread.doneAt === null,
                props.onMarkedDone,
              ),
          },
        ]),
    ...(canRename
      ? [
          {
            icon: "pencil" as const,
            id: "rename",
            label: "Rename…",
            onPress: () => setRenaming(true),
          },
        ]
      : []),
    ...(canChangeIcon
      ? [
          {
            icon: "square.grid.2x2" as const,
            id: "icon",
            label: "Change icon…",
            onPress: () => setChangingIcon(true),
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
  ];
  const stopAction: readonly NativeMenuOption[] = task?.open
    ? [
        {
          destructive: true,
          disabled: task.stopBlocked !== null,
          icon: "stop.circle",
          id: "stop",
          label: "Stop Task…",
          onPress: () => props.stop?.ask(),
        },
      ]
    : [];
  const state = props.connectionLabel ?? task?.word ?? null;
  const computer = props.computerName ? `Runs on ${props.computerName}` : null;
  const label = [title, props.connectionLabel ? null : computer, state].filter(Boolean).join(", ");
  return (
    <>
      {props.stop?.sheet}
      {renaming && canRename ? (
        <RenameTaskDialog
          key={threadId}
          hostClient={hostClient}
          threadId={threadId}
          title={title}
          onClose={() => setRenaming(false)}
        />
      ) : null}
      {changingIcon && canChangeIcon ? (
        <TaskIconPicker
          hostClient={hostClient}
          threadId={threadId}
          onClose={() => setChangingIcon(false)}
          onDismiss={restoreFocus}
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
          voice ? [] : taskActions,
          [
            ...conversationActions({ deploymentId, onFind: props.onFind, threadId }),
            ...(voice ? [] : room),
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
          ],
          voice ? [] : stopAction,
          props.extraActions ?? [],
        ]}
        title={menuHeading(props, computer)}
        triggerRef={trigger}
        triggerStyle={[styles.trigger, { maxWidth: props.maxWidth }]}
      >
        {props.children}
        {props.chevronInChildren === true ? null : <ThreadMenuChevron />}
      </NativeMenu>
    </>
  );
}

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
