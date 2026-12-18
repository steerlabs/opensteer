import type { HostClient, TaskGroupRows } from "@opensteer/client/host";
import {
  normalizeTaskGroupName,
  TaskGroupNameSchema,
  taskGroupNameKey,
  taskGroupNameMaxLength,
} from "@opensteer/core";
import * as Haptics from "expo-haptics";
import { useState, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { space } from "../theme.js";
import { actOnce, outcomeLine } from "../ui/client-feedback.js";
import { AppText, Field, PrimaryButton } from "../ui/primitives.js";
import { Sheet } from "../ui/sheet.js";

type GroupName = Pick<TaskGroupRows, "id" | "name">;

/** A group's name: a new group's, or the one it is renamed to. */
export function GroupNameForm({
  host,
  onClose,
  onCreated,
  renaming,
  threadId,
}: {
  readonly host: HostClient;
  /** Also once the group is saved, after `onCreated`. */
  readonly onClose: () => void;
  readonly onCreated: (id: string) => void;
  readonly renaming?:
    { readonly group: GroupName; readonly groups: readonly GroupName[] } | undefined;
  /** The task the new group is made from. */
  readonly threadId?: string | undefined;
}): ReactNode {
  const group = renaming?.group;
  const [value, setValue] = useState(group?.name ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const name = normalizeTaskGroupName(value);
  const valid = TaskGroupNameSchema.safeParse(name).success;
  const save = async () => {
    if (busy || !valid) return;
    const existing = renaming?.groups.find(
      (item) => taskGroupNameKey(item.name) === taskGroupNameKey(name),
    );
    if (existing && existing.id !== group?.id)
      return setError(`You already have a group called ${existing.name}.`);
    setBusy(true);
    // Made from a task, the group stands where the task stood and holds it, in one step; a name
    // the person already has is that group, and the task goes atop it.
    const result = await actOnce(
      host,
      { label: "save this group", done: "saved", happened: "this group was saved" },
      async () => {
        if (!group) return host.createTaskGroup(name, threadId);
        if (name !== group.name) await host.renameTaskGroup(group.id, name);
        return group.id;
      },
    );
    if (result.kind !== "confirmed") {
      setError(outcomeLine(result)?.text ?? "Couldn’t save this group.");
      setBusy(false);
      return;
    }
    void Haptics.selectionAsync();
    if (!group) onCreated(result.value);
    onClose();
  };
  return (
    <>
      <View style={styles.form}>
        <Field
          label="Group name"
          input={{
            autoFocus: true,
            // Android selects again after a first letter typed in an empty field, and the next
            // letter takes its place: only a name already there is selected.
            selectTextOnFocus: group !== undefined,
            maxLength: taskGroupNameMaxLength,
            value,
            editable: !busy,
            onChangeText: (text) => {
              setError(null);
              setValue(text);
            },
            returnKeyType: "done",
            onSubmitEditing: () => void save(),
          }}
        />
        <PrimaryButton
          label={group ? "Save" : "Create"}
          disabled={busy || !valid}
          onPress={() => void save()}
        />
      </View>
      {error ? (
        <AppText role="secondary" tone="danger">
          {error}
        </AppText>
      ) : null}
    </>
  );
}

/** Asks for a new group's name, where the group is wanted for something else than the list. */
export function NewGroupSheet(props: {
  readonly host: HostClient;
  readonly onClose: () => void;
  readonly onCreated: (id: string) => void;
}): ReactNode {
  return (
    <Sheet open title="New group" onClose={props.onClose}>
      <GroupNameForm {...props} />
    </Sheet>
  );
}

const styles = StyleSheet.create({
  form: { gap: space[16], padding: space[16] },
});
