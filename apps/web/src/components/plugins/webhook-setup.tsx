import { useId, useState } from "react";
import {
  completePluginWebhookSetup,
  confirmPluginWebhookRemoval,
  pluginWebhookSetupCompletion,
  pluginWebhookSetupForm,
  pluginWebhookStatusText,
  readPluginWebhookSetup,
  removePluginWebhook,
} from "@opensteer/client/plugins";
import { useShell } from "../app-shell.js";
import { CopyBlock } from "../copy-block.js";
import { Dialog } from "../dialog.js";
import { LoadingRows } from "../loading-rows.js";
import { Notice } from "../notice.js";
import { SettingsError } from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { PluginFormFields } from "./plugin-form-fields.js";
import { usePluginAction } from "./use-plugin-action.js";

export function WebhookSetup({
  onClose,
  pluginId,
  webhookId,
}: {
  readonly onClose: () => void;
  readonly pluginId: string;
  readonly webhookId: string;
}) {
  const { hostClient } = useShell();
  const setup = useSettingsRead(
    () => readPluginWebhookSetup(hostClient, pluginId, webhookId),
    `webhook:${pluginId}:${webhookId}`,
    false,
    { pluginId, categories: ["webhooks", "webhookSources"] },
  );
  const titleId = useId();
  const action = usePluginAction();
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [secret, setSecret] = useState("");
  const [removing, setRemoving] = useState(false);
  const data = setup.data;
  const form = data ? pluginWebhookSetupForm(data) : null;
  const completion = data ? pluginWebhookSetupCompletion(pluginId, data, answers, secret) : null;
  const remove = () =>
    action.run("remove", () =>
      removePluginWebhook(hostClient, pluginId, webhookId).then(async () => {
        setRemoving(false);
        const next = await readPluginWebhookSetup(hostClient, pluginId, webhookId).catch(
          () => null,
        );
        if (next?.step === "remove") setup.reload();
        else onClose();
      }),
    );
  const footer =
    data?.step === "remove" ? (
      <button
        className="btn btn--danger"
        type="button"
        disabled={action.pending !== null}
        onClick={() =>
          action.run("confirm", () =>
            confirmPluginWebhookRemoval(hostClient, pluginId, webhookId).then(onClose),
          )
        }
      >
        I've removed it at the service
      </button>
    ) : data?.step === "configure" ? (
      removing ? (
        <>
          <button className="btn btn--ghost" onClick={() => setRemoving(false)} type="button">
            Keep it
          </button>
          <button
            className="btn btn--danger"
            disabled={action.pending !== null}
            onClick={remove}
            type="button"
          >
            {action.pending === "remove" ? "Removing…" : "Remove webhook"}
          </button>
        </>
      ) : (
        <>
          <button
            className="btn btn--ghost"
            disabled={action.pending !== null}
            onClick={() => setRemoving(true)}
            type="button"
          >
            Remove
          </button>
          <button
            className="btn btn--primary"
            disabled={!completion || "problem" in completion || action.pending !== null}
            onClick={() =>
              completion &&
              "command" in completion &&
              action.run("complete", () =>
                completePluginWebhookSetup(hostClient, completion.command).then(onClose),
              )
            }
            type="button"
          >
            {action.pending === "complete" ? "Finishing…" : "Done"}
          </button>
        </>
      )
    ) : data?.step === "done" ? (
      <button className="btn btn--primary" onClick={onClose} type="button">
        Close
      </button>
    ) : undefined;
  return (
    <Dialog
      labelledBy={titleId}
      onClose={onClose}
      footer={footer}
      title={
        <span id={titleId}>
          {data?.step === "remove"
            ? "Remove the webhook"
            : `Set up ${data?.webhook.name ?? "the webhook"}`}
        </span>
      }
    >
      <div className="plugins-form">
        <SettingsError message={action.error ?? setup.error} />
        {data && form ? (
          <>
            {data.unavailable ? (
              <Notice live tone="caution">
                {data.unavailable}
              </Notice>
            ) : null}
            {data.step === "done" ? (
              <p>This webhook is set up. {pluginWebhookStatusText(data.webhook)}.</p>
            ) : null}
            {data.instructions ? <p>{data.instructions}</p> : null}
            {data.step !== "done" ? (
              <CopyBlock label="Address to give the service" value={data.callbackUrl} />
            ) : null}
            {form.secret?.kind === "generated" ? (
              <CopyBlock label="Signing secret to give the service" value={form.secret.value} />
            ) : form.secret?.kind === "provider" ? (
              <label className="plugins-field">
                <span>Signing secret from the service</span>
                <input
                  autoComplete="off"
                  className="text-input"
                  onChange={(event) => setSecret(event.currentTarget.value)}
                  placeholder="Paste it here"
                  type="password"
                  value={secret}
                />
              </label>
            ) : null}
            {form.fields.fields.length || form.fields.unsupported.length ? (
              <PluginFormFields answers={answers} form={form.fields} onChange={setAnswers} />
            ) : null}
            {data.step === "configure" && form.secret?.kind === "generated" ? (
              <p className="settings-footnote">The secret is shown only until setup is done.</p>
            ) : null}
            {removing ? (
              <p className="settings-footnote">
                Removing it stops events from reaching this plugin. If the service already has this
                address, you'll be asked to remove it there too.
              </p>
            ) : null}
          </>
        ) : setup.error ? null : (
          <LoadingRows label="Loading setup" rows={2} />
        )}
      </div>
    </Dialog>
  );
}
