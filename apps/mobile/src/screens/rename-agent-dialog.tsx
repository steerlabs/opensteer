import {
  connectedAgentLabelMaxLength,
  renameConnectedAgent,
  type ConnectedAgentsClient,
} from "@opensteer/client/host";
import type { AgentConnection } from "@opensteer/protocol";
import { useState, type ReactNode } from "react";
import { KeyboardAvoidingView, Platform, StyleSheet, View } from "react-native";
import { material, space } from "../theme.js";
import { AppText, Field, PrimaryButton, SecondaryButton } from "../ui/primitives.js";
import { Modal } from "../ui/modal.js";

/** What a rename that did not save says, by why. */
const unsaved = {
  invalid: `Use a name of 1 to ${connectedAgentLabelMaxLength} characters.`,
  conflict: "It was changed somewhere else just now. Check its name, then rename it again.",
  gone: "This agent is no longer connected.",
  failed: "Couldn’t rename it. Try again.",
} as const;

/**
 * Renames a connected agent to the person's own word for it, in the same dialog a task is
 * renamed in: its name selected, ready to type over, Save and Cancel. A name the same as it was
 * closes without sending anything; a blank or overlong one, or one the Home refused, says why in
 * place and keeps what was typed.
 */
export function RenameAgentDialog(props: {
  readonly agents: Pick<ConnectedAgentsClient, "update">;
  readonly connection: Pick<AgentConnection, "id" | "label" | "grantRevision">;
  readonly onClose: () => void;
}): ReactNode {
  const [value, setValue] = useState(props.connection.label);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    const result = await renameConnectedAgent(props.agents, props.connection, value).catch(
      () => ({ kind: "failed" }) as const,
    );
    if (result.kind === "saved" || result.kind === "unchanged") {
      props.onClose();
      return;
    }
    setError(unsaved[result.kind]);
    setSaving(false);
  };
  return (
    <Modal transparent animationType="fade" visible onRequestClose={props.onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={styles.backdrop}
      >
        <View accessibilityViewIsModal style={styles.dialog}>
          <AppText role="title">Rename agent</AppText>
          <Field
            label="Name"
            input={{
              autoFocus: true,
              selectTextOnFocus: true,
              value,
              onChangeText: setValue,
              maxLength: connectedAgentLabelMaxLength,
              editable: !saving,
              returnKeyType: "done",
              onSubmitEditing: () => {
                void save();
              },
            }}
          />
          {error ? (
            <View accessibilityRole="alert">
              <AppText tone="danger">{error}</AppText>
            </View>
          ) : null}
          <View style={styles.actions}>
            <SecondaryButton compact label="Cancel" onPress={props.onClose} />
            <PrimaryButton
              compact
              disabled={saving}
              label={saving ? "Saving…" : "Save"}
              onPress={() => {
                void save();
              }}
            />
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  actions: { flexDirection: "row", gap: space[12], justifyContent: "flex-end" },
  backdrop: {
    backgroundColor: "rgba(0,0,0,0.6)",
    flex: 1,
    justifyContent: "center",
    padding: space[24],
  },
  dialog: {
    ...material.float,
    alignSelf: "center",
    borderRadius: 16,
    gap: space[16],
    maxWidth: 420,
    padding: space[20],
    width: "100%",
  },
});
