import { useId, useState } from "react";
import { mutationIdempotencyKey } from "@opensteer/client/host";
import { AppNameSchema } from "@opensteer/core";
import type { PluginSummaryView } from "@opensteer/protocol";
import { useShell } from "../app-shell.js";
import { Dialog } from "../dialog.js";
import { Icon } from "../icon.js";
import { SettingsError } from "../settings/primitives.js";
import { act, failureWords } from "../use-action.js";

export function RenamePlugin({
  plugin,
  reload,
}: {
  readonly plugin: PluginSummaryView;
  readonly reload: () => void;
}) {
  const { hostClient } = useShell();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(plugin.name);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const next = AppNameSchema.safeParse(name);

  return (
    <>
      <button
        aria-label={`Rename ${plugin.name}`}
        className="icon-btn computer-header__rename"
        onClick={() => {
          setName(plugin.name);
          setError(null);
          setOpen(true);
        }}
        type="button"
      >
        <Icon name="pencil" />
      </button>
      {open ? (
        <Dialog
          footer={
            <>
              <button
                className="btn btn--ghost"
                disabled={pending}
                onClick={() => setOpen(false)}
                type="button"
              >
                Cancel
              </button>
              <button
                className="btn btn--primary"
                disabled={pending || !next.success || next.data === plugin.name}
                form={formId}
                type="submit"
              >
                {pending ? "Saving…" : "Save"}
              </button>
            </>
          }
          narrow
          onClose={() => {
            if (!pending) setOpen(false);
          }}
          title="Rename plugin"
        >
          <form
            id={formId}
            onSubmit={(event) => {
              event.preventDefault();
              if (pending || !next.success || next.data === plugin.name) return;
              setPending(true);
              setError(null);
              void act(hostClient, { label: "rename this plugin", done: "renamed" }, () =>
                hostClient.dispatch({
                  type: "plugins.rename",
                  idempotencyKey: mutationIdempotencyKey(`plugin-rename:${plugin.id}`),
                  name: next.data,
                  pluginId: plugin.id,
                }),
              )
                .then(() => {
                  setOpen(false);
                  reload();
                })
                .catch((reason: unknown) => setError(failureWords(reason)))
                .finally(() => setPending(false));
            }}
          >
            <label className="field">
              <span className="field__label">Plugin name</span>
              <input
                autoFocus
                className="text-input"
                disabled={pending}
                maxLength={160}
                onChange={(event) => setName(event.currentTarget.value)}
                value={name}
              />
            </label>
            <SettingsError message={error} />
          </form>
        </Dialog>
      ) : null}
    </>
  );
}
