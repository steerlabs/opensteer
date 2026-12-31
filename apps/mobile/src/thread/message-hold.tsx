import { SelectableText } from "@opensteer/mobile-selectable-text";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { useCallback, useMemo, useState, type ReactNode } from "react";
import { Alert, Share, type StyleProp, type ViewStyle } from "react-native";
import { contactSupport } from "../report-mail.js";
import { color, space, type } from "../theme.js";
import { Sheet } from "../ui/sheet.js";
import { HoldMenu } from "./hold-menu.js";
import type { LinkAction } from "./link-context.js";
import {
  messageActions,
  type MessageAction,
  type MessageActionOptions,
} from "./message-actions.js";
import { MessageMenu } from "./message-menu.js";

type MessageOptions = MessageActionOptions & {
  /** What this message holds: what Copy, Select and Share take. */
  readonly text: string;
};

function useMessageActions(options: MessageOptions): {
  readonly act: (id: string) => void;
  readonly actions: readonly MessageAction[];
  readonly selecting: boolean;
  readonly stopSelecting: () => void;
} {
  const { code, onActivity, onEdit, onFork, onReply, reportId, selectable, text, whole } = options;
  const [selecting, setSelecting] = useState(false);
  const worded = text !== "";
  const actions = useMemo(
    () =>
      messageActions({
        code,
        onActivity,
        onEdit,
        onFork,
        onReply,
        reportId,
        selectable,
        whole,
        worded,
      }),
    [code, onActivity, onEdit, onFork, onReply, reportId, selectable, whole, worded],
  );
  const act = useCallback(
    (id: string): void => {
      switch (id) {
        case "reply":
          onReply?.();
          return;
        case "activity":
          onActivity?.();
          return;
        case "edit":
          onEdit?.();
          return;
        case "fork":
          onFork?.();
          return;
        case "report":
          if (reportId !== undefined) contactSupport({ kind: "reply", id: reportId });
          return;
        case "select":
          setSelecting(true);
          return;
        case "copy":
        case "copy-whole":
          void Clipboard.setStringAsync(id === "copy" ? text : (whole ?? text)).then(
            () => Haptics.selectionAsync(),
            () => Alert.alert("Copy unavailable", "Select the text to copy it."),
          );
          return;
        case "share":
          void Share.share({ message: text }).catch(() =>
            Alert.alert("Share unavailable", "Copy the text instead."),
          );
          return;
      }
    },
    [onActivity, onEdit, onFork, onReply, reportId, text, whole],
  );
  return { act, actions, selecting, stopSelecting: () => setSelecting(false) };
}

/**
 * A message a person holds to act on. Holding is how a bubble is copied, as in
 * Messages, so a bubble's words cannot also be selectable: the system's own
 * selection would answer the same hold. Select opens them where they can be.
 */
export function MessageHold(
  props: MessageOptions & {
    readonly children: ReactNode;
    readonly previewRadius: number;
    readonly previewBottomEndRadius?: number | undefined;
    readonly style?: StyleProp<ViewStyle>;
    /** A message still on this phone: what may be done to it, ahead of Copy and the rest. */
    readonly delivery?: {
      readonly actions: readonly LinkAction[];
      readonly onAction: (id: string) => void;
    } | null;
  },
): ReactNode {
  const { act, actions, selecting, stopSelecting } = useMessageActions(props);
  const delivery = props.delivery ?? null;
  const menu = useMemo(
    () =>
      delivery === null || delivery.actions.length === 0
        ? actions
        : [...delivery.actions.map((action) => ({ ...action, group: -1 })), ...actions],
    [actions, delivery],
  );
  const onAction = useCallback(
    (id: string) =>
      delivery?.actions.some((action) => action.id === id) ? delivery.onAction(id) : act(id),
    [act, delivery],
  );
  return (
    <>
      <HoldMenu
        actions={menu}
        onAction={onAction}
        previewBottomEndRadius={props.previewBottomEndRadius}
        previewRadius={props.previewRadius}
        style={props.style}
      >
        {props.children}
      </HoldMenu>
      {selecting ? (
        <Sheet onClose={stopSelecting} open title="Select text">
          <SelectableText
            selectable
            selectionColor={color.selectionHighlight}
            style={{
              ...type.reading,
              color: color.text,
              paddingHorizontal: space[16],
              paddingVertical: space[8],
            }}
          >
            {props.text}
          </SelectableText>
        </Sheet>
      ) : null}
    </>
  );
}

/**
 * A message still waiting for the agent: held, the actions the Host allows on
 * it; tapped, whatever the list of waiting messages makes of a tap.
 */
export function WaitingHold(props: {
  readonly actions: readonly LinkAction[];
  readonly children: ReactNode;
  readonly onAction: (id: string) => void;
  readonly onPress?: (() => void) | undefined;
  readonly previewBottomEndRadius: number;
  readonly previewRadius: number;
  readonly style?: StyleProp<ViewStyle>;
}): ReactNode {
  return (
    <HoldMenu
      actions={props.actions}
      onAction={props.onAction}
      onPress={props.onPress}
      previewBottomEndRadius={props.previewBottomEndRadius}
      previewRadius={props.previewRadius}
      style={props.style}
    >
      {props.children}
    </HoldMenu>
  );
}

/**
 * The same actions under what a hold has to leave alone: a task's selectable words, a visual, a
 * person's files sent with no words.
 */
export function MessageMore(
  props: Pick<MessageOptions, "onActivity" | "onEdit" | "onFork" | "onReply" | "reportId" | "text">,
): ReactNode {
  const { act, actions } = useMessageActions({ ...props, selectable: true });
  return <MessageMenu actions={actions} onAction={act} />;
}
