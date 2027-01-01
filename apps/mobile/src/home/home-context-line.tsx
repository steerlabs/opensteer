import {
  canStartTaskOnComputer,
  folderName,
  taskGroupOffer,
  wakesForTask,
  type ExecutionComputer,
  type NewTaskPlacePart,
} from "@opensteer/client/host";
import { isAbsoluteThreadFolder, type TaskGroupView } from "@opensteer/core";
import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { color, controlFontScaleLimit, space, touchTarget } from "../theme.js";
import { NativeMenu, type NativeMenuOption } from "../thread/composer-menu.js";
import { Symbol } from "../ui/symbol.js";
import { computerOptions, type HomeComputerChoice } from "./computer-options.js";
import { useHomeStage } from "./home-stage.js";
import { AppText } from "../ui/primitives.js";

interface HomeComputerStatus {
  readonly label: string;
  readonly dot: string;
}

export function homeComputerStatus(
  computer: ExecutionComputer | null,
  connection: "offline" | "ready",
): HomeComputerStatus | null {
  if (connection === "ready" && computer?.trafficRestUntil !== undefined) return null;
  if (connection === "ready" && computer && wakesForTask(computer))
    return { label: "Asleep", dot: color.mutedDim };
  if (connection === "offline" || computer?.online === false)
    return { label: "Offline", dot: color.mutedDim };
  if (computer && !canStartTaskOnComputer(computer))
    return { label: computer.detail, dot: color.red };
  return null;
}

/** The groups a new task could start in. */
export interface HomeGroupChoice {
  /** The one it starts in; null for none. */
  readonly group: TaskGroupView | null;
  readonly groups: readonly TaskGroupView[];
  readonly onGroup: (groupId: string | null) => void;
  readonly onNewGroup: () => void;
}

/**
 * Where the task being written will go, read as one line: "Run on Mac mini in Sales", each name
 * a menu. The computer's state stands under it, also while there is nothing to choose.
 */
export function HomeContextLine(
  props: HomeComputerChoice &
    HomeGroupChoice & {
      readonly fallbackName: string | null;
      readonly onClearFolder: (() => void) | undefined;
      /** What can be chosen, in the order it reads (`newTaskPlace`). */
      readonly place: readonly NewTaskPlacePart[];
      readonly status: HomeComputerStatus | null;
    },
): ReactNode {
  const { centered } = useHomeStage();
  // iOS takes a menu's width from what it holds (`menu-view.ios.tsx`), so a long name is told
  // the room the line has rather than squeezed into it.
  const [room, setRoom] = useState<number | null>(null);
  const { place, status } = props;
  const name = props.computers.selected?.name ?? (props.fallbackName?.trim() || "This computer");
  const named = place.some((part) => part.kind === "computer");
  const folder = place.find((part) => part.kind === "folder")?.name ?? "";
  const menus = {
    computer: {
      label: status ? `Run on ${name}, ${status.label}` : `Run on ${name}`,
      hint: "Choose which computer runs this task",
      options: [computerOptions(props)],
    },
    folder: {
      label: `Folder: ${folder}`,
      hint: "Choose which folder this task works in",
      options: [folderOptions(folder, props.onClearFolder)],
    },
    group: {
      label: props.group ? `Group: ${props.group.name}` : taskGroupOffer(null).label,
      hint: "Choose which group this task starts in",
      options: groupOptions(props),
    },
  };
  return (
    <View style={styles.context}>
      {place.length > 0 ? (
        <View
          onLayout={({ nativeEvent }) => setRoom(nativeEvent.layout.width)}
          style={[styles.line, centered && styles.lineCentered]}
          testID="task-place"
        >
          {place.map((part) => {
            const menu = menus[part.kind];
            if (part.kind === "computer" && folder && !isAbsoluteThreadFolder(folder))
              return (
                <View key={part.kind} style={[styles.part, room !== null && { maxWidth: room }]}>
                  <AppText {...wordsProps} numberOfLines={1} style={styles.words}>
                    {`${part.lead} `}
                    <AppText inline style={styles.name}>
                      {part.name}
                    </AppText>
                  </AppText>
                </View>
              );
            return (
              <NativeMenu
                accessibilityHint={menu.hint}
                accessibilityLabel={menu.label}
                disabledReason={props.disabledReason}
                key={part.kind}
                options={menu.options}
              >
                <View style={[styles.part, room !== null && { maxWidth: room }]}>
                  {part.name === null ? (
                    <>
                      <Symbol name="plus" size={13} tint={color.muted} />
                      <AppText {...wordsProps} numberOfLines={1} style={styles.words}>
                        {menu.label}
                      </AppText>
                    </>
                  ) : part.kind === "folder" ? (
                    <>
                      {part.lead === null ? null : <AppText {...wordsProps}>{part.lead}</AppText>}
                      <Symbol name="folder" size={15} tint={color.muted} />
                      {/* Its own name, as a title bar says it: its path is in its menu and in
                          what is read out. A name too long for the row keeps its start and end. */}
                      <AppText
                        {...wordsProps}
                        ellipsizeMode="middle"
                        numberOfLines={1}
                        style={[styles.name, styles.words]}
                      >
                        {folderName(part.name)}
                      </AppText>
                    </>
                  ) : (
                    <AppText {...wordsProps} numberOfLines={1} style={styles.words}>
                      {`${part.lead} `}
                      <AppText inline style={styles.name}>
                        {part.name}
                      </AppText>
                    </AppText>
                  )}
                  {part.name === null ? null : (
                    <Symbol name="chevron.down" size={12} tint={color.muted} />
                  )}
                </View>
              </NativeMenu>
            );
          })}
        </View>
      ) : null}
      {status ? (
        <View
          accessibilityLabel={`${name}, ${status.label.toLocaleLowerCase()}`}
          accessible
          style={[styles.status, centered && styles.statusCentered]}
        >
          <View style={[styles.dot, { backgroundColor: status.dot }]} />
          <AppText role="caption" style={styles.words} tone="muted">
            {named ? null : (
              <AppText inline style={styles.name}>
                {name}
              </AppText>
            )}
            {named ? status.label : ` · ${status.label}`}
          </AppText>
        </View>
      ) : null}
    </View>
  );
}

const wordsProps = {
  maxFontSizeMultiplier: controlFontScaleLimit,
  role: "body",
  tone: "muted",
} as const;

function groupOptions(choice: HomeGroupChoice): readonly (readonly NativeMenuOption[])[] {
  const chosen = choice.group?.id ?? null;
  const { remove } = taskGroupOffer(chosen);
  return [
    choice.groups.map(({ id, name }) => ({
      id: `group:${id}`,
      label: name,
      onPress: () => {
        if (id !== chosen) choice.onGroup(id);
      },
      selected: id === chosen,
    })),
    [
      {
        icon: "plus.square.on.square",
        id: "create",
        label: "New group…",
        onPress: choice.onNewGroup,
      },
      ...(remove ? [{ id: "remove", label: remove, onPress: () => choice.onGroup(null) }] : []),
    ],
  ];
}

/** The folder a page or an app asked for, by its name and under it its path; and the way out. */
function folderOptions(
  folder: string,
  onClear: (() => void) | undefined,
): readonly NativeMenuOption[] {
  return [
    {
      detail: folder,
      id: "folder",
      label: folderName(folder),
      onPress: () => undefined,
      selected: true,
    },
    ...(onClear ? [{ id: "home", label: "Agent home", onPress: onClear, selected: false }] : []),
  ];
}

const styles = StyleSheet.create({
  context: { alignSelf: "stretch", gap: space[4] },
  dot: { borderRadius: 4, height: 7, width: 7 },
  line: { columnGap: space[8], flexDirection: "row", flexWrap: "wrap" },
  lineCentered: { justifyContent: "center" },
  name: { color: color.textSoft, fontWeight: "600" },
  part: { alignItems: "center", flexDirection: "row", gap: space[6], minHeight: touchTarget },
  status: { alignItems: "center", flexDirection: "row", gap: space[8], maxWidth: "100%" },
  statusCentered: { alignSelf: "center" },
  words: { flexShrink: 1 },
});
