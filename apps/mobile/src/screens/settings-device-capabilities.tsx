import { useState } from "react";
import { StyleSheet, TextInput, View } from "react-native";
import { useNavigation } from "@react-navigation/native";
import { mutationIdempotencyKey, unwrapRpcResult, type HostClient } from "@opensteer/client/host";
import {
  MachineAccessPolicySchema,
  type MachineAccessPolicy,
  type MachineSummary,
} from "@opensteer/protocol";
import { usePluginRead } from "./use-plugin-read.js";
import { ActionLine } from "../ui/action-line.js";
import { notDone, useScreenAction } from "../ui/client-feedback.js";
import { space, touchTarget } from "../theme.js";
import { AppText, SecondaryButton, SwitchRow } from "../ui/primitives.js";

/**
 * What agents may use on a device besides its switches: its own apps, each opening its page,
 * Terminal and shared folders. Who may use Terminal and folders is the device page's chips.
 */
export function SettingsDeviceCapabilities({
  host,
  machine,
  deploymentId,
}: {
  readonly host: HostClient;
  readonly machine: MachineSummary;
  readonly deploymentId: string;
}) {
  const navigation = useNavigation();
  const [invalid, setInvalid] = useState<string | null>(null);
  const [folder, setFolder] = useState("");
  const [folderWritable, setFolderWritable] = useState(false);
  const installed = usePluginRead(
    host,
    machine.apps?.length
      ? () => host.rpc["plugins.installed.list"]({}).then(unwrapRpcResult)
      : null,
    `device-apps:${machine.id}`,
    "device apps",
  );
  const apps =
    installed.data?.local.filter(
      (tool) => tool.kind === "device-app" && tool.computer?.id === machine.id,
    ) ?? [];
  const machineNow = () => host.getSnapshot().machines.find((row) => row.id === machine.id);
  const access = useScreenAction(host, `machine-access:${machine.id}`, {
    label: "change access",
    done: "changed",
    happened: "access changed",
    execute: async (input: { readonly revision: number; readonly policy: MachineAccessPolicy }) => {
      await host.dispatch({
        type: "machine.access.update",
        runnerId: machine.id,
        expectedRevision: input.revision,
        policy: input.policy,
        idempotencyKey: mutationIdempotencyKey("device-access"),
      });
    },
    // A newer revision means the computer took a change.
    reconcile: async (input) => {
      const revision = machineNow()?.access?.revision;
      if (revision === undefined) return null;
      return revision > input.revision
        ? { kind: "confirmed", value: undefined }
        : notDone("changed");
    },
  });
  const pending = access.running;
  const line = access.line;
  function change(policy: MachineAccessPolicy) {
    if (!machine.access) return;
    const parsed = MachineAccessPolicySchema.safeParse(policy);
    if (!parsed.success) {
      // A validator's issue is never drawn as it is: the screen says what to check.
      setInvalid("Check the folder path.");
      return;
    }
    setInvalid(null);
    void access.run({ revision: machine.access.revision, policy: parsed.data });
  }
  return (
    <View style={styles.block}>
      {apps.map((tool) => (
        <SecondaryButton
          key={tool.id}
          label={tool.title}
          onPress={() =>
            navigation.navigate("SettingsDeviceDataTools", { deploymentId, id: tool.id })
          }
        />
      ))}
      {machine.access ? (
        <>
          {/* Who can use it is chosen on the Device page, as chips. */}
          {machine.allowedModules.includes("shell") ? (
            <SwitchRow
              label="Terminal"
              value={machine.access.policy.commands}
              disabled={pending}
              onChange={(commands) => change({ ...machine.access!.policy, commands })}
            />
          ) : null}
          <AppText>Folders</AppText>
          {machine.access.policy.shares.map((share) => (
            <View key={share.path}>
              <AppText>
                {share.path} · {share.mode === "read" ? "Read only" : "Read and write"}
              </AppText>
              <SwitchRow
                label={`Allow changes to ${share.path}`}
                value={share.mode === "read-write"}
                disabled={pending}
                onChange={(writable) =>
                  change({
                    ...machine.access!.policy,
                    shares: machine.access!.policy.shares.map((item) =>
                      item.path === share.path
                        ? { ...item, mode: writable ? "read-write" : "read" }
                        : item,
                    ),
                  })
                }
              />
              <SecondaryButton
                label={`Stop sharing ${share.path}`}
                disabled={pending}
                onPress={() =>
                  change({
                    ...machine.access!.policy,
                    shares: machine.access!.policy.shares.filter(
                      (item) => item.path !== share.path,
                    ),
                  })
                }
              />
            </View>
          ))}
          <TextInput
            accessibilityLabel="Folder path on this computer"
            placeholder="/absolute/folder/path"
            value={folder}
            onChangeText={setFolder}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.field}
          />
          <SwitchRow
            label="Allow changes in new folder"
            value={folderWritable}
            disabled={pending}
            onChange={setFolderWritable}
          />
          <SecondaryButton
            label={folderWritable ? "Share folder read and write" : "Share folder read only"}
            disabled={pending || !folder.trim()}
            onPress={() =>
              change({
                ...machine.access!.policy,
                shares: [
                  ...machine.access!.policy.shares,
                  { path: folder.trim(), mode: folderWritable ? "read-write" : "read" },
                ],
              })
            }
          />
        </>
      ) : null}
      {invalid ? (
        <AppText role="caption" tone="danger">
          {invalid}
        </AppText>
      ) : line ? (
        <ActionLine line={line} onDismiss={access.dismiss} />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  block: { gap: space[12] },
  field: { minHeight: touchTarget },
});
