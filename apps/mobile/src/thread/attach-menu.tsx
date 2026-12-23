import { useNavigation } from "@react-navigation/native";
import { useRef, type ReactNode } from "react";
import { AccessibilityInfo, findNodeHandle, type HostInstance } from "react-native";
import type { AttachmentSource } from "../platform/attachment-draft-files.js";
import type { AddTabsParams } from "../screens/add-tabs.js";
import { attachmentsFull } from "./attach.js";
import { ComposerGlyph } from "./composer-bar.js";
import { useComposerCamera } from "./composer-camera.js";
import { NativeMenu, type NativeMenuOption } from "./composer-menu.js";

/**
 * The `+` of every composer: Camera, Photos, Files and Tabs, and nothing else. It only adds to
 * the message or answer; everything about a task itself is in the task's own controls.
 */
export function AttachMenu(props: {
  /** What opens it where it is not the bar's `+`, such as the row under a question on its card. */
  readonly children?: ReactNode;
  readonly holder: "message" | "answer";
  /** How many files it holds already. */
  readonly held: number;
  /** Why nothing can be added right now, said when `+` is tapped; null when it can. */
  readonly blocked: string | null;
  readonly onPick: (from: "photos" | "files") => void;
  readonly onTake: (photo: AttachmentSource) => void;
  /** The draft Tabs adds to. Null where there is no tab to add, or an answer, which takes files only. */
  readonly tabs: AddTabsParams | null;
  readonly onPresent?: (() => void) | undefined;
  readonly onSettle?: (() => void) | undefined;
}): ReactNode {
  const { holder, tabs } = props;
  const navigation = useNavigation();
  const openCamera = useComposerCamera();
  const trigger = useRef<HostInstance>(null);
  const full = attachmentsFull(holder, props.held);
  const file = (option: Omit<NativeMenuOption, "disabled">): NativeMenuOption => ({
    ...option,
    disabled: full !== null,
  });
  return (
    <NativeMenu
      accessibilityLabel={holder === "message" ? "Add to your message" : "Add to your answer"}
      // A full message can still take a tab, so its menu opens and says why the rest are off.
      disabledReason={props.blocked ?? (tabs === null ? full : null)}
      {...(props.onPresent === undefined ? {} : { onPresent: props.onPresent })}
      {...(props.onSettle === undefined ? {} : { onSettle: props.onSettle })}
      options={[
        file({
          icon: "camera",
          id: "camera",
          label: "Camera",
          onPress: () =>
            openCamera({
              onClosed: () => {
                const handle = findNodeHandle(trigger.current);
                if (typeof handle === "number") AccessibilityInfo.setAccessibilityFocus(handle);
              },
              onPhoto: props.onTake,
            }),
        }),
        file({
          icon: "photo",
          id: "photos",
          label: "Photos",
          onPress: () => props.onPick("photos"),
        }),
        file({
          icon: "paperclip",
          id: "files",
          label: "Files",
          onPress: () => props.onPick("files"),
        }),
        ...(tabs === null
          ? []
          : [
              {
                icon: "square.on.square" as const,
                id: "tabs",
                label: "Tabs",
                onPress: () => navigation.navigate("AddTabs", tabs),
              },
            ]),
      ]}
      inOrder
      {...(full === null ? {} : { title: full })}
      triggerRef={trigger}
    >
      {props.children ?? <ComposerGlyph icon="plus" />}
    </NativeMenu>
  );
}
