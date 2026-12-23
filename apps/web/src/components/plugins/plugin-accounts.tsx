import { useAction } from "../use-action.js";
import { ActionLine } from "../action-line.js";
import { useEffect, useId, useState } from "react";
import { Link } from "react-router";
import {
  pluginAccountRemoval,
  pluginAccountDetail,
  updatePluginAccount,
  type ConnectedAccountView,
  pluginEngineRefusal,
  readPluginAccounts,
  removePluginAccount,
  type PluginAccountView,
} from "@opensteer/client/plugins";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { IntegrationIcon } from "../integration-icon.js";
import { LoadingRows } from "../loading-rows.js";
import { SectionHeader, SettingsError } from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { OwnApps } from "./own-apps.js";
import { EngineNotice, pluginPath, pluginsPath, usePluginEngine } from "./plugins-area.js";

/**
 * Every saved account, whichever plugins use it, so one can be removed even
 * after the last plugin that used it is gone.
 */
export function PluginAccounts() {
  const { hostClient } = useShell();
  const accounts = useSettingsRead(() => readPluginAccounts(hostClient), "plugin-accounts");
  const refused = accounts.data ? null : pluginEngineRefusal(accounts.issue);
  const engine = usePluginEngine(refused);
  const [removing, setRemoving] = useState<PluginAccountView | null>(null);
  return (
    <div className="plugins-area">
      <Link className="plugins-back" to={pluginsPath}>
        <Icon name="arrow-left" />
        Plugins
      </Link>
      <SectionHeader
        title="Connected accounts"
        lead={
          hostClient.pluginAccountAccessAvailable?.()
            ? "Names and descriptions apply to every plugin that uses the account."
            : "Accounts saved on this computer for your plugins."
        }
      />
      <EngineNotice engine={accounts.data ? null : engine} />
      <SettingsError message={!refused ? accounts.error : null} />
      {accounts.data ? (
        accounts.data.accounts.length === 0 ? (
          <p className="settings-footnote">
            No saved accounts. Connecting an account to a plugin saves it here.
          </p>
        ) : (
          <div className="card" role="list">
            {accounts.data.accounts.map((row) => (
              <div className="card__row plugin-account" key={row.id} role="listitem">
                <IntegrationIcon id={row.provider} name={row.providerName} />
                <span className="card__row-body">
                  <span className="card__row-title">{row.label || row.id}</span>
                  {pluginAccountDetail(row) ? (
                    <span className="card__row-detail">{pluginAccountDetail(row)}</span>
                  ) : null}
                  <span className="card__row-detail">
                    {row.providerName} ·{" "}
                    {row.links.length ? (
                      <>
                        Used by{" "}
                        {row.links.map(({ pluginId, pluginName }, index) => (
                          <span key={pluginId}>
                            {index ? ", " : null}
                            <Link to={pluginPath(pluginId)}>{pluginName}</Link>
                          </span>
                        ))}
                      </>
                    ) : (
                      "Not used by any plugin"
                    )}
                  </span>
                </span>
                <AccountEditButton account={row} onSaved={accounts.reload} />
                <button
                  aria-label={`Remove ${row.label || row.id}`}
                  className="btn btn--small btn--ghost"
                  onClick={() => setRemoving(row)}
                  type="button"
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )
      ) : accounts.error ? (
        <button className="btn" onClick={accounts.reload} type="button">
          Try again
        </button>
      ) : (
        <LoadingRows label="Loading accounts" rows={3} />
      )}
      {accounts.data?.ownApps ? (
        <OwnApps
          apps={accounts.data.ownApps}
          onChanged={accounts.reload}
          signIns={accounts.data.signIns ?? []}
        />
      ) : null}
      {removing ? (
        <RemoveAccount
          onClose={() => setRemoving(null)}
          onRemoved={() => {
            setRemoving(null);
            accounts.reload();
          }}
          row={removing}
        />
      ) : null}
    </div>
  );
}

export function AccountEditButton({
  account,
  onSaved,
  disabled,
}: {
  readonly account: ConnectedAccountView;
  readonly onSaved: () => void;
  readonly disabled?: boolean;
}) {
  const { hostClient } = useShell();
  const [open, setOpen] = useState(false);
  if (!hostClient.pluginAccountAccessAvailable?.()) return null;
  return (
    <>
      <button
        className="btn btn--small btn--ghost"
        type="button"
        aria-label={`Edit ${account.label}`}
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        Edit
      </button>
      {open ? (
        <EditAccount account={account} onClose={() => setOpen(false)} onSaved={onSaved} />
      ) : null}
    </>
  );
}

function EditAccount({
  account,
  onClose,
  onSaved,
}: {
  readonly account: ConnectedAccountView;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const { hostClient } = useShell();
  const id = useId();
  const [label, setLabel] = useState(account.label);
  const [description, setDescription] = useState(account.description ?? "");
  const save = useAction(
    hostClient,
    {
      label: "edit this account",
      done: "saved",
      happened: "the changes were saved",
      execute: async () => {
        await updatePluginAccount(hostClient, {
          accountId: account.id,
          label: label.trim(),
          description: description.trim() || null,
        });
        onClose();
        onSaved();
      },
    },
    `edit-plugin-account:${account.id}`,
  );
  const changed =
    label.trim() !== account.label || description.trim() !== (account.description ?? "");
  const valid = changed && label.trim().length > 0 && !save.running;
  return (
    <Dialog labelledBy={id} narrow onClose={onClose} title={<span id={id}>Edit account</span>}>
      <form
        className="plugin-connect"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) void save.run(undefined);
        }}
      >
        {account.identity ? <p className="settings-footnote">{account.identity}</p> : null}
        <label className="plugins-field">
          <span>Name</span>
          <input
            className="text-input"
            value={label}
            onChange={(event) => setLabel(event.currentTarget.value)}
            maxLength={120}
            required
            disabled={save.running}
          />
        </label>
        <label className="plugins-field">
          <span>
            Description <span className="plugin-form__optional">(optional)</span>
          </span>
          <input
            className="text-input"
            value={description}
            placeholder="When to use this account"
            onChange={(event) => setDescription(event.currentTarget.value)}
            maxLength={500}
            disabled={save.running}
          />
        </label>
        <p className="settings-footnote">
          People and agents see these details in every plugin that uses this account.
        </p>
        {save.line ? <ActionLine line={save.line} wrap /> : null}
        <div className="action-buttons">
          <button
            className="btn btn--ghost"
            type="button"
            onClick={onClose}
            disabled={save.running}
          >
            Cancel
          </button>
          <button className="btn btn--primary" type="submit" disabled={!valid}>
            {save.running ? "Saving…" : "Save"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function RemoveAccount({
  onClose,
  onRemoved,
  row,
}: {
  readonly onClose: () => void;
  readonly onRemoved: () => void;
  readonly row: PluginAccountView;
}) {
  const { hostClient } = useShell();
  const action = useAction(
    hostClient,
    {
      label: "remove this account",
      done: "removed",
      happened: "the account was removed",
      execute: async () => {
        await removePluginAccount(hostClient, row.id);
      },
      reconcile: async () => {
        const { accounts } = await readPluginAccounts(hostClient);
        return accounts.some((account) => account.id === row.id)
          ? { kind: "not-sent", issue: { code: "not-sent", done: "removed" } }
          : { kind: "confirmed", value: undefined };
      },
    },
    `remove-plugin-account:${row.id}`,
  );
  const pending = action.running;
  const outcome = action.outcome;
  useEffect(() => {
    if (outcome?.kind === "confirmed") onRemoved();
  }, [outcome, onRemoved]);
  const titleId = useId();
  const text = pluginAccountRemoval(row);
  return (
    <Dialog
      labelledBy={titleId}
      narrow
      onClose={onClose}
      title={<span id={titleId}>{text.title}</span>}
      footer={
        <>
          <button className="btn btn--ghost" disabled={pending} onClick={onClose} type="button">
            Cancel
          </button>
          <button
            className="btn btn--danger"
            disabled={pending}
            onClick={() => void action.run(undefined)}
            type="button"
          >
            {pending ? "Removing…" : text.confirm}
          </button>
        </>
      }
    >
      <p>{text.message}</p>
      {action.line ? <ActionLine line={action.line} wrap /> : null}
    </Dialog>
  );
}
