import {
  updatePluginAccount,
  type ConnectedAccountView,
  pluginAccountRemoval,
  pluginAccountRowDetail,
  readPluginAccounts,
  removePluginAccount,
} from "@opensteer/client/plugins";
import type { HostClient } from "@opensteer/client/host";
import { usePluginEngine } from "@opensteer/client/react";
import type { StaticScreenProps } from "@react-navigation/native";
import { useState, type ReactNode } from "react";
import { confirmDestructive } from "./confirm.js";
import { DeploymentGate, useAttachedHost } from "./deployment-gate.js";
import { NativeSettingsPage } from "./native-settings-page.js";
import type { NativeSettingsRow, NativeSettingsSection } from "./native-settings-page.types.js";
import { notDone, settingsFooter, useScreenAction } from "../ui/client-feedback.js";
import { engineSection, usePluginAction } from "./plugins.js";
import { usePluginRead } from "./use-plugin-read.js";

/**
 * Every saved account on a phone, whichever plugins use it, so one can be
 * removed even after the last plugin that used it is gone.
 */
export function PluginAccountsScreen({
  route,
}: StaticScreenProps<{ readonly deploymentId: string }>): ReactNode {
  const host = useAttachedHost(route.params.deploymentId);
  return host ? (
    <PluginAccounts host={host} key={route.params.deploymentId} />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function PluginAccounts({ host }: { host: HostClient }) {
  const accounts = usePluginRead(
    host,
    () => readPluginAccounts(host),
    "plugin-accounts",
    "your accounts",
  );
  const engine = usePluginEngine(host, null);
  const canEdit = host.pluginAccountAccessAvailable?.();
  const [editing, setEditing] = useState<ConnectedAccountView | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const action = useScreenAction(host, "remove-plugin-account", {
    label: "remove this account",
    done: "removed",
    happened: "the account was removed",
    execute: async (id: string) => {
      await removePluginAccount(host, id);
      accounts.reload();
    },
    reconcile: async (id) => {
      const fresh = await readPluginAccounts(host);
      accounts.reload();
      return fresh.some((account) => account.id === id)
        ? notDone("removed")
        : { kind: "confirmed", value: undefined };
    },
  });
  const sections: NativeSettingsSection[] = [];
  const notice = accounts.data ? null : engineSection(engine);
  if (notice) sections.push(notice);
  const rows: NativeSettingsRow[] = !accounts.data
    ? accounts.error
      ? [
          { key: "error", kind: "status", tone: "bad", label: accounts.error },
          {
            key: "retry",
            kind: "button",
            label: "Try again",
            onPress: () => void accounts.reload(),
          },
        ]
      : [{ key: "loading", kind: "text", label: "Loading accounts…" }]
    : accounts.data.length === 0
      ? [
          {
            key: "none",
            kind: "text",
            label: "No saved accounts",
            detail: "Connecting an account to a plugin saves it here.",
          },
        ]
      : accounts.data.map((row) => {
          const label = row.label || row.id;
          const remove = () => {
            const text = pluginAccountRemoval(row);
            confirmDestructive({
              title: text.title,
              message: text.message,
              confirm: text.confirm,
              onConfirm: () => {
                setRemoving(row.id);
                void action.run(row.id).finally(() => setRemoving(null));
              },
            });
          };
          return {
            key: row.id,
            kind: "button",
            label: removing === row.id ? `Removing ${label}…` : label,
            detail: pluginAccountRowDetail(row),
            mark: { definitionId: row.provider, name: row.providerName },
            disabled: action.running,
            onPress: canEdit ? () => setEditing(row) : remove,
            opens: !!canEdit,
            actions: [
              ...(canEdit ? [{ label: "Edit", onPress: () => setEditing(row) }] : []),
              { label: "Remove", destructive: true, onPress: remove },
            ],
          } satisfies NativeSettingsRow;
        });
  sections.push({
    key: "accounts",
    title: "Connected accounts",
    rows,
    footer: settingsFooter(action.line) ?? {
      text: canEdit
        ? "Saved on this computer for your plugins. Tap to edit the name and description across plugins. Use the account menu to remove it."
        : "Saved on this computer for your plugins. Tap an account to remove it.",
    },
  });
  return (
    <>
      <NativeSettingsPage sections={sections} />
      {editing ? (
        <EditPluginAccount
          host={host}
          account={editing}
          onClose={() => setEditing(null)}
          onSaved={accounts.reload}
        />
      ) : null}
    </>
  );
}

export function EditPluginAccount({
  host,
  account,
  onClose,
  onSaved,
}: {
  host: HostClient;
  account: ConnectedAccountView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const action = usePluginAction(host, `edit-account:${account.id}`, "edit this account", "saved");
  const [label, setLabel] = useState(account.label);
  const [description, setDescription] = useState(account.description ?? "");
  const name = label.trim();
  const note = description.trim();
  const valid = name.length > 0 && name.length <= 120 && note.length <= 500;
  const save = () => {
    if (!valid) return;
    action.run("edit", async () => {
      await updatePluginAccount(host, {
        accountId: account.id,
        label: name,
        description: note || null,
      });
      onClose();
      onSaved();
    });
  };
  return (
    <NativeSettingsPage
      sheet={{ title: "Edit account", onClose }}
      sections={[
        {
          key: "edit",
          title: account.identity ?? "",
          rows: [
            { key: "name", kind: "input", label: "Name", value: label, onChange: setLabel },
            {
              key: "description",
              kind: "input",
              label: "Description (optional)",
              value: description,
              onChange: setDescription,
              onSubmit: save,
            },
            {
              key: "save",
              kind: "primary",
              label: action.pending ? "Saving…" : "Save",
              disabled: !valid || !!action.pending,
              onPress: save,
            },
          ],
          footer: action.footer ?? {
            text:
              name.length > 120 || note.length > 500
                ? "Use up to 120 characters for the name and 500 for the description."
                : "These details are visible to agents in every plugin that uses the account.",
          },
        },
      ]}
    />
  );
}
