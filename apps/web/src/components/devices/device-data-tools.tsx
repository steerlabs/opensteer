import { act, failureWords } from "../use-action.js";
import { useState } from "react";
import { Link, useParams } from "react-router";
import {
  pluginAccessChoices,
  pluginLocalToolAddress,
  pluginLocalToolSummary,
  setPluginAccess,
  type PluginLocalToolView,
} from "@opensteer/client/plugins";
import { unwrapRpcResult } from "@opensteer/client/host";
import { useShell } from "../app-shell.js";
import { Icon } from "../icon.js";
import { LoadingRows } from "../loading-rows.js";
import {
  SectionHeader,
  SettingsError,
  SettingsRow,
  SettingsSegmented,
} from "../settings/primitives.js";
import { useSettingsRead } from "../settings/use-settings-read.js";
import { deviceRoute } from "./device-routes.js";
import { DevicesBackLink } from "./device-page.js";
import { PageTopbar } from "../page-header.js";

/** One local tool: how agents reach it, what it offers, and their access. */
export function DeviceDataToolsPage() {
  const { deviceId = "", connectionId = "" } = useParams();
  const { hostClient, openMobileNavigation } = useShell();
  const id = `app_device_${connectionId}`;
  const read = useSettingsRead(
    () => hostClient.rpc["devices.data-tools.get"]({ id }).then(unwrapRpcResult),
    `device-data-tools:${id}`,
    false,
    { pluginId: id },
  );
  const tool = read.issue?.reason === "not_found" ? null : read.data;
  return (
    <div className="page device-page">
      <PageTopbar onOpenNavigation={openMobileNavigation} title={tool?.title ?? "Device tools"} />
      <div className="page__content device-page__content">
        <DevicesBackLink />
        <Link className="plugins-back" to={deviceRoute(deviceId)}>
          <Icon name="arrow-left" />
          Manage device
        </Link>
        <SettingsError message={read.error} />
        {tool ? (
          <DeviceDataTools key={id} tool={tool} reload={read.reload} />
        ) : read.error ? (
          <button className="btn" onClick={read.reload} type="button">
            Try again
          </button>
        ) : (
          <LoadingRows label="Loading device tools" rows={3} />
        )}
      </div>
    </div>
  );
}

function DeviceDataTools({
  tool,
  reload,
}: {
  readonly tool: PluginLocalToolView;
  readonly reload: () => void;
}) {
  const { hostClient } = useShell();
  const [pending, setPending] = useState<PluginLocalToolView["access"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const access = pending ?? tool.access;
  return (
    <>
      <SectionHeader
        title={tool.title}
        lead={tool.computer ? `Device data tools on ${tool.computer.name}` : "Device data tools"}
      />
      {tool.unavailable ? (
        <p className="notice notice--warn" role="status">
          {tool.unavailable}
        </p>
      ) : null}
      <section className="settings-group">
        <h2 className="settings-group__title">Agent access</h2>
        <div className="card plugin-page__access">
          <SettingsSegmented
            disabled={pending !== null}
            label="Agent access"
            onChange={(next) => {
              setPending(next);
              setError(null);
              void act(
                hostClient,
                { label: "change access", done: "changed", happened: "access changed" },
                () => setPluginAccess(hostClient, tool.id, next),
              )
                .then(() => reload())
                .catch((reason: unknown) => setError(failureWords(reason)))
                .finally(() => setPending(null));
            }}
            options={pluginAccessChoices}
            value={access}
          />
          <p className="settings-footnote">
            {pluginAccessChoices.find(({ value }) => value === access)!.detail}
          </p>
          <SettingsError message={error} />
        </div>
      </section>
      <section className="settings-group">
        <h2 className="settings-group__title">
          Tools
          {tool.tools.length ? (
            <span className="plugin-page__count">{tool.tools.length}</span>
          ) : null}
        </h2>
        <p className="settings-footnote">
          In a program, agents reach these as <code>{pluginLocalToolAddress(tool)}</code>.
        </p>
        {tool.tools.length ? (
          <div className="card">
            {tool.tools.map((entry) => (
              <SettingsRow
                key={entry.name}
                title={<code className="plugin-page__tool">{entry.name}</code>}
                action={
                  entry.readOnly ? (
                    <span className="chip">Reads</span>
                  ) : (
                    <span className="chip chip--warn">Writes</span>
                  )
                }
              />
            ))}
          </div>
        ) : (
          <p className="settings-footnote">{pluginLocalToolSummary(tool)}</p>
        )}
      </section>
    </>
  );
}
