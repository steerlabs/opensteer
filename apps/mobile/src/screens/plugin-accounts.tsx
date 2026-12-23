import {
  updatePluginAccount,
  type ConnectedAccountView,
  installPlugin,
  matchingSignIns,
  ownAppInstallFailure,
  pluginAccountRemoval,
  pluginAccountRowDetail,
  pluginCatalogInstalled,
  pluginCatalogReader,
  pluginOwnAppRemoval,
  readPluginAccounts,
  removePluginAccount,
  removePluginOwnApp,
  signInPluginsText,
  subscribePluginCatalogInvalidation,
  type PluginRequirementTarget,
  type PluginSignInView,
} from "@opensteer/client/plugins";
import type { HostClient } from "@opensteer/client/host";
import {
  useDebouncedValue,
  usePagedList,
  usePluginEngine,
  usePluginsList,
} from "@opensteer/client/react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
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
    <PluginAccounts
      deploymentId={route.params.deploymentId}
      host={host}
      key={route.params.deploymentId}
    />
  ) : (
    <DeploymentGate deploymentId={route.params.deploymentId} />
  );
}

function PluginAccounts({ deploymentId, host }: { deploymentId: string; host: HostClient }) {
  const navigation = useNavigation();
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
      return fresh.accounts.some((account) => account.id === id)
        ? notDone("removed")
        : { kind: "confirmed", value: undefined };
    },
  });
  const [adding, setAdding] = useState(false);
  const removeApp = useScreenAction(host, "remove-own-app", {
    label: "remove your app",
    done: "removed",
    happened: "your app was removed",
    execute: async (id: string) => {
      await removePluginOwnApp(host, id);
      accounts.reload();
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
    : accounts.data.accounts.length === 0
      ? [
          {
            key: "none",
            kind: "text",
            label: "No saved accounts",
            detail: "Connecting an account to a plugin saves it here.",
          },
        ]
      : accounts.data.accounts.map((row) => {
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
  const { ownApps, signIns = [] } = accounts.data ?? {};
  const setUp = (target: PluginRequirementTarget) => {
    setAdding(false);
    navigation.navigate("PluginConnect", { deploymentId, ...target, purpose: "own-app" });
  };
  if (ownApps)
    sections.push({
      key: "own-apps",
      title: "Your own apps",
      rows: [
        ...ownApps.map((app): NativeSettingsRow => {
          const text = pluginOwnAppRemoval(app);
          const remove = () =>
            confirmDestructive({
              title: text.title,
              message: text.message,
              confirm: text.confirm,
              onConfirm: () => void removeApp.run(app.id),
            });
          // Its codes are pasted through a plugin that signs in there.
          const through = signIns.find(({ service }) => service.name === app.service.name);
          return {
            key: app.id,
            kind: "button",
            label: app.service.name,
            detail: app.clientId,
            mark: { definitionId: app.service.name.toLocaleLowerCase(), name: app.service.name },
            disabled: removeApp.running,
            onPress: through ? () => setUp(through.target) : remove,
            opens: !!through,
            actions: [
              ...(through
                ? [{ label: "Replace codes", onPress: () => setUp(through.target) }]
                : []),
              { label: "Remove", destructive: true, onPress: remove },
            ],
          };
        }),
        { key: "add", kind: "button", label: "Add an app", onPress: () => setAdding(true) },
      ],
      footer: settingsFooter(removeApp.line) ?? {
        text: "Sign in with these instead of Opensteer's.",
      },
    });
  return (
    <>
      <NativeSettingsPage sections={sections} />
      {adding ? (
        <ChooseService
          host={host}
          onChoose={setUp}
          onClose={() => setAdding(false)}
          signIns={signIns}
        />
      ) : null}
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

/** Which service to add an app for: those of the plugins installed, then any in the catalog. */
function ChooseService({
  host,
  onChoose,
  onClose,
  signIns,
}: {
  host: HostClient;
  onChoose: (target: PluginRequirementTarget) => void;
  onClose: () => void;
  signIns: readonly PluginSignInView[];
}) {
  const [query, setQuery] = useState("");
  const search = useDebouncedValue(query.trim());
  const installed = usePluginsList(host).state;
  const list = usePagedList(
    search ? pluginCatalogReader(host, search) : null,
    `own-app-catalog:${search}`,
    host,
    subscribePluginCatalogInvalidation(host),
  );
  const action = usePluginAction(host, "own-app-install", "install this plugin", "installed");
  const found = matchingSignIns(signIns, query);
  const catalog = search
    ? list.items
        .filter(
          (entry) =>
            entry.auth.some(({ kind }) => kind === "oauth2") &&
            !pluginCatalogInstalled(entry, installed.plugins ?? []),
        )
        .slice(0, 6)
    : [];
  return (
    <NativeSettingsPage
      sheet={{ title: "Which service?", onClose }}
      sections={[
        {
          key: "search",
          title: "",
          rows: [
            { key: "search", kind: "input", label: "Search", value: query, onChange: setQuery },
          ],
          ...(action.footer ? { footer: action.footer } : {}),
        },
        ...(found.length
          ? [
              {
                key: "installed",
                title: "Your plugins",
                rows: found.map((signIn): NativeSettingsRow => {
                  const plugins = signInPluginsText(signIn);
                  return {
                    key: `${signIn.target.pluginId}:${signIn.target.requirement}`,
                    kind: "button",
                    label: signIn.service.name,
                    ...(plugins ? { detail: plugins } : {}),
                    mark: {
                      definitionId: signIn.service.name.toLocaleLowerCase(),
                      name: signIn.service.name,
                    },
                    opens: true,
                    onPress: () => onChoose(signIn.target),
                  };
                }),
              },
            ]
          : []),
        ...(catalog.length
          ? [
              {
                key: "catalog",
                title: "Not installed yet",
                rows: catalog.map((entry): NativeSettingsRow => ({
                  key: entry.id,
                  kind: "button",
                  label: action.pending === entry.id ? `Installing ${entry.name}…` : entry.name,
                  detail: "Install it and add your app",
                  mark: {
                    definitionId: entry.id,
                    name: entry.name,
                    plugin: { hostClient: host, iconRef: entry.iconRef },
                  },
                  disabled: action.pending !== null,
                  onPress: () =>
                    action.run(entry.id, async () => {
                      const result = await installPlugin(host, {
                        kind: "catalog",
                        catalogId: entry.id,
                      });
                      if (result.status !== "installed")
                        action.setError(ownAppInstallFailure(entry));
                      else if (result.needs) onChoose(result.needs);
                    }),
                })),
              },
            ]
          : []),
      ]}
    />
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
